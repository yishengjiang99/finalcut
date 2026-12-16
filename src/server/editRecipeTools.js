// Saved edit recipes for FinalCap-iOS. A recipe is the last on-device edit or
// run_edit_plan with clip targets and time ranges removed. The phone stores it
// and applies it later as one undo. Gated by EDIT_RECIPE_MIN_BUILD in
// iosToolAllowlist.js. The web editor is not offered the tool: it has no
// recipe store.

import { EDIT_TARGET_SCHEMA } from './editTarget.js';

export const EDIT_RECIPE_TOOL_NAME = 'edit_recipe';

export const EDIT_RECIPE_GUIDANCE =
  'Saved looks: when the user says to save this edit, save this look, or "save this as my …", call edit_recipe with action "save" and the look\'s name (for "my vlog look", the name is "vlog look"). ' +
  'The phone stores the last on-device edit or run_edit_plan with clip targets and time ranges removed, so the look applies to any clip. ' +
  'Do not pass steps unless they are defining a look that was not just applied. ' +
  'When they say apply, use, or put a saved look on a clip, call edit_recipe with action "apply", the name, and target for that clip; omit target to use the selected clip. ' +
  'Apply is one undo. Do not repeat the individual edits. ' +
  'action "list" returns the saved names; "rename" needs newName; "delete" removes one. ' +
  'edit_recipe is not a step inside run_edit_plan.';

export const EDIT_RECIPE_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: EDIT_RECIPE_TOOL_NAME,
    description: 'Save, apply, list, rename, or delete a look on this phone. ' +
      'action "save" stores the last on-device edit or run_edit_plan under name (for example "vlog look" when the user says "save this as my vlog look"). ' +
      'Clip targets and time ranges are removed so the look can apply to any clip. Omit steps to save what just ran; pass steps only when the user defines a look that was not just applied. ' +
      'action "apply" runs that saved look on target (or the selected clip when target is omitted) as ONE undo. Do not re-apply the separate edits. ' +
      'action "list" returns the saved names. action "rename" changes name to newName. action "delete" removes one look. ' +
      'Use the name the user gave. If apply says recipe_not_found, list and use one of those names. Not a step inside run_edit_plan.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: Object.freeze({
        action: Object.freeze({
          type: 'string',
          enum: Object.freeze(['save', 'apply', 'list', 'rename', 'delete']),
          description: 'save the last edit, apply a saved look, list looks, rename one, or delete one.',
        }),
        name: Object.freeze({
          type: 'string',
          minLength: 1,
          maxLength: 48,
          description: 'The look\'s name. For "save this as my vlog look" or "apply my vlog look", pass "vlog look". Required for save, apply, rename, and delete.',
        }),
        newName: Object.freeze({
          type: 'string',
          minLength: 1,
          maxLength: 48,
          description: 'Rename only: the new name.',
        }),
        target: EDIT_TARGET_SCHEMA,
        steps: Object.freeze({
          type: 'array',
          maxItems: 20,
          description: 'Save only, and only when the user is defining a look that was not just applied. Each item is {id, tool, arguments}. Targets and ranges are stripped.',
          items: Object.freeze({
            type: 'object',
            additionalProperties: false,
            properties: Object.freeze({
              id: Object.freeze({ type: 'string', minLength: 1, maxLength: 32 }),
              tool: Object.freeze({ type: 'string', minLength: 1, maxLength: 64 }),
              arguments: Object.freeze({ type: 'object' }),
            }),
            required: Object.freeze(['tool', 'arguments']),
          }),
        }),
      }),
      required: Object.freeze(['action']),
    }),
  }),
});

export const EDIT_RECIPE_TOOLS = Object.freeze([EDIT_RECIPE_TOOL]);
