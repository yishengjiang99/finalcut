// Phase E — transcript-first editing.
// Planner gates are pure. Tool gates use the duration-faithful mock engine
// from the FinalCapBench Vitest file and never spawn ffmpeg.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { buildMediaIndex } from '../../src/server/mediaIndex.js';
import { compileTranscriptEditPlan } from '../../src/server/transcriptEdit.js';
import { toolFunctions, setTranscriptIndexLoaderForTests } from '../../src/toolFunctions.js';
import * as engine from '../../src/wasm/ffmpegEngine.js';
import {
  decodeBenchClip,
  encodeBenchClip,
  keepDuration,
  remainingKeepIntervals,
} from './helpers.js';

const SECRET = 'welcome back to the channel';

function sampleIndex(overrides = {}) {
  return buildMediaIndex({
    assetId: 'asset_tx_bench',
    fingerprint: 'e'.repeat(64),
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
      { start: 1, end: 3, text: SECRET, confidence: null, provenance: 'supplied-transcript' },
      { start: 5, end: 8, text: 'this is the local first workflow', confidence: null, provenance: 'supplied-transcript' },
      { start: 8, end: 8.04, text: 'um', confidence: null, provenance: 'supplied-transcript' },
      { start: 9, end: 11, text: 'thanks for watching', confidence: null, provenance: 'supplied-transcript' },
    ],
    ...overrides,
  });
}

describe('Phase E — transcript-first editing', () => {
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
  });

  afterEach(() => {
    setTranscriptIndexLoaderForTests(null);
  });

  it('computes exact remaining keep intervals after transcript segment deletion', () => {
    const compiled = compileTranscriptEditPlan(index, {
      evidenceIds: [index.transcript[0].id, index.transcript[3].id],
    });
    expect(compiled.ok).toBe(true);
    expect(compiled.deletedIntervals).toEqual([
      { start: 9, end: 11, evidenceIds: [index.transcript[3].id] },
      { start: 1, end: 3, evidenceIds: [index.transcript[0].id] },
    ]);
    const remaining = remainingKeepIntervals(compiled.deletedIntervals, compiled.durationSeconds);
    expect(remaining).toEqual([
      { start: 0, end: 1 },
      { start: 3, end: 9 },
      { start: 11, end: 12 },
    ]);
    expect(keepDuration(remaining)).toBe(8);
    expect(compiled.expectedDurationSec).toBe(8);
    expect(compiled.plan.steps.map((step) => step.arguments)).toEqual([
      { start: 9, end: 11 },
      { start: 1, end: 3 },
    ]);
    expect(compiled.summary).toContain(index.transcript[0].id);
    expect(compiled.summary).not.toContain(SECRET);
  });

  it('rejects invalid target.project:true cleanly and leaves every clip unchanged', async () => {
    const open = encodeBenchClip(12);
    const other = encodeBenchClip(12, 8);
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
    expect(result).toMatch(/target\.project is invalid/);
    expect(result).toMatch(/Nothing was changed/);
    expect(engine.processMedia).not.toHaveBeenCalled();
    expect(setVideoFileData).not.toHaveBeenCalled();
    expect(project.replaceClip).not.toHaveBeenCalled();
    expect(decodeBenchClip(open)).toBe(12);
    expect(decodeBenchClip(other)).toBe(12);
  });

  it('edits a non-open target.clipId without corrupting the open clip', async () => {
    const open = encodeBenchClip(24, 2);
    const other = encodeBenchClip(12, 1);
    const written = [];
    const project = {
      listClips: () => [{ id: '10', label: 'clip 1' }, { id: '20', label: 'clip 2' }],
      loadClips: async (ids) => ids.map((id) => ({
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
    expect(decodeBenchClip(open)).toBe(24);
    expect(written).toHaveLength(1);
    expect(written[0].id).toBe('10');
    expect(decodeBenchClip(written[0].bytes)).toBe(10);
    expect(engine.processMedia.mock.calls[0][2]).toBe(other);
  });

  it('preserves audio/video sync boundaries on multi-segment deletions', async () => {
    const compiled = compileTranscriptEditPlan(index, {
      evidenceIds: [index.transcript[0].id, index.transcript[3].id],
    });
    const remaining = remainingKeepIntervals(compiled.deletedIntervals, 12);
    expect(remaining.map((item) => [item.start, item.end])).toEqual([[0, 1], [3, 9], [11, 12]]);

    const result = await toolFunctions.delete_transcript_segments(
      { evidenceIds: [index.transcript[0].id, index.transcript[3].id] },
      encodeBenchClip(12),
      setVideoFileData,
      addMessage,
    );
    expect(result).toMatch(/^Delete 2 transcript segments/);
    expect(result).toContain('Result 8s');
    expect(result).not.toContain(SECRET);

    const trimCalls = engine.processMedia.mock.calls.filter((call) => call[0] === 'trim_video');
    expect(trimCalls.map((call) => call[1])).toEqual([
      { start: 0, end: 9, precise: true },
      { start: 11, end: 12, precise: true },
      { start: 0, end: 1, precise: true },
      { start: 3, end: 10, precise: true },
    ]);
    // Each remove_range trims the same window for picture and sound, so the
    // remaining keep pieces stay aligned: later cut first, then the earlier cut.
    expect(trimCalls.every((call) => call[1].precise === true)).toBe(true);
    expect(decodeBenchClip(setVideoFileData.mock.calls.at(-1)[0])).toBe(8);
    expect(compiled.plan.steps.every((step) => step.tool === 'remove_range')).toBe(true);
    expect(compiled.plan.steps[0].arguments.start).toBeGreaterThan(compiled.plan.steps[1].arguments.start);
  });
});
