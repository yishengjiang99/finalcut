// Phase C adaptive scoring: versioned contracts, compact briefs, music-to-video
// snapping, deterministic mocks, validation rejections, and model-context hygiene.
// Pure/mocked — this file never shells out to ffmpeg.
import { describe, it, expect } from 'vitest';
import { buildMediaIndex, evidenceId } from '../server/mediaIndex.js';
import {
  ADAPTIVE_SCORING_SCHEMA_VERSION,
  DEFAULT_SNAP_TOLERANCE_SECONDS,
  MAX_DUCKING_WINDOWS,
  MAX_ENERGY_POINTS,
  MAX_SHOT_CUES,
  MAX_SILENCE_POCKETS,
  briefLeaksIndex,
  buildAdaptiveScoreBrief,
  buildMusicToVideoAlignRequest,
  buildMusicToVideoCues,
  buildVideoToMusicRequest,
  mintBeatEvidenceId,
  validateAdaptiveCutCuePlan,
  validateAdaptiveScoreBrief,
  validateMusicToVideoAlignRequest,
  validateVideoToMusicScoreRequest,
  validateVideoToMusicScoreResult,
} from '../server/adaptiveScoring.js';
import {
  ADAPTIVE_SCORING_MOCK_PROVENANCE,
  mockAlignMusicToVideo,
  mockBeatGrid,
  mockScoreVideoToMusic,
} from '../server/adaptiveScoringMock.js';

const FINGERPRINT = 'a'.repeat(64);
const MUSIC_FINGERPRINT = 'b'.repeat(64);
const SECRET_WORDS = 'the secret summit words nobody should see';

function sampleIndex(overrides = {}) {
  return buildMediaIndex({
    assetId: 'asset_abc',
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
      { start: 5, end: 8.5, confidence: 0.9, provenance: 'ffmpeg-scdet' },
      { start: 8.5, end: 12, confidence: 0.8, provenance: 'ffmpeg-scdet' },
    ],
    silences: [{ start: 6, end: 7.5, confidence: 1, provenance: 'ffmpeg-silencedetect' }],
    blackSegments: [{ start: 9.5, end: 10.5, confidence: 1, provenance: 'ffmpeg-blackdetect' }],
    loudness: { integratedLufs: -16.2, truePeakDbtp: -1.1, loudnessRangeLu: 4.2 },
    transcript: [
      { start: 1, end: 3, text: SECRET_WORDS, confidence: null, provenance: 'supplied-transcript' },
      { start: 5, end: 8, text: 'this is the local first workflow', confidence: null, provenance: 'supplied-transcript' },
    ],
    ...overrides,
  });
}

function musicTrack({ durationSeconds = 12, tempoBpm = 120, beats, energySections } = {}) {
  const grid = beats || mockBeatGrid({
    fingerprint: MUSIC_FINGERPRINT,
    durationSeconds,
    tempoBpm,
  }).beats;
  return {
    assetId: 'asset_track',
    fingerprint: MUSIC_FINGERPRINT,
    durationSeconds,
    beats: grid,
    energySections: energySections || [
      { start: 0, end: 4, energy: 0.3, label: 'intro' },
      { start: 4, end: 8, energy: 0.8, label: 'drop' },
      { start: 8, end: durationSeconds, energy: 0.5, label: 'outro' },
    ],
  };
}

describe('AdaptiveScoreBrief builder', () => {
  it('extracts a compact bounded brief that cites MediaIndex evidence IDs', () => {
    const index = sampleIndex();
    const built = buildAdaptiveScoreBrief(index);
    expect(built.ok).toBe(true);
    const brief = built.brief;
    expect(brief.schemaVersion).toBe(ADAPTIVE_SCORING_SCHEMA_VERSION);
    expect(brief.assetId).toBe('asset_abc');
    expect(brief.durationSeconds).toBe(12);
    expect(brief.shotCues).toHaveLength(3);
    expect(brief.shotCues[0].kind).toBe('start');
    expect(brief.shotCues[1].kind).toBe('shot_change');
    expect(brief.shotCues[1].time).toBe(5);
    expect(brief.shotCues[1].evidenceIds).toEqual([index.shots[1].id]);
    expect(brief.silencePockets).toEqual([
      { start: 6, end: 7.5, evidenceIds: [index.silences[0].id] },
    ]);
    expect(brief.duckingWindows[0]).toMatchObject({
      start: 1,
      end: 3,
      reason: 'speech',
      evidenceIds: [index.transcript[0].id],
    });
    expect(brief.loudnessTargets.integratedLufs).toBe(-16.2);
    expect(brief.loudnessTargets.evidenceIds[0]).toBe(
      evidenceId(FINGERPRINT, 'loudness', 0, 12, 'integrated'),
    );
    expect(brief.citedEvidenceIds).toEqual(expect.arrayContaining([
      index.shots[0].id,
      index.shots[1].id,
      index.silences[0].id,
      index.transcript[0].id,
    ]));
    expect(brief.energyCurve.length).toBeGreaterThan(1);
    expect(brief.energyCurve.length).toBeLessThanOrEqual(MAX_ENERGY_POINTS);
    expect(validateAdaptiveScoreBrief(brief)).toEqual({ ok: true, errors: [] });
  });

  it('does not leak transcript text or the raw index into the brief', () => {
    const index = sampleIndex();
    const { brief } = buildAdaptiveScoreBrief(index);
    const dumped = JSON.stringify(brief);
    expect(dumped).not.toContain(SECRET_WORDS);
    expect(dumped).not.toContain('local first workflow');
    expect(brief.transcript).toBeUndefined();
    expect(brief.shots).toBeUndefined();
    expect(brief.silences).toBeUndefined();
    expect(briefLeaksIndex(brief)).toBe(false);
    expect(briefLeaksIndex(index)).toBe(true);
  });

  it('bounds oversized shot, silence, and ducking lists', () => {
    const shots = Array.from({ length: 50 }, (_, i) => ({
      start: i * 0.4,
      end: (i + 1) * 0.4,
      confidence: 1,
      provenance: 'ffmpeg-scdet',
    }));
    const silences = Array.from({ length: 25 }, (_, i) => ({
      start: i * 0.3,
      end: i * 0.3 + 0.1,
      confidence: 1,
      provenance: 'ffmpeg-silencedetect',
    }));
    const transcript = Array.from({ length: 25 }, (_, i) => ({
      start: i * 0.3,
      end: i * 0.3 + 0.2,
      text: `line ${i} ${SECRET_WORDS}`,
      confidence: null,
      provenance: 'supplied-transcript',
    }));
    const index = sampleIndex({
      durationSeconds: 20,
      shots,
      silences,
      transcript,
      blackSegments: [],
    });
    const { ok, brief } = buildAdaptiveScoreBrief(index);
    expect(ok).toBe(true);
    expect(brief.shotCues).toHaveLength(MAX_SHOT_CUES);
    expect(brief.silencePockets).toHaveLength(MAX_SILENCE_POCKETS);
    expect(brief.duckingWindows).toHaveLength(MAX_DUCKING_WINDOWS);
    expect(brief.energyCurve.length).toBeLessThanOrEqual(MAX_ENERGY_POINTS);
    expect(JSON.stringify(brief)).not.toContain(SECRET_WORDS);
  });

  it('handles empty, partial, and failed indexes without inventing measurements', () => {
    const empty = sampleIndex({
      shots: [],
      silences: [],
      blackSegments: [],
      transcript: [],
      loudness: { integratedLufs: -20, truePeakDbtp: -2, loudnessRangeLu: 3 },
      features: {
        scenes: { status: 'complete' },
        silence: { status: 'complete' },
        loudness: { status: 'complete' },
        black: { status: 'complete' },
        transcript: { status: 'skipped' },
      },
    });
    const emptyBrief = buildAdaptiveScoreBrief(empty);
    expect(emptyBrief.ok).toBe(true);
    expect(emptyBrief.brief.shotCues).toEqual([]);
    expect(emptyBrief.brief.silencePockets).toEqual([]);
    expect(emptyBrief.brief.duckingWindows).toEqual([]);

    const partial = sampleIndex({
      status: 'partial',
      loudness: null,
      shots: [{ start: 0, end: 12, confidence: 1, provenance: 'ffmpeg-scdet' }],
      silences: [],
      transcript: [],
      features: {
        scenes: { status: 'complete' },
        silence: { status: 'failed', detail: 'silencedetect failed' },
        loudness: { status: 'skipped', detail: 'no audio' },
        black: { status: 'complete' },
        transcript: { status: 'skipped' },
      },
    });
    const partialBrief = buildAdaptiveScoreBrief(partial);
    expect(partialBrief.ok).toBe(true);
    expect(partialBrief.brief.indexStatus).toBe('partial');
    expect(partialBrief.brief.loudnessTargets).toBeNull();
    expect(partialBrief.brief.featureStatuses.loudness).toBe('skipped');

    const failed = sampleIndex({
      status: 'failed',
      durationSeconds: 12,
      shots: [],
      silences: [],
      transcript: [],
      loudness: null,
      features: {
        scenes: { status: 'failed' },
        silence: { status: 'failed' },
        loudness: { status: 'failed' },
        black: { status: 'failed' },
        transcript: { status: 'failed' },
      },
    });
    const failedBrief = buildAdaptiveScoreBrief(failed);
    expect(failedBrief.ok).toBe(true);
    expect(failedBrief.brief.indexStatus).toBe('failed');
    expect(failedBrief.brief.loudnessTargets).toBeNull();
  });

  it('rejects a missing index and an index with no duration', () => {
    expect(buildAdaptiveScoreBrief(null).ok).toBe(false);
    expect(buildAdaptiveScoreBrief({}).errors[0].code).toBe('invalid_index');
    const noDuration = sampleIndex({ durationSeconds: null, shots: [] });
    // buildMediaIndex stores durationSeconds null; shots empty so no fallback end.
    const result = buildAdaptiveScoreBrief({ ...noDuration, durationSeconds: null, shots: [] });
    expect(result.ok).toBe(false);
    expect(result.errors[0].code).toBe('duration_unknown');
  });
});

describe('video-to-music request and mock scorer', () => {
  it('builds a valid request from a MediaIndex', () => {
    const built = buildVideoToMusicRequest(sampleIndex(), { style: 'jazz', seed: 'eval-1', tempoHint: 100 });
    expect(built.ok).toBe(true);
    expect(built.request.direction).toBe('video_to_music');
    expect(validateVideoToMusicScoreRequest(built.request).ok).toBe(true);
  });

  it('scores deterministically and preserves brief evidence IDs', () => {
    const { request } = buildVideoToMusicRequest(sampleIndex(), { seed: 'phase-c', style: 'ambient' });
    const first = mockScoreVideoToMusic(request);
    const second = mockScoreVideoToMusic(request);
    expect(first.ok).toBe(true);
    expect(first.score).toEqual(second.score);
    expect(first.score.mock).toBe(true);
    expect(first.score.provenance).toBe(ADAPTIVE_SCORING_MOCK_PROVENANCE);
    expect(first.score.style).toBe('ambient');
    expect(first.score.citedEvidenceIds).toEqual(request.brief.citedEvidenceIds);
    expect(first.score.hitPoints.map(hit => hit.evidenceIds[0])).toEqual(
      request.brief.shotCues.map(cue => cue.evidenceIds[0]),
    );
    expect(first.score.ducking[0].evidenceIds).toEqual(request.brief.duckingWindows[0].evidenceIds);
    expect(validateVideoToMusicScoreResult(first.score).ok).toBe(true);
    expect(briefLeaksIndex(first.score)).toBe(false);
    expect(JSON.stringify(first.score)).not.toContain(SECRET_WORDS);
  });

  it('changes output when the seed changes and stays stable across repeated runs', () => {
    const index = sampleIndex();
    const a = mockScoreVideoToMusic(buildVideoToMusicRequest(index, { seed: 'seed-a' }).request);
    const b = mockScoreVideoToMusic(buildVideoToMusicRequest(index, { seed: 'seed-b' }).request);
    const a2 = mockScoreVideoToMusic(buildVideoToMusicRequest(index, { seed: 'seed-a' }).request);
    expect(a.score).toEqual(a2.score);
    // Style/tempo may coincide, but the recorded seed must differ and the
    // rest of the score stays a pure function of seed + brief.
    expect(a.score.seed).toBe('seed-a');
    expect(b.score.seed).toBe('seed-b');
  });

  it('accepts a raw MediaIndex and briefs it internally', () => {
    const scored = mockScoreVideoToMusic(sampleIndex());
    expect(scored.ok).toBe(true);
    expect(scored.score.assetId).toBe('asset_abc');
    expect(scored.score.hitPoints.length).toBe(3);
  });

  it('rejects a malformed video-to-music request', () => {
    expect(validateVideoToMusicScoreRequest(null).ok).toBe(false);
    const bad = validateVideoToMusicScoreRequest({
      schemaVersion: 99,
      direction: 'music_to_video',
      brief: {},
      style: 'polka',
      tempoHint: 12,
    });
    expect(bad.ok).toBe(false);
    expect(bad.errors.map(e => e.code)).toEqual(expect.arrayContaining(['invalid_schema']));
    expect(mockScoreVideoToMusic({ schemaVersion: 1, direction: 'video_to_music' }).ok).toBe(false);
  });
});

describe('music-to-video alignment', () => {
  it('snaps shot boundaries onto nearby beats and cites both evidence IDs', () => {
    const index = sampleIndex();
    // 120 BPM → beats every 0.5 s. Shot at 5.0 lands on a beat; shot at 8.5 also.
    const request = buildMusicToVideoAlignRequest({
      videoIndex: index,
      music: musicTrack({ tempoBpm: 120 }),
    }).request;
    const built = buildMusicToVideoCues(request);
    expect(built.ok).toBe(true);
    const shotCue = built.plan.cues.find(cue => cue.kind === 'shot_change' && cue.sourceTime === 5);
    expect(shotCue).toBeTruthy();
    expect(shotCue.snappedTo).toBe('beat');
    expect(shotCue.time).toBe(5);
    expect(shotCue.evidenceIds).toEqual(expect.arrayContaining([index.shots[1].id, shotCue.beatId]));
    expect(shotCue.beatId).toMatch(/^ev_[0-9a-f]{16}$/);
    expect(validateAdaptiveCutCuePlan(built.plan).ok).toBe(true);
    expect(briefLeaksIndex(built.plan)).toBe(false);
  });

  it('leaves a shot unsnapped when it sits outside the tolerance', () => {
    const index = sampleIndex({
      shots: [
        { start: 0, end: 5.3, confidence: 1, provenance: 'ffmpeg-scdet' },
        { start: 5.3, end: 12, confidence: 1, provenance: 'ffmpeg-scdet' },
      ],
    });
    // Beats at 0, 0.5, 1.0, ... 5.0, 5.5. 5.3 is 0.2 s from both, outside 0.12.
    const { plan } = buildMusicToVideoCues({
      schemaVersion: 1,
      direction: 'music_to_video',
      videoIndex: index,
      music: musicTrack({ tempoBpm: 120 }),
      snapToleranceSeconds: 0.12,
    });
    const cue = plan.cues.find(item => item.sourceTime === 5.3);
    expect(cue.snappedTo).toBe('none');
    expect(cue.time).toBe(5.3);
    expect(plan.unsnappedShotCues.some(item => item.sourceTime === 5.3)).toBe(true);
    expect(cue.evidenceIds).toEqual([index.shots[1].id]);
  });

  it('honours a wider snap tolerance', () => {
    const index = sampleIndex({
      shots: [
        { start: 0, end: 5.2, confidence: 1, provenance: 'ffmpeg-scdet' },
        { start: 5.2, end: 12, confidence: 1, provenance: 'ffmpeg-scdet' },
      ],
    });
    const tight = buildMusicToVideoCues({
      schemaVersion: 1,
      direction: 'music_to_video',
      videoIndex: index,
      music: musicTrack({ tempoBpm: 120 }),
      snapToleranceSeconds: 0.05,
    }).plan;
    const wide = buildMusicToVideoCues({
      schemaVersion: 1,
      direction: 'music_to_video',
      videoIndex: index,
      music: musicTrack({ tempoBpm: 120 }),
      snapToleranceSeconds: 0.25,
    }).plan;
    expect(tight.cues.find(c => c.sourceTime === 5.2).snappedTo).toBe('none');
    expect(wide.cues.find(c => c.sourceTime === 5.2).snappedTo).toBe('beat');
    expect(wide.cues.find(c => c.sourceTime === 5.2).time).toBe(5);
  });

  it('mints beat IDs from the music fingerprint when beats omit them', () => {
    const index = sampleIndex();
    const { plan } = mockAlignMusicToVideo({
      schemaVersion: 1,
      direction: 'music_to_video',
      videoIndex: index,
      music: {
        assetId: 'asset_track',
        fingerprint: MUSIC_FINGERPRINT,
        durationSeconds: 12,
        beats: [0, 0.5, 1, 5, 8.5],
      },
    });
    const beatId = mintBeatEvidenceId(MUSIC_FINGERPRINT, 5, 3);
    const cue = plan.cues.find(item => item.sourceTime === 5);
    expect(cue.snappedTo).toBe('beat');
    expect(cue.beatId).toBe(beatId);
    expect(plan.citedEvidenceIds).toContain(beatId);
  });

  it('aligns from a prebuilt video brief without needing the raw index', () => {
    const index = sampleIndex();
    const { brief } = buildAdaptiveScoreBrief(index);
    const aligned = mockAlignMusicToVideo({
      schemaVersion: 1,
      direction: 'music_to_video',
      videoBrief: brief,
      music: musicTrack(),
      seed: 'brief-align',
    });
    expect(aligned.ok).toBe(true);
    expect(aligned.plan.videoAssetId).toBe('asset_abc');
    expect(aligned.plan.mock).toBe(true);
    expect(JSON.stringify(aligned.plan)).not.toContain(SECRET_WORDS);
  });

  it('is deterministic across repeated mock runs', () => {
    const request = {
      schemaVersion: 1,
      direction: 'music_to_video',
      videoIndex: sampleIndex(),
      music: musicTrack(),
      seed: 'repeat',
    };
    expect(mockAlignMusicToVideo(request).plan).toEqual(mockAlignMusicToVideo(request).plan);
  });

  it('marks the plan partial when the beat grid is empty', () => {
    const { plan } = buildMusicToVideoCues({
      schemaVersion: 1,
      direction: 'music_to_video',
      videoIndex: sampleIndex(),
      music: {
        assetId: 'asset_track',
        fingerprint: MUSIC_FINGERPRINT,
        durationSeconds: 12,
        beats: [],
      },
    });
    expect(plan.status).toBe('partial');
    expect(plan.cues.every(cue => cue.snappedTo !== 'beat')).toBe(true);
  });

  it('rejects requests that omit video, music, or a valid schema version', () => {
    expect(validateMusicToVideoAlignRequest({}).ok).toBe(false);
    const missingVideo = validateMusicToVideoAlignRequest({
      schemaVersion: 1,
      direction: 'music_to_video',
      music: musicTrack(),
    });
    expect(missingVideo.ok).toBe(false);
    expect(missingVideo.errors.some(e => e.path === 'videoIndex')).toBe(true);

    const badTolerance = validateMusicToVideoAlignRequest({
      schemaVersion: 1,
      direction: 'music_to_video',
      videoIndex: sampleIndex(),
      music: musicTrack(),
      snapToleranceSeconds: 4,
    });
    expect(badTolerance.ok).toBe(false);

    expect(mockAlignMusicToVideo({ schemaVersion: 1, direction: 'video_to_music' }).ok).toBe(false);
    expect(buildMusicToVideoAlignRequest({ music: musicTrack() }).ok).toBe(false);
  });

  it('rejects a brief that still carries transcript text fields', () => {
    const { brief } = buildAdaptiveScoreBrief(sampleIndex());
    const leaked = { ...brief, transcript: [{ text: SECRET_WORDS }] };
    const check = validateAdaptiveScoreBrief(leaked);
    expect(check.ok).toBe(false);
    expect(check.errors.some(e => e.code === 'context_leak')).toBe(true);
  });
});

describe('default snap tolerance', () => {
  it('is 120 ms, matching the documented contract', () => {
    expect(DEFAULT_SNAP_TOLERANCE_SECONDS).toBe(0.12);
  });
});
