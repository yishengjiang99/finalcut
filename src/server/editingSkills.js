// Phase H — reusable editing skills and WebMCP-style agent interfaces
// (issue #186). Packages the stabilized Phase A–G primitives as a versioned
// skill registry with JSON-schema contracts, mutation annotations, and a
// dispatcher. Execution calls the real A–G modules; this file does not
// reimplement them.
//
// Model-context hygiene: skill results carry counts, statuses, intervals,
// and `ev_...` evidence IDs. Raw MediaIndex dumps and transcript text stay
// out of every result. User isolation for store-backed skills uses the
// authenticated userId from invoke context (sanitized by the Phase A/F stores).

import { validateMediaIndex, summarizeMediaIndex } from './mediaIndex.js';
import { getMediaIndexStore } from './mediaIndexStore.js';
import {
  criticizeEditProposal,
  directorPreview,
  previewLeaksIndex,
  proposalFromPlanArgs,
} from './directorMode.js';
import {
  briefLeaksIndex,
  buildAdaptiveScoreBrief,
  buildMusicToVideoAlignRequest,
  validateAdaptiveScoreBrief,
} from './adaptiveScoring.js';
import { mockAlignMusicToVideo, mockScoreVideoToMusic } from './adaptiveScoringMock.js';
import { planReframeKeyframes } from './reframeKeyframes.js';
import { compileTranscriptEditPlan } from './transcriptEdit.js';
import {
  createBranch,
  deleteBranch,
  diffBranches,
  forkBranch,
  getBranch,
  listBranches,
} from './editBranches.js';
import { validateRenderGraph } from './renderGraph.js';
import { compileRenderGraph, migrateSingleChainToRenderGraph } from './renderGraphCompiler.js';

export const EDITING_SKILLS_SCHEMA_VERSION = 1;
export const EDITING_SKILLS_MANIFEST_VERSION = '1.0.0';
export const EDITING_SKILL_MUTATIONS = Object.freeze(['read_only', 'dry_run', 'mutating']);

export const EDITING_SKILL_IDS = Object.freeze([
  'analyze_and_summarize',
  'director_plan_and_critic',
  'adaptive_score_brief',
  'align_music_to_video',
  'plan_intelligent_reframe',
  'plan_transcript_cut',
  'manage_edit_branches',
  'compose_render_graph',
]);

const MEDIA_INDEX_SCHEMA = Object.freeze({
  type: 'object',
  description: 'A MediaIndex v1 or v2 object. Used only inside the skill; results never echo the raw index or transcript text.',
});

const EVIDENCE_ID_SCHEMA = Object.freeze({
  type: 'string',
  pattern: '^ev_[0-9a-f]{16}$',
  description: 'MediaIndex evidence id',
});

function fail(code, error, extra = {}) {
  return { ok: false, code, error, ...extra };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function typeOf(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

/**
 * Minimal JSON Schema checker for the skill contracts (type, required,
 * properties, additionalProperties, items, enum, bounds, pattern).
 * Returns a list of `{ path, message }` issues.
 */
export function validateAgainstJsonSchema(value, schema, path = 'input') {
  const issues = [];
  if (!schema || typeof schema !== 'object') return issues;

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    issues.push({ path, message: `${path} must be one of ${schema.enum.join(', ')}` });
    return issues;
  }

  if (schema.type) {
    const actual = typeOf(value);
    const expectedTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
    const typeOk = expectedTypes.some((expected) => (
      expected === 'integer'
        ? actual === 'number' && Number.isInteger(value)
        : expected === 'number'
          ? actual === 'number' && Number.isFinite(value)
          : actual === expected
    ));
    if (!typeOk) {
      issues.push({ path, message: `${path} must be a ${expectedTypes.join(' or ')}` });
      return issues;
    }
  }

  if (schema.type === 'string' || typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      issues.push({ path, message: `${path} must be at least ${schema.minLength} characters` });
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      issues.push({ path, message: `${path} must be at most ${schema.maxLength} characters` });
    }
    if (typeof schema.pattern === 'string' && !new RegExp(schema.pattern).test(value)) {
      issues.push({ path, message: `${path} does not match ${schema.pattern}` });
    }
  }

  if ((schema.type === 'number' || schema.type === 'integer') && typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      issues.push({ path, message: `${path} must be >= ${schema.minimum}` });
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      issues.push({ path, message: `${path} must be <= ${schema.maximum}` });
    }
  }

  if (schema.type === 'array' && Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      issues.push({ path, message: `${path} needs at least ${schema.minItems} item(s)` });
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      issues.push({ path, message: `${path} allows at most ${schema.maxItems} item(s)` });
    }
    if (schema.items) {
      value.forEach((item, i) => {
        issues.push(...validateAgainstJsonSchema(item, schema.items, `${path}[${i}]`));
      });
    }
  }

  if (schema.type === 'object' && isPlainObject(value)) {
    const props = schema.properties || {};
    for (const key of schema.required || []) {
      if (!(key in value) || value[key] === undefined) {
        issues.push({ path: `${path}.${key}`, message: `${path}.${key} is required` });
      }
    }
    for (const [key, child] of Object.entries(value)) {
      if (!(key in props)) {
        if (schema.additionalProperties === false) {
          issues.push({ path: `${path}.${key}`, message: `${path}.${key} is not a supported argument` });
        }
        continue;
      }
      issues.push(...validateAgainstJsonSchema(child, props[key], `${path}.${key}`));
    }
  }

  return issues;
}

/** True when a skill result still carries transcript text or a raw index dump. */
export function skillResultLeaksIndex(payload) {
  if (previewLeaksIndex(payload) || briefLeaksIndex(payload)) return true;
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload ?? null);
  if (/"transcript"\s*:\s*\[/.test(text)) return true;
  return false;
}

function ownedBy(recordUserId, userId) {
  if (recordUserId == null || userId == null) return false;
  return String(recordUserId) === String(userId);
}

async function resolveMediaIndex(input, context) {
  if (input?.mediaIndex) {
    const errors = validateMediaIndex(input.mediaIndex);
    if (errors.length) {
      return fail('validation_failed', errors.join('; '), { errors });
    }
    return { ok: true, index: input.mediaIndex };
  }
  if (typeof input?.jobId === 'string' && input.jobId) {
    if (context?.userId == null || String(context.userId).trim() === '') {
      return fail('invalid_input', 'jobId lookup requires an authenticated userId in context');
    }
    const record = await getMediaIndexStore().getByJobId(input.jobId);
    if (!record || !ownedBy(record.userId, context.userId)) {
      return fail('not_found', 'Media index not found');
    }
    const errors = validateMediaIndex(record.mediaIndex);
    if (errors.length) {
      return fail('validation_failed', errors.join('; '), { errors });
    }
    return { ok: true, index: record.mediaIndex };
  }
  return fail('invalid_input', 'mediaIndex or jobId is required');
}

function requireUserId(context) {
  if (context?.userId == null || String(context.userId).trim() === '') {
    return fail('invalid_input', 'this skill requires an authenticated userId in context');
  }
  return { ok: true, userId: String(context.userId) };
}

function stripIndexFromPlan(plan) {
  if (!plan || typeof plan !== 'object') return plan;
  const { mediaIndex, observations, ...rest } = plan;
  return rest;
}

async function runAnalyzeAndSummarize(input, context) {
  const resolved = await resolveMediaIndex(input, context);
  if (!resolved.ok) return resolved;
  const summary = summarizeMediaIndex(resolved.index);
  return {
    ok: true,
    result: {
      summary,
      evidencePolicy: 'counts_and_statuses',
    },
  };
}

async function runDirectorPlanAndCritic(input, context) {
  const resolved = await resolveMediaIndex(input, context);
  if (!resolved.ok) return resolved;
  const proposal = proposalFromPlanArgs(input);
  const critic = await criticizeEditProposal(proposal, resolved.index);
  const preview = directorPreview({
    proposal: critic.ok ? critic.proposal : proposal,
    plan: critic.ok ? critic.plan : { steps: [] },
    critic,
    index: resolved.index,
  });
  if (skillResultLeaksIndex(preview)) {
    return fail('validation_failed', 'director preview leaked index content');
  }
  return {
    ok: true,
    result: {
      dryRun: true,
      mutated: false,
      critic: preview.critic,
      preview,
      proposalId: preview.proposalId,
      plan: critic.ok ? critic.plan : null,
      expectedDurationSeconds: critic.ok ? critic.expectedDurationSeconds : null,
    },
  };
}

async function runAdaptiveScoreBrief(input, context) {
  const resolved = await resolveMediaIndex(input, context);
  if (!resolved.ok) return resolved;
  const built = buildAdaptiveScoreBrief(resolved.index);
  if (!built.ok) {
    return fail('validation_failed', built.errors?.[0]?.message || 'could not build score brief', {
      errors: built.errors,
    });
  }
  const briefCheck = validateAdaptiveScoreBrief(built.brief);
  if (!briefCheck.ok) {
    return fail('validation_failed', briefCheck.errors?.[0]?.message || 'score brief failed validation', {
      errors: briefCheck.errors,
    });
  }
  if (briefLeaksIndex(built.brief)) {
    return fail('validation_failed', 'score brief leaked index content');
  }
  const result = { brief: built.brief };
  if (input.includeScore) {
    const scored = mockScoreVideoToMusic({
      schemaVersion: 1,
      direction: 'video_to_music',
      brief: built.brief,
      ...(input.style !== undefined ? { style: input.style } : {}),
      ...(input.mood !== undefined ? { mood: input.mood } : {}),
      ...(input.tempoHint !== undefined ? { tempoHint: input.tempoHint } : {}),
      ...(input.seed !== undefined ? { seed: input.seed } : {}),
    });
    if (!scored.ok) {
      return fail('validation_failed', scored.errors?.[0]?.message || 'mock score failed', {
        errors: scored.errors,
      });
    }
    if (briefLeaksIndex(scored.score)) {
      return fail('validation_failed', 'score result leaked index content');
    }
    result.score = scored.score;
  }
  return { ok: true, result };
}

async function runAlignMusicToVideo(input, context) {
  let videoIndex = input.videoIndex || input.mediaIndex;
  if (!videoIndex && input.jobId) {
    const resolved = await resolveMediaIndex({ jobId: input.jobId }, context);
    if (!resolved.ok) return resolved;
    videoIndex = resolved.index;
  }
  if (videoIndex) {
    const errors = validateMediaIndex(videoIndex);
    if (errors.length) return fail('validation_failed', errors.join('; '), { errors });
  }
  const built = buildMusicToVideoAlignRequest({
    videoIndex,
    videoBrief: input.videoBrief,
    music: input.music,
    snapToleranceSeconds: input.snapToleranceSeconds,
    seed: input.seed,
  });
  if (!built.ok) {
    return fail('validation_failed', built.errors?.[0]?.message || 'align request is invalid', {
      errors: built.errors,
    });
  }
  const aligned = mockAlignMusicToVideo(built.request);
  if (!aligned.ok) {
    return fail('validation_failed', aligned.errors?.[0]?.message || 'music-to-video alignment failed', {
      errors: aligned.errors,
    });
  }
  if (briefLeaksIndex(aligned.plan) || skillResultLeaksIndex(aligned.plan)) {
    return fail('validation_failed', 'cue plan leaked index content');
  }
  return { ok: true, result: { plan: aligned.plan } };
}

async function runPlanIntelligentReframe(input, context) {
  let mediaIndex = input.mediaIndex;
  if (!mediaIndex && input.jobId) {
    const resolved = await resolveMediaIndex({ jobId: input.jobId }, context);
    if (!resolved.ok) return resolved;
    mediaIndex = resolved.index;
  }
  if (mediaIndex) {
    const errors = validateMediaIndex(mediaIndex);
    if (errors.length) return fail('validation_failed', errors.join('; '), { errors });
  }
  const plan = planReframeKeyframes({
    sourceWidth: input.sourceWidth,
    sourceHeight: input.sourceHeight,
    preset: input.preset,
    mediaIndex,
    observations: input.observations,
    selectedSubjectId: input.selectedSubjectId,
    anchor: input.anchor,
    manualKeyframes: input.manualKeyframes,
    safeArea: input.safeArea,
    minZoom: input.minZoom,
    maxZoom: input.maxZoom,
    smoothing: input.smoothing,
    duration: input.duration ?? mediaIndex?.durationSeconds,
  });
  const safePlan = stripIndexFromPlan(plan);
  if (skillResultLeaksIndex(safePlan)) {
    return fail('validation_failed', 'reframe plan leaked index content');
  }
  return {
    ok: true,
    result: {
      dryRun: true,
      mutated: false,
      plan: safePlan,
      citedEvidenceIds: [...(safePlan.evidenceIds || [])],
    },
  };
}

async function runPlanTranscriptCut(input, context) {
  const resolved = await resolveMediaIndex(input, context);
  if (!resolved.ok) return resolved;
  const compiled = compileTranscriptEditPlan(resolved.index, {
    evidenceIds: input.evidenceIds,
    selections: input.selections,
    phrase: input.phrase,
    paddingSec: input.paddingSec,
    guardMarginSec: input.guardMarginSec,
  });
  if (!compiled.ok) {
    return fail('validation_failed', compiled.error || 'transcript cut plan failed', {
      plannerCode: compiled.code,
    });
  }
  const result = {
    dryRun: true,
    mutated: false,
    citedEvidenceIds: compiled.citedEvidenceIds,
    deletedIntervals: compiled.deletedIntervals,
    expectedDurationSec: compiled.expectedDurationSec,
    durationSeconds: compiled.durationSeconds,
    summary: compiled.summary,
    plan: compiled.plan,
  };
  if (skillResultLeaksIndex(result)) {
    return fail('validation_failed', 'transcript cut plan leaked transcript text');
  }
  return { ok: true, result };
}

function publicBranchView(branch) {
  if (!branch) return null;
  return {
    schemaVersion: branch.schemaVersion,
    id: branch.id,
    name: branch.name,
    baseFingerprint: branch.baseFingerprint,
    parentBranchId: branch.parentBranchId,
    plan: branch.plan,
    citedEvidenceIds: branch.citedEvidenceIds,
    summary: branch.summary,
    createdAt: branch.createdAt,
    updatedAt: branch.updatedAt,
  };
}

async function runManageEditBranches(input, context) {
  const user = requireUserId(context);
  if (!user.ok) return user;
  const action = input.action;
  const userId = user.userId;
  try {
    if (action === 'list') {
      const branches = await listBranches({ userId, baseFingerprint: input.baseFingerprint });
      return { ok: true, result: { action, branches: branches.map(publicBranchView) } };
    }
    if (action === 'get') {
      if (!input.branchId) return fail('invalid_input', 'branchId is required for get');
      const branch = await getBranch({ userId, id: input.branchId });
      if (!branch) return fail('not_found', 'Edit branch not found');
      return { ok: true, result: { action, branch: publicBranchView(branch) } };
    }
    if (action === 'create') {
      const branch = await createBranch({
        userId,
        name: input.name,
        baseFingerprint: input.baseFingerprint,
        parentBranchId: input.parentBranchId ?? null,
        plan: input.plan,
        citedEvidenceIds: input.citedEvidenceIds,
        summary: input.summary,
      });
      return { ok: true, result: { action, branch: publicBranchView(branch) } };
    }
    if (action === 'fork') {
      if (!input.branchId) return fail('invalid_input', 'branchId is required for fork');
      const branch = await forkBranch({
        userId,
        branchId: input.branchId,
        name: input.name,
        plan: input.plan,
        citedEvidenceIds: input.citedEvidenceIds,
        summary: input.summary,
      });
      return { ok: true, result: { action, branch: publicBranchView(branch) } };
    }
    if (action === 'diff') {
      if (!input.leftId || !input.rightId) {
        return fail('invalid_input', 'leftId and rightId are required for diff');
      }
      const diff = await diffBranches({ userId, leftId: input.leftId, rightId: input.rightId });
      return { ok: true, result: { action, diff } };
    }
    if (action === 'delete') {
      if (!input.branchId) return fail('invalid_input', 'branchId is required for delete');
      const deleted = await deleteBranch({ userId, id: input.branchId });
      if (!deleted) return fail('not_found', 'Edit branch not found');
      return { ok: true, result: { action, deleted: true, branchId: input.branchId } };
    }
    return fail('invalid_input', 'action must be list, get, create, fork, diff, or delete');
  } catch (error) {
    if (error?.code === 'not_found') return fail('not_found', error.message || 'Edit branch not found');
    if (error?.code === 'invalid_user') return fail('invalid_input', error.message || 'userId is invalid');
    return fail('validation_failed', error?.message || 'edit branch request failed', {
      plannerCode: error?.code,
    });
  }
}

async function runComposeRenderGraph(input) {
  const action = input.action || (input.spec ? 'migrate' : input.graph ? 'compile' : null);
  if (!action) return fail('invalid_input', 'graph or spec is required');

  if (action === 'migrate') {
    if (!input.spec || typeof input.spec !== 'object') {
      return fail('invalid_input', 'spec is required for migrate');
    }
    let graph;
    try {
      graph = migrateSingleChainToRenderGraph(input.spec);
    } catch (error) {
      // Migration refuses specs with unrepresentable steps (#231): surface
      // the dropped-steps list instead of an unhandled throw or, worse, a
      // graph that silently omits them.
      return fail(error?.code || 'migration_failed', error?.message || 'migration failed', {
        ...(Array.isArray(error?.droppedSteps) ? { droppedSteps: error.droppedSteps } : {}),
        ...(Array.isArray(error?.errors) ? { errors: error.errors } : {}),
      });
    }
    const checked = validateRenderGraph(graph);
    if (!checked.ok) {
      return fail('validation_failed', checked.errors?.[0] || 'migrated graph is invalid', {
        errors: checked.errors,
      });
    }
    if (input.compile === false) {
      return { ok: true, result: { dryRun: true, mutated: false, action, graph } };
    }
    const compiled = compileRenderGraph(graph, {
      outputPath: input.outputPath || 'out.mp4',
      paths: input.paths || {},
    });
    if (!compiled.ok) {
      return fail('validation_failed', compiled.errors?.[0] || 'compile failed', { errors: compiled.errors });
    }
    return {
      ok: true,
      result: {
        dryRun: true,
        mutated: false,
        action,
        graph,
        argv: compiled.argv,
        filterComplex: compiled.filterComplex,
        maps: compiled.maps,
      },
    };
  }

  if (!input.graph || typeof input.graph !== 'object') {
    return fail('invalid_input', 'graph is required');
  }
  const checked = validateRenderGraph(input.graph);
  if (action === 'validate') {
    if (!checked.ok) {
      return fail('validation_failed', checked.errors?.[0] || 'graph is invalid', { errors: checked.errors });
    }
    return { ok: true, result: { dryRun: true, mutated: false, action, valid: true } };
  }
  if (!checked.ok) {
    return fail('validation_failed', checked.errors?.[0] || 'graph is invalid', { errors: checked.errors });
  }
  const compiled = compileRenderGraph(input.graph, {
    outputPath: input.outputPath || 'out.mp4',
    paths: input.paths || {},
  });
  if (!compiled.ok) {
    return fail('validation_failed', compiled.errors?.[0] || 'compile failed', { errors: compiled.errors });
  }
  return {
    ok: true,
    result: {
      dryRun: true,
      mutated: false,
      action: 'compile',
      argv: compiled.argv,
      filterComplex: compiled.filterComplex,
      maps: compiled.maps,
    },
  };
}

function skillAnnotations(mutation, { evidenceRequired = false } = {}) {
  return Object.freeze({
    mutation,
    idempotent: mutation !== 'mutating',
    readOnlyHint: mutation !== 'mutating',
    destructiveHint: mutation === 'mutating',
    requiresEvidenceCitation: evidenceRequired,
  });
}

const SKILLS = Object.freeze([
  {
    id: 'analyze_and_summarize',
    name: 'analyze_and_summarize',
    phase: 'A',
    version: '1.0.0',
    description: 'Validate a MediaIndex (inline or stored by jobId) and return the model-safe summary: counts, statuses, silence/black intervals, and loudness. Never returns transcript text or the raw index.',
    mutation: 'read_only',
    idempotent: true,
    preconditions: [
      'Provide a valid MediaIndex or a jobId owned by the authenticated user.',
      'Stored indexes belonging to another user are treated as missing.',
    ],
    evidence: { required: false, cites: [] },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mediaIndex: MEDIA_INDEX_SCHEMA,
        jobId: { type: 'string', minLength: 1, maxLength: 80 },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['summary'],
      properties: {
        summary: { type: 'object' },
        evidencePolicy: { type: 'string' },
      },
    },
    execute: runAnalyzeAndSummarize,
  },
  {
    id: 'director_plan_and_critic',
    name: 'director_plan_and_critic',
    phase: 'B',
    version: '1.0.0',
    description: 'Dry-run a Director Mode proposal against a MediaIndex. The critic checks cited ev_ evidence IDs and compiles a run_edit_plan. The clip is not changed.',
    mutation: 'dry_run',
    idempotent: true,
    preconditions: [
      'A valid MediaIndex or owned jobId is required.',
      'Every storyboard beat and cut must cite at least one real ev_ evidence ID.',
    ],
    evidence: { required: true, cites: ['storyboard.beats', 'cuts'] },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mediaIndex: MEDIA_INDEX_SCHEMA,
        jobId: { type: 'string', minLength: 1, maxLength: 80 },
        proposal: { type: 'object' },
        brief: { type: 'object' },
        storyboard: { type: 'object' },
        cuts: { type: 'array' },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['preview', 'critic'],
      properties: {
        dryRun: { type: 'boolean' },
        mutated: { type: 'boolean' },
        critic: { type: 'object' },
        preview: { type: 'object' },
        proposalId: { type: ['string', 'null'] },
      },
    },
    execute: runDirectorPlanAndCritic,
  },
  {
    id: 'adaptive_score_brief',
    name: 'adaptive_score_brief',
    phase: 'C',
    version: '1.0.0',
    description: 'Build a compact AdaptiveScoreBrief from a MediaIndex. Ducking windows cite transcript evidence IDs only. Optional includeScore runs the deterministic mock scorer.',
    mutation: 'read_only',
    idempotent: true,
    preconditions: [
      'A valid MediaIndex with a known duration is required.',
    ],
    evidence: { required: true, cites: ['citedEvidenceIds', 'shotCues', 'duckingWindows'] },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mediaIndex: MEDIA_INDEX_SCHEMA,
        jobId: { type: 'string', minLength: 1, maxLength: 80 },
        includeScore: { type: 'boolean' },
        style: { type: 'string' },
        mood: { type: 'string', maxLength: 120 },
        tempoHint: { type: 'number', minimum: 40, maximum: 200 },
        seed: { type: 'string', maxLength: 64 },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['brief'],
      properties: {
        brief: { type: 'object' },
        score: { type: 'object' },
      },
    },
    execute: runAdaptiveScoreBrief,
  },
  {
    id: 'align_music_to_video',
    name: 'align_music_to_video',
    phase: 'C',
    version: '1.0.0',
    description: 'Snap video shot boundaries onto a music beat grid and return an AdaptiveCutCuePlan. Cues cite shot and beat ev_ IDs. Does not edit the clip. Planning is a deterministic mock: no audio is analyzed and no real alignment engine runs yet.',
    mutation: 'dry_run',
    idempotent: true,
    preconditions: [
      'Provide videoIndex, videoBrief, mediaIndex, or an owned jobId, plus a music object with beats.',
    ],
    evidence: { required: true, cites: ['cues.evidenceIds'] },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['music'],
      properties: {
        mediaIndex: MEDIA_INDEX_SCHEMA,
        videoIndex: MEDIA_INDEX_SCHEMA,
        videoBrief: { type: 'object' },
        jobId: { type: 'string', minLength: 1, maxLength: 80 },
        music: { type: 'object' },
        snapToleranceSeconds: { type: 'number', minimum: 0, maximum: 1 },
        seed: { type: 'string', maxLength: 64 },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['plan'],
      properties: {
        plan: { type: 'object' },
      },
    },
    execute: runAlignMusicToVideo,
  },
  {
    id: 'plan_intelligent_reframe',
    name: 'plan_intelligent_reframe',
    phase: 'D',
    version: '1.0.0',
    description: 'Plan a bounded, smoothed crop path from MediaIndex visual observations or explicit observation boxes. Returns keyframes and cited ev_ IDs. Does not render.',
    mutation: 'dry_run',
    idempotent: true,
    preconditions: [
      'sourceWidth and sourceHeight describe the source frame.',
      'Tracking uses observations or a schemaVersion 2 MediaIndex with face/person/animal boxes.',
    ],
    evidence: { required: false, cites: ['plan.evidenceIds'] },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mediaIndex: MEDIA_INDEX_SCHEMA,
        jobId: { type: 'string', minLength: 1, maxLength: 80 },
        observations: { type: 'array' },
        sourceWidth: { type: 'number', minimum: 2 },
        sourceHeight: { type: 'number', minimum: 2 },
        preset: { type: 'string' },
        selectedSubjectId: { type: 'string' },
        anchor: { type: 'object' },
        manualKeyframes: { type: 'array' },
        safeArea: {},
        minZoom: { type: 'number' },
        maxZoom: { type: 'number' },
        smoothing: { type: 'object' },
        duration: { type: 'number', minimum: 0 },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['plan'],
      properties: {
        dryRun: { type: 'boolean' },
        plan: { type: 'object' },
        citedEvidenceIds: { type: 'array', items: EVIDENCE_ID_SCHEMA },
      },
    },
    execute: runPlanIntelligentReframe,
  },
  {
    id: 'plan_transcript_cut',
    name: 'plan_transcript_cut',
    phase: 'E',
    version: '1.0.0',
    description: 'Resolve transcript evidence IDs (or a phrase) into deletion intervals and compile a dry-run run_edit_plan of remove_range steps. The result cites ev_ IDs and never includes spoken text.',
    mutation: 'dry_run',
    idempotent: true,
    preconditions: [
      'A valid MediaIndex with transcript evidence is required.',
      'Cite transcript ev_ IDs, selections, or a phrase that matches stored segments.',
    ],
    evidence: { required: true, cites: ['citedEvidenceIds'] },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        mediaIndex: MEDIA_INDEX_SCHEMA,
        jobId: { type: 'string', minLength: 1, maxLength: 80 },
        evidenceIds: { type: 'array', items: EVIDENCE_ID_SCHEMA, minItems: 1 },
        selections: { type: 'array' },
        phrase: { type: 'string', minLength: 1, maxLength: 200 },
        paddingSec: { type: 'number', minimum: 0 },
        guardMarginSec: { type: 'number', minimum: 0 },
      },
    },
    outputSchema: {
      type: 'object',
      required: ['citedEvidenceIds', 'deletedIntervals', 'plan'],
      properties: {
        citedEvidenceIds: { type: 'array', items: EVIDENCE_ID_SCHEMA },
        deletedIntervals: { type: 'array' },
        expectedDurationSec: { type: 'number' },
        summary: { type: 'string' },
        plan: { type: 'object' },
      },
    },
    execute: runPlanTranscriptCut,
  },
  {
    id: 'manage_edit_branches',
    name: 'manage_edit_branches',
    phase: 'F',
    version: '1.0.0',
    description: 'Create, list, get, fork, diff, or delete persistent edit branches for the authenticated user. Another user\'s branch is indistinguishable from a missing one.',
    mutation: 'mutating',
    idempotent: false,
    preconditions: [
      'An authenticated userId is required in invoke context.',
      'create requires name, baseFingerprint, and a run_edit_plan.',
    ],
    evidence: { required: false, cites: ['citedEvidenceIds'] },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['action'],
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'create', 'fork', 'diff', 'delete'] },
        branchId: { type: 'string' },
        leftId: { type: 'string' },
        rightId: { type: 'string' },
        name: { type: 'string', maxLength: 80 },
        baseFingerprint: { type: 'string' },
        parentBranchId: { type: ['string', 'null'] },
        plan: { type: 'object' },
        citedEvidenceIds: { type: 'array', items: { type: 'string' } },
        summary: { type: 'string', maxLength: 500 },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string' },
        branch: { type: 'object' },
        branches: { type: 'array' },
        diff: { type: 'object' },
        deleted: { type: 'boolean' },
      },
    },
    execute: runManageEditBranches,
  },
  {
    id: 'compose_render_graph',
    name: 'compose_render_graph',
    phase: 'G',
    version: '1.0.0',
    description: 'Validate, compile, or migrate a RenderGraph v1. Compilation returns deterministic ffmpeg argv and a filter graph; it does not run ffmpeg or write media.',
    mutation: 'dry_run',
    idempotent: true,
    preconditions: [
      'validate/compile require a RenderGraph v1 object.',
      'migrate requires a single-chain spec (plan steps, titles, captions, audio).',
    ],
    evidence: { required: false, cites: [] },
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        action: { type: 'string', enum: ['validate', 'compile', 'migrate'] },
        graph: { type: 'object' },
        spec: { type: 'object' },
        outputPath: { type: 'string' },
        paths: { type: 'object' },
        compile: { type: 'boolean' },
      },
    },
    outputSchema: {
      type: 'object',
      properties: {
        dryRun: { type: 'boolean' },
        graph: { type: 'object' },
        argv: { type: 'array' },
        filterComplex: { type: 'string' },
        maps: { type: 'object' },
      },
    },
    execute: runComposeRenderGraph,
  },
]);

const SKILL_BY_ID = new Map(SKILLS.map((skill) => [skill.id, skill]));

function publicSkill(skill) {
  return {
    id: skill.id,
    name: skill.name,
    phase: skill.phase,
    version: skill.version,
    description: skill.description,
    mutation: skill.mutation,
    idempotent: skill.idempotent,
    preconditions: [...skill.preconditions],
    evidence: { ...skill.evidence, cites: [...skill.evidence.cites] },
    inputSchema: skill.inputSchema,
    outputSchema: skill.outputSchema,
    annotations: skillAnnotations(skill.mutation, { evidenceRequired: skill.evidence.required }),
  };
}

/** Frozen public skill records (no execute functions). */
export function listEditingSkills() {
  return SKILLS.map(publicSkill);
}

export function getEditingSkill(skillId) {
  const skill = SKILL_BY_ID.get(skillId);
  return skill ? publicSkill(skill) : null;
}

/**
 * Machine-readable WebMCP-style discovery document. Contains no secrets and
 * no user data. `tools` mirrors the skill list in the WebMCP registerTool shape.
 */
export function getWebMcpManifest() {
  const skills = listEditingSkills();
  return {
    schemaVersion: EDITING_SKILLS_SCHEMA_VERSION,
    name: 'finalcap-editing-skills',
    version: EDITING_SKILLS_MANIFEST_VERSION,
    protocol: 'webmcp',
    description: 'FinalCap reusable editing skills over the Phase A–G media contracts.',
    capabilities: {
      discovery: true,
      invoke: true,
      auth: { manifest: 'public', invoke: 'required' },
      mutations: [...EDITING_SKILL_MUTATIONS],
    },
    endpoints: {
      manifest: { method: 'GET', path: '/api/skills/manifest', auth: false },
      invoke: { method: 'POST', path: '/api/skills/:skillId/invoke', auth: true },
    },
    skills,
    tools: skills.map((skill) => ({
      name: skill.name,
      description: skill.description,
      inputSchema: skill.inputSchema,
      annotations: skill.annotations,
    })),
  };
}

function mutationForInvoke(skill, input) {
  if (skill.id !== 'manage_edit_branches') return skill.mutation;
  if (input?.action === 'list' || input?.action === 'get' || input?.action === 'diff') return 'read_only';
  return 'mutating';
}

/**
 * Validate and run one skill against the real A–G modules.
 *
 * @returns {Promise<{ ok: true, skillId, mutation, result } | { ok: false, code, error, errors? }>}
 */
export async function invokeEditingSkill(skillId, input, context = {}) {
  if (typeof skillId !== 'string' || !skillId) {
    return fail('unknown_skill', 'skillId is required');
  }
  const skill = SKILL_BY_ID.get(skillId);
  if (!skill) {
    return fail('unknown_skill', `unknown skill: ${skillId}`);
  }
  if (input == null) input = {};
  if (!isPlainObject(input)) {
    return fail('invalid_input', 'input must be an object');
  }

  const issues = validateAgainstJsonSchema(input, skill.inputSchema, 'input');
  if (issues.length) {
    return fail('invalid_input', issues[0].message, { errors: issues });
  }

  try {
    const executed = await skill.execute(input, context || {});
    if (!executed?.ok) {
      return executed?.code ? executed : fail('validation_failed', executed?.error || 'skill execution failed');
    }
    if (skillResultLeaksIndex(executed.result)) {
      return fail('validation_failed', 'skill result leaked index or transcript content');
    }
    // Declared output schemas are part of the manifest contract (#233):
    // enforce them instead of publishing promises nothing checks.
    if (skill.outputSchema) {
      const outputIssues = validateAgainstJsonSchema(executed.result, skill.outputSchema, 'result');
      if (outputIssues.length) {
        return fail('validation_failed', `skill result violates its declared output schema: ${outputIssues[0].message}`, { errors: outputIssues });
      }
    }
    return {
      ok: true,
      skillId: skill.id,
      mutation: mutationForInvoke(skill, input),
      result: executed.result,
    };
  } catch (error) {
    return fail('validation_failed', error?.message || 'skill execution failed');
  }
}
