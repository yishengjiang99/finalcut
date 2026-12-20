// @vitest-environment node
// Phase B Director Mode: CreativeBrief → Storyboard → EditProposal, critic
// against a real MediaIndex, compile to run_edit_plan, and model-context hygiene.
import { describe, it, expect } from 'vitest';
import { buildMediaIndex, collectEvidence, summarizeMediaIndex } from '../server/mediaIndex.js';
import {
  DIRECTOR_SCHEMA_VERSION,
  validateCreativeBrief,
  validateStoryboard,
  validateEditProposalShape,
  compileEditProposal,
  criticizeEditProposal,
  validateDirectorProposal,
  directorPreview,
  formatDirectorPreview,
  previewLeaksIndex,
  cutsFromProposal,
  expectedDurationAfterCuts,
} from '../server/directorMode.js';
import {
  PLAN_DIRECTOR_EDIT_TOOL,
  COMMIT_DIRECTOR_EDIT_TOOL,
  DIRECTOR_MODE_GUIDANCE,
} from '../server/directorTools.js';
import { webToolsFor } from '../server/v2.js';
import { offeredToolsFor, mediaTypesForTool } from '../server/toolsSchema.js';

function sampleIndex(overrides = {}) {
  return buildMediaIndex({
    assetId: 'asset_abc',
    fingerprint: 'f'.repeat(64),
    durationSeconds: 12,
    hasAudio: true,
    status: 'complete',
    features: {
      scenes: { status: 'complete' },
      silence: { status: 'complete' },
      loudness: { status: 'complete' },
      black: { status: 'complete' },
      transcript: { status: 'complete' },
    },
    shots: [
      { start: 0, end: 5, confidence: 1, provenance: 'ffmpeg-scdet' },
      { start: 5, end: 12, confidence: 0.4, provenance: 'ffmpeg-scdet' },
    ],
    silences: [{ start: 6, end: 7.5, confidence: 1, provenance: 'ffmpeg-silencedetect' }],
    blackSegments: [{ start: 9.5, end: 10.5, confidence: 1, provenance: 'ffmpeg-blackdetect' }],
    loudness: { integratedLufs: -16.2, truePeakDbtp: -1.1, loudnessRangeLu: 4.2 },
    transcript: [
      { start: 1, end: 3, text: 'welcome back to the channel', confidence: null, provenance: 'supplied-transcript' },
      { start: 5, end: 8, text: 'this is the local first workflow', confidence: null, provenance: 'supplied-transcript' },
    ],
    ...overrides,
  });
}

function brief(overrides = {}) {
  return { schemaVersion: DIRECTOR_SCHEMA_VERSION, intent: 'Cut the silent gap', ...overrides };
}

function proposalForSilence(index, overrides = {}) {
  const silence = index.silences[0];
  return {
    schemaVersion: DIRECTOR_SCHEMA_VERSION,
    brief: brief(),
    storyboard: {
      schemaVersion: DIRECTOR_SCHEMA_VERSION,
      beats: [{
        id: 'b1',
        start: silence.start,
        end: silence.end,
        action: 'remove',
        evidenceIds: [silence.id],
      }],
    },
    ...overrides,
  };
}

describe('Director Mode schemas', () => {
  it('accepts a versioned brief, storyboard, and proposal that cite evidence', () => {
    const index = sampleIndex();
    const proposal = proposalForSilence(index);
    expect(validateCreativeBrief(proposal.brief)).toEqual([]);
    expect(validateStoryboard(proposal.storyboard)).toEqual([]);
    expect(validateEditProposalShape(proposal)).toEqual([]);
  });

  it('rejects a beat that cites no evidence id', () => {
    const errors = validateStoryboard({
      schemaVersion: 1,
      beats: [{ id: 'b1', start: 1, end: 2, action: 'remove', evidenceIds: [] }],
    });
    expect(errors.some(e => /evidence/.test(e))).toBe(true);
  });
});

describe('compileEditProposal', () => {
  it('compiles a silence removal into a deterministic remove_range plan, later cuts first', () => {
    const index = sampleIndex();
    const proposal = {
      ...proposalForSilence(index),
      cuts: [
        { start: 6, end: 7.5, action: 'remove', evidenceIds: [index.silences[0].id] },
        { start: 9.5, end: 10.5, action: 'remove', evidenceIds: [index.blackSegments[0].id] },
      ],
    };
    const plan = compileEditProposal(proposal, { durationSeconds: 12 });
    expect(plan.steps.map(s => s.tool)).toEqual(['remove_range', 'remove_range']);
    expect(plan.steps[0].arguments).toEqual({ start: 9.5, end: 10.5 });
    expect(plan.steps[1].arguments).toEqual({ start: 6, end: 7.5 });
    expect(expectedDurationAfterCuts(12, cutsFromProposal(proposal))).toBe(9.5);
  });

  it('inverts keep-beats into the complementary remove ranges', () => {
    const index = sampleIndex();
    const shot = index.shots[0];
    const proposal = {
      schemaVersion: 1,
      brief: brief({ intent: 'Keep the opening shot' }),
      storyboard: {
        schemaVersion: 1,
        beats: [{ id: 'b1', start: shot.start, end: shot.end, action: 'keep', evidenceIds: [shot.id] }],
      },
    };
    const plan = compileEditProposal(proposal, { durationSeconds: 12 });
    expect(plan.steps).toEqual([
      { id: 's1', tool: 'remove_range', arguments: { start: 5, end: 12 } },
    ]);
  });
});

describe('criticizeEditProposal', () => {
  it('passes a grounded proposal and returns the compiled plan', async () => {
    const index = sampleIndex();
    const result = await criticizeEditProposal(proposalForSilence(index), index);
    expect(result.ok).toBe(true);
    expect(result.proposal.proposalId).toMatch(/^dir_[0-9a-f]{16}$/);
    expect(result.plan.steps).toHaveLength(1);
    expect(result.plan.steps[0].tool).toBe('remove_range');
    expect(validateDirectorProposal).toBe(criticizeEditProposal);
  });

  it('rejects a missing evidence id', async () => {
    const index = sampleIndex();
    const proposal = proposalForSilence(index);
    proposal.storyboard.beats[0].evidenceIds = [];
    const result = await criticizeEditProposal(proposal, index);
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.code === 'missing_evidence_id')).toBe(true);
  });

  it('rejects a fabricated evidence id', async () => {
    const index = sampleIndex();
    const proposal = proposalForSilence(index);
    proposal.storyboard.beats[0].evidenceIds = ['ev_ffffffffffffffff'];
    const result = await criticizeEditProposal(proposal, index);
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.code === 'fabricated_evidence_id')).toBe(true);
  });

  it('rejects an out-of-range interval', async () => {
    const index = sampleIndex();
    const proposal = proposalForSilence(index);
    proposal.storyboard.beats[0].start = 6;
    proposal.storyboard.beats[0].end = 20;
    const result = await criticizeEditProposal(proposal, index);
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.code === 'interval_out_of_range')).toBe(true);
  });

  it('rejects an interval that does not align with its cited evidence', async () => {
    const index = sampleIndex();
    const proposal = proposalForSilence(index);
    proposal.storyboard.beats[0].start = 0;
    proposal.storyboard.beats[0].end = 2;
    const result = await criticizeEditProposal(proposal, index);
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.code === 'interval_evidence_mismatch')).toBe(true);
  });

  it('rejects an empty plan (emphasize-only storyboard)', async () => {
    const index = sampleIndex();
    const shot = index.shots[0];
    const proposal = {
      schemaVersion: 1,
      brief: brief(),
      storyboard: {
        schemaVersion: 1,
        beats: [{ id: 'b1', start: shot.start, end: shot.end, action: 'emphasize', evidenceIds: [shot.id] }],
      },
    };
    const result = await criticizeEditProposal(proposal, index);
    expect(result.ok).toBe(false);
    expect(result.violations.some(v => v.code === 'empty_plan')).toBe(true);
  });

  it('rejects unsupported tools and duplicate steps', async () => {
    const index = sampleIndex();
    const silence = index.silences[0];
    const unsupported = await criticizeEditProposal({
      ...proposalForSilence(index),
      steps: [{
        id: 's1',
        tool: 'run_ffmpeg',
        arguments: { start: silence.start, end: silence.end },
        evidenceIds: [silence.id],
      }],
    }, index);
    expect(unsupported.ok).toBe(false);
    expect(unsupported.violations.some(v => v.code === 'unsupported_tool')).toBe(true);

    const duplicate = await criticizeEditProposal({
      ...proposalForSilence(index),
      steps: [
        { id: 's1', tool: 'remove_range', arguments: { start: silence.start, end: silence.end }, evidenceIds: [silence.id] },
        { id: 's1', tool: 'remove_range', arguments: { start: silence.start, end: silence.end }, evidenceIds: [silence.id] },
      ],
    }, index);
    expect(duplicate.ok).toBe(false);
    expect(duplicate.violations.some(v => v.code === 'duplicate_step')).toBe(true);
  });
});

describe('model-context hygiene', () => {
  it('preview carries counts and cited ids, never transcript text or a raw index dump', async () => {
    const index = sampleIndex();
    const critic = await criticizeEditProposal(proposalForSilence(index), index);
    const preview = directorPreview({
      proposal: critic.proposal,
      plan: critic.plan,
      critic,
      index,
    });
    const text = formatDirectorPreview(preview);
    expect(previewLeaksIndex(preview)).toBe(false);
    expect(previewLeaksIndex(text)).toBe(false);
    expect(JSON.stringify(preview)).not.toContain('welcome back to the channel');
    expect(JSON.stringify(preview)).not.toContain('local first workflow');
    expect(preview.indexSummary.counts.silences).toBe(summarizeMediaIndex(index).counts.silences);
    expect(preview.cuts[0].evidenceIds[0]).toBe(index.silences[0].id);
    expect(collectEvidence(index).some(item => item.evidenceId === preview.cuts[0].evidenceIds[0])).toBe(true);
  });

  it('tool descriptions tell the model not to dump the index', () => {
    expect(PLAN_DIRECTOR_EDIT_TOOL.function.description).toMatch(/never changes the media/);
    expect(COMMIT_DIRECTOR_EDIT_TOOL.function.description).toMatch(/Re-runs the critic/);
    expect(DIRECTOR_MODE_GUIDANCE).toMatch(/transcript dump/);
    expect(DIRECTOR_MODE_GUIDANCE).toMatch(/Never invent an evidence ID/);
  });
});

describe('Director Mode offering', () => {
  it('ships plan_director_edit and commit_director_edit to web video chats', () => {
    const names = webToolsFor({ mediaType: 'video' }).map(t => t.function.name);
    expect(names).toContain('plan_director_edit');
    expect(names).toContain('commit_director_edit');
    expect(webToolsFor({ mediaType: 'image' }).map(t => t.function.name)).not.toContain('plan_director_edit');
    expect(mediaTypesForTool('plan_director_edit')).toEqual(['video', 'audio']);
  });

  it('does not offer Director Mode to iOS builds that have no executor for it', () => {
    const ios = offeredToolsFor({ userAgent: 'FinalCap-iOS/74', mediaType: 'video' }).map(t => t.function.name);
    expect(ios).not.toContain('plan_director_edit');
    expect(ios).not.toContain('commit_director_edit');
  });
});
