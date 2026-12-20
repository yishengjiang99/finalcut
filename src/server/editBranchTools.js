// Chat tools for Phase F creative branching. Definitions live here so the
// web profile and the versioned schema can share them. Execution is on the
// client: the browser fingerprints the open clip, talks to /api/edit-branches,
// and switch_edit_branch replays the stored run_edit_plan on a matching base.

export const SAVE_EDIT_BRANCH_TOOL_NAME = 'save_edit_branch';
export const LIST_EDIT_BRANCHES_TOOL_NAME = 'list_edit_branches';
export const COMPARE_EDIT_BRANCHES_TOOL_NAME = 'compare_edit_branches';
export const SWITCH_EDIT_BRANCH_TOOL_NAME = 'switch_edit_branch';

export const EDIT_BRANCH_TOOL_NAMES = Object.freeze([
  SAVE_EDIT_BRANCH_TOOL_NAME,
  LIST_EDIT_BRANCHES_TOOL_NAME,
  COMPARE_EDIT_BRANCHES_TOOL_NAME,
  SWITCH_EDIT_BRANCH_TOOL_NAME,
]);

export const EDIT_BRANCH_GUIDANCE =
  'Creative branching: when the user wants an alternative edit, a second cut, or to keep this version and try another, call save_edit_branch with a name and the run_edit_plan steps for that version. ' +
  'The browser fingerprints the open base clip; do not invent a fingerprint. list_edit_branches shows the saved alternatives for this clip. ' +
  'compare_edit_branches takes two branch ids and returns a step-by-step diff. ' +
  'switch_edit_branch replays that branch\'s plan on the matching base clip. If the open clip\'s fingerprint does not match, say so and do not claim the edit was applied. ' +
  'These tools are not steps inside run_edit_plan.';

const planStepsSchema = Object.freeze({
  type: 'array',
  minItems: 1,
  maxItems: 20,
  description: 'run_edit_plan steps for this alternative. Each item is {id, tool, arguments}. Omit to save the last plan that ran in this session.',
  items: Object.freeze({
    type: 'object',
    additionalProperties: false,
    properties: Object.freeze({
      id: Object.freeze({ type: 'string', minLength: 1, maxLength: 32 }),
      tool: Object.freeze({ type: 'string', minLength: 1, maxLength: 64 }),
      arguments: Object.freeze({ type: 'object' }),
    }),
    required: Object.freeze(['id', 'tool', 'arguments']),
  }),
});

export const SAVE_EDIT_BRANCH_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: SAVE_EDIT_BRANCH_TOOL_NAME,
    description: 'Save the current alternative edit as a named branch. Stores the run_edit_plan steps against the open clip\'s content fingerprint so the branch survives re-analysis and a later session. ' +
      'Pass steps, or omit them to save the last plan that ran. Does not change the clip. Not a step inside run_edit_plan.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: Object.freeze({
        name: Object.freeze({
          type: 'string',
          minLength: 1,
          maxLength: 80,
          description: 'Short name for this alternative, for example "tighter cut" or "keep the laugh".',
        }),
        steps: planStepsSchema,
        citedEvidenceIds: Object.freeze({
          type: 'array',
          items: Object.freeze({ type: 'string' }),
          description: 'Optional ev_ evidence IDs from search_media that this alternative cites.',
        }),
        summary: Object.freeze({
          type: 'string',
          maxLength: 500,
          description: 'One or two sentences describing how this alternative differs.',
        }),
        parentBranchId: Object.freeze({
          type: 'string',
          description: 'Optional id of the branch this alternative was forked from.',
        }),
      }),
      required: Object.freeze(['name']),
    }),
  }),
});

export const LIST_EDIT_BRANCHES_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: LIST_EDIT_BRANCHES_TOOL_NAME,
    description: 'List saved alternative edit branches for the open clip (matched by content fingerprint). Read-only — it never changes the media. Returns ids, names, summaries, and parent ids.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: Object.freeze({}),
      required: Object.freeze([]),
    }),
  }),
});

export const COMPARE_EDIT_BRANCHES_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: COMPARE_EDIT_BRANCHES_TOOL_NAME,
    description: 'Compare two saved alternative branches on the same base clip. Returns a structured step-by-step diff (same, changed, left only, right only). Read-only — it never changes the media.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: Object.freeze({
        leftId: Object.freeze({ type: 'string', description: 'First branch id from list_edit_branches.' }),
        rightId: Object.freeze({ type: 'string', description: 'Second branch id from list_edit_branches.' }),
      }),
      required: Object.freeze(['leftId', 'rightId']),
    }),
  }),
});

export const SWITCH_EDIT_BRANCH_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: SWITCH_EDIT_BRANCH_TOOL_NAME,
    description: 'Switch to a saved alternative by replaying that branch\'s run_edit_plan on the matching base clip. ' +
      'The browser checks the clip\'s content fingerprint first. If it does not match the branch, the tool fails and the clip is left unchanged. One undo, like run_edit_plan.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: Object.freeze({
        branchId: Object.freeze({
          type: 'string',
          description: 'Branch id from save_edit_branch or list_edit_branches.',
        }),
      }),
      required: Object.freeze(['branchId']),
    }),
  }),
});

export const EDIT_BRANCH_TOOLS = Object.freeze([
  SAVE_EDIT_BRANCH_TOOL,
  LIST_EDIT_BRANCHES_TOOL,
  COMPARE_EDIT_BRANCHES_TOOL,
  SWITCH_EDIT_BRANCH_TOOL,
]);
