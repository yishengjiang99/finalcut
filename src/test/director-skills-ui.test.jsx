// Skills & Director UI: catalog load + fallback, 1-click skill runs,
// Director Mode storyboard preview + Apply commit, and plain-English errors.
// Pure/mocked — this file never shells out to ffmpeg via child_process.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { buildMediaIndex } from '../server/mediaIndex.js';
import { clearApprovedProposals } from '../directorModeClient.js';
import {
  builtinSkillCatalog,
  buildDirectorProposalFromPrompt,
  createSkillsDirectorClient,
  defaultSkillInput,
  findProjectMusic,
  formatSkillResult,
  friendlySkillsError,
  normalizeSkill,
  SKILL_BLOCK_REASONS,
  skillRunReadiness,
} from '../skillsDirectorClient.js';

vi.mock('../toolFunctions.js', () => ({
  ensureClipTranscript: vi.fn(),
  loadClipMediaIndex: vi.fn(),
  sampleAuthHeaders: vi.fn(() => ({})),
  toolFunctions: {
    commit_director_edit: vi.fn(),
  },
}));

import DirectorSkillsPanel from '../DirectorSkillsPanel.jsx';
import { ensureClipTranscript, loadClipMediaIndex, toolFunctions } from '../toolFunctions.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (name) => readFileSync(path.join(ROOT, '..', name), 'utf8');

const FINGERPRINT = 'c'.repeat(64);

function sampleIndex() {
  return buildMediaIndex({
    assetId: 'asset_ui_skills',
    fingerprint: FINGERPRINT,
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
      { start: 5, end: 12, confidence: 0.9, provenance: 'ffmpeg-scdet' },
    ],
    silences: [{ start: 6, end: 7.5, confidence: 1, provenance: 'ffmpeg-silencedetect' }],
    blackSegments: [{ start: 9.5, end: 10.5, confidence: 1, provenance: 'ffmpeg-blackdetect' }],
    loudness: { integratedLufs: -16.2, truePeakDbtp: -1.1, loudnessRangeLu: 4.2 },
    transcript: [
      { start: 1, end: 3, text: 'welcome back to the channel', confidence: null, provenance: 'supplied-transcript' },
    ],
  });
}

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    json: async () => body,
  };
}

const MUSIC_FINGERPRINT = 'd'.repeat(64);

function sampleMusic(overrides = {}) {
  return {
    assetId: 'asset_music',
    fingerprint: MUSIC_FINGERPRINT,
    durationSeconds: 12,
    beats: [{ time: 0, strength: 1 }, { time: 0.5, strength: 0.7 }, { time: 1, strength: 0.7 }],
    ...overrides,
  };
}

function skillRow(title) {
  return screen.getByText(title).closest('li');
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function previewPayload(index, proposalId = 'dir_preview1') {
  return {
    ok: true,
    preview: {
      proposalId,
      beats: [{
        id: 'sil1',
        start: 6,
        end: 7.5,
        action: 'remove',
        evidenceIds: [index.silences[0].id],
        label: 'Remove silent stretch',
      }],
      cuts: [{
        start: 6,
        end: 7.5,
        action: 'remove',
        evidenceIds: [index.silences[0].id],
      }],
      critic: { ok: true },
    },
    criticNote: 'The critic approved this plan. The clip has not been changed yet.',
  };
}

describe('skillsDirectorClient', () => {
  it('loads skills from the Phase H manifest', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse({
      skills: [{
        id: 'analyze_and_summarize',
        name: 'analyze_and_summarize',
        description: 'Validate a MediaIndex and return the model-safe summary.',
        phase: 'A',
        mutation: 'read_only',
      }],
    }));
    const client = createSkillsDirectorClient({ fetch: fetchImpl });
    const listed = await client.listSkills();
    expect(listed.source).toBe('manifest');
    expect(listed.skills).toHaveLength(1);
    expect(listed.skills[0]).toMatchObject({
      id: 'analyze_and_summarize',
      title: 'Analyze clip',
      category: 'Analysis',
      description: 'Summarize shots, silences, loudness, and analysis status for the open clip.',
    });
    expect(listed.skills[0].description).not.toMatch(/MediaIndex|jobId/);
    expect(fetchImpl).toHaveBeenCalledWith('/api/skills/manifest', expect.objectContaining({ method: 'GET' }));
  });

  it('falls back to built-in skill metadata when the manifest is unavailable', async () => {
    const fetchImpl = vi.fn(async () => { throw new Error('network down'); });
    const client = createSkillsDirectorClient({ fetch: fetchImpl });
    const listed = await client.listSkills();
    expect(listed.source).toBe('fallback');
    expect(listed.skills.map((skill) => skill.id)).toEqual(builtinSkillCatalog().map((skill) => skill.id));
    expect(listed.skills[0].title).toBeTruthy();
    expect(listed.skills[0].description).toBeTruthy();
  });

  it('falls back when the manifest response is not ok', async () => {
    const client = createSkillsDirectorClient({
      fetch: vi.fn(async () => jsonResponse({ error: 'nope' }, { ok: false, status: 503 })),
    });
    const listed = await client.listSkills();
    expect(listed.source).toBe('fallback');
    expect(listed.skills.length).toBeGreaterThan(3);
  });

  it('invokes a skill with validated input and returns a plain-English summary', async () => {
    const index = sampleIndex();
    const fetchImpl = vi.fn(async (url, options) => {
      expect(url).toBe('/api/skills/analyze_and_summarize/invoke');
      expect(options.method).toBe('POST');
      const body = JSON.parse(options.body);
      expect(body.input.mediaIndex.assetId).toBe('asset_ui_skills');
      return jsonResponse({
        ok: true,
        skillId: 'analyze_and_summarize',
        mutation: 'read_only',
        result: {
          summary: {
            durationSeconds: 12,
            counts: { shots: 2, silences: 1 },
            loudness: { integratedLufs: -16.2 },
          },
        },
      });
    });
    const client = createSkillsDirectorClient({ fetch: fetchImpl });
    const ran = await client.runSkill({ skillId: 'analyze_and_summarize', mediaIndex: index });
    expect(ran.summary).toMatch(/Clip summary: 12s, 2 shots, 1 silent stretch/);
    expect(ran.summary).not.toMatch(/\{/);
  });

  it('turns invoke failures into plain-English errors', async () => {
    const client = createSkillsDirectorClient({
      fetch: vi.fn(async () => jsonResponse({ ok: false, code: 'unknown_skill', error: 'no such skill' }, { ok: false, status: 404 })),
    });
    await expect(client.invokeSkill('not_a_skill', { mediaIndex: {} })).rejects.toMatchObject({
      message: 'That editing skill is not available.',
    });
  });

  it('builds an evidence-cited director proposal from a short brief', () => {
    const index = sampleIndex();
    const proposal = buildDirectorProposalFromPrompt(
      'Make a punchy 15s vertical highlight reel with upbeat pacing',
      index,
    );
    expect(proposal.brief.intent).toMatch(/punchy 15s/);
    expect(proposal.brief.constraints.maxDurationSeconds).toBe(15);
    expect(proposal.storyboard.beats.length).toBeGreaterThan(0);
    for (const beat of proposal.storyboard.beats) {
      expect(beat.evidenceIds[0]).toMatch(/^ev_[0-9a-f]{16}$/);
    }
    expect(proposal.cuts.some((cut) => cut.action === 'remove')).toBe(true);
  });

  it('previews a director plan without changing clip bytes', async () => {
    clearApprovedProposals();
    const index = sampleIndex();
    const client = createSkillsDirectorClient();
    const planned = await client.previewDirectorEdit({
      prompt: 'Remove the silent stretches',
      index,
    });
    expect(planned.ok).toBe(true);
    expect(planned.preview.dryRun).toBe(true);
    expect(planned.preview.mutated).toBe(false);
    expect(planned.preview.beats.length).toBeGreaterThan(0);
    expect(planned.preview.proposalId).toMatch(/^dir_/);
    expect(planned.criticNote).toMatch(/critic approved/i);
  });

  it('maps internal failures to plain English', () => {
    expect(friendlySkillsError({ status: 401 })).toMatch(/Sign in/);
    expect(friendlySkillsError({ code: 'needs_phrase' })).toMatch(/spoken phrase/);
    expect(friendlySkillsError({ code: 'network', message: 'Network error while checking the job' })).toMatch(/analyzing this clip/);
    expect(friendlySkillsError('{"raw":true}', 'Could not run that skill.')).toBe('Could not run that skill.');
    expect(normalizeSkill({ id: 'plan_transcript_cut', phase: 'E' }).category).toBe('Transcript');
    expect(defaultSkillInput('manage_edit_branches', {})).toEqual({ action: 'list' });
    expect(formatSkillResult('manage_edit_branches', { result: { branches: [] } })).toMatch(/No saved edit branches/);
  });
});

describe('DirectorSkillsPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearApprovedProposals();
    loadClipMediaIndex.mockResolvedValue(sampleIndex());
    ensureClipTranscript.mockResolvedValue({ ok: true, segments: [] });
    toolFunctions.commit_director_edit.mockResolvedValue('Committed director edit dir_test: 2 steps, result 9.5s.');
  });

  it('asks for a clip when none is open', () => {
    render(<DirectorSkillsPanel bytes={null} addMessage={vi.fn()} setVideoFileData={vi.fn()} />);
    expect(screen.getByText(/Add a video or audio file/)).toBeInTheDocument();
  });

  it('loads the skills list from the client', async () => {
    const client = {
      listSkills: vi.fn(async () => ({
        source: 'manifest',
        skills: [{
          id: 'analyze_and_summarize',
          title: 'Analyze clip',
          description: 'Summarize shots and silences.',
          category: 'Analysis',
          tags: ['summary'],
        }],
      })),
      runSkill: vi.fn(),
      previewDirectorEdit: vi.fn(),
    };
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        label="clip.mp4"
        client={client}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('Analyze clip')).toBeInTheDocument());
    expect(screen.getByText('Summarize shots and silences.')).toBeInTheDocument();
    expect(screen.getByText('Analysis')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run Skill' })).toBeInTheDocument();
  });

  it('shows built-in skills when catalog load falls back', async () => {
    const client = {
      listSkills: vi.fn(async () => ({ source: 'fallback', skills: builtinSkillCatalog() })),
      runSkill: vi.fn(),
      previewDirectorEdit: vi.fn(),
    };
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        client={client}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText(/built-in skills/)).toBeInTheDocument());
    expect(screen.getByText('Analyze clip')).toBeInTheDocument();
    expect(screen.getByText('Plan a transcript cut')).toBeInTheDocument();
  });

  it('runs a skill on the active clip and shows success feedback', async () => {
    const client = {
      listSkills: vi.fn(async () => ({
        source: 'manifest',
        skills: [{
          id: 'analyze_and_summarize',
          title: 'Analyze clip',
          description: 'Summarize the clip.',
          category: 'Analysis',
          tags: ['summary'],
        }],
      })),
      runSkill: vi.fn(async () => ({
        ok: true,
        summary: 'Clip summary: 12s, 2 shots, 1 silent stretch.',
      })),
      previewDirectorEdit: vi.fn(),
    };
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        mimeType="video/mp4"
        label="clip.mp4"
        client={client}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run Skill' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Run Skill' }));
    await waitFor(() => expect(screen.getByText('Clip summary: 12s, 2 shots, 1 silent stretch.')).toBeInTheDocument());
    expect(client.runSkill).toHaveBeenCalledWith(expect.objectContaining({
      skillId: 'analyze_and_summarize',
    }));
    expect(screen.queryByText(/\{"ok"/)).toBeNull();
  });

  it('shows a plain-English error when a skill run fails', async () => {
    const client = {
      listSkills: vi.fn(async () => ({
        source: 'manifest',
        skills: [{
          id: 'plan_transcript_cut',
          title: 'Plan a transcript cut',
          description: 'Cut a spoken phrase.',
          category: 'Transcript',
          tags: ['speech'],
        }],
      })),
      runSkill: vi.fn(async () => {
        const error = new Error('Type a spoken phrase to cut, or open Transcript to pick lines.');
        error.code = 'needs_phrase';
        throw error;
      }),
      previewDirectorEdit: vi.fn(),
    };
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        client={client}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run Skill' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Run Skill' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/spoken phrase/));
    expect(screen.getByRole('alert').textContent).not.toMatch(/needs_phrase/);
  });

  it('renders a Director Mode storyboard preview and commits only on Apply', async () => {
    const index = sampleIndex();
    loadClipMediaIndex.mockResolvedValue(index);
    const preview = {
      ok: true,
      preview: {
        proposalId: 'dir_preview1',
        beats: [{
          id: 'sil1',
          start: 6,
          end: 7.5,
          action: 'remove',
          evidenceIds: [index.silences[0].id],
          label: 'Remove silent stretch',
        }],
        cuts: [{
          start: 6,
          end: 7.5,
          action: 'remove',
          evidenceIds: [index.silences[0].id],
        }],
        critic: { ok: true },
      },
      criticNote: 'The critic approved this plan. The clip has not been changed yet.',
    };
    const client = {
      listSkills: vi.fn(async () => ({ source: 'manifest', skills: builtinSkillCatalog() })),
      runSkill: vi.fn(),
      previewDirectorEdit: vi.fn(async () => preview),
    };
    const commitDirector = vi.fn(async () => 'Committed director edit dir_preview1: 1 step, result 10.5s.');
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        mimeType="video/mp4"
        label="clip.mp4"
        client={client}
        commitDirector={commitDirector}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByPlaceholderText(/punchy 15s/)).toBeInTheDocument());
    fireEvent.change(screen.getByPlaceholderText(/punchy 15s/), {
      target: { value: 'Make a punchy 15s vertical highlight reel with upbeat pacing' },
    });
    expect(screen.getByRole('button', { name: 'Apply Plan' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Preview Storyboard' }));
    await waitFor(() => expect(screen.getByTestId('director-storyboard')).toBeInTheDocument());
    expect(screen.getAllByText(/remove/i).length).toBeGreaterThan(0);
    expect(screen.getAllByText(new RegExp(index.silences[0].id)).length).toBeGreaterThan(0);
    expect(screen.getByText(/critic approved/i)).toBeInTheDocument();
    expect(commitDirector).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Apply Plan' }));
    await waitFor(() => expect(commitDirector).toHaveBeenCalledWith(
      { proposalId: 'dir_preview1' },
      expect.any(Uint8Array),
      expect.any(Function),
      expect.any(Function),
      undefined,
    ));
    expect(screen.getByText(/Committed director edit/)).toBeInTheDocument();
  });

  it('shows critic notes in plain English when preview is rejected', async () => {
    const client = {
      listSkills: vi.fn(async () => ({ source: 'fallback', skills: builtinSkillCatalog() })),
      runSkill: vi.fn(),
      previewDirectorEdit: vi.fn(async () => ({
        ok: false,
        preview: {
          proposalId: null,
          beats: [{ id: 'full', start: 0, end: 12, action: 'emphasize', evidenceIds: ['ev_aaaaaaaaaaaaaaaa'] }],
          cuts: [],
          critic: { ok: false, violations: [{ code: 'empty_plan', message: 'the proposal compiles to an empty edit plan' }] },
        },
        criticNote: 'This brief does not produce a cut the editor can apply. Nothing was changed.',
      })),
    };
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        client={client}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByPlaceholderText(/punchy 15s/)).toBeInTheDocument());
    fireEvent.change(screen.getByPlaceholderText(/punchy 15s/), { target: { value: 'Keep everything' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview Storyboard' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(/does not produce a cut/));
    expect(screen.getByRole('button', { name: 'Apply Plan' })).toBeDisabled();
    expect(screen.queryByText(/empty_plan/)).toBeNull();
  });

  it('disables Apply Plan and asks to preview again after the brief changes', async () => {
    const index = sampleIndex();
    loadClipMediaIndex.mockResolvedValue(index);
    const client = {
      listSkills: vi.fn(async () => ({ source: 'manifest', skills: builtinSkillCatalog() })),
      runSkill: vi.fn(),
      previewDirectorEdit: vi.fn(async () => previewPayload(index, 'dir_old_brief')),
    };
    const commitDirector = vi.fn(async () => 'Committed director edit dir_old_brief: 1 step, result 10.5s.');
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        mimeType="video/mp4"
        label="clip.mp4"
        client={client}
        commitDirector={commitDirector}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByPlaceholderText(/punchy 15s/)).toBeInTheDocument());
    fireEvent.change(screen.getByPlaceholderText(/punchy 15s/), {
      target: { value: 'Make a punchy 15s vertical highlight reel with upbeat pacing' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Preview Storyboard' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply Plan' })).toBeEnabled());
    expect(screen.queryByText('Brief changed — preview again to apply')).toBeNull();

    fireEvent.change(screen.getByPlaceholderText(/punchy 15s/), {
      target: { value: 'remove silences only' },
    });
    expect(screen.getByText('Brief changed — preview again to apply')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply Plan' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Apply Plan' }));
    expect(commitDirector).not.toHaveBeenCalled();
    expect(screen.getByTestId('director-storyboard')).toBeInTheDocument();

    fireEvent.change(screen.getByPlaceholderText(/punchy 15s/), {
      target: { value: 'Make a punchy 15s vertical highlight reel with upbeat pacing' },
    });
    expect(screen.queryByText('Brief changed — preview again to apply')).toBeNull();
    expect(screen.getByRole('button', { name: 'Apply Plan' })).toBeEnabled();

    fireEvent.change(screen.getByPlaceholderText(/punchy 15s/), {
      target: { value: 'remove silences only' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Preview Storyboard' }));
    await waitFor(() => expect(client.previewDirectorEdit).toHaveBeenCalledTimes(2));
    expect(client.previewDirectorEdit).toHaveBeenLastCalledWith(expect.objectContaining({
      prompt: 'remove silences only',
    }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply Plan' })).toBeEnabled());
    expect(screen.queryByText('Brief changed — preview again to apply')).toBeNull();
  });

  it('disables skills whose required inputs are missing and labels why', async () => {
    const client = {
      listSkills: vi.fn(async () => ({ source: 'fallback', skills: builtinSkillCatalog() })),
      runSkill: vi.fn(),
      previewDirectorEdit: vi.fn(),
    };
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        client={client}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('Align music to picture')).toBeInTheDocument());
    const musicRow = skillRow('Align music to picture');
    const graphRow = skillRow('Compose a render graph');
    expect(within(musicRow).getByText(SKILL_BLOCK_REASONS.align_music_to_video)).toBeInTheDocument();
    expect(within(graphRow).getByText(SKILL_BLOCK_REASONS.compose_render_graph)).toBeInTheDocument();
    expect(within(musicRow).getByRole('button', { name: 'Run Skill' })).toBeDisabled();
    expect(within(graphRow).getByRole('button', { name: 'Run Skill' })).toBeDisabled();
    expect(within(skillRow('Analyze clip')).getByRole('button', { name: 'Run Skill' })).toBeEnabled();

    fireEvent.click(within(musicRow).getByRole('button', { name: 'Run Skill' }));
    fireEvent.click(within(graphRow).getByRole('button', { name: 'Run Skill' }));
    expect(client.runSkill).not.toHaveBeenCalled();
  });

  it('runs Align music when the project has a usable music track with beats', async () => {
    const music = sampleMusic();
    const client = {
      listSkills: vi.fn(async () => ({
        source: 'manifest',
        skills: builtinSkillCatalog().filter((skill) => skill.id === 'align_music_to_video'),
      })),
      runSkill: vi.fn(async () => ({
        ok: true,
        summary: 'Aligned 3 music cues to the picture. The clip was not changed.',
      })),
      previewDirectorEdit: vi.fn(),
    };
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        mimeType="video/mp4"
        label="clip.mp4"
        client={client}
        project={{
          audioTracks: [{
            id: 'track-music',
            kind: 'music',
            ...music,
          }],
        }}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('Align music to picture')).toBeInTheDocument());
    expect(screen.queryByText(SKILL_BLOCK_REASONS.align_music_to_video)).toBeNull();
    const runButton = screen.getByRole('button', { name: 'Run Skill' });
    expect(runButton).toBeEnabled();
    fireEvent.click(runButton);
    await waitFor(() => expect(client.runSkill).toHaveBeenCalledWith(expect.objectContaining({
      skillId: 'align_music_to_video',
      extra: expect.objectContaining({
        music: expect.objectContaining({
          assetId: 'asset_music',
          durationSeconds: 12,
        }),
      }),
    })));
    expect(screen.getByText(/Aligned 3 music cues/)).toBeInTheDocument();
  });

  it('keeps Align music disabled when an audio clip has no beat grid', async () => {
    const client = {
      listSkills: vi.fn(async () => ({
        source: 'manifest',
        skills: builtinSkillCatalog().filter((skill) => skill.id === 'align_music_to_video'),
      })),
      runSkill: vi.fn(),
      previewDirectorEdit: vi.fn(),
    };
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        client={client}
        media={[{ id: 9, label: 'song.mp3', mimeType: 'audio/mpeg', isAudio: true }]}
        project={{
          audioTracks: [{ id: 'track-music', kind: 'music', assetId: 'asset_music', durationSeconds: 12 }],
        }}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('Align music to picture')).toBeInTheDocument());
    expect(screen.getByText(SKILL_BLOCK_REASONS.align_music_to_video)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Run Skill' })).toBeDisabled();
  });

  it('runs Compose a render graph when the project already has a graph', async () => {
    const graph = { schemaVersion: 1, inputs: [], layers: [], audioTracks: [] };
    const client = {
      listSkills: vi.fn(async () => ({
        source: 'manifest',
        skills: builtinSkillCatalog().filter((skill) => skill.id === 'compose_render_graph'),
      })),
      runSkill: vi.fn(async () => ({
        ok: true,
        summary: 'Render graph checked. ffmpeg was not run.',
      })),
      previewDirectorEdit: vi.fn(),
    };
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        client={client}
        project={{ renderGraph: graph }}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByText('Compose a render graph')).toBeInTheDocument());
    expect(screen.queryByText(SKILL_BLOCK_REASONS.compose_render_graph)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Run Skill' }));
    await waitFor(() => expect(client.runSkill).toHaveBeenCalledWith(expect.objectContaining({
      skillId: 'compose_render_graph',
      extra: expect.objectContaining({ graph }),
    })));
  });

  it('marks the app busy for skill, preview, and apply, then clears busy in finally', async () => {
    const index = sampleIndex();
    loadClipMediaIndex.mockResolvedValue(index);
    const runGate = deferred();
    const previewGate = deferred();
    const applyGate = deferred();
    const onBusyChange = vi.fn();
    const client = {
      listSkills: vi.fn(async () => ({
        source: 'manifest',
        skills: [{
          id: 'analyze_and_summarize',
          title: 'Analyze clip',
          description: 'Summarize the clip.',
          category: 'Analysis',
          tags: ['summary'],
        }],
      })),
      runSkill: vi.fn(() => runGate.promise),
      previewDirectorEdit: vi.fn(() => previewGate.promise),
    };
    const commitDirector = vi.fn(() => applyGate.promise);
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        mimeType="video/mp4"
        label="clip.mp4"
        client={client}
        commitDirector={commitDirector}
        onBusyChange={onBusyChange}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run Skill' })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Run Skill' }));
    await waitFor(() => expect(onBusyChange).toHaveBeenCalledWith(true));
    expect(screen.getByRole('button', { name: 'Running…' })).toBeDisabled();
    runGate.resolve({ ok: true, summary: 'Clip summary: 12s, 2 shots, 1 silent stretch.' });
    await waitFor(() => expect(screen.getByText(/Clip summary: 12s/)).toBeInTheDocument());
    expect(onBusyChange).toHaveBeenLastCalledWith(false);

    onBusyChange.mockClear();
    fireEvent.change(screen.getByPlaceholderText(/punchy 15s/), {
      target: { value: 'Make a punchy 15s vertical highlight reel with upbeat pacing' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Preview Storyboard' }));
    await waitFor(() => expect(onBusyChange).toHaveBeenCalledWith(true));
    expect(screen.getByRole('button', { name: 'Previewing…' })).toBeDisabled();
    previewGate.resolve(previewPayload(index));
    await waitFor(() => expect(screen.getByTestId('director-storyboard')).toBeInTheDocument());
    expect(onBusyChange).toHaveBeenLastCalledWith(false);

    onBusyChange.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Apply Plan' }));
    await waitFor(() => expect(onBusyChange).toHaveBeenCalledWith(true));
    expect(screen.getByRole('button', { name: 'Applying…' })).toBeDisabled();
    applyGate.resolve('Committed director edit dir_preview1: 1 step, result 10.5s.');
    await waitFor(() => expect(screen.getByText(/Committed director edit/)).toBeInTheDocument());
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
  });

  it('clears app busy when a skill, preview, or apply fails', async () => {
    const index = sampleIndex();
    loadClipMediaIndex.mockResolvedValue(index);
    const onBusyChange = vi.fn();
    const client = {
      listSkills: vi.fn(async () => ({
        source: 'manifest',
        skills: [{
          id: 'analyze_and_summarize',
          title: 'Analyze clip',
          description: 'Summarize the clip.',
          category: 'Analysis',
          tags: ['summary'],
        }],
      })),
      runSkill: vi.fn(async () => {
        throw new Error('skill exploded');
      }),
      previewDirectorEdit: vi.fn(async () => {
        throw new Error('preview exploded');
      }),
    };
    const commitDirector = vi.fn(async () => {
      throw new Error('apply exploded');
    });
    render(
      <DirectorSkillsPanel
        bytes={new Uint8Array([1, 2, 3])}
        client={client}
        commitDirector={commitDirector}
        onBusyChange={onBusyChange}
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Run Skill' })).toBeInTheDocument());

    fireEvent.click(screen.getByRole('button', { name: 'Run Skill' }));
    await waitFor(() => expect(screen.getByText(/skill exploded|could not run/i)).toBeInTheDocument());
    expect(onBusyChange).toHaveBeenCalledWith(true);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);

    onBusyChange.mockClear();
    fireEvent.change(screen.getByPlaceholderText(/punchy 15s/), { target: { value: 'Tighten this clip' } });
    fireEvent.click(screen.getByRole('button', { name: 'Preview Storyboard' }));
    await waitFor(() => expect(screen.getByText(/preview exploded|Could not preview/)).toBeInTheDocument());
    expect(onBusyChange).toHaveBeenCalledWith(true);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);

    client.previewDirectorEdit.mockResolvedValue(previewPayload(index));
    fireEvent.click(screen.getByRole('button', { name: 'Preview Storyboard' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Apply Plan' })).toBeEnabled());
    onBusyChange.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'Apply Plan' }));
    await waitFor(() => expect(screen.getByText(/apply exploded|could not be applied/)).toBeInTheDocument());
    expect(onBusyChange).toHaveBeenCalledWith(true);
    expect(onBusyChange).toHaveBeenLastCalledWith(false);
  });
});

describe('skill input readiness', () => {
  it('derives music from a project track and blocks skills that would fail', () => {
    expect(skillRunReadiness('align_music_to_video', {})).toMatchObject({
      canRun: false,
      reason: 'Requires a music track in project',
    });
    expect(skillRunReadiness('compose_render_graph', { project: {} })).toMatchObject({
      canRun: false,
      reason: 'Use chat to supply a custom render graph',
    });
    const music = sampleMusic();
    expect(findProjectMusic({
      project: { audioTracks: [{ id: 'track-music', kind: 'music', ...music }] },
    })).toMatchObject({ assetId: 'asset_music', durationSeconds: 12 });
    expect(skillRunReadiness('align_music_to_video', {
      project: { music },
    })).toMatchObject({ canRun: true, extra: { music } });
    expect(skillRunReadiness('compose_render_graph', {
      project: { graph: { schemaVersion: 1 } },
    })).toMatchObject({ canRun: true, extra: { graph: { schemaVersion: 1 } } });
    expect(skillRunReadiness('analyze_and_summarize', {})).toMatchObject({ canRun: true });
  });
});

describe('editor wiring stays modular', () => {
  it('lifts Skills panel busy state into App so chat and clip switches wait', () => {
    const src = readSrc('App.jsx');
    expect(src).toMatch(/onBusyChange=\{handleSkillsBusyChange\}/);
    expect(src).toMatch(/skillsBusyRef/);
    expect(src).toMatch(/if \(!text \|\| isCallingAPI \|\| skillsBusyRef\.current\) return;/);
    expect(src).toMatch(/if \(!item \|\| isCallingAPI \|\| skillsBusyRef\.current\) return false;/);
    expect(src).toMatch(/media=\{media\}/);
    expect(src).not.toMatch(/featureFlag|rollout|cohort/i);
  });

  it('does not import child_process', () => {
    for (const name of ['DirectorSkillsPanel.jsx', 'skillsDirectorClient.js', '../test/director-skills-ui.test.jsx']) {
      const src = name.startsWith('../')
        ? readFileSync(path.join(ROOT, 'director-skills-ui.test.jsx'), 'utf8')
        : readSrc(name);
      expect(src).not.toMatch(/from ['"]child_process['"]/);
      expect(src).not.toMatch(/require\(['"]child_process['"]\)/);
      expect(src).not.toMatch(/\b(execSync|spawnSync)\s*\(/);
    }
  });
});
