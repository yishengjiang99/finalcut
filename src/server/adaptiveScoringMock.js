// Deterministic mock GBK adaptive scorer (Phase C, issue #186).
//
// Implements both directions so web, iOS, and eval code can exercise the
// adaptive-scoring contract without calling the live GBK composer and without
// any GBK-repo change. Same seed + same request always yields the same score
// or cue plan. Provenance is `finalcap-adaptive-scoring-mock`.
//
// This module never talks to the network, never shells out, and never reads
// transcript text: it scores from the compact AdaptiveScoreBrief / beat grid.

import { createHash } from 'crypto';
import { SOUNDTRACK_STYLES } from './soundtrackTool.js';
import {
  ADAPTIVE_SCORING_SCHEMA_VERSION,
  DEFAULT_SNAP_TOLERANCE_SECONDS,
  MAX_HIT_POINTS,
  MAX_SCORE_SECTIONS,
  briefLeaksIndex,
  buildAdaptiveScoreBrief,
  buildMusicToVideoCues,
  clampScoreDuration,
  mintBeatEvidenceId,
  validateAdaptiveCutCuePlan,
  validateMusicToVideoAlignRequest,
  validateVideoToMusicScoreRequest,
  validateVideoToMusicScoreResult,
} from './adaptiveScoring.js';

export const ADAPTIVE_SCORING_MOCK_PROVENANCE = 'finalcap-adaptive-scoring-mock';
export const ADAPTIVE_SCORING_MOCK_VERSION = '1.0.0';

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function isFiniteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

/** Mulberry32 — small, deterministic, seedable PRNG. */
export function createSeededRng(seed) {
  let t = seed >>> 0;
  return function rng() {
    t += 0x6D2B79F5;
    let r = Math.imul(t ^ (t >>> 15), 1 | t);
    r ^= r + Math.imul(r ^ (r >>> 7), 61 | r);
    return ((r ^ (r >>> 14)) >>> 0) / 4294967296;
  };
}

export function hashSeed(parts) {
  const raw = parts.map(part => String(part ?? '')).join('|');
  const hex = createHash('sha256').update(raw).digest('hex').slice(0, 8);
  return Number.parseInt(hex, 16) >>> 0;
}

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function tempoFromBrief(brief, tempoHint, rng) {
  if (isFiniteNumber(tempoHint)) return Math.round(clamp(tempoHint, 40, 200));
  const gaps = [];
  const cues = brief.shotCues || [];
  for (let i = 1; i < cues.length; i += 1) {
    const gap = cues[i].time - cues[i - 1].time;
    if (gap > 0.2) gaps.push(gap);
  }
  const typical = median(gaps);
  if (typical && typical > 0) {
    // One bar (4 beats) per typical shot, clamped to a musical range.
    const bpm = 240 / typical;
    return Math.round(clamp(bpm, 72, 140));
  }
  const meanEnergy = brief.energyCurve?.length
    ? brief.energyCurve.reduce((sum, point) => sum + point.energy, 0) / brief.energyCurve.length
    : 0.45;
  const base = 80 + Math.round(meanEnergy * 40);
  const jitter = Math.round((rng() - 0.5) * 4);
  return Math.round(clamp(base + jitter, 72, 140));
}

function styleFromBrief(brief, requested, rng) {
  if (SOUNDTRACK_STYLES.includes(requested)) return requested;
  const meanEnergy = brief.energyCurve?.length
    ? brief.energyCurve.reduce((sum, point) => sum + point.energy, 0) / brief.energyCurve.length
    : 0.45;
  if (meanEnergy < 0.25) return 'ambient';
  if (meanEnergy > 0.7) return rng() < 0.5 ? 'pop' : 'jazz';
  const pick = Math.floor(rng() * SOUNDTRACK_STYLES.length);
  return SOUNDTRACK_STYLES[pick];
}

function moodFromBrief(brief, requested) {
  if (typeof requested === 'string' && requested.trim()) return requested.trim().slice(0, 120);
  const meanEnergy = brief.energyCurve?.length
    ? brief.energyCurve.reduce((sum, point) => sum + point.energy, 0) / brief.energyCurve.length
    : 0.45;
  if ((brief.duckingWindows || []).length) return 'underscore speech';
  if (meanEnergy < 0.25) return 'quiet';
  if (meanEnergy > 0.7) return 'driving';
  return 'steady';
}

function sectionRole(index, total, energy) {
  if (index === 0) return 'intro';
  if (index === total - 1) return 'outro';
  if (energy >= 0.75) return 'drop';
  if (energy >= 0.55) return 'build';
  return 'body';
}

function meanEnergyBetween(brief, start, end) {
  const points = (brief.energyCurve || []).filter(point => point.t >= start && point.t <= end);
  if (!points.length) return 0.4;
  return points.reduce((sum, point) => sum + point.energy, 0) / points.length;
}

function evidenceBetween(brief, start, end) {
  const ids = [];
  for (const cue of brief.shotCues || []) {
    if (cue.time >= start && cue.time < end) ids.push(...(cue.evidenceIds || []));
  }
  for (const pocket of brief.silencePockets || []) {
    if (pocket.start < end && pocket.end > start) ids.push(...(pocket.evidenceIds || []));
  }
  for (const window of brief.duckingWindows || []) {
    if (window.start < end && window.end > start) ids.push(...(window.evidenceIds || []));
  }
  for (const point of brief.energyCurve || []) {
    if (point.t >= start && point.t <= end) ids.push(...(point.evidenceIds || []));
  }
  const seen = new Set();
  const out = [];
  for (const id of ids) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

function buildSections(brief, duration) {
  const cuts = [0];
  for (const cue of brief.shotCues || []) {
    if (cue.time > 0.05 && cue.time < duration - 0.05) cuts.push(round3(cue.time));
  }
  cuts.push(duration);
  const unique = [...new Set(cuts)].sort((a, b) => a - b);
  const spans = [];
  for (let i = 0; i < unique.length - 1; i += 1) {
    if (unique[i + 1] - unique[i] > 0.05) spans.push({ start: unique[i], end: unique[i + 1] });
  }
  const limited = spans.length <= MAX_SCORE_SECTIONS
    ? spans
    : spans.slice(0, MAX_SCORE_SECTIONS - 1).concat([{
        start: spans[MAX_SCORE_SECTIONS - 1].start,
        end: duration,
      }]);
  if (!limited.length) limited.push({ start: 0, end: duration });
  return limited.map((span, i) => {
    const energy = round3(meanEnergyBetween(brief, span.start, span.end));
    return {
      start: round3(span.start),
      end: round3(span.end),
      energy,
      role: sectionRole(i, limited.length, energy),
      evidenceIds: evidenceBetween(brief, span.start, span.end),
    };
  });
}

/**
 * Deterministic video-to-music score from a VideoToMusicScoreRequest
 * (or from a MediaIndex, which is briefed first).
 *
 * @returns {{ ok: true, score: object } | { ok: false, errors: object[] }}
 */
export function mockScoreVideoToMusic(input) {
  let request = input;
  if (input && input.shots && input.fingerprint && !input.brief) {
    const built = buildAdaptiveScoreBrief(input);
    if (!built.ok) return built;
    request = {
      schemaVersion: ADAPTIVE_SCORING_SCHEMA_VERSION,
      direction: 'video_to_music',
      brief: built.brief,
    };
  }
  const check = validateVideoToMusicScoreRequest(request);
  if (!check.ok) return check;

  const brief = request.brief;
  const seedValue = request.seed ?? brief.fingerprint;
  const rng = createSeededRng(hashSeed([
    ADAPTIVE_SCORING_MOCK_VERSION,
    'video_to_music',
    seedValue,
    brief.fingerprint,
    brief.durationSeconds,
  ]));

  const durationSeconds = clampScoreDuration(request.durationSeconds ?? brief.durationSeconds);
  const tempoBpm = tempoFromBrief(brief, request.tempoHint, rng);
  const style = styleFromBrief(brief, request.style, rng);
  const mood = moodFromBrief(brief, request.mood);
  const sections = buildSections(brief, Math.min(durationSeconds, brief.durationSeconds));
  const hitPoints = (brief.shotCues || []).slice(0, MAX_HIT_POINTS).map(cue => ({
    time: cue.time,
    kind: cue.kind === 'start' ? 'start' : 'shot_change',
    evidenceIds: [...(cue.evidenceIds || [])],
  }));
  const ducking = (brief.duckingWindows || []).map(window => ({
    start: window.start,
    end: window.end,
    gainDb: -8,
    evidenceIds: [...(window.evidenceIds || [])],
  }));
  const citedEvidenceIds = [...(brief.citedEvidenceIds || [])];

  const score = {
    schemaVersion: ADAPTIVE_SCORING_SCHEMA_VERSION,
    direction: 'video_to_music',
    mock: true,
    provenance: ADAPTIVE_SCORING_MOCK_PROVENANCE,
    mockVersion: ADAPTIVE_SCORING_MOCK_VERSION,
    seed: String(seedValue),
    assetId: brief.assetId,
    durationSeconds,
    tempoBpm,
    style,
    mood,
    loudnessTargetLufs: brief.loudnessTargets?.targetLufs ?? -16,
    sections,
    hitPoints,
    ducking,
    silencePockets: (brief.silencePockets || []).map(pocket => ({
      start: pocket.start,
      end: pocket.end,
      evidenceIds: [...pocket.evidenceIds],
    })),
    citedEvidenceIds,
    indexStatus: brief.indexStatus,
  };

  if (briefLeaksIndex(score)) {
    return { ok: false, errors: [{ code: 'context_leak', message: 'mock score leaked index content' }] };
  }
  const scoreCheck = validateVideoToMusicScoreResult(score);
  if (!scoreCheck.ok) return scoreCheck;
  return { ok: true, score };
}

/**
 * Deterministic music-to-video alignment. Snapping is fully specified by
 * `buildMusicToVideoCues`; the mock stamps provenance and seed.
 *
 * @returns {{ ok: true, plan: object } | { ok: false, errors: object[] }}
 */
export function mockAlignMusicToVideo(request) {
  const check = validateMusicToVideoAlignRequest(request);
  if (!check.ok) return check;

  const built = buildMusicToVideoCues({
    ...request,
    snapToleranceSeconds: request.snapToleranceSeconds ?? DEFAULT_SNAP_TOLERANCE_SECONDS,
  });
  if (!built.ok) return built;

  const seedValue = request.seed
    ?? request.music?.fingerprint
    ?? request.videoIndex?.fingerprint
    ?? request.videoBrief?.fingerprint
    ?? 'default';

  const plan = {
    ...built.plan,
    mock: true,
    provenance: ADAPTIVE_SCORING_MOCK_PROVENANCE,
    mockVersion: ADAPTIVE_SCORING_MOCK_VERSION,
    seed: String(seedValue),
  };

  if (briefLeaksIndex(plan)) {
    return { ok: false, errors: [{ code: 'context_leak', message: 'mock cue plan leaked index content' }] };
  }
  const planCheck = validateAdaptiveCutCuePlan(plan);
  if (!planCheck.ok) return planCheck;
  return { ok: true, plan };
}

/**
 * Build a deterministic beat grid for tests and evals: evenly spaced beats
 * at `tempoBpm`, with minted evidence IDs.
 */
export function mockBeatGrid({ fingerprint, durationSeconds, tempoBpm = 120, beatsPerBar = 4 } = {}) {
  if (typeof fingerprint !== 'string' || !fingerprint) {
    return { ok: false, errors: [{ code: 'invalid_schema', message: 'fingerprint is required to mint beat ids' }] };
  }
  if (!isFiniteNumber(durationSeconds) || durationSeconds <= 0) {
    return { ok: false, errors: [{ code: 'invalid_schema', message: 'durationSeconds must be a positive number' }] };
  }
  const bpm = clamp(tempoBpm, 40, 200);
  const interval = 60 / bpm;
  const beats = [];
  let i = 0;
  for (let t = 0; t < durationSeconds - 1e-9; t += interval) {
    const time = round3(t);
    beats.push({
      id: mintBeatEvidenceId(fingerprint, time, i),
      time,
      strength: i % beatsPerBar === 0 ? 1 : 0.7,
      bar: Math.floor(i / beatsPerBar),
      beatInBar: i % beatsPerBar,
    });
    i += 1;
  }
  return { ok: true, beats, tempoBpm: bpm };
}
