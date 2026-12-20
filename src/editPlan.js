// Sequential on-device edit plan. One run_edit_plan call is one undo: steps run
// in order, a later step can read an earlier step's output as "$stepId.field",
// and a failure rolls the whole plan back. iOS builds through 65 keep
// batch_timeline_edits; build 66+ and the web app get this tool instead.

import { TIMELINE_MUTATION_TOOL_NAMES } from './server/iosTimelineTools.js';

export const RUN_EDIT_PLAN_TOOL_NAME = 'run_edit_plan';
export const EDIT_PLAN_MAX_STEPS = 20;

/** Tools whose project duration (or the file's duration) is different afterwards. */
export const DURATION_CHANGING_TOOLS = Object.freeze(new Set([
  'remove_silences', 'remove_range',
  'trim', 'trim_clip', 'trim_video', 'trim_video_clip', 'trim_audio_clip',
  'speed', 'adjust_speed', 'set_clip_speed',
  'split', 'split_clip', 'split_video_clip',
  'sync_cuts_to_beats',
]));

/** Cloud jobs. They run before a plan, never inside the on-device transaction. */
export const CLOUD_PLAN_TOOLS = Object.freeze(new Set([
  'remove_silences', 'stabilize_video', 'run_filter_graph', 'ffmpeg_cli', 'run_ffmpeg', 'search_capabilities',
  'reframe_video',
]));

/** Reads and view queries. They are not edits, so they are not plan steps. */
export const READ_PLAN_TOOLS = Object.freeze(new Set([
  'list_effects', 'get_video_dimensions', 'get_supported_formats', 'get_video_info',
  'get_project_timeline', 'list_project_assets', 'get_clip_details',
  'get_audio_track_details', 'get_project_info', 'get_project_duration',
  'read_speech', 'seek_playhead',
  'analyze_media', 'search_media', 'plan_director_edit',
  'save_edit_branch', 'list_edit_branches', 'compare_edit_branches',
]));

const STEP_REF = /^\$([A-Za-z_][\w-]{0,31})\.([A-Za-z_][\w]{0,63})$/;

/**
 * "$s1.rightClipId" → { step: "s1", field: "rightClipId" }.
 * Anything else (including a longer sentence) is not a reference.
 */
export function parseStepRef(value) {
  if (typeof value !== 'string') return null;
  const match = STEP_REF.exec(value.trim());
  if (!match) return null;
  return { step: match[1], field: match[2] };
}

export function isDurationChangingTool(name) {
  return DURATION_CHANGING_TOOLS.has(name);
}

export function stepArguments(step) {
  if (!step || typeof step !== 'object') return null;
  if (step.arguments && typeof step.arguments === 'object' && !Array.isArray(step.arguments)) return step.arguments;
  return null;
}

export function stepHasRange(step) {
  const range = stepArguments(step)?.range;
  return Boolean(range) && typeof range === 'object' && !Array.isArray(range) && ('start' in range || 'end' in range);
}

/**
 * Duration-changing steps must run before any later step that carries
 * `range: {start, end}`. A duration step that itself has a range does not
 * count as a downstream range edit.
 * @returns {string | null}
 */
export function durationBeforeRangeIssue(steps) {
  let rangeStepId = null;
  for (const step of steps) {
    if (rangeStepId && isDurationChangingTool(step?.tool)) {
      return `Step "${step.id}" (${step.tool}) changes duration after range edit "${rangeStepId}". `
        + 'Put remove_silences, remove_range, trim, speed, and split before steps that use range {start, end}, so timestamps do not shift.';
    }
    if (stepHasRange(step)) rangeStepId = step.id;
  }
  return null;
}

function walk(value, visit) {
  const replaced = visit(value);
  if (replaced !== value) return replaced;
  if (Array.isArray(value)) return value.map(item => walk(item, visit));
  if (value && typeof value === 'object') {
    const out = {};
    for (const [key, child] of Object.entries(value)) out[key] = walk(child, visit);
    return out;
  }
  return value;
}

export function collectStepRefs(value, found = []) {
  walk(value, (node) => {
    const ref = parseStepRef(node);
    if (ref) found.push(ref);
    return node;
  });
  return found;
}

/**
 * Replace exact "$stepId.field" strings with that step's output.
 * Throws StepRefError when the step is unknown, has not run, or lacks the field.
 */
export class StepRefError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StepRefError';
  }
}

export function resolveStepValue(value, outputs, { priorIds, allIds }) {
  return walk(value, (node) => {
    const ref = parseStepRef(node);
    if (!ref) return node;
    if (!allIds.has(ref.step)) {
      throw new StepRefError(`unknown step reference $${ref.step}.${ref.field}`);
    }
    if (!priorIds.has(ref.step)) {
      throw new StepRefError(`$${ref.step}.${ref.field} refers to a step that has not run yet`);
    }
    const produced = outputs[ref.step];
    if (!produced || !Object.prototype.hasOwnProperty.call(produced, ref.field)) {
      throw new StepRefError(`step ${ref.step} did not produce "${ref.field}"`);
    }
    return produced[ref.field];
  });
}

export function normalizePlanSteps(rawSteps) {
  if (!Array.isArray(rawSteps)) return null;
  const steps = [];
  for (const step of rawSteps) {
    const args = stepArguments(step);
    if (!step || typeof step.id !== 'string' || typeof step.tool !== 'string' || !args) return null;
    steps.push({ id: step.id, tool: step.tool, arguments: args });
  }
  return steps;
}

function forwardRefIssue(steps) {
  const seen = new Set();
  const all = new Set(steps.map(step => step.id));
  for (const step of steps) {
    for (const ref of collectStepRefs(step.arguments)) {
      if (!all.has(ref.step)) return `unknown step reference $${ref.step}.${ref.field}`;
      if (!seen.has(ref.step)) return `$${ref.step}.${ref.field} refers to a step that has not run yet`;
    }
    seen.add(step.id);
  }
  return null;
}

function planToolError(name, { surface, knownTools }) {
  if (CLOUD_PLAN_TOOLS.has(name)) {
    return `${name} is a cloud job. Call it before run_edit_plan, not inside the plan.`;
  }
  if (READ_PLAN_TOOLS.has(name) || name === 'run_edit_plan' || name === 'batch_timeline_edits' || name === 'commit_director_edit' || name === 'switch_edit_branch') {
    return name === 'run_edit_plan' || name === 'batch_timeline_edits' || name === 'commit_director_edit' || name === 'switch_edit_branch'
      ? `${name} cannot be nested inside run_edit_plan.`
      : `${name} only reads. Call it before the plan.`;
  }
  if (knownTools && !knownTools.has(name)) return `${name} is not available on this build.`;
  if (surface === 'ios' && !isIosPlanTool(name)) return `${name} is not an on-device edit.`;
  return null;
}

/** Timeline mutations plus the on-device audio, color, overlay, and text edits. */
const IOS_PLAN_EXTRAS = new Set([
  'append_video_clips', 'add_audio_clip',
  'apply_effect', 'clear_effect',
  'add_text', 'crop_video', 'rotate_video', 'flip_video_horizontal', 'flip_video_vertical',
  'resize_video', 'resize_video_preset', 'trim_video', 'adjust_speed',
  'channel_mixer', 'color_adjust', 'apply_filter', 'stylize', 'blur_sharpen',
  'lut', 'vignette_grain', 'segment', 'audio_effect',
  'sync_cuts_to_beats',
]);

const IOS_PLAN_BLOCKED = new Set([
  'set_clip_effect', // retired when the effect registry shipped
]);

export function isIosPlanTool(name) {
  if (!name || IOS_PLAN_BLOCKED.has(name) || CLOUD_PLAN_TOOLS.has(name) || READ_PLAN_TOOLS.has(name)) return false;
  if (name === 'run_edit_plan' || name === 'batch_timeline_edits' || name === 'commit_director_edit' || name === 'plan_director_edit') return false;
  if (name === 'save_edit_branch' || name === 'list_edit_branches' || name === 'compare_edit_branches' || name === 'switch_edit_branch') return false;
  if (TIMELINE_MUTATION_TOOL_NAMES.includes(name)) return true;
  return IOS_PLAN_EXTRAS.has(name);
}

/**
 * Structural validation shared by the server (before the device runs) and the
 * browser executor. `knownTools` is the set the client was actually offered.
 * @returns {string | null}
 */
export function validatePlanStructure(args, { surface = 'web', knownTools = null, checkStepArguments = null } = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  if (!Array.isArray(args.steps)) return 'steps must be an array';
  if (args.steps.length < 1) return 'steps needs at least 1 edit';
  if (args.steps.length > EDIT_PLAN_MAX_STEPS) return `steps allows at most ${EDIT_PLAN_MAX_STEPS} edits`;
  const steps = normalizePlanSteps(args.steps);
  if (!steps) return 'each step needs id, tool, and arguments';
  const seen = new Set();
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    if (!/^[A-Za-z_][\w-]{0,31}$/.test(step.id)) {
      return `steps[${i}].id must start with a letter so later steps can reference it`;
    }
    if (seen.has(step.id)) return `duplicate step id ${step.id}`;
    seen.add(step.id);
    if (!step.tool) return `steps[${i}].tool is required`;
  }
  const order = durationBeforeRangeIssue(steps);
  if (order) return order;
  const refs = forwardRefIssue(steps);
  if (refs) return refs;
  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const toolError = planToolError(step.tool, { surface, knownTools });
    if (toolError) return `steps[${i}] (${step.tool}): ${toolError}`;
    if (checkStepArguments) {
      const argError = checkStepArguments(step.tool, step.arguments);
      if (argError) return `steps[${i}] (${step.tool}): ${argError}`;
    }
  }
  return null;
}

export const EDIT_PLAN_PROMPT = [
  'Multi-part requests: complete every clause, or say in the final answer which clause you skipped and why it was blocked. Do not stop after the first edit.',
  'When several on-device edits belong to one request, send one run_edit_plan so they share a single undo, instead of a series of separate tool calls. Later steps read earlier outputs as "$stepId.field" (for example "$s1.rightClipId" or "$s2.clipId").',
  'Order duration-changing steps before range edits: remove_silences, trim, speed, and split run before any step that passes range {start, end}. remove_silences is a cloud job — call it before the plan, not as a step. A range is applied to the timeline those earlier steps leave behind.',
].join(' ');

const stepSchema = {
  type: 'object',
  additionalProperties: false,
  description: 'One on-device edit. id is how later steps refer to this step\'s output.',
  properties: {
    id: {
      type: 'string', minLength: 1, maxLength: 32,
      description: 'Short id, starting with a letter (for example "s1"). Later steps use "$s1.rightClipId" or "$s1.clipId".',
    },
    tool: {
      type: 'string', minLength: 1, maxLength: 64,
      description: 'An on-device edit tool offered in this conversation (timeline edits, apply_effect, clear_effect, text, crop, color, audio). Not a cloud job and not a nested run_edit_plan.',
    },
    arguments: {
      type: 'object',
      description: 'Arguments for that tool. A string may be "$stepId.field" to use an earlier step\'s output.',
    },
  },
  required: ['id', 'tool', 'arguments'],
};

export const runEditPlanTool = {
  type: 'function',
  function: {
    name: RUN_EDIT_PLAN_TOOL_NAME,
    description: 'Apply several on-device edits in order as ONE undo. If any step fails, none are kept and the result names the failing step. '
      + 'A later step may set a string argument to "$stepId.field" (for example "$s1.rightClipId" after split_video_clip, or "$s2.clipId"). '
      + 'Put duration-changing steps (trim, speed, split) before any step with range {start, end}. '
      + 'remove_silences, stabilize_video, and run_filter_graph are cloud jobs: call them before this plan, not inside it. '
      + 'Use this for a sentence with several edits. Finish every clause, or say which clause you skipped and why. Max 20 steps.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: EDIT_PLAN_MAX_STEPS,
          description: 'Edits in the order they should run.',
          items: stepSchema,
        },
        expectedRevision: {
          type: 'integer',
          minimum: 0,
          description: 'Optional. The project revision this plan was built against. If the project has changed, the device rejects the whole plan with project_revision_conflict and includes the current snapshot. Nothing is applied.',
        },
        idempotencyKey: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'Optional. A retried plan with the same key returns the original result and does not apply twice.',
        },
      },
      required: ['steps'],
    },
  },
};

/**
 * Run an already-validated plan. `runStep(tool, args)` returns `{ ok, error?, output? }`.
 * On the first failure, later steps do not run and the caller rolls back.
 */
export async function runEditPlan(args, { runStep, onStep, allowTool } = {}) {
  const steps = normalizePlanSteps(args?.steps);
  if (!steps) {
    return { ok: false, error: 'invalid_arguments', message: 'each step needs id, tool, and arguments' };
  }
  const allIds = new Set(steps.map(step => step.id));
  const outputs = {};
  const stepResults = [];
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index];
    if (onStep) onStep(index, steps.length, step);
    if (allowTool && !allowTool(step.tool)) {
      return planFailure(index, steps.length, step, `${step.tool} is not an on-device edit`, 'invalid_arguments', stepResults);
    }
    const priorIds = new Set(steps.slice(0, index).map(item => item.id));
    let resolved;
    try {
      resolved = resolveStepValue(step.arguments, outputs, { priorIds, allIds });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'bad step reference';
      return planFailure(index, steps.length, step, message, 'invalid_arguments', stepResults);
    }
    let result;
    try {
      result = await runStep(step.tool, resolved, step);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'step failed';
      return planFailure(index, steps.length, step, message, 'failed', stepResults);
    }
    if (!result || result.ok === false) {
      const code = result?.error || 'failed';
      const message = result?.message || code;
      return planFailure(index, steps.length, step, message, code, stepResults);
    }
    const output = result.output && typeof result.output === 'object' ? result.output : {};
    outputs[step.id] = output;
    stepResults.push({ id: step.id, tool: step.tool, ok: true, output });
  }
  const last = stepResults.at(-1)?.output || {};
  return {
    ok: true,
    output: {
      ...last,
      steps: stepResults,
    },
  };
}

export function planFailureDetail(index, count, step, message) {
  return `Step ${index + 1}/${count} (${step.id}, ${step.tool}) failed: ${message}. Nothing was applied.`;
}

function planFailure(index, count, step, message, code, stepResults) {
  return {
    ok: false,
    error: code === 'unsupported_on_device' ? 'invalid_arguments' : (code || 'invalid_arguments'),
    message: planFailureDetail(index, count, step, message),
    output: {
      failedStepIndex: index,
      failedStepId: step.id,
      failedStepTool: step.tool,
      stepError: code,
      steps: stepResults,
    },
  };
}
