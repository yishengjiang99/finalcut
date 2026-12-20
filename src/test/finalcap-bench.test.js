// FinalCapBench — Phase I release-quality gates (issue #186).
// Every editing tool must prove output-changed, or fail honestly. Never a bare "Done".
// Pure / mocked: this file never shells out to ffmpeg via child_process.
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setUploadConsentHandler } from '../engineMode.js';
import {
  OUTPUT_CHANGED_RULE,
  BENCH_SECRET_PHRASE,
  benchMediaIndexInput,
  fakeAnalysisRun,
  encodeClip,
  decodeClipDuration,
  snapshotOutput,
  outputChanged,
  gateToolResult,
  isBareDoneClaim,
  summaryLeaksTranscript,
  editBranchFetch,
} from './helpers/finalcapBench.js';

const engineState = vi.hoisted(() => ({
  width: 1280,
  height: 720,
  freezeFrameSize: false,
  sabotageConcat: false,
  reset() {
    this.width = 1280;
    this.height = 720;
    this.freezeFrameSize = false;
    this.sabotageConcat = false;
  },
}));

vi.mock('../db.js', () => ({
  enqueueChatInteraction: vi.fn(async () => {}),
  findUserByApiToken: vi.fn(async (token) => {
    if (token === 'tok-a') return { id: 1, email: 'a@test', has_subscription: true };
    if (token === 'tok-b') return { id: 2, email: 'b@test', has_subscription: true };
    return null;
  }),
  consumeDailyInference: vi.fn(async () => ({ allowed: true })),
  recordDailyInference: vi.fn(async () => {}),
}));

vi.mock('../wasm/ffmpegEngine.js', async (importOriginal) => {
  const real = await importOriginal();
  const helpers = await import('./helpers/finalcapBench.js');
  return {
    ...real,
    processMedia: vi.fn(async (operation, args, bytes) => helpers.benchProcessMedia(operation, args, bytes, engineState)),
    probeMedia: vi.fn(async (bytes) => helpers.probeBenchMedia(bytes, engineState)),
    concatClips: vi.fn(async (clips) => helpers.benchConcatClips(clips, engineState)),
    captureAnalysisLog: vi.fn(async () => '[silencedetect @ 0x1] silence_start: 3\n[silencedetect @ 0x1] silence_end: 6 | silence_duration: 3'),
  };
});

import {
  MEDIA_INDEX_VERSION,
  buildMediaIndex,
  validateMediaIndex,
  searchMediaIndex,
  summarizeMediaIndex,
} from '../server/mediaIndex.js';
import { analyzeMediaFile } from '../server/mediaAnalysis.js';
import {
  createMediaIndexStore,
  setMediaIndexStoreForTests,
} from '../server/mediaIndexStore.js';
import { jobsRouter, _simulateRestartForTests } from '../server/jobs.js';
import { videoProcessLimiter, apiLimiter } from '../server/middleware.js';
import {
  DIRECTOR_SCHEMA_VERSION,
  criticizeEditProposal,
} from '../server/directorMode.js';
import { dryRunDirectorEdit, criticForCommit, clearApprovedProposals } from '../directorModeClient.js';
import { runEditPlan } from '../editPlan.js';
import {
  buildAdaptiveScoreBrief,
  buildVideoToMusicRequest,
  buildMusicToVideoCues,
  validateVideoToMusicScoreRequest,
  validateMusicToVideoAlignRequest,
  briefLeaksIndex,
} from '../server/adaptiveScoring.js';
import { mockScoreVideoToMusic, mockAlignMusicToVideo, mockBeatGrid } from '../server/adaptiveScoringMock.js';
import {
  createEditBranchStore,
  setEditBranchStoreForTests,
  matchBranchFingerprint,
} from '../server/editBranches.js';
import { fingerprintBytes } from '../mediaAnalysisClient.js';
import { toolFunctions, resetEffectLedgerForTests } from '../toolFunctions.js';
import * as engine from '../wasm/ffmpegEngine.js';
import { resolveApplyEffect } from '../effects/effectModel.js';
// Phase D/E/G/H release suites live under evals/finalcapbench/ and register
// here so `npm run test:bench` covers all 9 phases (A–I).
import '../../evals/finalcapbench/register.js';

beforeAll(() => setUploadConsentHandler(() => true));

function sampleIndex(overrides = {}) {
  return buildMediaIndex(benchMediaIndexInput(overrides));
}

function directorArgs(index) {
  const silence = index.silences[0];
  return {
    brief: { schemaVersion: DIRECTOR_SCHEMA_VERSION, intent: 'Cut the silent gap' },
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
  };
}

describe('FinalCapBench invariant', () => {
  it('states the output-changed rule and rejects a bare Done claim', () => {
    expect(OUTPUT_CHANGED_RULE).toMatch(/output-changed/);
    expect(isBareDoneClaim('Done')).toBe(true);
    expect(isBareDoneClaim('Done.')).toBe(true);
    const before = snapshotOutput({ bytes: encodeClip({ durationSeconds: 12 }), durationSeconds: 12, width: 1280, height: 720 });
    const after = snapshotOutput({ bytes: encodeClip({ durationSeconds: 12 }), durationSeconds: 12, width: 1280, height: 720 });
    expect(outputChanged(before, after)).toBe(false);
    expect(gateToolResult({ message: 'Done', before, after, expectChanged: true }).ok).toBe(false);
    expect(gateToolResult({
      message: 'Video trimmed successfully.',
      before,
      after,
      expectChanged: true,
    }).ok).toBe(false);
  });
});

describe('Phase A — MediaIndex release gates', () => {
  it('writes and validates a MediaIndex v2 schema', () => {
    const index = sampleIndex();
    expect(MEDIA_INDEX_VERSION).toBe(2);
    expect(index.schemaVersion).toBe(2);
    expect(index.analyzer).toEqual({ name: 'finalcap-media-analysis', version: '2.0.0' });
    expect(validateMediaIndex(index)).toEqual([]);
    expect(index.shots[0].id).toMatch(/^ev_[0-9a-f]{16}$/);
    expect(index.features.faces.status).toBe('skipped');
  });

  it('keeps a persisted index searchable after a fresh store restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finalcap-bench-index-'));
    const index = sampleIndex();
    const first = createMediaIndexStore({ dir });
    await first.save({
      jobId: 'jabc_bench01-1111-1111-1111-111111111111',
      userId: 1,
      mediaIndex: index,
    });
    const restarted = createMediaIndexStore({ dir });
    const loaded = await restarted.getByJobId('jabc_bench01-1111-1111-1111-111111111111');
    expect(loaded.mediaIndex.schemaVersion).toBe(2);
    expect(loaded.mediaIndex.shots[0].id).toBe(index.shots[0].id);
    const found = searchMediaIndex(loaded.mediaIndex, { query: 'summit' });
    expect(found.results[0].evidenceId).toBe(index.transcript[0].id);
    expect(await restarted.getByFingerprint({
      userId: 2,
      fingerprint: index.fingerprint,
      transcriptKey: 'none',
    })).toBeNull();
  });

  it('records supplied_captions vs asr provenance and keeps transcript text out of the summary', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finalcap-bench-asr-'));
    const file = path.join(dir, 'clip.bin');
    fs.writeFileSync(file, Buffer.alloc(4096, 7));
    const probe = async () => ({ duration: 10, hasAudio: true });

    const supplied = await analyzeMediaFile({
      inputPath: file,
      run: fakeAnalysisRun(),
      probe,
      transcriptSegments: [{ start: 1, end: 2, text: BENCH_SECRET_PHRASE }],
      transcribe: null,
    });
    expect(supplied.schemaVersion).toBe(2);
    expect(supplied.features.transcript).toMatchObject({ status: 'complete', provenance: 'supplied_captions' });
    expect(supplied.transcript[0].provenance).toBe('supplied_captions');
    expect(summaryLeaksTranscript(summarizeMediaIndex(supplied), [BENCH_SECRET_PHRASE])).toBe(false);

    const asr = await analyzeMediaFile({
      inputPath: file,
      run: fakeAnalysisRun(),
      probe,
      transcribe: async () => [{ start: 1.5, end: 3, text: 'spoken by the actor' }],
    });
    expect(asr.features.transcript).toMatchObject({ status: 'complete', provenance: 'asr' });
    expect(asr.transcript[0]).toMatchObject({ text: 'spoken by the actor', provenance: 'asr' });
    expect(summaryLeaksTranscript(summarizeMediaIndex(asr), ['spoken by the actor'])).toBe(false);
    expect(JSON.stringify(summarizeMediaIndex(asr))).not.toContain('spoken by the actor');
  });

  it('summarizeMediaIndex carries counts and statuses, never raw transcript text', () => {
    const index = sampleIndex();
    const summary = summarizeMediaIndex(index);
    expect(summary.counts.transcriptSegments).toBe(1);
    expect(summary.features.transcript).toBe('complete');
    expect(summary.transcript).toBeUndefined();
    expect(summaryLeaksTranscript(summary, [BENCH_SECRET_PHRASE])).toBe(false);
    expect(JSON.stringify(summary)).not.toContain(BENCH_SECRET_PHRASE);
  });
});

describe('Phase A — jobs search isolation after restart', () => {
  let server;
  let base;
  let dir;
  const realFetch = globalThis.fetch;
  const jobId = 'jabc_bench02-2222-2222-2222-222222222222';

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finalcap-bench-jobs-'));
    const store = createMediaIndexStore({ dir });
    setMediaIndexStoreForTests(store);
    await store.save({ jobId, userId: 1, mediaIndex: sampleIndex() });
    const app = express();
    app.use(express.json());
    app.use(jobsRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    setMediaIndexStoreForTests(null);
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(async () => {
    for (const limiter of [videoProcessLimiter, apiLimiter]) {
      for (const key of ['127.0.0.1', '::ffff:127.0.0.1']) await limiter.resetKey(key);
    }
  });

  it('serves the owner after memory is cleared and 404s the other user', async () => {
    _simulateRestartForTests();
    const owner = await realFetch(`${base}/api/jobs/${jobId}/search`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-a', 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'summit' }),
    });
    expect(owner.status).toBe(200);
    const body = await owner.json();
    expect(body.results[0].evidenceId).toMatch(/^ev_/);

    const other = await realFetch(`${base}/api/jobs/${jobId}/search`, {
      method: 'POST',
      headers: { Authorization: 'Bearer tok-b', 'Content-Type': 'application/json' },
      body: JSON.stringify({ query: 'summit' }),
    });
    expect(other.status).toBe(404);
    expect(await other.json()).toMatchObject({ code: 'media_index_not_found' });
  });
});

describe('Phase B — Director Mode release gates', () => {
  beforeEach(() => {
    clearApprovedProposals();
    engineState.reset();
    vi.clearAllMocks();
    global.URL.createObjectURL = vi.fn(() => 'mock-url');
  });

  it('walks CreativeBrief → Storyboard → EditProposal and the critic accepts grounded evidence', async () => {
    const index = sampleIndex();
    const dry = await dryRunDirectorEdit({ args: directorArgs(index), index });
    expect(dry.ok).toBe(true);
    expect(dry.proposal.brief.intent).toMatch(/silent/);
    expect(dry.proposal.storyboard.beats[0].evidenceIds[0]).toBe(index.silences[0].id);
    expect(dry.plan.steps[0].tool).toBe('remove_range');
  });

  it('rejects missing evidence, fabricated IDs, and out-of-range intervals', async () => {
    const index = sampleIndex();

    const missing = directorArgs(index);
    missing.storyboard.beats[0].evidenceIds = [];
    const missingResult = await criticizeEditProposal({ schemaVersion: 1, ...missing }, index);
    expect(missingResult.ok).toBe(false);
    expect(missingResult.violations.some((v) => v.code === 'missing_evidence_id')).toBe(true);

    const fabricated = directorArgs(index);
    fabricated.storyboard.beats[0].evidenceIds = ['ev_ffffffffffffffff'];
    const fabricatedResult = await criticizeEditProposal({ schemaVersion: 1, ...fabricated }, index);
    expect(fabricatedResult.ok).toBe(false);
    expect(fabricatedResult.violations.some((v) => v.code === 'fabricated_evidence_id')).toBe(true);

    const ranged = directorArgs(index);
    ranged.storyboard.beats[0].end = 40;
    const rangedResult = await criticizeEditProposal({ schemaVersion: 1, ...ranged }, index);
    expect(rangedResult.ok).toBe(false);
    expect(rangedResult.violations.some((v) => v.code === 'interval_out_of_range')).toBe(true);
  });

  it('dry-run preview leaves the clip untouched', async () => {
    const index = sampleIndex();
    const clip = encodeClip({ durationSeconds: 12 });
    const before = snapshotOutput({
      bytes: clip,
      durationSeconds: 12,
      width: 1280,
      height: 720,
    });
    const dry = await dryRunDirectorEdit({ args: directorArgs(index), index });
    expect(dry.ok).toBe(true);
    expect(dry.preview.dryRun).toBe(true);
    expect(dry.preview.mutated).toBe(false);
    expect(dry.message).toMatch(/clip was not changed/);
    const after = snapshotOutput({
      bytes: clip,
      durationSeconds: decodeClipDuration(clip),
      width: 1280,
      height: 720,
    });
    expect(outputChanged(before, after)).toBe(false);
    expect(JSON.stringify(dry.preview)).not.toContain(BENCH_SECRET_PHRASE);
  });

  it('explicit commit executes the compiled run_edit_plan and proves duration changed', async () => {
    const index = sampleIndex();
    const dry = await dryRunDirectorEdit({ args: directorArgs(index), index });
    expect(dry.ok).toBe(true);
    const checked = await criticForCommit({ proposalId: dry.proposal.proposalId, index });
    expect(checked.ok).toBe(true);

    let current = encodeClip({ durationSeconds: 12 });
    const before = snapshotOutput({
      bytes: current,
      durationSeconds: 12,
      width: engineState.width,
      height: engineState.height,
    });
    const setVideo = (next) => { current = next; };
    const addMessage = vi.fn();
    const ran = await runEditPlan({ steps: checked.plan.steps }, {
      allowTool: (name) => typeof toolFunctions[name] === 'function',
      runStep: async (tool, args) => {
        const text = await toolFunctions[tool](args, current, setVideo, addMessage);
        if (!text || /^Failed\b/i.test(String(text))) return { ok: false, message: String(text) };
        return { ok: true, output: { message: String(text) } };
      },
    });
    expect(ran.ok).toBe(true);
    const after = snapshotOutput({
      bytes: current,
      durationSeconds: decodeClipDuration(current),
      width: engineState.width,
      height: engineState.height,
    });
    expect(after.durationSeconds).toBe(10);
    expect(checked.expectedDurationSeconds).toBe(10);
    expect(gateToolResult({
      message: ran.steps?.[0]?.output?.message || 'Removed silence and joined the remaining parts.',
      before,
      after,
      expectChanged: true,
    }).ok).toBe(true);
  });
});

describe('Phase C — adaptive scoring release gates', () => {
  const musicFingerprint = 'b'.repeat(64);

  function musicTrack() {
    return {
      assetId: 'asset_track',
      fingerprint: musicFingerprint,
      durationSeconds: 12,
      beats: mockBeatGrid({ fingerprint: musicFingerprint, durationSeconds: 12, tempoBpm: 120 }).beats,
    };
  }

  it('round-trips video-to-music citing real ev_ IDs, deterministically', () => {
    const index = sampleIndex();
    const built = buildVideoToMusicRequest(index, { seed: 'finalcap-bench', style: 'ambient' });
    expect(built.ok).toBe(true);
    expect(validateVideoToMusicScoreRequest(built.request).ok).toBe(true);
    const first = mockScoreVideoToMusic(built.request);
    const second = mockScoreVideoToMusic(built.request);
    expect(first.ok).toBe(true);
    expect(first.score).toEqual(second.score);
    expect(first.score.citedEvidenceIds).toEqual(built.request.brief.citedEvidenceIds);
    for (const id of first.score.citedEvidenceIds) expect(id).toMatch(/^ev_[0-9a-f]{16}$/);
    expect(first.score.hitPoints.map((hit) => hit.evidenceIds[0])).toEqual(
      built.request.brief.shotCues.map((cue) => cue.evidenceIds[0]),
    );
    expect(briefLeaksIndex(first.score)).toBe(false);
    expect(JSON.stringify(first.score)).not.toContain(BENCH_SECRET_PHRASE);
    const brief = buildAdaptiveScoreBrief(index);
    expect(brief.ok).toBe(true);
    expect(briefLeaksIndex(brief.brief)).toBe(false);
  });

  it('round-trips music-to-video and cites shot plus beat evidence IDs', () => {
    const index = sampleIndex();
    const aligned = mockAlignMusicToVideo({
      schemaVersion: 1,
      direction: 'music_to_video',
      videoIndex: index,
      music: musicTrack(),
      seed: 'finalcap-bench',
    });
    expect(aligned.ok).toBe(true);
    const shotCue = aligned.plan.cues.find((cue) => cue.kind === 'shot_change' && cue.sourceTime === 5);
    expect(shotCue).toBeTruthy();
    expect(shotCue.evidenceIds).toEqual(expect.arrayContaining([index.shots[1].id]));
    expect(shotCue.evidenceIds.some((id) => /^ev_[0-9a-f]{16}$/.test(id))).toBe(true);
    const rebuilt = buildMusicToVideoCues({
      schemaVersion: 1,
      direction: 'music_to_video',
      videoIndex: index,
      music: musicTrack(),
    });
    expect(rebuilt.ok).toBe(true);
    expect(rebuilt.plan.cues.find((cue) => cue.sourceTime === 5).snappedTo).toBe('beat');
  });

  it('rejects malformed video-to-music and music-to-video inputs', () => {
    expect(validateVideoToMusicScoreRequest(null).ok).toBe(false);
    expect(validateVideoToMusicScoreRequest({
      schemaVersion: 99,
      direction: 'music_to_video',
      brief: {},
    }).ok).toBe(false);
    expect(mockScoreVideoToMusic({ schemaVersion: 1, direction: 'video_to_music' }).ok).toBe(false);
    expect(validateMusicToVideoAlignRequest({}).ok).toBe(false);
    expect(validateMusicToVideoAlignRequest({
      schemaVersion: 1,
      direction: 'music_to_video',
      music: musicTrack(),
    }).ok).toBe(false);
    expect(mockAlignMusicToVideo({ schemaVersion: 1, direction: 'video_to_music' }).ok).toBe(false);
  });
});

describe('Phase F — creative branching release gates', () => {
  const plan = {
    steps: [
      { id: 's1', tool: 'trim_video', arguments: { start: 0, end: 8 } },
    ],
  };
  const altPlan = {
    steps: [
      { id: 's1', tool: 'trim_video', arguments: { start: 1, end: 9 } },
      { id: 's2', tool: 'adjust_brightness', arguments: { brightness: 0.1 } },
    ],
  };

  beforeEach(() => {
    engineState.reset();
    vi.clearAllMocks();
    global.URL.createObjectURL = vi.fn(() => 'mock-url');
  });

  it('survives a fresh store restart and stays listed after re-analysis of the same fingerprint', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finalcap-bench-branch-'));
    const store = createEditBranchStore({ dir });
    const fingerprint = 'a'.repeat(64);
    const created = await store.createBranch({
      userId: 1,
      name: 'tighter cut',
      baseFingerprint: fingerprint,
      plan,
      citedEvidenceIds: ['ev_0123456789abcdef'],
    });
    const restarted = createEditBranchStore({ dir });
    const loaded = await restarted.getBranch({ userId: 1, id: created.id });
    expect(loaded).toMatchObject({ id: created.id, baseFingerprint: fingerprint, name: 'tighter cut' });
    const listed = await restarted.listBranches({ userId: 1, baseFingerprint: fingerprint });
    expect(listed.map((row) => row.id)).toEqual([created.id]);
    expect(matchBranchFingerprint(listed[0], fingerprint)).toEqual({ ok: true });
  });

  it('rejects a fingerprint mismatch on a different clip and leaves output unchanged', async () => {
    const clipA = encodeClip({ durationSeconds: 12, tag: 1 });
    const clipB = encodeClip({ durationSeconds: 12, tag: 2 });
    const fpA = await fingerprintBytes(clipA);
    const fpB = await fingerprintBytes(clipB);
    expect(fpA).not.toBe(fpB);
    const branch = { baseFingerprint: fpA };
    const mismatch = matchBranchFingerprint(branch, fpB);
    expect(mismatch.ok).toBe(false);
    expect(mismatch.code).toBe('fingerprint_mismatch');
    expect(mismatch.error).toMatch(/Nothing was changed/);

    const before = snapshotOutput({ bytes: clipB, durationSeconds: 12, clipId: 'B' });
    const after = snapshotOutput({ bytes: clipB, durationSeconds: 12, clipId: 'B' });
    expect(gateToolResult({
      message: `Failed to switch edit branch: ${mismatch.error}`,
      before,
      after,
      expectChanged: false,
    }).ok).toBe(true);
  });

  it('diffs cleanly and switch-replays the stored plan so output duration changes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'finalcap-bench-switch-'));
    const store = createEditBranchStore({ dir });
    setEditBranchStoreForTests(store);
    const clip = encodeClip({ durationSeconds: 12, tag: 3 });
    const fingerprint = await fingerprintBytes(clip);
    const left = await store.createBranch({
      userId: 1,
      name: 'head trim',
      baseFingerprint: fingerprint,
      plan,
    });
    const right = await store.createBranch({
      userId: 1,
      name: 'alt trim',
      baseFingerprint: fingerprint,
      plan: altPlan,
    });
    const diff = await store.diffBranches({ userId: 1, leftId: left.id, rightId: right.id });
    expect(diff.same).toBe(false);
    expect(diff.steps.find((row) => row.id === 's1').status).toBe('changed');
    expect(diff.steps.find((row) => row.id === 's2').status).toBe('right_only');

    const fetchImpl = editBranchFetch(store, 1);
    const realFetch = globalThis.fetch;
    globalThis.fetch = fetchImpl;
    try {
      let current = clip;
      const before = snapshotOutput({ bytes: current, durationSeconds: 12 });
      const setVideo = (next) => { current = next; };
      const result = await toolFunctions.switch_edit_branch(
        { branchId: left.id },
        current,
        setVideo,
        vi.fn(),
      );
      const after = snapshotOutput({
        bytes: current,
        durationSeconds: decodeClipDuration(current),
      });
      expect(result).toMatch(/Switched to edit branch/);
      expect(after.durationSeconds).toBe(8);
      expect(gateToolResult({ message: result, before, after, expectChanged: true }).ok).toBe(true);

      const other = encodeClip({ durationSeconds: 12, tag: 4 });
      const refused = await toolFunctions.switch_edit_branch(
        { branchId: left.id },
        other,
        vi.fn(),
        vi.fn(),
      );
      expect(refused).toMatch(/^Failed to switch edit branch/);
      expect(refused).toMatch(/Nothing was changed/);
    } finally {
      globalThis.fetch = realFetch;
      setEditBranchStoreForTests(null);
    }
  });
});

describe('Dec 12 E2E false-success regression gates', () => {
  let addMessage;
  let setVideoFileData;

  beforeEach(() => {
    engineState.reset();
    vi.clearAllMocks();
    resetEffectLedgerForTests();
    addMessage = vi.fn();
    setVideoFileData = vi.fn();
    global.URL.createObjectURL = vi.fn(() => 'mock-url');
  });

  it('cross-clip targeting edits the named clip, not the active clip', async () => {
    const open = new Uint8Array([2, 1, 2, 3]);
    const named = new Uint8Array([1, 1, 2, 3]);
    const project = {
      listClips: () => [{ id: '10', label: 'clip 1' }, { id: '20', label: 'clip 2' }],
      loadClips: async (ids) => ids.map((id) => ({ bytes: id === '10' ? named : open, mimeType: 'video/mp4' })),
    };
    const before = snapshotOutput({ bytes: open, clipId: '20' });
    const result = await toolFunctions.apply_effect(
      { target: { clipId: '10' }, effect: 'volume', params: { volume: 0.5 } },
      open, setVideoFileData, addMessage, project,
    );
    const source = engine.processMedia.mock.calls[0][2];
    expect(source).toBe(named);
    expect(source).not.toBe(open);
    const installed = setVideoFileData.mock.calls.at(-1)[0];
    const after = snapshotOutput({ bytes: installed, clipId: '10' });
    expect(result).toMatch(/clip 1/);
    expect(gateToolResult({ message: result, before, after, expectChanged: true }).ok).toBe(true);
  });

  it('whole-project scope edits every clip', async () => {
    const a = new Uint8Array([1, 1, 2, 3]);
    const b = new Uint8Array([2, 1, 2, 3]);
    const project = {
      listClips: () => [{ id: '10', label: 'clip 1' }, { id: '20', label: 'clip 2' }],
      loadClips: async () => [{ bytes: a, mimeType: 'video/mp4' }, { bytes: b, mimeType: 'video/mp4' }],
    };
    const result = await toolFunctions.apply_effect(
      { target: { project: true }, effect: 'color_filter', params: { filter: 'sepia' } },
      b, setVideoFileData, addMessage, project,
    );
    expect(result).toMatch(/all 2 clips/);
    expect(engine.processMedia.mock.calls.length).toBeGreaterThanOrEqual(2);
    const sources = engine.processMedia.mock.calls.map((call) => call[2]);
    expect(sources).toEqual(expect.arrayContaining([a, b]));
  });

  it('selective clear_effect re-renders remaining effects and changes pixel state', async () => {
    const open = encodeClip({ durationSeconds: 10, tag: 9 });
    await toolFunctions.apply_effect(
      { target: { project: true }, effect: 'color_filter', params: { filter: 'sepia' } },
      open, setVideoFileData, addMessage,
    );
    const afterSepia = setVideoFileData.mock.calls.at(-1)[0];
    await toolFunctions.apply_effect(
      { target: { project: true }, effect: 'brightness', params: { brightness: 0.2 } },
      afterSepia, setVideoFileData, addMessage,
    );
    const afterBoth = setVideoFileData.mock.calls.at(-1)[0];
    const before = snapshotOutput({ bytes: afterBoth, effectState: 'sepia+brightness' });
    const cleared = await toolFunctions.clear_effect(
      { target: { project: true }, effect: 'color_filter' },
      afterBoth, setVideoFileData, addMessage,
    );
    const rerendered = setVideoFileData.mock.calls.at(-1)[0];
    const after = snapshotOutput({ bytes: rerendered, effectState: 'brightness' });
    expect(cleared).toMatch(/Cleared color_filter and re-rendered/);
    expect(gateToolResult({ message: cleared, before, after, expectChanged: true }).ok).toBe(true);
    const ops = engine.processMedia.mock.calls.map((call) => call[0]);
    expect(ops.filter((op) => op === 'adjust_brightness').length).toBeGreaterThanOrEqual(2);
  });

  it('brightness 50 is clamped so the picture cannot blow out', async () => {
    const resolved = resolveApplyEffect({
      target: { project: true },
      effect: 'brightness',
      params: { brightness: 50 },
    });
    expect(resolved.params.brightness).toBe(1);
    expect(resolved.clamped.brightness).toEqual({ from: 50, to: 1 });
    const clip = encodeClip({ durationSeconds: 10, tag: 5 });
    const result = await toolFunctions.apply_effect(
      { target: { project: true }, effect: 'brightness', params: { brightness: 50 } },
      clip, setVideoFileData, addMessage,
    );
    expect(result).toMatch(/clamped brightness 50/);
    expect(engine.processMedia).toHaveBeenCalledWith(
      'adjust_brightness',
      expect.objectContaining({ brightness: 1 }),
      expect.anything(),
      expect.anything(),
    );
    const installed = setVideoFileData.mock.calls.at(-1)[0];
    expect(gateToolResult({
      message: result,
      before: snapshotOutput({ bytes: clip, effectState: 'none' }),
      after: snapshotOutput({ bytes: installed, effectState: 'brightness:1' }),
      expectChanged: true,
    }).ok).toBe(true);
  });

  it('remove_range fails honestly on duration mismatch instead of claiming Done', async () => {
    engineState.sabotageConcat = true;
    const clip = encodeClip({ durationSeconds: 24, tag: 6 });
    const before = snapshotOutput({ bytes: clip, durationSeconds: 24 });
    const result = await toolFunctions.remove_range({ start: 8, end: 14 }, clip, setVideoFileData, addMessage);
    expect(result).toMatch(/^Failed to remove range/);
    expect(result).toMatch(/Nothing was changed|add up to/);
    expect(setVideoFileData).not.toHaveBeenCalled();
    expect(gateToolResult({
      message: result,
      before,
      after: before,
      expectChanged: false,
    }).ok).toBe(true);
    expect(gateToolResult({ message: 'Done', before, after: before, expectChanged: false }).ok).toBe(false);
  });

  it('concat_videos fails honestly on duration mismatch instead of claiming Done', async () => {
    const loadClips = vi.fn(async () => [
      { bytes: encodeClip({ durationSeconds: 4, tag: 1 }), mimeType: 'video/mp4' },
      { bytes: encodeClip({ durationSeconds: 4, tag: 2 }), mimeType: 'video/mp4' },
    ]);
    engine.concatClips.mockResolvedValueOnce(encodeClip({ durationSeconds: 4, tag: 9 }));
    const open = encodeClip({ durationSeconds: 4, tag: 1 });
    const before = snapshotOutput({ bytes: open, durationSeconds: 4 });
    const result = await toolFunctions.concat_videos(
      { clipIds: ['1', '2'] },
      open, setVideoFileData, addMessage, { loadClips },
    );
    expect(result).toMatch(/^Failed to join videos/);
    expect(result).toContain('Nothing was changed');
    expect(setVideoFileData).not.toHaveBeenCalled();
    expect(gateToolResult({ message: result, before, after: before, expectChanged: false }).ok).toBe(true);
  });

  it('rotate fails honestly when a quarter turn does not change frame dimensions', async () => {
    engineState.freezeFrameSize = true;
    const clip = encodeClip({ durationSeconds: 10, tag: 8 });
    const before = snapshotOutput({ bytes: clip, width: 1280, height: 720 });
    const result = await toolFunctions.rotate_video({ angle: 90 }, clip, setVideoFileData, addMessage);
    expect(result).toMatch(/^Failed to rotate video/);
    expect(result).toMatch(/did not change the frame size/);
    expect(setVideoFileData).not.toHaveBeenCalled();
    expect(gateToolResult({ message: result, before, after: before, expectChanged: false }).ok).toBe(true);
  });

  it('crop fails honestly when the output frame dimensions do not change', async () => {
    engineState.freezeFrameSize = true;
    const clip = encodeClip({ durationSeconds: 10, tag: 8 });
    const before = snapshotOutput({ bytes: clip, width: 1280, height: 720 });
    const result = await toolFunctions.crop_video(
      { x: 0, y: 0, width: 720, height: 720 },
      clip, setVideoFileData, addMessage,
    );
    expect(result).toMatch(/^Failed to crop video/);
    expect(result).toMatch(/did not change the frame size/);
    expect(setVideoFileData).not.toHaveBeenCalled();
    expect(gateToolResult({ message: result, before, after: before, expectChanged: false }).ok).toBe(true);
  });

  it('rotate succeeds only when the quarter-turn output frame actually changes', async () => {
    const clip = encodeClip({ durationSeconds: 10, tag: 8 });
    const before = snapshotOutput({ bytes: clip, width: 1280, height: 720 });
    const result = await toolFunctions.rotate_video({ angle: 90 }, clip, setVideoFileData, addMessage);
    const installed = setVideoFileData.mock.calls.at(-1)[0];
    const after = snapshotOutput({
      bytes: installed,
      width: engineState.width,
      height: engineState.height,
    });
    expect(result).toMatch(/rotated successfully/);
    expect(after.width).toBe(720);
    expect(after.height).toBe(1280);
    expect(gateToolResult({ message: result, before, after, expectChanged: true }).ok).toBe(true);
  });
});
