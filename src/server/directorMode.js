// Director Mode intermediate representations (Phase B, issue #186).
//
// CreativeBrief → Storyboard → EditProposal sit on top of a MediaIndex.
// Every selected interval cites at least one real `ev_...` evidence ID from
// that index. The critic (`criticizeEditProposal` / `validateDirectorProposal`)
// checks the proposal against the real index and either returns a compiled
// `run_edit_plan` or machine-readable violations so the caller can revise.
//
// This module is pure: no IO, no clip mutation. It does not import
// mediaIndex.js (that module uses Node crypto) so the web executor can run
// the same critic. Model-facing summaries never include the full index or
// transcript text.

import {
  CLOUD_PLAN_TOOLS,
  EDIT_PLAN_MAX_STEPS,
  READ_PLAN_TOOLS,
  RUN_EDIT_PLAN_TOOL_NAME,
  validatePlanStructure,
} from '../editPlan.js';

export const DIRECTOR_SCHEMA_VERSION = 1;

export const STORYBOARD_ACTIONS = Object.freeze(['keep', 'remove', 'emphasize']);
export const CUT_ACTIONS = Object.freeze(['keep', 'remove']);

export const DIRECTOR_PLAN_TOOLS = Object.freeze(new Set([
  'remove_range',
  'trim_video',
]));

const EVIDENCE_ID = /^ev_[0-9a-f]{16}$/;
const MAX_INTENT = 500;
const MAX_LABEL = 120;
const MAX_BEATS = 40;
const MAX_CUTS = 20;
const ALIGN_SLACK = 0.05;

const INDEX_ARRAYS = Object.freeze([
  ['shots', 'scene'],
  ['silences', 'silence'],
  ['blackSegments', 'black'],
  ['transcript', 'transcript'],
  ['faces', 'faces'],
  ['people', 'people'],
  ['animals', 'animals'],
  ['labels', 'label'],
  ['aesthetics', 'aesthetic'],
  ['horizons', 'horizon'],
]);

function isFiniteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function violation(code, message, path) {
  return { code, message, ...(path ? { path } : {}) };
}

function validInterval(start, end) {
  return isFiniteNumber(start) && isFiniteNumber(end) && start >= 0 && end > start;
}

function intervalsOverlap(aStart, aEnd, bStart, bEnd) {
  return aStart < bEnd && aEnd > bStart;
}

function mergeIntervals(intervals) {
  const sorted = [...intervals].sort((a, b) => a.start - b.start || a.end - b.end);
  const merged = [];
  for (const item of sorted) {
    const last = merged.at(-1);
    if (last && item.start <= last.end + 1e-9) {
      last.end = Math.max(last.end, item.end);
    } else {
      merged.push({ start: item.start, end: item.end });
    }
  }
  return merged;
}

function invertIntervals(keeps, duration) {
  const merged = mergeIntervals(keeps);
  const removes = [];
  let cursor = 0;
  for (const keep of merged) {
    if (keep.start > cursor + 1e-9) removes.push({ start: round3(cursor), end: round3(keep.start) });
    cursor = Math.max(cursor, keep.end);
  }
  if (duration - cursor > 1e-9) removes.push({ start: round3(cursor), end: round3(duration) });
  return removes.filter(item => item.end - item.start > 0.05);
}

async function sha256Hex(text) {
  const data = new TextEncoder().encode(text);
  const digest = await globalThis.crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map(b => b.toString(16).padStart(2, '0')).join('');
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export async function mintProposalId(proposal) {
  const digest = await sha256Hex(canonicalJson({
    brief: proposal?.brief || null,
    storyboard: proposal?.storyboard || null,
    cuts: proposal?.cuts || null,
    steps: proposal?.steps || null,
  }));
  return `dir_${digest.slice(0, 16)}`;
}

async function loudnessEvidenceId(index) {
  const range = index.range || { start: 0, end: index.durationSeconds ?? 0 };
  const raw = `${index.fingerprint}|loudness|${round3(range.start)}|${round3(range.end)}|integrated`;
  return `ev_${(await sha256Hex(raw)).slice(0, 16)}`;
}

/**
 * Every evidence item the critic can resolve, keyed by id.
 * Reads stored item ids; mints the loudness id the same way collectEvidence does.
 */
export async function evidenceById(index) {
  const map = new Map();
  for (const [field, kind] of INDEX_ARRAYS) {
    for (const item of index?.[field] || []) {
      if (typeof item?.id === 'string') {
        map.set(item.id, {
          evidenceId: item.id,
          kind,
          start: item.start,
          end: item.end,
        });
      }
    }
  }
  if (index?.loudness && typeof index.fingerprint === 'string') {
    const range = index.range || { start: 0, end: index.durationSeconds ?? 0 };
    const id = await loudnessEvidenceId(index);
    map.set(id, { evidenceId: id, kind: 'loudness', start: range.start, end: range.end });
  }
  return map;
}

function summarizeIndexForPreview(index) {
  if (!index || typeof index !== 'object') return null;
  return {
    assetId: index.assetId,
    durationSeconds: index.durationSeconds ?? null,
    status: index.status,
    counts: {
      shots: (index.shots || []).length,
      silences: (index.silences || []).length,
      blackSegments: (index.blackSegments || []).length,
      transcriptSegments: (index.transcript || []).length,
    },
    features: Object.fromEntries(
      Object.entries(index.features || {}).map(([name, feature]) => [name, feature?.status || 'skipped']),
    ),
  };
}

function indexLooksValid(index) {
  if (!index || typeof index !== 'object' || Array.isArray(index)) return 'index must be an object';
  if (typeof index.fingerprint !== 'string' || !index.fingerprint) return 'index.fingerprint is required';
  if (index.durationSeconds !== null && !(isFiniteNumber(index.durationSeconds) && index.durationSeconds > 0)) {
    return 'index.durationSeconds must be a positive number or null';
  }
  return null;
}

export function validateCreativeBrief(brief) {
  const errors = [];
  if (!brief || typeof brief !== 'object' || Array.isArray(brief)) return ['brief must be an object'];
  if (brief.schemaVersion !== DIRECTOR_SCHEMA_VERSION) {
    errors.push(`brief.schemaVersion must be ${DIRECTOR_SCHEMA_VERSION}`);
  }
  if (typeof brief.intent !== 'string' || !brief.intent.trim() || brief.intent.length > MAX_INTENT) {
    errors.push(`brief.intent must be a non-empty string up to ${MAX_INTENT} characters`);
  }
  if (brief.assetId !== undefined && (typeof brief.assetId !== 'string' || !brief.assetId)) {
    errors.push('brief.assetId must be a non-empty string when present');
  }
  if (brief.constraints !== undefined) {
    const c = brief.constraints;
    if (!c || typeof c !== 'object' || Array.isArray(c)) errors.push('brief.constraints must be an object');
    else {
      if (c.maxDurationSeconds !== undefined && !(isFiniteNumber(c.maxDurationSeconds) && c.maxDurationSeconds > 0)) {
        errors.push('brief.constraints.maxDurationSeconds must be a positive number');
      }
      if (c.minDurationSeconds !== undefined && !(isFiniteNumber(c.minDurationSeconds) && c.minDurationSeconds > 0)) {
        errors.push('brief.constraints.minDurationSeconds must be a positive number');
      }
    }
  }
  return errors;
}

function citedIds(item, path, errors) {
  if (!Array.isArray(item?.evidenceIds) || item.evidenceIds.length < 1) {
    errors.push(`${path}.evidenceIds must cite at least one evidence id`);
    return [];
  }
  const ids = [];
  for (const [i, id] of item.evidenceIds.entries()) {
    if (typeof id !== 'string' || !EVIDENCE_ID.test(id)) {
      errors.push(`${path}.evidenceIds[${i}] must be an ev_ evidence id`);
    } else {
      ids.push(id);
    }
  }
  return ids;
}

export function validateStoryboard(storyboard) {
  const errors = [];
  if (!storyboard || typeof storyboard !== 'object' || Array.isArray(storyboard)) {
    return ['storyboard must be an object'];
  }
  if (storyboard.schemaVersion !== DIRECTOR_SCHEMA_VERSION) {
    errors.push(`storyboard.schemaVersion must be ${DIRECTOR_SCHEMA_VERSION}`);
  }
  if (!Array.isArray(storyboard.beats) || storyboard.beats.length < 1) {
    errors.push('storyboard.beats must be a non-empty array');
    return errors;
  }
  if (storyboard.beats.length > MAX_BEATS) errors.push(`storyboard.beats allows at most ${MAX_BEATS} beats`);
  const seen = new Set();
  for (const [i, beat] of storyboard.beats.entries()) {
    const path = `storyboard.beats[${i}]`;
    if (!beat || typeof beat !== 'object') {
      errors.push(`${path} must be an object`);
      continue;
    }
    if (typeof beat.id !== 'string' || !/^[A-Za-z_][\w-]{0,31}$/.test(beat.id)) {
      errors.push(`${path}.id must start with a letter`);
    } else if (seen.has(beat.id)) {
      errors.push(`${path}.id is duplicated`);
    } else {
      seen.add(beat.id);
    }
    if (!validInterval(beat.start, beat.end)) errors.push(`${path} must have finite start < end, start >= 0`);
    if (!STORYBOARD_ACTIONS.includes(beat.action)) {
      errors.push(`${path}.action must be one of ${STORYBOARD_ACTIONS.join(', ')}`);
    }
    citedIds(beat, path, errors);
    if (beat.label !== undefined && (typeof beat.label !== 'string' || beat.label.length > MAX_LABEL)) {
      errors.push(`${path}.label must be a string up to ${MAX_LABEL} characters`);
    }
  }
  return errors;
}

export function validateEditProposalShape(proposal) {
  const errors = [];
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    return ['proposal must be an object'];
  }
  if (proposal.schemaVersion !== DIRECTOR_SCHEMA_VERSION) {
    errors.push(`proposal.schemaVersion must be ${DIRECTOR_SCHEMA_VERSION}`);
  }
  errors.push(...validateCreativeBrief(proposal.brief).map(e => e.replace(/^brief/, 'proposal.brief')));
  errors.push(...validateStoryboard(proposal.storyboard).map(e => (
    e.startsWith('storyboard') ? `proposal.${e}` : e
  )));
  if (proposal.cuts !== undefined) {
    if (!Array.isArray(proposal.cuts)) errors.push('proposal.cuts must be an array');
    else if (proposal.cuts.length > MAX_CUTS) errors.push(`proposal.cuts allows at most ${MAX_CUTS} cuts`);
    else {
      for (const [i, cut] of proposal.cuts.entries()) {
        const path = `proposal.cuts[${i}]`;
        if (!cut || typeof cut !== 'object') {
          errors.push(`${path} must be an object`);
          continue;
        }
        if (!validInterval(cut.start, cut.end)) errors.push(`${path} must have finite start < end, start >= 0`);
        if (!CUT_ACTIONS.includes(cut.action)) errors.push(`${path}.action must be keep or remove`);
        citedIds(cut, path, errors);
      }
    }
  }
  if (proposal.steps !== undefined && !Array.isArray(proposal.steps)) {
    errors.push('proposal.steps must be an array');
  }
  if (proposal.proposalId !== undefined && (typeof proposal.proposalId !== 'string' || !proposal.proposalId)) {
    errors.push('proposal.proposalId must be a non-empty string when present');
  }
  return errors;
}

/**
 * Cuts the compiler will turn into edits. Explicit proposal.cuts win;
 * otherwise storyboard beats with action keep/remove become cuts.
 * Emphasize beats stay on the storyboard and do not compile to a cut.
 */
export function cutsFromProposal(proposal) {
  if (Array.isArray(proposal?.cuts) && proposal.cuts.length) {
    return proposal.cuts.map(cut => ({
      start: cut.start,
      end: cut.end,
      action: cut.action,
      evidenceIds: [...cut.evidenceIds],
    }));
  }
  return (proposal?.storyboard?.beats || [])
    .filter(beat => beat.action === 'keep' || beat.action === 'remove')
    .map(beat => ({
      start: beat.start,
      end: beat.end,
      action: beat.action,
      evidenceIds: [...beat.evidenceIds],
    }));
}

export function removeIntervalsFromCuts(cuts, duration) {
  const removes = cuts.filter(cut => cut.action === 'remove').map(cut => ({ start: cut.start, end: cut.end }));
  const keeps = cuts.filter(cut => cut.action === 'keep').map(cut => ({ start: cut.start, end: cut.end }));
  if (keeps.length && !removes.length) return invertIntervals(keeps, duration);
  return mergeIntervals(removes);
}

export function expectedDurationAfterCuts(duration, cuts) {
  if (!isFiniteNumber(duration) || duration <= 0) return null;
  const removes = mergeIntervals(removeIntervalsFromCuts(cuts, duration));
  const removed = removes.reduce((sum, item) => sum + (item.end - item.start), 0);
  return round3(Math.max(0, duration - removed));
}

/**
 * Compile an approved proposal into deterministic run_edit_plan steps.
 * Later remove_range steps run first so earlier source timestamps stay valid.
 */
export function compileEditProposal(proposal, { durationSeconds } = {}) {
  if (Array.isArray(proposal?.steps) && proposal.steps.length) {
    return {
      steps: proposal.steps.map(step => ({
        id: step.id,
        tool: step.tool,
        arguments: { ...(step.arguments || {}) },
      })),
    };
  }
  const duration = isFiniteNumber(durationSeconds) ? durationSeconds : null;
  const cuts = cutsFromProposal(proposal);
  const removes = duration === null
    ? mergeIntervals(cuts.filter(c => c.action === 'remove').map(c => ({ start: c.start, end: c.end })))
    : removeIntervalsFromCuts(cuts, duration);
  const ordered = [...removes].sort((a, b) => b.start - a.start || b.end - a.end);
  return {
    steps: ordered.map((cut, i) => ({
      id: `s${i + 1}`,
      tool: 'remove_range',
      arguments: { start: round3(cut.start), end: round3(cut.end) },
    })),
  };
}

function intervalAgreesWithEvidence(start, end, items) {
  if (!items.length) return false;
  // The interval must be COVERED by the cited evidence, not merely overlap
  // it (#229): the old span check (start >= earliest evidence start, end <=
  // latest evidence end) let a cut stretch across a long uncited gap
  // between two small cited items. Merge the cited intervals and require
  // every part of [start, end] to sit inside them (± ALIGN_SLACK).
  const merged = mergeIntervals(items.map(item => ({ start: item.start, end: item.end })));
  let cursor = start;
  for (const span of merged) {
    if (span.end < cursor - ALIGN_SLACK) continue;
    if (span.start > cursor + ALIGN_SLACK) return false;
    cursor = Math.max(cursor, span.end);
    if (cursor >= end - ALIGN_SLACK) return true;
  }
  return cursor >= end - ALIGN_SLACK;
}

function collectCitedIntervals(proposal) {
  const rows = [];
  for (const [i, beat] of (proposal.storyboard?.beats || []).entries()) {
    rows.push({ path: `storyboard.beats[${i}]`, start: beat.start, end: beat.end, evidenceIds: beat.evidenceIds || [] });
  }
  for (const [i, cut] of (proposal.cuts || []).entries()) {
    rows.push({ path: `cuts[${i}]`, start: cut.start, end: cut.end, evidenceIds: cut.evidenceIds || [] });
  }
  for (const [i, step] of (proposal.steps || []).entries()) {
    const args = step?.arguments || {};
    if (isFiniteNumber(args.start) && isFiniteNumber(args.end)) {
      rows.push({
        path: `steps[${i}]`,
        start: args.start,
        end: args.end,
        evidenceIds: step.evidenceIds || [],
      });
    } else if (Array.isArray(step?.evidenceIds) && step.evidenceIds.length) {
      // A step that cites evidence but carries no finite interval must not
      // escape the evidence checks (#229): include it with NaN bounds so
      // the critic flags it as an invalid interval.
      rows.push({
        path: `steps[${i}]`,
        start: NaN,
        end: NaN,
        evidenceIds: step.evidenceIds,
      });
    }
  }
  return rows;
}

function contradictoryCuts(cuts) {
  const keeps = cuts.filter(c => c.action === 'keep');
  const removes = cuts.filter(c => c.action === 'remove');
  for (const keep of keeps) {
    for (const remove of removes) {
      if (intervalsOverlap(keep.start, keep.end, remove.start, remove.end)
        && Math.abs(keep.start - remove.start) < 1e-6
        && Math.abs(keep.end - remove.end) < 1e-6) {
        return `keep and remove cite the same interval ${keep.start}–${keep.end}s`;
      }
    }
  }
  const seen = new Set();
  for (const cut of removes) {
    const key = `${round3(cut.start)}:${round3(cut.end)}`;
    if (seen.has(key)) return `duplicate remove of ${cut.start}–${cut.end}s`;
    seen.add(key);
  }
  return null;
}

function stepContradictions(steps) {
  const seenIds = new Set();
  const seenOps = new Set();
  for (const step of steps) {
    if (seenIds.has(step.id)) return { code: 'duplicate_step', message: `duplicate step id ${step.id}` };
    seenIds.add(step.id);
    const args = step.arguments || {};
    const key = `${step.tool}|${args.start ?? ''}|${args.end ?? ''}|${args.duration ?? ''}`;
    if (seenOps.has(key)) return { code: 'duplicate_step', message: `duplicate ${step.tool} step` };
    seenOps.add(key);
  }
  return null;
}

export function proposalFromPlanArgs(args = {}) {
  if (args.proposal && typeof args.proposal === 'object') {
    return {
      schemaVersion: args.proposal.schemaVersion ?? DIRECTOR_SCHEMA_VERSION,
      ...args.proposal,
      brief: args.proposal.brief || args.brief,
      storyboard: args.proposal.storyboard || args.storyboard,
    };
  }
  return {
    schemaVersion: DIRECTOR_SCHEMA_VERSION,
    brief: args.brief,
    storyboard: args.storyboard,
    ...(Array.isArray(args.cuts) ? { cuts: args.cuts } : {}),
  };
}

/**
 * Deterministic critic. Verifies the proposal against the real MediaIndex.
 * @returns {Promise<{ ok: true, proposal, plan } | { ok: false, violations: object[] }>}
 */
export async function criticizeEditProposal(proposal, index, { knownTools = null, surface = 'web' } = {}) {
  const violations = [];
  const indexError = indexLooksValid(index);
  if (indexError) {
    return { ok: false, violations: [violation('invalid_index', indexError)] };
  }
  const shapeErrors = validateEditProposalShape(proposal);
  if (shapeErrors.length) {
    return {
      ok: false,
      violations: shapeErrors.map(message => violation(
        /evidence id/.test(message) ? 'missing_evidence_id' : 'invalid_schema',
        message,
      )),
    };
  }

  const duration = index.durationSeconds;
  if (!isFiniteNumber(duration) || duration <= 0) {
    violations.push(violation('duration_unknown', 'the media index has no duration, so intervals cannot be checked'));
  }

  const byId = await evidenceById(index);
  const cited = collectCitedIntervals(proposal);
  if (!cited.length) {
    violations.push(violation('empty_plan', 'the proposal cites no storyboard beats or cuts'));
  }

  for (const row of cited) {
    if (!Array.isArray(row.evidenceIds) || row.evidenceIds.length < 1) {
      violations.push(violation('missing_evidence_id', `${row.path} cites no evidence id`, row.path));
      continue;
    }
    const resolved = [];
    for (const id of row.evidenceIds) {
      if (!EVIDENCE_ID.test(id)) {
        violations.push(violation('missing_evidence_id', `${row.path} cites a malformed evidence id`, row.path));
        continue;
      }
      const item = byId.get(id);
      if (!item) {
        violations.push(violation('fabricated_evidence_id', `${row.path} cites ${id}, which is not in the media index`, row.path));
        continue;
      }
      resolved.push(item);
    }
    if (isFiniteNumber(duration) && validInterval(row.start, row.end) && (row.start < 0 || row.end > duration + ALIGN_SLACK)) {
      violations.push(violation(
        'interval_out_of_range',
        `${row.path} interval ${row.start}–${row.end}s is outside 0–${duration}s`,
        row.path,
      ));
    } else if (!validInterval(row.start, row.end)) {
      violations.push(violation('interval_out_of_range', `${row.path} is not a valid interval`, row.path));
    } else if (resolved.length && !intervalAgreesWithEvidence(row.start, row.end, resolved)) {
      violations.push(violation(
        'interval_evidence_mismatch',
        `${row.path} interval ${row.start}–${row.end}s does not align with its cited evidence`,
        row.path,
      ));
    }
  }

  const cuts = cutsFromProposal(proposal);
  const contradiction = contradictoryCuts(cuts);
  if (contradiction) violations.push(violation('contradictory_steps', contradiction));

  const compiled = compileEditProposal(proposal, { durationSeconds: duration });
  if (!compiled.steps.length) {
    violations.push(violation('empty_plan', 'the proposal compiles to an empty edit plan'));
  }
  if (compiled.steps.length > EDIT_PLAN_MAX_STEPS) {
    violations.push(violation('empty_plan', `the proposal compiles to more than ${EDIT_PLAN_MAX_STEPS} steps`));
  }

  const stepIssue = stepContradictions(compiled.steps);
  if (stepIssue) violations.push(violation(stepIssue.code, stepIssue.message));

  for (const [i, step] of compiled.steps.entries()) {
    const unsupported = !step.tool
      || CLOUD_PLAN_TOOLS.has(step.tool)
      || READ_PLAN_TOOLS.has(step.tool)
      || step.tool === RUN_EDIT_PLAN_TOOL_NAME
      || step.tool === 'commit_director_edit'
      || step.tool === 'plan_director_edit'
      || (proposal.steps && !DIRECTOR_PLAN_TOOLS.has(step.tool))
      || (knownTools && !knownTools.has(step.tool) && !DIRECTOR_PLAN_TOOLS.has(step.tool));
    if (unsupported) {
      violations.push(violation('unsupported_tool', `steps[${i}] uses unsupported tool ${step.tool}`, `steps[${i}]`));
    }
  }

  if (compiled.steps.length) {
    const planError = validatePlanStructure({ steps: compiled.steps }, { surface, knownTools });
    if (planError) {
      const code = /not available|not an on-device|cloud job|cannot be nested|only reads/.test(planError)
        ? 'unsupported_tool'
        : /duplicate/.test(planError) ? 'duplicate_step' : 'invalid_schema';
      violations.push(violation(code, planError));
    }
  }

  const expected = expectedDurationAfterCuts(duration, cuts);
  if (expected !== null && expected < 0.05) {
    violations.push(violation('empty_plan', 'the proposal would remove the entire clip'));
  }
  // Steps-vs-cuts consistency (#229): when a proposal carries BOTH explicit
  // steps and cuts, compileEditProposal runs the steps verbatim while the
  // duration expectation comes from the cuts — if the two disagree, the
  // commit-time duration check grades the wrong plan. When every step is a
  // remove_range with finite bounds, derive the expectation from the steps
  // too and refuse when they describe different edits.
  if (expected !== null
    && Array.isArray(proposal.steps) && proposal.steps.length
    && cuts.length
    && compiled.steps.length
    && compiled.steps.every(step => step.tool === 'remove_range'
      && isFiniteNumber(step.arguments?.start) && isFiniteNumber(step.arguments?.end))) {
    const removedBySteps = mergeIntervals(compiled.steps.map(step => ({
      start: step.arguments.start,
      end: step.arguments.end,
    }))).reduce((sum, item) => sum + (item.end - item.start), 0);
    const stepsExpected = round3(Math.max(0, duration - removedBySteps));
    if (Math.abs(stepsExpected - expected) > 0.25) {
      violations.push(violation(
        'contradictory_steps',
        `the steps remove down to ${stepsExpected}s but the cuts describe ${expected}s — steps and cuts must describe the same edit`,
      ));
    }
  }
  const maxDuration = proposal.brief?.constraints?.maxDurationSeconds;
  if (isFiniteNumber(maxDuration) && expected !== null && expected > maxDuration + ALIGN_SLACK) {
    violations.push(violation(
      'constraint_violation',
      `the planned result is ${expected}s, longer than the brief's ${maxDuration}s cap`,
    ));
  }

  if (violations.length) return { ok: false, violations };

  const proposalId = proposal.proposalId || await mintProposalId(proposal);
  const approved = {
    ...proposal,
    proposalId,
    schemaVersion: DIRECTOR_SCHEMA_VERSION,
  };
  return {
    ok: true,
    proposal: approved,
    plan: compiled,
    expectedDurationSeconds: expected,
  };
}

/** Alias used by callers that treat the critic as a validator. */
export const validateDirectorProposal = criticizeEditProposal;

/**
 * Model-safe preview: intervals, evidence IDs, step summary, critic result.
 * Never includes the full index or transcript text.
 */
export function directorPreview({ proposal, plan, critic, index }) {
  const summary = summarizeIndexForPreview(index);
  const cuts = proposal ? cutsFromProposal(proposal) : [];
  return {
    dryRun: true,
    mutated: false,
    proposalId: proposal?.proposalId || null,
    critic: critic?.ok
      ? { ok: true }
      : { ok: false, violations: critic?.violations || [] },
    cuts: cuts.map(cut => ({
      start: cut.start,
      end: cut.end,
      action: cut.action,
      evidenceIds: cut.evidenceIds,
    })),
    beats: (proposal?.storyboard?.beats || []).map(beat => ({
      id: beat.id,
      start: beat.start,
      end: beat.end,
      action: beat.action,
      evidenceIds: beat.evidenceIds,
    })),
    steps: (plan?.steps || []).map(step => ({
      id: step.id,
      tool: step.tool,
      start: step.arguments?.start,
      end: step.arguments?.end,
    })),
    indexSummary: summary,
  };
}

export function formatDirectorPreview(preview) {
  if (!preview) return 'Director Mode produced no preview.';
  if (!preview.critic?.ok) {
    const first = preview.critic?.violations?.[0];
    const extra = (preview.critic?.violations?.length || 0) > 1
      ? ` (+${preview.critic.violations.length - 1} more)`
      : '';
    return `Director dry-run rejected the proposal: ${first?.code || 'invalid'} — ${first?.message || 'critic failed'}${extra}. Nothing was changed.`;
  }
  const cuts = (preview.cuts || [])
    .map(cut => `${cut.action} ${cut.start}–${cut.end}s [${(cut.evidenceIds || []).join(', ')}]`)
    .join('; ');
  const steps = (preview.steps || [])
    .map(step => `${step.id} ${step.tool} ${step.start}–${step.end}s`)
    .join('; ');
  return `Director dry-run ${preview.proposalId}: critic passed. Cuts: ${cuts || 'none'}. Steps: ${steps || 'none'}. The clip was not changed. Call commit_director_edit with this proposalId to apply.`;
}

/** True when a model-facing payload contains transcript text or a raw index dump. */
export function previewLeaksIndex(payload) {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload);
  if (/"transcript"\s*:/.test(text) && /"text"\s*:/.test(text)) return true;
  if (/"shots"\s*:\s*\[/.test(text) && /"silences"\s*:/.test(text)) return true;
  return false;
}
