// Transcript-first editing (Phase E): resolve MediaIndex transcript evidence
// into deletion intervals and compile an auditable run_edit_plan of
// remove_range steps. Pure and deterministic — no IO, no ffmpeg, no model
// context. Full transcript text stays on the index / transcript endpoint;
// the compiled plan carries evidence IDs, intervals, expected duration, and
// a short summary.
//
// Sequential remove_range steps use source timestamps from the original
// clip, so the compiled steps run in descending start order: cutting a later
// interval first leaves earlier timestamps unshifted.

import { EDIT_PLAN_MAX_STEPS } from '../editPlan.js';

export const DEFAULT_PADDING_SEC = 0;
export const DEFAULT_GUARD_MARGIN_SEC = 0.05;
export const MIN_REMAINING_SEC = 0.05;
export const EVIDENCE_ID_RE = /^ev_[0-9a-f]{16}$/;

const OTHER_EVIDENCE_KEYS = [
  ['shots', 'scene'],
  ['silences', 'silence'],
  ['blackSegments', 'black'],
  ['faces', 'faces'],
  ['people', 'people'],
  ['animals', 'animals'],
  ['labels', 'label'],
  ['aesthetics', 'aesthetic'],
  ['horizons', 'horizon'],
];

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function isFiniteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function fail(code, error) {
  return { ok: false, code, error };
}

function clamp(n, lo, hi) {
  return Math.min(hi, Math.max(lo, n));
}

function asIdList(value) {
  if (value == null) return [];
  if (!Array.isArray(value)) return null;
  return value;
}

/**
 * Look up one evidence ID on a MediaIndex. Transcript hits include the
 * stored segment (text stays on this object; callers that talk to the model
 * must not copy it into context).
 */
export function lookupEvidence(index, evidenceId) {
  if (!index || typeof evidenceId !== 'string' || !evidenceId) return null;
  for (const segment of index.transcript || []) {
    if (segment?.id === evidenceId) {
      return { evidenceId, kind: 'transcript', start: segment.start, end: segment.end, text: segment.text, speaker: segment.speaker, words: segment.words };
    }
  }
  for (const [key, kind] of OTHER_EVIDENCE_KEYS) {
    for (const item of index[key] || []) {
      if (item?.id === evidenceId) {
        return { evidenceId, kind, start: item.start, end: item.end };
      }
    }
  }
  return null;
}

/** Transcript segments for the editor UI / transcript endpoint. Not for model context. */
export function listTranscriptSegments(index) {
  if (!index || !Array.isArray(index.transcript)) return [];
  return index.transcript
    .filter(segment => segment && typeof segment.id === 'string')
    .map(segment => ({
      evidenceId: segment.id,
      start: segment.start,
      end: segment.end,
      text: typeof segment.text === 'string' ? segment.text : '',
      ...(segment.speaker ? { speaker: segment.speaker } : {}),
      ...(Array.isArray(segment.words) ? { words: segment.words } : {}),
    }))
    .sort((a, b) => (a.start - b.start) || a.evidenceId.localeCompare(b.evidenceId));
}

function durationOf(index, override) {
  if (isFiniteNumber(override) && override > 0) return round3(override);
  if (isFiniteNumber(index?.durationSeconds) && index.durationSeconds > 0) return round3(index.durationSeconds);
  return null;
}

function validateCitedId(index, evidenceId) {
  if (typeof evidenceId !== 'string' || !EVIDENCE_ID_RE.test(evidenceId)) {
    return fail('invalid_evidence_id', `evidenceId must be an ev_ transcript id, got ${JSON.stringify(evidenceId)}`);
  }
  const found = lookupEvidence(index, evidenceId);
  if (!found) return fail('unknown_evidence', `evidenceId ${evidenceId} is not in this media index`);
  if (found.kind !== 'transcript') {
    return fail('not_transcript', `evidenceId ${evidenceId} is ${found.kind} evidence, not transcript`);
  }
  if (!isFiniteNumber(found.start) || !isFiniteNumber(found.end) || !(found.end > found.start) || found.start < 0) {
    return fail('invalid_interval', `transcript ${evidenceId} has invalid bounds`);
  }
  return { ok: true, segment: found };
}

function phraseInterval(segment, phrase) {
  const text = typeof segment.text === 'string' ? segment.text : '';
  const needle = String(phrase || '').trim();
  if (!needle) return fail('empty_phrase', 'phrase must be a non-empty string');
  const at = text.toLowerCase().indexOf(needle.toLowerCase());
  if (at < 0) return fail('phrase_not_found', `phrase was not found in transcript ${segment.evidenceId}`);
  if (!text.length) return { ok: true, start: segment.start, end: segment.end };
  const span = segment.end - segment.start;
  const start = segment.start + (at / text.length) * span;
  const end = segment.start + ((at + needle.length) / text.length) * span;
  return { ok: true, start: round3(start), end: round3(Math.max(end, start + 0.001)) };
}

function wordInterval(segment, wordFrom, wordTo) {
  const words = Array.isArray(segment.words) ? segment.words : null;
  if (!words || !words.length) {
    return fail('no_word_timings', `transcript ${segment.evidenceId} has no word-level timings`);
  }
  if (!Number.isInteger(wordFrom) || !Number.isInteger(wordTo) || wordFrom < 0 || wordTo < wordFrom || wordTo >= words.length) {
    return fail('invalid_word_range', `word range ${wordFrom}–${wordTo} is outside transcript ${segment.evidenceId}`);
  }
  const first = words[wordFrom];
  const last = words[wordTo];
  const start = first?.start ?? first?.startSec;
  const end = last?.end ?? last?.endSec;
  if (!isFiniteNumber(start) || !isFiniteNumber(end) || !(end > start)) {
    return fail('invalid_word_range', `word range on ${segment.evidenceId} has invalid timings`);
  }
  return { ok: true, start: round3(start), end: round3(end) };
}

function resolveSelection(index, raw) {
  const selection = typeof raw === 'string' ? { evidenceId: raw } : raw;
  if (!selection || typeof selection !== 'object' || Array.isArray(selection)) {
    return fail('invalid_selection', 'each selection must be an evidenceId or an object');
  }
  const checked = validateCitedId(index, selection.evidenceId);
  if (!checked.ok) return checked;
  const segment = checked.segment;
  let start = segment.start;
  let end = segment.end;

  if (selection.phrase != null && selection.phrase !== '') {
    const matched = phraseInterval(segment, selection.phrase);
    if (!matched.ok) return matched;
    start = matched.start;
    end = matched.end;
  }
  if (selection.wordFrom != null || selection.wordTo != null) {
    const words = wordInterval(segment, selection.wordFrom, selection.wordTo ?? selection.wordFrom);
    if (!words.ok) return words;
    start = words.start;
    end = words.end;
  }
  if (selection.start != null || selection.end != null) {
    if (!isFiniteNumber(selection.start) || !isFiniteNumber(selection.end) || !(selection.end > selection.start)) {
      return fail('invalid_interval', `sub-range on ${segment.evidenceId} must have finite start < end`);
    }
    if (selection.start < segment.start - 1e-6 || selection.end > segment.end + 1e-6) {
      return fail('invalid_interval', `sub-range on ${segment.evidenceId} must lie inside ${segment.start}–${segment.end}s`);
    }
    start = selection.start;
    end = selection.end;
  }
  return {
    ok: true,
    evidenceId: segment.evidenceId,
    start: round3(start),
    end: round3(end),
  };
}

function collectSelections(index, request) {
  const selections = [];
  const ids = asIdList(request.evidenceIds);
  if (ids === null) return fail('invalid_arguments', 'evidenceIds must be an array of transcript evidence IDs');

  if (request.selections != null) {
    if (!Array.isArray(request.selections)) return fail('invalid_arguments', 'selections must be an array');
    for (const item of request.selections) selections.push(item);
  }

  const phrase = typeof request.phrase === 'string' ? request.phrase.trim() : '';
  if (request.phrase != null && typeof request.phrase !== 'string') {
    return fail('invalid_arguments', 'phrase must be a string');
  }
  if (phrase) {
    const pool = ids.length
      ? ids.map(id => (index.transcript || []).find(segment => segment.id === id)).filter(Boolean)
      : (index.transcript || []);
    const hits = pool.filter(segment =>
      typeof segment?.text === 'string' && segment.text.toLowerCase().includes(phrase.toLowerCase()));
    if (!hits.length) return fail('phrase_not_found', 'no transcript segment contains that phrase');
    for (const segment of hits) selections.push({ evidenceId: segment.id, phrase });
  } else {
    for (const id of ids) selections.push({ evidenceId: id });
  }

  if (!selections.length) return fail('empty_deletion', 'cite at least one transcript evidenceId, selection, or matched phrase');
  return { ok: true, selections };
}

/**
 * Merge overlapping or near-adjacent intervals. `guardMarginSec` is the
 * largest gap that still counts as adjacent. Result is ascending by start.
 */
export function mergeDeletionIntervals(intervals, { guardMarginSec = DEFAULT_GUARD_MARGIN_SEC } = {}) {
  const margin = isFiniteNumber(guardMarginSec) && guardMarginSec >= 0 ? guardMarginSec : DEFAULT_GUARD_MARGIN_SEC;
  const sorted = [...intervals]
    .filter(item => item && isFiniteNumber(item.start) && isFiniteNumber(item.end) && item.end > item.start)
    .sort((a, b) => (a.start - b.start) || (a.end - b.end));
  const merged = [];
  for (const item of sorted) {
    const last = merged[merged.length - 1];
    if (last && item.start <= last.end + margin) {
      last.end = round3(Math.max(last.end, item.end));
      for (const id of item.evidenceIds || []) {
        if (!last.evidenceIds.includes(id)) last.evidenceIds.push(id);
      }
    } else {
      merged.push({
        start: round3(item.start),
        end: round3(item.end),
        evidenceIds: [...(item.evidenceIds || [])],
      });
    }
  }
  return merged;
}

function applyPadding(intervals, paddingSec, duration) {
  const pad = isFiniteNumber(paddingSec) && paddingSec > 0 ? paddingSec : 0;
  return intervals.map(item => ({
    start: round3(clamp(item.start - pad, 0, duration)),
    end: round3(clamp(item.end + pad, 0, duration)),
    evidenceIds: item.evidenceIds,
  })).filter(item => item.end > item.start);
}

function validateBounds(intervals, duration) {
  for (const item of intervals) {
    if (!(item.start >= 0 && item.start < item.end && item.end <= duration + 1e-9)) {
      return fail('invalid_interval', `deletion ${item.start}–${item.end}s is outside 0–${duration}s`);
    }
  }
  return { ok: true };
}

function remainingAfter(intervals, duration) {
  const removed = intervals.reduce((sum, item) => sum + (item.end - item.start), 0);
  return round3(duration - removed);
}

/**
 * Resolve cited transcript evidence into merged deletion intervals.
 * `deletedIntervals` are sorted by start descending so a later sequential
 * remove_range does not shift an earlier timestamp.
 */
export function resolveTranscriptDeletions(index, request = {}) {
  if (!index || typeof index !== 'object' || Array.isArray(index)) {
    return fail('invalid_index', 'a MediaIndex is required');
  }
  if (!Array.isArray(index.transcript)) {
    return fail('invalid_index', 'MediaIndex.transcript must be an array');
  }
  const duration = durationOf(index, request.durationSeconds);
  if (duration == null) return fail('invalid_duration', 'clip duration is required to compile a transcript edit');

  const collected = collectSelections(index, request);
  if (!collected.ok) return collected;

  const resolved = [];
  const cited = [];
  for (const raw of collected.selections) {
    const item = resolveSelection(index, raw);
    if (!item.ok) return item;
    if (!cited.includes(item.evidenceId)) cited.push(item.evidenceId);
    resolved.push({ start: item.start, end: item.end, evidenceIds: [item.evidenceId] });
  }

  const paddingSec = request.paddingSec == null ? DEFAULT_PADDING_SEC : request.paddingSec;
  const guardMarginSec = request.guardMarginSec == null ? DEFAULT_GUARD_MARGIN_SEC : request.guardMarginSec;
  if (!isFiniteNumber(paddingSec) || paddingSec < 0) return fail('invalid_arguments', 'paddingSec must be a number >= 0');
  if (!isFiniteNumber(guardMarginSec) || guardMarginSec < 0) return fail('invalid_arguments', 'guardMarginSec must be a number >= 0');

  const padded = applyPadding(resolved, paddingSec, duration);
  const mergedAsc = mergeDeletionIntervals(padded, { guardMarginSec });
  const bounds = validateBounds(mergedAsc, duration);
  if (!bounds.ok) return bounds;
  if (!mergedAsc.length) return fail('empty_deletion', 'the cited transcript evidence produced no deletion interval');

  const remaining = remainingAfter(mergedAsc, duration);
  const coversWhole = mergedAsc.length === 1 && mergedAsc[0].start <= MIN_REMAINING_SEC && mergedAsc[0].end >= duration - MIN_REMAINING_SEC;
  if (coversWhole || remaining < MIN_REMAINING_SEC) {
    return fail('whole_clip', 'that transcript deletion would remove the whole clip');
  }

  const citedEvidenceIds = [...cited].sort((a, b) => {
    const left = lookupEvidence(index, a);
    const right = lookupEvidence(index, b);
    return (left.start - right.start) || a.localeCompare(b);
  });
  const deletedIntervals = [...mergedAsc].sort((a, b) => (b.start - a.start) || (b.end - a.end));
  return {
    ok: true,
    durationSeconds: duration,
    citedEvidenceIds,
    deletedIntervals,
    expectedDurationSec: remaining,
    paddingSec,
    guardMarginSec,
  };
}

function formatSpan(item) {
  return `${item.start}–${item.end}s`;
}

/**
 * Compile an auditable run_edit_plan. Steps are remove_range in descending
 * timeline order. The summary names evidence IDs and intervals, never the
 * spoken transcript text.
 */
export function compileTranscriptEditPlan(index, request = {}) {
  const resolved = resolveTranscriptDeletions(index, request);
  if (!resolved.ok) return resolved;
  if (resolved.deletedIntervals.length > EDIT_PLAN_MAX_STEPS) {
    return fail('too_many_steps', `a transcript edit can remove at most ${EDIT_PLAN_MAX_STEPS} intervals in one plan`);
  }
  const steps = resolved.deletedIntervals.map((item, i) => ({
    id: `cut${i + 1}`,
    tool: 'remove_range',
    arguments: { start: item.start, end: item.end },
  }));
  const spans = [...resolved.deletedIntervals].reverse().map(formatSpan).join(', ');
  const summary = `Delete ${resolved.citedEvidenceIds.length} transcript segment${resolved.citedEvidenceIds.length === 1 ? '' : 's'} `
    + `(${resolved.citedEvidenceIds.join(', ')}) at ${spans}. Expected duration ${resolved.expectedDurationSec}s.`;
  return {
    ok: true,
    citedEvidenceIds: resolved.citedEvidenceIds,
    deletedIntervals: resolved.deletedIntervals,
    expectedDurationSec: resolved.expectedDurationSec,
    durationSeconds: resolved.durationSeconds,
    summary,
    plan: { steps },
  };
}

/** Model-facing result: IDs, intervals, duration. Never the transcript text. */
export function formatTranscriptEditResult(compiled, { actualDurationSec = null } = {}) {
  if (!compiled?.ok) return compiled?.error || 'transcript edit failed';
  const actual = isFiniteNumber(actualDurationSec) ? ` Result ${round3(actualDurationSec)}s.` : '';
  return `${compiled.summary}${actual} Cited evidence: ${compiled.citedEvidenceIds.join(', ')}.`;
}
