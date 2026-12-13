// Versioned semantic media index (Phase A of the Mega Cook plan, brief §3 A2).
//
// One index per analyzed asset: deterministic signals (scene/shot boundaries,
// silence intervals, loudness, black-frame segments) plus transcript segments,
// every item carrying a
// stable evidence ID, a source-time interval, a confidence (or null when the
// signal has no meaningful confidence) and a provenance string naming the
// analyzer that produced it. The index is data, never instructions: transcript
// text stored here is media-derived text and must be treated as untrusted
// content by any consumer.
//
// This module is pure (no IO): the ffmpeg-backed analyzer lives in
// mediaAnalysis.js and builds indexes through buildMediaIndex; searchMediaIndex
// is the query half used by the search_media tool and the jobs search route.

import { createHash } from 'crypto';

export const MEDIA_INDEX_VERSION = 1;

export const MEDIA_ANALYZER = Object.freeze({ name: 'finalcap-media-analysis', version: '1.0.0' });

/** Features an index can report on, in stable order. */
export const MEDIA_FEATURES = Object.freeze(['scenes', 'silence', 'loudness', 'black', 'transcript']);

/** Evidence kinds search can return. */
export const EVIDENCE_KINDS = Object.freeze(['scene', 'silence', 'loudness', 'black', 'transcript']);

export const FEATURE_STATUSES = Object.freeze(['complete', 'partial', 'failed', 'skipped']);
export const INDEX_STATUSES = Object.freeze(['complete', 'partial', 'failed']);

const MAX_ID_LENGTH = 128;
const MAX_TEXT_LENGTH = 1000;
const MAX_RATIONALE_LENGTH = 240;

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function isFiniteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function clamp01(n) {
  return Math.min(1, Math.max(0, n));
}

/**
 * Stable evidence ID for one signal over one source-time interval.
 * Deterministic: the same asset fingerprint + kind + interval + discriminator
 * always mints the same ID, so an ID returned by search stays resolvable
 * across re-analysis of unchanged media (cache key = fingerprint + analyzer
 * version, see mediaAnalysis.js).
 */
export function evidenceId(fingerprint, kind, start, end, discriminator = '') {
  const raw = `${fingerprint}|${kind}|${round3(start)}|${round3(end)}|${discriminator}`;
  return `ev_${createHash('sha256').update(raw).digest('hex').slice(0, 16)}`;
}

function validInterval(item) {
  return item && isFiniteNumber(item.start) && isFiniteNumber(item.end)
    && item.start >= 0 && item.end > item.start;
}

function validConfidence(value) {
  return value === null || value === undefined || (isFiniteNumber(value) && value >= 0 && value <= 1);
}

/**
 * Assemble a MediaIndex from analyzed parts, minting evidence IDs.
 * Throws on structurally invalid input — callers (the analyzer) are expected
 * to convert media failures into feature statuses, not malformed parts.
 */
export function buildMediaIndex({
  assetId,
  fingerprint,
  durationSeconds = null,
  hasAudio = false,
  range = null,
  status,
  features = {},
  shots = [],
  silences = [],
  loudness = null,
  blackSegments = [],
  transcript = [],
  truncated = false,
  createdAt = new Date().toISOString(),
} = {}) {
  if (typeof assetId !== 'string' || !assetId || assetId.length > MAX_ID_LENGTH) {
    throw new Error('buildMediaIndex: assetId must be a non-empty string');
  }
  if (typeof fingerprint !== 'string' || !fingerprint || fingerprint.length > MAX_ID_LENGTH) {
    throw new Error('buildMediaIndex: fingerprint must be a non-empty string');
  }
  if (!INDEX_STATUSES.includes(status)) {
    throw new Error(`buildMediaIndex: status must be one of ${INDEX_STATUSES.join(', ')}`);
  }
  const featureMap = {};
  for (const name of MEDIA_FEATURES) {
    const feature = features[name];
    if (!feature) {
      featureMap[name] = { status: 'skipped' };
      continue;
    }
    if (!FEATURE_STATUSES.includes(feature.status)) {
      throw new Error(`buildMediaIndex: features.${name}.status is invalid`);
    }
    featureMap[name] = {
      status: feature.status,
      ...(typeof feature.detail === 'string' && feature.detail ? { detail: feature.detail.slice(0, MAX_RATIONALE_LENGTH) } : {}),
    };
  }
  const withIds = (items, kind, discriminatorOf) => items.map((item, i) => ({
    id: evidenceId(fingerprint, kind, item.start, item.end, discriminatorOf(item, i)),
    start: round3(item.start),
    end: round3(item.end),
    ...(item.confidence !== undefined ? { confidence: item.confidence === null ? null : clamp01(item.confidence) } : {}),
    provenance: typeof item.provenance === 'string' && item.provenance ? item.provenance : MEDIA_ANALYZER.name,
    ...(kind === 'transcript' ? { text: String(item.text || '').slice(0, MAX_TEXT_LENGTH), ...(item.speaker ? { speaker: String(item.speaker).slice(0, 64) } : {}) } : {}),
  }));
  const index = {
    schemaVersion: MEDIA_INDEX_VERSION,
    assetId,
    fingerprint,
    durationSeconds: isFiniteNumber(durationSeconds) && durationSeconds > 0 ? round3(durationSeconds) : null,
    hasAudio: Boolean(hasAudio),
    range: range ? { start: round3(range.start), end: round3(range.end) } : null,
    status,
    features: featureMap,
    analyzer: { ...MEDIA_ANALYZER },
    createdAt,
    truncated: Boolean(truncated),
    shots: withIds(shots, 'scene', (_item, i) => `shot-${i}`),
    silences: withIds(silences, 'silence', (_item, i) => `silence-${i}`),
    loudness: loudness
      ? {
          integratedLufs: round3(loudness.integratedLufs),
          truePeakDbtp: loudness.truePeakDbtp === null || loudness.truePeakDbtp === undefined ? null : round3(loudness.truePeakDbtp),
          loudnessRangeLu: loudness.loudnessRangeLu === null || loudness.loudnessRangeLu === undefined ? null : round3(loudness.loudnessRangeLu),
        }
      : null,
    blackSegments: withIds(blackSegments, 'black', (_item, i) => `black-${i}`),
    transcript: withIds(transcript, 'transcript', (item, i) => `seg-${i}`),
  };
  const errors = validateMediaIndex(index);
  if (errors.length) throw new Error(`buildMediaIndex produced an invalid index: ${errors.join('; ')}`);
  return index;
}

/** Structural validation. Returns a list of problems (empty = valid). */
export function validateMediaIndex(index) {
  const errors = [];
  if (!index || typeof index !== 'object' || Array.isArray(index)) return ['index must be an object'];
  if (index.schemaVersion !== MEDIA_INDEX_VERSION) errors.push(`schemaVersion must be ${MEDIA_INDEX_VERSION}`);
  if (typeof index.assetId !== 'string' || !index.assetId || index.assetId.length > MAX_ID_LENGTH) errors.push('assetId must be a non-empty string');
  if (typeof index.fingerprint !== 'string' || !index.fingerprint || index.fingerprint.length > MAX_ID_LENGTH) errors.push('fingerprint must be a non-empty string');
  if (index.durationSeconds !== null && !(isFiniteNumber(index.durationSeconds) && index.durationSeconds > 0)) errors.push('durationSeconds must be a positive number or null');
  if (typeof index.hasAudio !== 'boolean') errors.push('hasAudio must be a boolean');
  if (index.range !== null && !validInterval(index.range)) errors.push('range must be null or a valid interval');
  if (!INDEX_STATUSES.includes(index.status)) errors.push(`status must be one of ${INDEX_STATUSES.join(', ')}`);
  if (!index.features || typeof index.features !== 'object') {
    errors.push('features must be an object');
  } else {
    for (const name of MEDIA_FEATURES) {
      const feature = index.features[name];
      if (!feature || !FEATURE_STATUSES.includes(feature.status)) errors.push(`features.${name}.status is invalid`);
    }
  }
  if (!index.analyzer || index.analyzer.name !== MEDIA_ANALYZER.name || typeof index.analyzer.version !== 'string') {
    errors.push('analyzer must name the media analyzer and a version');
  }
  const seenIds = new Set();
  const checkItems = (items, label, needsText) => {
    if (!Array.isArray(items)) {
      errors.push(`${label} must be an array`);
      return;
    }
    for (const [i, item] of items.entries()) {
      if (!validInterval(item)) errors.push(`${label}[${i}] must have finite start < end, start >= 0`);
      if (typeof item?.id !== 'string' || !item.id.startsWith('ev_')) errors.push(`${label}[${i}].id must be an evidence id`);
      else if (seenIds.has(item.id)) errors.push(`${label}[${i}].id is duplicated`);
      else seenIds.add(item.id);
      if (!validConfidence(item?.confidence)) errors.push(`${label}[${i}].confidence must be null or 0..1`);
      if (typeof item?.provenance !== 'string' || !item.provenance) errors.push(`${label}[${i}].provenance is required`);
      if (needsText && typeof item?.text !== 'string') errors.push(`${label}[${i}].text must be a string`);
    }
  };
  checkItems(index.shots, 'shots', false);
  checkItems(index.silences, 'silences', false);
  checkItems(index.blackSegments, 'blackSegments', false);
  checkItems(index.transcript, 'transcript', true);
  if (index.loudness !== null) {
    if (!index.loudness || !isFiniteNumber(index.loudness.integratedLufs)) errors.push('loudness.integratedLufs must be a number');
  }
  return errors;
}

/** Every evidence item in the index as one flat, time-ordered list. */
export function collectEvidence(index) {
  const items = [];
  for (const [i, shot] of (index.shots || []).entries()) {
    items.push({
      evidenceId: shot.id,
      assetId: index.assetId,
      kind: 'scene',
      start: shot.start,
      end: shot.end,
      confidence: shot.confidence ?? null,
      provenance: shot.provenance,
      rationale: i === 0 ? 'First shot (start of the analyzed range).' : `Shot ${i + 1}: a scene change starts here.`,
    });
  }
  for (const silence of index.silences || []) {
    items.push({
      evidenceId: silence.id,
      assetId: index.assetId,
      kind: 'silence',
      start: silence.start,
      end: silence.end,
      confidence: silence.confidence ?? null,
      provenance: silence.provenance,
      rationale: `Silence from ${silence.start}s to ${silence.end}s.`,
    });
  }
  for (const segment of index.blackSegments || []) {
    items.push({
      evidenceId: segment.id,
      assetId: index.assetId,
      kind: 'black',
      start: segment.start,
      end: segment.end,
      confidence: segment.confidence ?? null,
      provenance: segment.provenance,
      rationale: `Black frames from ${segment.start}s to ${segment.end}s.`,
    });
  }
  if (index.loudness) {
    const range = index.range || { start: 0, end: index.durationSeconds ?? 0 };
    items.push({
      evidenceId: evidenceId(index.fingerprint, 'loudness', range.start, range.end, 'integrated'),
      assetId: index.assetId,
      kind: 'loudness',
      start: range.start,
      end: range.end,
      confidence: 1,
      provenance: 'ffmpeg-loudnorm',
      rationale: `Integrated loudness ${index.loudness.integratedLufs} LUFS over the analyzed range.`,
    });
  }
  for (const segment of index.transcript || []) {
    items.push({
      evidenceId: segment.id,
      assetId: index.assetId,
      kind: 'transcript',
      start: segment.start,
      end: segment.end,
      confidence: segment.confidence ?? null,
      provenance: segment.provenance,
      rationale: 'Transcript segment.',
      text: segment.text,
    });
  }
  return items.sort((a, b) => (a.start - b.start) || a.kind.localeCompare(b.kind));
}

function encodeCursor(offset) {
  return Buffer.from(JSON.stringify({ o: offset })).toString('base64url');
}

function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return 0;
  try {
    const parsed = JSON.parse(Buffer.from(String(cursor), 'base64url').toString('utf8'));
    if (!parsed || !Number.isSafeInteger(parsed.o) || parsed.o < 0) return null;
    return parsed.o;
  } catch {
    return null;
  }
}

/**
 * Query one index. A non-empty `query` searches transcript text only
 * (case-insensitive substring); leave it empty and pass `kinds` to list signal
 * evidence (scenes, silences, loudness). `range` keeps evidence overlapping
 * the [start, end) window in source seconds. Results are time-ordered and
 * paged by an opaque offset cursor.
 */
export function searchMediaIndex(index, { query = '', kinds, range, limit = 10, cursor } = {}) {
  const errors = validateMediaIndex(index);
  if (errors.length) return { ok: false, code: 'invalid_index', error: errors.join('; ') };
  if (range !== undefined && range !== null && !validInterval(range)) {
    return { ok: false, code: 'invalid_arguments', error: 'range must have finite start < end, start >= 0' };
  }
  const offset = decodeCursor(cursor);
  if (offset === null) return { ok: false, code: 'invalid_cursor', error: 'cursor is not valid; start the search again without one' };
  const kindFilter = Array.isArray(kinds) && kinds.length ? kinds.filter(k => EVIDENCE_KINDS.includes(k)) : null;
  if (Array.isArray(kinds) && kinds.length && !kindFilter.length) {
    return { ok: false, code: 'invalid_arguments', error: `kinds must be chosen from ${EVIDENCE_KINDS.join(', ')}` };
  }
  const text = typeof query === 'string' ? query.trim().toLowerCase() : '';
  let results = collectEvidence(index);
  if (text) {
    results = results.filter(item => item.kind === 'transcript' && item.text.toLowerCase().includes(text));
    for (const item of results) {
      const at = item.text.toLowerCase().indexOf(text);
      const from = Math.max(0, at - 40);
      item.rationale = `Spoken words match "${query.trim().slice(0, 60)}": …${item.text.slice(from, at + text.length + 40)}…`;
    }
  }
  if (kindFilter) results = results.filter(item => kindFilter.includes(item.kind));
  if (range) results = results.filter(item => item.start < range.end && item.end > range.start);
  const total = results.length;
  const pageSize = Math.min(50, Math.max(1, Math.trunc(Number(limit)) || 10));
  const page = results.slice(offset, offset + pageSize);
  const nextOffset = offset + page.length;
  return {
    ok: true,
    assetId: index.assetId,
    total,
    results: page,
    nextCursor: nextOffset < total ? encodeCursor(nextOffset) : null,
  };
}

/** Max silence intervals carried in a summary (the rest stay in the index). */
export const MAX_SUMMARY_SILENCES = 20;

/**
 * Compact summary for model context: counts and statuses — no transcript
 * text, no asset bytes (brief §2: keep asset bytes out of model context).
 * Silence intervals are the one interval set included verbatim: they are
 * small, they are the analyzer's headline measurement, and a summary that
 * reports only "1 silence" invites the model to invent where it is when
 * asked (observed live, Dec 13: a fabricated "0–2s" answer given with no
 * search_media call). Grounding the intervals here keeps the common
 * follow-up answerable from measured data.
 */
export function summarizeMediaIndex(index) {
  return {
    assetId: index.assetId,
    durationSeconds: index.durationSeconds,
    hasAudio: index.hasAudio,
    range: index.range,
    status: index.status,
    truncated: index.truncated,
    features: Object.fromEntries(MEDIA_FEATURES.map(name => [name, index.features[name].status])),
    counts: {
      shots: index.shots.length,
      silences: index.silences.length,
      blackSegments: (index.blackSegments || []).length,
      transcriptSegments: index.transcript.length,
    },
    silenceIntervals: (index.silences || []).slice(0, MAX_SUMMARY_SILENCES)
      .map(s => ({ start: s.start, end: s.end })),
    blackIntervals: (index.blackSegments || []).slice(0, MAX_SUMMARY_SILENCES)
      .map(s => ({ start: s.start, end: s.end })),
    loudness: index.loudness,
    analyzer: index.analyzer,
  };
}
