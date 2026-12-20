// Versioned adaptive-scoring contracts (Phase C of the Mega Cook plan, issue #186).
//
// Two directions share the MediaIndex vocabulary (shots, silences, loudness,
// `ev_...` evidence IDs):
//
//   video → music   VideoToMusicScoreRequest / AdaptiveScoreBrief
//   music → video   MusicToVideoAlignRequest / AdaptiveCutCuePlan
//
// Builders extract a compact, bounded brief from a MediaIndex. They never copy
// transcript text, animal names, classifier labels, or the raw index arrays
// into the brief, so the brief is safe to hand to a model or to GBK Social.
// Validators return machine-readable `{ ok, errors }` results.
//
// This module is pure (no IO, no GBK calls). The deterministic mock scorer
// lives in adaptiveScoringMock.js. Live GBK composition stays in the existing
// soundtrack path; this repo owns the contract, not the GBK composer.

import { evidenceId, validateMediaIndex } from './mediaIndex.js';
import { SOUNDTRACK_MAX_SECONDS, SOUNDTRACK_MIN_SECONDS, SOUNDTRACK_STYLES } from './soundtrackTool.js';

export const ADAPTIVE_SCORING_SCHEMA_VERSION = 1;

export const ADAPTIVE_SCORING_DIRECTIONS = Object.freeze(['video_to_music', 'music_to_video']);

export const SCORE_SECTION_ROLES = Object.freeze(['intro', 'body', 'build', 'drop', 'outro']);
export const CUE_KINDS = Object.freeze(['start', 'shot_change', 'beat', 'section', 'end']);
export const SNAP_TARGETS = Object.freeze(['beat', 'shot', 'section', 'none']);
export const ENERGY_SECTION_LABELS = Object.freeze(['intro', 'verse', 'build', 'drop', 'breakdown', 'outro', 'body']);

/** Default snap window: a shot boundary within 120 ms of a beat lands on the beat. */
export const DEFAULT_SNAP_TOLERANCE_SECONDS = 0.12;

export const MAX_ENERGY_POINTS = 32;
export const MAX_SHOT_CUES = 40;
export const MAX_SILENCE_POCKETS = 20;
export const MAX_DUCKING_WINDOWS = 20;
export const MAX_CITED_EVIDENCE_IDS = 64;
export const MAX_BEATS = 512;
export const MAX_ENERGY_SECTIONS = 24;
export const MAX_CUT_CUES = 80;
export const MAX_SCORE_SECTIONS = 24;
export const MAX_HIT_POINTS = 40;
export const MAX_MOOD_LENGTH = 120;
export const MAX_SEED_LENGTH = 64;

const EVIDENCE_ID = /^ev_[0-9a-f]{16}$/;
const MAX_ID_LENGTH = 128;

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function isFiniteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function clamp01(n) {
  return clamp(n, 0, 1);
}

function error(code, message, path) {
  return { code, message, ...(path ? { path } : {}) };
}

function result(errors) {
  return { ok: errors.length === 0, errors };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validInterval(start, end) {
  return isFiniteNumber(start) && isFiniteNumber(end) && start >= 0 && end > start;
}

function uniqueIds(ids) {
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    if (typeof id !== 'string' || !EVIDENCE_ID.test(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_CITED_EVIDENCE_IDS) break;
  }
  return out;
}

function loudnessEvidenceId(index) {
  if (!index?.loudness || typeof index.fingerprint !== 'string' || !index.fingerprint) return null;
  const range = index.range || { start: 0, end: index.durationSeconds ?? 0 };
  if (!isFiniteNumber(range.start) || !isFiniteNumber(range.end) || range.end <= range.start) return null;
  return evidenceId(index.fingerprint, 'loudness', range.start, range.end, 'integrated');
}

function indexDuration(index) {
  if (isFiniteNumber(index?.durationSeconds) && index.durationSeconds > 0) return round3(index.durationSeconds);
  const lastShot = Array.isArray(index?.shots) ? index.shots.at(-1) : null;
  if (lastShot && isFiniteNumber(lastShot.end) && lastShot.end > 0) return round3(lastShot.end);
  return null;
}

function overlaps(t, start, end) {
  return t >= start && t < end;
}

function inAnyInterval(t, intervals) {
  return (intervals || []).some(item => validInterval(item.start, item.end) && overlaps(t, item.start, item.end));
}

function overlappingIds(t, intervals) {
  const ids = [];
  for (const item of intervals || []) {
    if (typeof item?.id === 'string' && validInterval(item.start, item.end) && overlaps(t, item.start, item.end)) {
      ids.push(item.id);
    }
  }
  return ids;
}

/**
 * Map integrated LUFS onto 0..1. Quiet programme (~−40 LUFS) sits near 0.15;
 * loud programme (~−8 LUFS) sits near 0.9. Missing loudness is not estimated.
 */
export function energyFromLufs(integratedLufs) {
  if (!isFiniteNumber(integratedLufs)) return null;
  return round3(clamp01((integratedLufs + 40) / 32));
}

function lufsToTarget(integratedLufs) {
  // Keep the measured programme loudness as the music bed target, ducked
  // 8 LU under speech later via duckingWindows. Clamp to a usable mix range.
  if (!isFiniteNumber(integratedLufs)) return null;
  return round3(clamp(integratedLufs, -24, -12));
}

function subsampleTimes(times, max) {
  const unique = [...new Set(times.map(round3))].filter(t => isFiniteNumber(t) && t >= 0).sort((a, b) => a - b);
  if (unique.length <= max) return unique;
  const picked = [];
  for (let i = 0; i < max; i += 1) {
    const idx = Math.round((i * (unique.length - 1)) / (max - 1));
    picked.push(unique[idx]);
  }
  return [...new Set(picked)];
}

function energyAt(t, index, baseline) {
  if (inAnyInterval(t, index.silences)) return 0.05;
  if (inAnyInterval(t, index.blackSegments)) return 0.1;
  if (inAnyInterval(t, index.transcript)) return Math.max(baseline ?? 0.45, 0.62);
  return baseline ?? 0.4;
}

function citedAt(t, index, loudnessId) {
  return uniqueIds([
    ...overlappingIds(t, index.shots),
    ...overlappingIds(t, index.silences),
    ...overlappingIds(t, index.blackSegments),
    ...overlappingIds(t, index.transcript),
    ...(loudnessId ? [loudnessId] : []),
  ]);
}

function featureStatus(index, name) {
  return index?.features?.[name]?.status || 'skipped';
}

function boundedCopy(items, max, mapFn) {
  return (items || []).slice(0, max).map(mapFn);
}

/**
 * Compact, bounded AdaptiveScoreBrief from a MediaIndex.
 * Transcript text never enters the brief: speech intervals become ducking
 * windows that cite the transcript evidence IDs only.
 *
 * @returns {{ ok: true, brief: object } | { ok: false, errors: object[] }}
 */
export function buildAdaptiveScoreBrief(index, { durationSeconds } = {}) {
  const errors = [];
  if (!isPlainObject(index)) {
    return result([error('invalid_index', 'index must be a MediaIndex object')]);
  }
  const indexErrors = validateMediaIndex(index);
  if (indexErrors.length) {
    return result(indexErrors.map(message => error('invalid_index', message)));
  }

  const duration = isFiniteNumber(durationSeconds) && durationSeconds > 0
    ? round3(durationSeconds)
    : indexDuration(index);
  if (duration === null) {
    return result([error('duration_unknown', 'the media index has no duration, so a score brief cannot be built')]);
  }

  const loudnessId = loudnessEvidenceId(index);
  const baseline = energyFromLufs(index.loudness?.integratedLufs);
  const sampleTimes = [0, duration];
  for (const shot of index.shots || []) {
    if (isFiniteNumber(shot.start)) sampleTimes.push(shot.start);
  }
  for (const silence of index.silences || []) {
    if (isFiniteNumber(silence.start)) sampleTimes.push(silence.start);
    if (isFiniteNumber(silence.end)) sampleTimes.push(Math.min(duration, silence.end));
  }
  const energyCurve = subsampleTimes(sampleTimes, MAX_ENERGY_POINTS).map(t => {
    const time = round3(clamp(t, 0, duration));
    return {
      t: time,
      energy: energyAt(time, index, baseline),
      evidenceIds: citedAt(time, index, loudnessId),
    };
  });

  const shotCues = boundedCopy(index.shots, MAX_SHOT_CUES, (shot, i) => ({
    time: round3(shot.start),
    kind: i === 0 ? 'start' : 'shot_change',
    shotIndex: i,
    evidenceIds: uniqueIds([shot.id]),
  }));

  const silencePockets = boundedCopy(index.silences, MAX_SILENCE_POCKETS, silence => ({
    start: round3(silence.start),
    end: round3(silence.end),
    evidenceIds: uniqueIds([silence.id]),
  }));

  const duckingWindows = boundedCopy(index.transcript, MAX_DUCKING_WINDOWS, segment => ({
    start: round3(segment.start),
    end: round3(segment.end),
    reason: 'speech',
    evidenceIds: uniqueIds([segment.id]),
  }));

  const citedEvidenceIds = uniqueIds([
    ...shotCues.flatMap(cue => cue.evidenceIds),
    ...silencePockets.flatMap(pocket => pocket.evidenceIds),
    ...duckingWindows.flatMap(window => window.evidenceIds),
    ...energyCurve.flatMap(point => point.evidenceIds),
    ...(loudnessId ? [loudnessId] : []),
  ]);

  const brief = {
    schemaVersion: ADAPTIVE_SCORING_SCHEMA_VERSION,
    assetId: index.assetId,
    fingerprint: index.fingerprint,
    durationSeconds: duration,
    hasAudio: Boolean(index.hasAudio),
    indexStatus: index.status,
    truncated: Boolean(index.truncated),
    featureStatuses: {
      scenes: featureStatus(index, 'scenes'),
      silence: featureStatus(index, 'silence'),
      loudness: featureStatus(index, 'loudness'),
      transcript: featureStatus(index, 'transcript'),
      black: featureStatus(index, 'black'),
    },
    energyCurve,
    loudnessTargets: index.loudness
      ? {
          integratedLufs: index.loudness.integratedLufs,
          truePeakDbtp: index.loudness.truePeakDbtp ?? null,
          loudnessRangeLu: index.loudness.loudnessRangeLu ?? null,
          targetLufs: lufsToTarget(index.loudness.integratedLufs),
          evidenceIds: uniqueIds(loudnessId ? [loudnessId] : []),
        }
      : null,
    shotCues,
    silencePockets,
    duckingWindows,
    citedEvidenceIds,
    bounds: {
      maxEnergyPoints: MAX_ENERGY_POINTS,
      maxShotCues: MAX_SHOT_CUES,
      maxSilencePockets: MAX_SILENCE_POCKETS,
      maxDuckingWindows: MAX_DUCKING_WINDOWS,
      maxCitedEvidenceIds: MAX_CITED_EVIDENCE_IDS,
    },
  };

  const briefCheck = validateAdaptiveScoreBrief(brief);
  if (!briefCheck.ok) return briefCheck;
  return { ok: true, brief };
}

/**
 * Mint deterministic beat evidence IDs for a music fingerprint.
 * Beats are not a MediaIndex v2 signal; the scoring contract extends the
 * same `ev_` vocabulary so alignment cues can cite them.
 */
export function mintBeatEvidenceId(fingerprint, time, index) {
  const t = round3(time);
  return evidenceId(fingerprint, 'beat', t, round3(t + 0.001), `beat-${index}`);
}

export function mintEnergySectionEvidenceId(fingerprint, start, end, index) {
  return evidenceId(fingerprint, 'energy', start, end, `energy-${index}`);
}

/**
 * Normalize a caller-supplied beat list, minting IDs when a fingerprint is
 * present. Times are source seconds of the music asset.
 */
export function normalizeBeatGrid(beats, { fingerprint, durationSeconds } = {}) {
  const errors = [];
  if (!Array.isArray(beats)) {
    return { ok: false, errors: [error('invalid_schema', 'beats must be an array', 'beats')], beats: [] };
  }
  if (beats.length > MAX_BEATS) {
    errors.push(error('bound_exceeded', `beats allows at most ${MAX_BEATS} beats`, 'beats'));
  }
  const normalized = [];
  for (const [i, beat] of beats.slice(0, MAX_BEATS).entries()) {
    const path = `beats[${i}]`;
    const time = typeof beat === 'number' ? beat : beat?.time;
    if (!isFiniteNumber(time) || time < 0) {
      errors.push(error('invalid_schema', `${path}.time must be a number >= 0`, path));
      continue;
    }
    if (isFiniteNumber(durationSeconds) && time > durationSeconds + 1e-6) {
      errors.push(error('interval_out_of_range', `${path}.time ${time}s is past the track duration`, path));
      continue;
    }
    const id = typeof beat?.id === 'string' && EVIDENCE_ID.test(beat.id)
      ? beat.id
      : (typeof fingerprint === 'string' && fingerprint ? mintBeatEvidenceId(fingerprint, time, i) : null);
    if (!id) {
      errors.push(error('missing_evidence_id', `${path} needs an ev_ id or a music fingerprint to mint one`, path));
      continue;
    }
    const strength = isFiniteNumber(beat?.strength) ? clamp01(beat.strength) : 1;
    normalized.push({
      id,
      time: round3(time),
      strength: round3(strength),
      ...(Number.isInteger(beat?.bar) ? { bar: beat.bar } : {}),
      ...(Number.isInteger(beat?.beatInBar) ? { beatInBar: beat.beatInBar } : {}),
    });
  }
  normalized.sort((a, b) => a.time - b.time || a.id.localeCompare(b.id));
  return { ok: errors.length === 0, errors, beats: normalized };
}

export function normalizeEnergySections(sections, { fingerprint, durationSeconds } = {}) {
  const errors = [];
  if (sections === undefined || sections === null) return { ok: true, errors: [], sections: [] };
  if (!Array.isArray(sections)) {
    return { ok: false, errors: [error('invalid_schema', 'energySections must be an array', 'energySections')], sections: [] };
  }
  if (sections.length > MAX_ENERGY_SECTIONS) {
    errors.push(error('bound_exceeded', `energySections allows at most ${MAX_ENERGY_SECTIONS} sections`, 'energySections'));
  }
  const normalized = [];
  for (const [i, section] of sections.slice(0, MAX_ENERGY_SECTIONS).entries()) {
    const path = `energySections[${i}]`;
    if (!validInterval(section?.start, section?.end)) {
      errors.push(error('invalid_schema', `${path} must have finite start < end, start >= 0`, path));
      continue;
    }
    if (isFiniteNumber(durationSeconds) && section.end > durationSeconds + 0.05) {
      errors.push(error('interval_out_of_range', `${path} ends past the track duration`, path));
    }
    const id = typeof section.id === 'string' && EVIDENCE_ID.test(section.id)
      ? section.id
      : (typeof fingerprint === 'string' && fingerprint
        ? mintEnergySectionEvidenceId(fingerprint, section.start, section.end, i)
        : null);
    if (!id) {
      errors.push(error('missing_evidence_id', `${path} needs an ev_ id or a music fingerprint to mint one`, path));
      continue;
    }
    const energy = isFiniteNumber(section.energy) ? round3(clamp01(section.energy)) : 0.5;
    const label = ENERGY_SECTION_LABELS.includes(section.label) ? section.label : 'body';
    normalized.push({
      id,
      start: round3(section.start),
      end: round3(section.end),
      energy,
      label,
    });
  }
  return { ok: errors.length === 0, errors, sections: normalized };
}

function nearestBeat(time, beats) {
  let best = null;
  let bestDelta = Infinity;
  for (const beat of beats) {
    const delta = Math.abs(beat.time - time);
    if (delta < bestDelta - 1e-12 || (Math.abs(delta - bestDelta) <= 1e-12 && beat.time < (best?.time ?? Infinity))) {
      best = beat;
      bestDelta = delta;
    }
  }
  return best ? { beat: best, delta: bestDelta } : null;
}

function shotBoundariesFromVideo({ videoIndex, videoBrief }) {
  if (videoBrief && Array.isArray(videoBrief.shotCues)) {
    return videoBrief.shotCues.map(cue => ({
      time: cue.time,
      kind: cue.kind === 'start' ? 'start' : 'shot_change',
      evidenceIds: uniqueIds(cue.evidenceIds || []),
    }));
  }
  if (videoIndex && Array.isArray(videoIndex.shots)) {
    return videoIndex.shots.map((shot, i) => ({
      time: shot.start,
      kind: i === 0 ? 'start' : 'shot_change',
      evidenceIds: uniqueIds([shot.id]),
    }));
  }
  return [];
}

/**
 * Map a music beat grid + energy sections onto video shot boundaries.
 * A shot boundary within `snapToleranceSeconds` of a beat snaps to that beat;
 * otherwise the cue stays on the shot time and is marked unsnapped.
 *
 * @returns {{ ok: true, plan: object } | { ok: false, errors: object[] }}
 */
export function buildMusicToVideoCues(request) {
  const shape = validateMusicToVideoAlignRequest(request);
  if (!shape.ok) return shape;

  const tolerance = isFiniteNumber(request.snapToleranceSeconds)
    ? request.snapToleranceSeconds
    : DEFAULT_SNAP_TOLERANCE_SECONDS;
  const videoDuration = isFiniteNumber(request.videoBrief?.durationSeconds)
    ? request.videoBrief.durationSeconds
    : indexDuration(request.videoIndex);
  const musicDuration = request.music.durationSeconds;
  const duration = round3(Math.min(
    videoDuration ?? musicDuration,
    musicDuration,
  ));

  const beatNorm = normalizeBeatGrid(request.music.beats, {
    fingerprint: request.music.fingerprint,
    durationSeconds: musicDuration,
  });
  if (!beatNorm.ok) return { ok: false, errors: beatNorm.errors };
  const sectionNorm = normalizeEnergySections(request.music.energySections, {
    fingerprint: request.music.fingerprint,
    durationSeconds: musicDuration,
  });
  if (!sectionNorm.ok) return { ok: false, errors: sectionNorm.errors };

  const beats = beatNorm.beats;
  const boundaries = shotBoundariesFromVideo(request);
  const cues = [];
  const seenTimes = new Set();

  const pushCue = (cue) => {
    const key = round3(cue.time).toFixed(3);
    if (seenTimes.has(key)) {
      const existing = cues.find(item => round3(item.time).toFixed(3) === key);
      if (existing) {
        existing.evidenceIds = uniqueIds([...existing.evidenceIds, ...cue.evidenceIds]);
        if (cue.snappedTo === 'beat') existing.snappedTo = 'beat';
      }
      return;
    }
    if (cues.length >= MAX_CUT_CUES) return;
    seenTimes.add(key);
    cues.push(cue);
  };

  for (const boundary of boundaries) {
    if (!isFiniteNumber(boundary.time) || boundary.time < 0) continue;
    if (boundary.time > duration + 0.05) continue;
    const nearest = nearestBeat(boundary.time, beats);
    const snapped = nearest && nearest.delta <= tolerance + 1e-9;
    const time = round3(snapped ? nearest.beat.time : boundary.time);
    pushCue({
      time,
      sourceTime: round3(boundary.time),
      kind: boundary.kind,
      snappedTo: snapped ? 'beat' : 'none',
      snapDeltaSeconds: snapped ? round3(nearest.delta) : (nearest ? round3(nearest.delta) : null),
      beatId: snapped ? nearest.beat.id : null,
      evidenceIds: uniqueIds([
        ...boundary.evidenceIds,
        ...(snapped ? [nearest.beat.id] : []),
      ]),
    });
  }

  for (const section of sectionNorm.sections) {
    if (section.start > duration + 0.05) continue;
    const nearest = nearestBeat(section.start, beats);
    const snapped = nearest && nearest.delta <= tolerance + 1e-9;
    const time = round3(snapped ? nearest.beat.time : section.start);
    pushCue({
      time,
      sourceTime: round3(section.start),
      kind: 'section',
      snappedTo: snapped ? 'beat' : 'section',
      snapDeltaSeconds: snapped ? round3(nearest.delta) : 0,
      beatId: snapped ? nearest.beat.id : null,
      evidenceIds: uniqueIds([section.id, ...(snapped ? [nearest.beat.id] : [])]),
      energy: section.energy,
      label: section.label,
    });
  }

  cues.sort((a, b) => a.time - b.time || a.kind.localeCompare(b.kind));

  const unsnappedShotCues = cues.filter(cue => (cue.kind === 'shot_change' || cue.kind === 'start') && cue.snappedTo === 'none');
  const citedEvidenceIds = uniqueIds([
    ...cues.flatMap(cue => cue.evidenceIds),
    ...beats.map(beat => beat.id),
    ...sectionNorm.sections.map(section => section.id),
    ...(request.videoBrief?.citedEvidenceIds || []),
  ]);

  const videoStatus = request.videoIndex?.status || request.videoBrief?.indexStatus || 'complete';
  const plan = {
    schemaVersion: ADAPTIVE_SCORING_SCHEMA_VERSION,
    direction: 'music_to_video',
    videoAssetId: request.videoIndex?.assetId || request.videoBrief?.assetId,
    musicAssetId: request.music.assetId,
    durationSeconds: duration,
    snapToleranceSeconds: round3(tolerance),
    beatCount: beats.length,
    cues,
    unsnappedShotCues: unsnappedShotCues.map(cue => ({
      time: cue.time,
      sourceTime: cue.sourceTime,
      evidenceIds: cue.evidenceIds,
    })),
    citedEvidenceIds,
    status: videoStatus === 'failed' || beats.length === 0 ? 'partial' : (videoStatus === 'partial' ? 'partial' : 'complete'),
  };

  const planCheck = validateAdaptiveCutCuePlan(plan);
  if (!planCheck.ok) return planCheck;
  return { ok: true, plan };
}

export function buildVideoToMusicRequest(index, extras = {}) {
  const built = buildAdaptiveScoreBrief(index, extras);
  if (!built.ok) return built;
  const request = {
    schemaVersion: ADAPTIVE_SCORING_SCHEMA_VERSION,
    direction: 'video_to_music',
    brief: built.brief,
    ...(extras.style !== undefined ? { style: extras.style } : {}),
    ...(extras.mood !== undefined ? { mood: extras.mood } : {}),
    ...(extras.tempoHint !== undefined ? { tempoHint: extras.tempoHint } : {}),
    ...(extras.seed !== undefined ? { seed: extras.seed } : {}),
    ...(extras.durationSeconds !== undefined ? { durationSeconds: extras.durationSeconds } : {}),
  };
  const check = validateVideoToMusicScoreRequest(request);
  if (!check.ok) return check;
  return { ok: true, request };
}

export function buildMusicToVideoAlignRequest({
  videoIndex,
  videoBrief,
  music,
  snapToleranceSeconds,
  seed,
} = {}) {
  const request = {
    schemaVersion: ADAPTIVE_SCORING_SCHEMA_VERSION,
    direction: 'music_to_video',
    ...(videoIndex ? { videoIndex } : {}),
    ...(videoBrief ? { videoBrief } : {}),
    music,
    ...(snapToleranceSeconds !== undefined ? { snapToleranceSeconds } : {}),
    ...(seed !== undefined ? { seed } : {}),
  };
  const check = validateMusicToVideoAlignRequest(request);
  if (!check.ok) return check;
  return { ok: true, request };
}

function checkEvidenceIds(ids, path, errors, { min = 0 } = {}) {
  if (!Array.isArray(ids)) {
    errors.push(error('invalid_schema', `${path} must be an array of evidence ids`, path));
    return;
  }
  if (ids.length < min) {
    errors.push(error('missing_evidence_id', `${path} must cite at least ${min} evidence id`, path));
  }
  for (const [i, id] of ids.entries()) {
    if (typeof id !== 'string' || !EVIDENCE_ID.test(id)) {
      errors.push(error('missing_evidence_id', `${path}[${i}] must be an ev_ evidence id`, `${path}[${i}]`));
    }
  }
}

function checkSchemaVersion(value, path, errors) {
  if (value !== ADAPTIVE_SCORING_SCHEMA_VERSION) {
    errors.push(error('invalid_schema', `${path} must be ${ADAPTIVE_SCORING_SCHEMA_VERSION}`, path));
  }
}

export function validateAdaptiveScoreBrief(brief) {
  const errors = [];
  if (!isPlainObject(brief)) return result([error('invalid_schema', 'brief must be an object')]);
  checkSchemaVersion(brief.schemaVersion, 'brief.schemaVersion', errors);
  if (typeof brief.assetId !== 'string' || !brief.assetId || brief.assetId.length > MAX_ID_LENGTH) {
    errors.push(error('invalid_schema', 'brief.assetId must be a non-empty string', 'brief.assetId'));
  }
  if (typeof brief.fingerprint !== 'string' || !brief.fingerprint || brief.fingerprint.length > MAX_ID_LENGTH) {
    errors.push(error('invalid_schema', 'brief.fingerprint must be a non-empty string', 'brief.fingerprint'));
  }
  if (!isFiniteNumber(brief.durationSeconds) || brief.durationSeconds <= 0) {
    errors.push(error('invalid_schema', 'brief.durationSeconds must be a positive number', 'brief.durationSeconds'));
  }
  if (typeof brief.hasAudio !== 'boolean') {
    errors.push(error('invalid_schema', 'brief.hasAudio must be a boolean', 'brief.hasAudio'));
  }
  if (!['complete', 'partial', 'failed'].includes(brief.indexStatus)) {
    errors.push(error('invalid_schema', 'brief.indexStatus must be complete, partial, or failed', 'brief.indexStatus'));
  }
  if (!Array.isArray(brief.energyCurve)) {
    errors.push(error('invalid_schema', 'brief.energyCurve must be an array', 'brief.energyCurve'));
  } else {
    if (brief.energyCurve.length > MAX_ENERGY_POINTS) {
      errors.push(error('bound_exceeded', `brief.energyCurve allows at most ${MAX_ENERGY_POINTS} points`, 'brief.energyCurve'));
    }
    for (const [i, point] of brief.energyCurve.entries()) {
      const path = `brief.energyCurve[${i}]`;
      if (!isFiniteNumber(point?.t) || point.t < 0) errors.push(error('invalid_schema', `${path}.t must be a number >= 0`, path));
      if (!isFiniteNumber(point?.energy) || point.energy < 0 || point.energy > 1) {
        errors.push(error('invalid_schema', `${path}.energy must be 0..1`, path));
      }
      checkEvidenceIds(point?.evidenceIds, `${path}.evidenceIds`, errors);
    }
  }
  if (brief.loudnessTargets !== null) {
    const lt = brief.loudnessTargets;
    if (!isPlainObject(lt)) {
      errors.push(error('invalid_schema', 'brief.loudnessTargets must be an object or null', 'brief.loudnessTargets'));
    } else {
      if (!isFiniteNumber(lt.integratedLufs)) {
        errors.push(error('invalid_schema', 'brief.loudnessTargets.integratedLufs must be a number', 'brief.loudnessTargets.integratedLufs'));
      }
      checkEvidenceIds(lt.evidenceIds, 'brief.loudnessTargets.evidenceIds', errors);
    }
  }
  const checkWindows = (items, path, max) => {
    if (!Array.isArray(items)) {
      errors.push(error('invalid_schema', `${path} must be an array`, path));
      return;
    }
    if (items.length > max) errors.push(error('bound_exceeded', `${path} allows at most ${max} items`, path));
    for (const [i, item] of items.entries()) {
      const itemPath = `${path}[${i}]`;
      if (!validInterval(item?.start, item?.end)) {
        errors.push(error('invalid_schema', `${itemPath} must have finite start < end, start >= 0`, itemPath));
      }
      checkEvidenceIds(item?.evidenceIds, `${itemPath}.evidenceIds`, errors, { min: 1 });
    }
  };
  if (!Array.isArray(brief.shotCues)) {
    errors.push(error('invalid_schema', 'brief.shotCues must be an array', 'brief.shotCues'));
  } else {
    if (brief.shotCues.length > MAX_SHOT_CUES) {
      errors.push(error('bound_exceeded', `brief.shotCues allows at most ${MAX_SHOT_CUES} cues`, 'brief.shotCues'));
    }
    for (const [i, cue] of brief.shotCues.entries()) {
      const path = `brief.shotCues[${i}]`;
      if (!isFiniteNumber(cue?.time) || cue.time < 0) errors.push(error('invalid_schema', `${path}.time must be a number >= 0`, path));
      checkEvidenceIds(cue?.evidenceIds, `${path}.evidenceIds`, errors, { min: 1 });
    }
  }
  checkWindows(brief.silencePockets, 'brief.silencePockets', MAX_SILENCE_POCKETS);
  checkWindows(brief.duckingWindows, 'brief.duckingWindows', MAX_DUCKING_WINDOWS);
  checkEvidenceIds(brief.citedEvidenceIds, 'brief.citedEvidenceIds', errors);
  if (Array.isArray(brief.citedEvidenceIds) && brief.citedEvidenceIds.length > MAX_CITED_EVIDENCE_IDS) {
    errors.push(error('bound_exceeded', `brief.citedEvidenceIds allows at most ${MAX_CITED_EVIDENCE_IDS} ids`, 'brief.citedEvidenceIds'));
  }
  if (briefLeaksIndex(brief)) {
    errors.push(error('context_leak', 'brief must not carry transcript text or a raw MediaIndex dump', 'brief'));
  }
  return result(errors);
}

export function validateVideoToMusicScoreRequest(request) {
  const errors = [];
  if (!isPlainObject(request)) return result([error('invalid_schema', 'request must be an object')]);
  checkSchemaVersion(request.schemaVersion, 'schemaVersion', errors);
  if (request.direction !== 'video_to_music') {
    errors.push(error('invalid_schema', 'direction must be video_to_music', 'direction'));
  }
  const briefCheck = validateAdaptiveScoreBrief(request.brief);
  if (!briefCheck.ok) errors.push(...briefCheck.errors);
  if (request.style !== undefined && !SOUNDTRACK_STYLES.includes(request.style)) {
    errors.push(error('invalid_schema', `style must be one of ${SOUNDTRACK_STYLES.join(', ')}`, 'style'));
  }
  if (request.mood !== undefined && (typeof request.mood !== 'string' || request.mood.length > MAX_MOOD_LENGTH)) {
    errors.push(error('invalid_schema', `mood must be a string up to ${MAX_MOOD_LENGTH} characters`, 'mood'));
  }
  if (request.tempoHint !== undefined && (!isFiniteNumber(request.tempoHint) || request.tempoHint < 40 || request.tempoHint > 200)) {
    errors.push(error('invalid_schema', 'tempoHint must be a number from 40 to 200', 'tempoHint'));
  }
  if (request.seed !== undefined && !(
    (typeof request.seed === 'string' && request.seed.length > 0 && request.seed.length <= MAX_SEED_LENGTH)
    || (typeof request.seed === 'number' && Number.isFinite(request.seed))
  )) {
    errors.push(error('invalid_schema', 'seed must be a non-empty string or a finite number', 'seed'));
  }
  if (request.durationSeconds !== undefined && (!isFiniteNumber(request.durationSeconds) || request.durationSeconds <= 0)) {
    errors.push(error('invalid_schema', 'durationSeconds must be a positive number', 'durationSeconds'));
  }
  return result(errors);
}

export function validateMusicToVideoAlignRequest(request) {
  const errors = [];
  if (!isPlainObject(request)) return result([error('invalid_schema', 'request must be an object')]);
  checkSchemaVersion(request.schemaVersion, 'schemaVersion', errors);
  if (request.direction !== 'music_to_video') {
    errors.push(error('invalid_schema', 'direction must be music_to_video', 'direction'));
  }
  if (!request.videoIndex && !request.videoBrief) {
    errors.push(error('invalid_schema', 'videoIndex or videoBrief is required', 'videoIndex'));
  }
  if (request.videoIndex) {
    const indexErrors = validateMediaIndex(request.videoIndex);
    if (indexErrors.length) errors.push(...indexErrors.map(message => error('invalid_index', message, 'videoIndex')));
  }
  if (request.videoBrief) {
    const briefCheck = validateAdaptiveScoreBrief(request.videoBrief);
    if (!briefCheck.ok) errors.push(...briefCheck.errors.map(item => ({ ...item, path: item.path ? `videoBrief.${item.path.replace(/^brief\./, '')}` : 'videoBrief' })));
  }
  if (!isPlainObject(request.music)) {
    errors.push(error('invalid_schema', 'music must be an object', 'music'));
  } else {
    if (typeof request.music.assetId !== 'string' || !request.music.assetId) {
      errors.push(error('invalid_schema', 'music.assetId must be a non-empty string', 'music.assetId'));
    }
    if (!isFiniteNumber(request.music.durationSeconds) || request.music.durationSeconds <= 0) {
      errors.push(error('invalid_schema', 'music.durationSeconds must be a positive number', 'music.durationSeconds'));
    }
    if (!Array.isArray(request.music.beats)) {
      errors.push(error('invalid_schema', 'music.beats must be an array', 'music.beats'));
    } else if (request.music.beats.length > MAX_BEATS) {
      errors.push(error('bound_exceeded', `music.beats allows at most ${MAX_BEATS} beats`, 'music.beats'));
    }
    if (request.music.fingerprint !== undefined
      && (typeof request.music.fingerprint !== 'string' || !request.music.fingerprint)) {
      errors.push(error('invalid_schema', 'music.fingerprint must be a non-empty string when present', 'music.fingerprint'));
    }
  }
  if (request.snapToleranceSeconds !== undefined
    && (!isFiniteNumber(request.snapToleranceSeconds) || request.snapToleranceSeconds < 0 || request.snapToleranceSeconds > 1)) {
    errors.push(error('invalid_schema', 'snapToleranceSeconds must be a number from 0 to 1', 'snapToleranceSeconds'));
  }
  return result(errors);
}

export function validateAdaptiveCutCuePlan(plan) {
  const errors = [];
  if (!isPlainObject(plan)) return result([error('invalid_schema', 'plan must be an object')]);
  checkSchemaVersion(plan.schemaVersion, 'schemaVersion', errors);
  if (plan.direction !== 'music_to_video') {
    errors.push(error('invalid_schema', 'direction must be music_to_video', 'direction'));
  }
  if (typeof plan.videoAssetId !== 'string' || !plan.videoAssetId) {
    errors.push(error('invalid_schema', 'videoAssetId must be a non-empty string', 'videoAssetId'));
  }
  if (typeof plan.musicAssetId !== 'string' || !plan.musicAssetId) {
    errors.push(error('invalid_schema', 'musicAssetId must be a non-empty string', 'musicAssetId'));
  }
  if (!isFiniteNumber(plan.durationSeconds) || plan.durationSeconds <= 0) {
    errors.push(error('invalid_schema', 'durationSeconds must be a positive number', 'durationSeconds'));
  }
  if (!isFiniteNumber(plan.snapToleranceSeconds) || plan.snapToleranceSeconds < 0) {
    errors.push(error('invalid_schema', 'snapToleranceSeconds must be a number >= 0', 'snapToleranceSeconds'));
  }
  if (!Array.isArray(plan.cues)) {
    errors.push(error('invalid_schema', 'cues must be an array', 'cues'));
  } else {
    if (plan.cues.length > MAX_CUT_CUES) {
      errors.push(error('bound_exceeded', `cues allows at most ${MAX_CUT_CUES} cues`, 'cues'));
    }
    for (const [i, cue] of plan.cues.entries()) {
      const path = `cues[${i}]`;
      if (!isFiniteNumber(cue?.time) || cue.time < 0) errors.push(error('invalid_schema', `${path}.time must be a number >= 0`, path));
      if (!CUE_KINDS.includes(cue?.kind)) errors.push(error('invalid_schema', `${path}.kind is invalid`, path));
      if (!SNAP_TARGETS.includes(cue?.snappedTo)) errors.push(error('invalid_schema', `${path}.snappedTo is invalid`, path));
      checkEvidenceIds(cue?.evidenceIds, `${path}.evidenceIds`, errors, { min: 1 });
    }
  }
  checkEvidenceIds(plan.citedEvidenceIds, 'citedEvidenceIds', errors);
  if (!['complete', 'partial', 'failed'].includes(plan.status)) {
    errors.push(error('invalid_schema', 'status must be complete, partial, or failed', 'status'));
  }
  if (briefLeaksIndex(plan)) {
    errors.push(error('context_leak', 'plan must not carry transcript text or a raw MediaIndex dump', 'plan'));
  }
  return result(errors);
}

export function validateVideoToMusicScoreResult(score) {
  const errors = [];
  if (!isPlainObject(score)) return result([error('invalid_schema', 'score must be an object')]);
  checkSchemaVersion(score.schemaVersion, 'schemaVersion', errors);
  if (score.direction !== 'video_to_music') {
    errors.push(error('invalid_schema', 'direction must be video_to_music', 'direction'));
  }
  if (typeof score.assetId !== 'string' || !score.assetId) {
    errors.push(error('invalid_schema', 'assetId must be a non-empty string', 'assetId'));
  }
  if (!isFiniteNumber(score.durationSeconds) || score.durationSeconds <= 0) {
    errors.push(error('invalid_schema', 'durationSeconds must be a positive number', 'durationSeconds'));
  }
  if (!isFiniteNumber(score.tempoBpm) || score.tempoBpm < 40 || score.tempoBpm > 200) {
    errors.push(error('invalid_schema', 'tempoBpm must be a number from 40 to 200', 'tempoBpm'));
  }
  if (!SOUNDTRACK_STYLES.includes(score.style)) {
    errors.push(error('invalid_schema', `style must be one of ${SOUNDTRACK_STYLES.join(', ')}`, 'style'));
  }
  if (!Array.isArray(score.sections) || score.sections.length < 1) {
    errors.push(error('invalid_schema', 'sections must be a non-empty array', 'sections'));
  } else {
    if (score.sections.length > MAX_SCORE_SECTIONS) {
      errors.push(error('bound_exceeded', `sections allows at most ${MAX_SCORE_SECTIONS} sections`, 'sections'));
    }
    for (const [i, section] of score.sections.entries()) {
      const path = `sections[${i}]`;
      if (!validInterval(section?.start, section?.end)) {
        errors.push(error('invalid_schema', `${path} must have finite start < end, start >= 0`, path));
      }
      if (!SCORE_SECTION_ROLES.includes(section?.role)) {
        errors.push(error('invalid_schema', `${path}.role is invalid`, path));
      }
      checkEvidenceIds(section?.evidenceIds, `${path}.evidenceIds`, errors);
    }
  }
  if (!Array.isArray(score.hitPoints)) {
    errors.push(error('invalid_schema', 'hitPoints must be an array', 'hitPoints'));
  } else if (score.hitPoints.length > MAX_HIT_POINTS) {
    errors.push(error('bound_exceeded', `hitPoints allows at most ${MAX_HIT_POINTS} points`, 'hitPoints'));
  }
  checkEvidenceIds(score.citedEvidenceIds, 'citedEvidenceIds', errors);
  if (briefLeaksIndex(score)) {
    errors.push(error('context_leak', 'score must not carry transcript text or a raw MediaIndex dump', 'score'));
  }
  return result(errors);
}

/**
 * True when a model-facing payload contains transcript text or a raw index dump.
 * Adaptive briefs cite evidence IDs and intervals only.
 */
export function briefLeaksIndex(payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  if (/"transcript"\s*:\s*\[/.test(text)) return true;
  if (/"shots"\s*:\s*\[/.test(text) && /"silences"\s*:/.test(text)) return true;
  if (/"labels"\s*:\s*\[/.test(text) || /"animals"\s*:\s*\[/.test(text)) return true;
  if (/"faces"\s*:\s*\[/.test(text) || /"people"\s*:\s*\[/.test(text)) return true;
  return false;
}

/** Soundtrack duration clamp used by the mock scorer and documented for GBK. */
export function clampScoreDuration(seconds) {
  if (!isFiniteNumber(seconds) || seconds <= 0) return SOUNDTRACK_MIN_SECONDS;
  return Math.round(clamp(seconds, SOUNDTRACK_MIN_SECONDS, SOUNDTRACK_MAX_SECONDS));
}
