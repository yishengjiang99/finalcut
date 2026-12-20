// Phase E transcript-first editing: evidence-ID validation, descending
// remove_range compilation, interval merging, whole-clip/empty guards, and
// tool execution against a duration-faithful fake engine. No child_process
// and no ffmpeg.
import { describe, it, expect, vi, beforeEach, beforeAll, afterEach } from 'vitest';
import { setUploadConsentHandler } from '../engineMode.js';

vi.mock('../wasm/ffmpegEngine.js', async (importOriginal) => {
  const real = await importOriginal();
  const encode = (seconds) => new Uint8Array([Math.round(seconds * 10), 7, 7, 7]);
  const decode = (bytes) => bytes[0] / 10;
  return {
    ...real,
    processMedia: vi.fn(async (operation, args) => {
      if (operation !== 'trim_video') throw new Error(`unexpected operation ${operation}`);
      const s = Number(args.start ?? 0);
      const e = Number(args.end);
      return { data: encode(e - s), contentType: 'video/mp4' };
    }),
    concatClips: vi.fn(async (clips) => encode(clips.reduce((sum, c) => sum + decode(c.bytes), 0))),
    probeMedia: vi.fn(async (bytes) => ({
      format: { duration: decode(bytes), size: bytes.length },
      streams: [
        { codec_type: 'video', width: 1280, height: 720, codec_name: 'h264', r_frame_rate: '30/1' },
        { codec_type: 'audio', codec_name: 'aac' },
      ],
    })),
  };
});

beforeAll(() => setUploadConsentHandler(() => true));

import { buildMediaIndex } from '../server/mediaIndex.js';
import {
  compileTranscriptEditPlan,
  resolveTranscriptDeletions,
  mergeDeletionIntervals,
  formatTranscriptEditResult,
  listTranscriptSegments,
} from '../server/transcriptEdit.js';
import {
  DELETE_TRANSCRIPT_SEGMENTS_TOOL,
  TRANSCRIPT_EDIT_GUIDANCE,
  transcriptForJob,
} from '../server/transcriptEditTools.js';
import { webToolsFor, WEB_PROFILE } from '../server/v2.js';
import { mediaTypesForTool, offeredToolsFor } from '../server/toolsSchema.js';
import { toolFunctions, setTranscriptIndexLoaderForTests } from '../toolFunctions.js';
import * as engine from '../wasm/ffmpegEngine.js';
import { runEditPlan } from '../editPlan.js';

const clipOf = (seconds) => new Uint8Array([Math.round(seconds * 10), 7, 7, 7]);

function sampleIndex(overrides = {}) {
  return buildMediaIndex({
    assetId: 'asset_tx',
    fingerprint: 'a'.repeat(64),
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
    shots: [{ start: 0, end: 12, confidence: 1, provenance: 'ffmpeg-scdet' }],
    silences: [],
    blackSegments: [],
    loudness: { integratedLufs: -16, truePeakDbtp: -1, loudnessRangeLu: 4 },
    transcript: [
      { start: 1, end: 3, text: 'welcome back to the channel', confidence: null, provenance: 'supplied-transcript' },
      { start: 5, end: 8, text: 'this is the local first workflow', confidence: null, provenance: 'supplied-transcript' },
      { start: 8, end: 8.04, text: 'um', confidence: null, provenance: 'supplied-transcript' },
      { start: 9, end: 11, text: 'thanks for watching', confidence: null, provenance: 'supplied-transcript' },
    ],
    ...overrides,
  });
}

describe('transcript edit planner', () => {
  it('rejects missing, fabricated, and non-transcript evidence IDs', () => {
    const index = sampleIndex();
    expect(compileTranscriptEditPlan(index, { evidenceIds: ['ev_deadbeefdeadbeef'] })).toMatchObject({
      ok: false, code: 'unknown_evidence',
    });
    expect(compileTranscriptEditPlan(index, { evidenceIds: ['not-an-id'] })).toMatchObject({
      ok: false, code: 'invalid_evidence_id',
    });
    expect(compileTranscriptEditPlan(index, { evidenceIds: [index.shots[0].id] })).toMatchObject({
      ok: false, code: 'not_transcript',
    });
    expect(compileTranscriptEditPlan(index, { evidenceIds: [index.transcript[0].id, 'ev_ffffffffffffffff'] })).toMatchObject({
      ok: false, code: 'unknown_evidence',
    });
  });

  it('compiles remove_range steps in descending timeline order', () => {
    const index = sampleIndex();
    const compiled = compileTranscriptEditPlan(index, {
      evidenceIds: [index.transcript[0].id, index.transcript[3].id],
    });
    expect(compiled.ok).toBe(true);
    expect(compiled.plan.steps.map(step => step.arguments)).toEqual([
      { start: 9, end: 11 },
      { start: 1, end: 3 },
    ]);
    expect(compiled.deletedIntervals.map(item => item.start)).toEqual([9, 1]);
    expect(compiled.citedEvidenceIds).toEqual([index.transcript[0].id, index.transcript[3].id]);
    expect(compiled.expectedDurationSec).toBe(8);
    expect(compiled.summary).toContain(index.transcript[0].id);
    expect(compiled.summary).not.toMatch(/welcome back|thanks for watching/);
  });

  it('merges overlapping and adjacent deletions so timestamps stay stable', () => {
    const index = sampleIndex();
    const compiled = compileTranscriptEditPlan(index, {
      evidenceIds: [index.transcript[1].id, index.transcript[2].id],
    });
    expect(compiled.ok).toBe(true);
    expect(compiled.deletedIntervals).toHaveLength(1);
    expect(compiled.deletedIntervals[0]).toMatchObject({ start: 5, end: 8.04 });
    expect(compiled.plan.steps).toHaveLength(1);
    expect(compiled.expectedDurationSec).toBe(8.96);

    const merged = mergeDeletionIntervals([
      { start: 1, end: 3, evidenceIds: ['a'] },
      { start: 2.5, end: 4, evidenceIds: ['b'] },
      { start: 4.04, end: 5, evidenceIds: ['c'] },
    ], { guardMarginSec: 0.05 });
    expect(merged).toEqual([{ start: 1, end: 5, evidenceIds: ['a', 'b', 'c'] }]);
  });

  it('applies padding and then merges intervals that become adjacent', () => {
    const index = sampleIndex();
    const compiled = compileTranscriptEditPlan(index, {
      evidenceIds: [index.transcript[0].id, index.transcript[1].id],
      paddingSec: 1.1,
      guardMarginSec: 0.05,
    });
    expect(compiled.ok).toBe(true);
    expect(compiled.deletedIntervals).toHaveLength(1);
    expect(compiled.deletedIntervals[0].start).toBe(0);
    expect(compiled.deletedIntervals[0].end).toBe(9.1);
  });

  it('resolves a phrase and a word-level sub-range inside a cited segment', () => {
    const index = sampleIndex();
    const phrase = compileTranscriptEditPlan(index, { phrase: 'local first' });
    expect(phrase.ok).toBe(true);
    expect(phrase.citedEvidenceIds).toEqual([index.transcript[1].id]);
    expect(phrase.deletedIntervals[0].start).toBeGreaterThan(5);
    expect(phrase.deletedIntervals[0].end).toBeLessThan(8);

    const sub = compileTranscriptEditPlan(index, {
      selections: [{ evidenceId: index.transcript[1].id, start: 5.5, end: 6.5 }],
    });
    expect(sub.ok).toBe(true);
    expect(sub.deletedIntervals[0]).toMatchObject({ start: 5.5, end: 6.5 });
    expect(sub.expectedDurationSec).toBe(11);

    const withWords = sampleIndex();
    withWords.transcript[1].words = [
      { w: 'this', start: 5, end: 5.4 },
      { w: 'is', start: 5.4, end: 5.7 },
      { w: 'the', start: 5.7, end: 6 },
    ];
    const words = resolveTranscriptDeletions(withWords, {
      selections: [{ evidenceId: withWords.transcript[1].id, wordFrom: 1, wordTo: 2 }],
    });
    expect(words.ok).toBe(true);
    expect(words.deletedIntervals[0]).toMatchObject({ start: 5.4, end: 6 });
  });

  it('rejects empty and whole-clip deletions and out-of-bounds intervals', () => {
    const index = sampleIndex();
    expect(compileTranscriptEditPlan(index, {})).toMatchObject({ ok: false, code: 'empty_deletion' });
    expect(compileTranscriptEditPlan(index, { evidenceIds: [] })).toMatchObject({ ok: false, code: 'empty_deletion' });
    expect(compileTranscriptEditPlan(index, { phrase: 'not spoken here' })).toMatchObject({
      ok: false, code: 'phrase_not_found',
    });

    const whole = sampleIndex({
      transcript: [{ start: 0, end: 12, text: 'everything', confidence: null, provenance: 'supplied-transcript' }],
    });
    expect(compileTranscriptEditPlan(whole, { evidenceIds: [whole.transcript[0].id] })).toMatchObject({
      ok: false, code: 'whole_clip',
    });

    expect(compileTranscriptEditPlan(index, {
      selections: [{ evidenceId: index.transcript[0].id, start: 0.2, end: 2 }],
    })).toMatchObject({ ok: false, code: 'invalid_interval' });
  });

  it('keeps spoken text on the transcript listing, not in the model-facing summary', () => {
    const index = sampleIndex();
    const listed = listTranscriptSegments(index);
    expect(listed[0].text).toBe('welcome back to the channel');
    const compiled = compileTranscriptEditPlan(index, { evidenceIds: [index.transcript[0].id] });
    const spoken = formatTranscriptEditResult(compiled, { actualDurationSec: 10 });
    expect(spoken).toContain(index.transcript[0].id);
    expect(spoken).not.toContain('welcome back');
    expect(DELETE_TRANSCRIPT_SEGMENTS_TOOL.function.description).toMatch(/never the full transcript/);
    expect(TRANSCRIPT_EDIT_GUIDANCE).toMatch(/Never invent an evidence ID/);
    expect(WEB_PROFILE.guidance.join('\n')).toMatch(/delete_transcript_segments/);
  });
});

describe('transcript edit offering and job listing', () => {
  it('offers the tool on web video chats and keeps it off photos and iOS', () => {
    expect(webToolsFor({ mediaType: 'video' }).map(t => t.function.name)).toContain('delete_transcript_segments');
    expect(webToolsFor({ mediaType: 'audio' }).map(t => t.function.name)).toContain('delete_transcript_segments');
    expect(webToolsFor({ mediaType: 'image' }).map(t => t.function.name)).not.toContain('delete_transcript_segments');
    expect(mediaTypesForTool('delete_transcript_segments')).toEqual(['video', 'audio']);
    expect(offeredToolsFor({ userAgent: 'FinalCap-iOS/74', mediaType: 'video' }).map(t => t.function.name))
      .not.toContain('delete_transcript_segments');
  });

  it('lists transcript segments for an analyze-media job and 404s a missing index', () => {
    const index = sampleIndex();
    expect(transcriptForJob(null).status).toBe(404);
    const listed = transcriptForJob({ operation: 'analyze_media', mediaIndex: index });
    expect(listed.status).toBe(200);
    expect(listed.body.segmentCount).toBe(4);
    expect(listed.body.segments[0].evidenceId).toBe(index.transcript[0].id);
    expect(listed.body.segments[0].text).toBe('welcome back to the channel');
  });
});

describe('delete_transcript_segments tool execution', () => {
  let addMessage;
  let setVideoFileData;
  let index;

  beforeEach(() => {
    vi.clearAllMocks();
    addMessage = vi.fn();
    setVideoFileData = vi.fn();
    global.URL.createObjectURL = vi.fn(() => 'mock-url');
    index = sampleIndex();
    setTranscriptIndexLoaderForTests(() => index);
    engine.concatClips.mockImplementation(async (clips) => {
      const encode = (seconds) => new Uint8Array([Math.round(seconds * 10), 7, 7, 7]);
      const decode = (bytes) => bytes[0] / 10;
      return encode(clips.reduce((sum, c) => sum + decode(c.bytes), 0));
    });
  });

  afterEach(() => {
    setTranscriptIndexLoaderForTests(null);
  });

  it('cuts two non-adjacent segments via descending remove_range and verifies duration', async () => {
    const result = await toolFunctions.delete_transcript_segments(
      { evidenceIds: [index.transcript[0].id, index.transcript[3].id] },
      clipOf(12),
      setVideoFileData,
      addMessage,
    );
    expect(result).toMatch(/^Delete 2 transcript segments/);
    expect(result).toContain('Result 8s');
    expect(result).not.toContain('welcome back');
    expect(engine.processMedia.mock.calls.map(call => call[1])).toEqual([
      { start: 0, end: 9, precise: true },
      { start: 11, end: 12, precise: true },
      { start: 0, end: 1, precise: true },
      { start: 3, end: 10, precise: true },
    ]);
    expect(setVideoFileData.mock.calls.at(-1)[0][0] / 10).toBe(8);
  });

  it('runs as a compiled plan whose later cut does not shift the earlier timestamp', async () => {
    const compiled = compileTranscriptEditPlan(index, {
      evidenceIds: [index.transcript[0].id, index.transcript[3].id],
    });
    let working = clipOf(12);
    const plan = await runEditPlan(compiled.plan, {
      allowTool: (name) => name === 'remove_range',
      runStep: async (tool, args) => {
        const text = await toolFunctions[tool](args, working, (data) => { working = data; }, addMessage);
        return { ok: !/^Failed/.test(text), output: { message: text } };
      },
    });
    expect(plan.ok).toBe(true);
    expect(working[0] / 10).toBe(8);
  });

  it('fails honestly when the joined duration does not match the plan', async () => {
    engine.concatClips.mockResolvedValueOnce(clipOf(3));
    const result = await toolFunctions.delete_transcript_segments(
      { evidenceIds: [index.transcript[1].id] },
      clipOf(12),
      setVideoFileData,
      addMessage,
    );
    expect(result).toMatch(/^Failed/);
    expect(result).toMatch(/Nothing was changed/);
  });

  it('refuses a fabricated evidence ID without touching the clip', async () => {
    const result = await toolFunctions.delete_transcript_segments(
      { evidenceIds: ['ev_0000000000000000'] },
      clipOf(12),
      setVideoFileData,
      addMessage,
    );
    expect(result).toMatch(/^Failed to delete transcript segments/);
    expect(result).toContain('not in this media index');
    expect(engine.processMedia).not.toHaveBeenCalled();
    expect(setVideoFileData).not.toHaveBeenCalled();
  });

  it('edits a non-open target.clipId and leaves the open clip unchanged', async () => {
    const open = clipOf(24);
    const other = clipOf(12);
    const written = [];
    const project = {
      listClips: () => [{ id: '10', label: 'clip 1' }, { id: '20', label: 'clip 2' }],
      loadClips: async (ids) => ids.map(id => ({
        bytes: id === '10' ? other : open,
        mimeType: 'video/mp4',
      })),
      replaceClip: (id, bytes) => { written.push({ id, bytes }); },
    };
    setTranscriptIndexLoaderForTests((bytes) => {
      expect(bytes).toBe(other);
      return index;
    });
    const result = await toolFunctions.delete_transcript_segments(
      { target: { clipId: '10' }, evidenceIds: [index.transcript[0].id] },
      open,
      setVideoFileData,
      addMessage,
      project,
    );
    expect(result).toMatch(/^Delete 1 transcript segment/);
    expect(result).toContain('Result 10s');
    expect(setVideoFileData).not.toHaveBeenCalled();
    expect(open[0] / 10).toBe(24);
    expect(written).toHaveLength(1);
    expect(written[0].id).toBe('10');
    expect(written[0].bytes[0] / 10).toBe(10);
    expect(engine.processMedia.mock.calls[0][2]).toBe(other);
  });

  it('rejects target.project:true without mutating any clip', async () => {
    const open = clipOf(12);
    const other = clipOf(12);
    const project = {
      listClips: () => [{ id: '10', label: 'clip 1' }, { id: '20', label: 'clip 2' }],
      loadClips: async () => [{ bytes: other, mimeType: 'video/mp4' }, { bytes: open, mimeType: 'video/mp4' }],
      replaceClip: vi.fn(),
    };
    const result = await toolFunctions.delete_transcript_segments(
      { target: { project: true }, evidenceIds: [index.transcript[0].id] },
      open,
      setVideoFileData,
      addMessage,
      project,
    );
    expect(result).toMatch(/^Failed to delete transcript segments/);
    expect(result).toMatch(/invalid/);
    expect(result).toMatch(/Nothing was changed/);
    expect(engine.processMedia).not.toHaveBeenCalled();
    expect(setVideoFileData).not.toHaveBeenCalled();
    expect(project.replaceClip).not.toHaveBeenCalled();
    expect(project.loadClips).toBeTruthy();
  });
});
