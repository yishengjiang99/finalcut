// Director Mode chat tools (Phase B): dry-run a critic-checked proposal,
// then commit only after an explicit second call. Neither definition dumps
// a MediaIndex or transcript into model context.

export const PLAN_DIRECTOR_EDIT_TOOL_NAME = 'plan_director_edit';
export const COMMIT_DIRECTOR_EDIT_TOOL_NAME = 'commit_director_edit';
export const DIRECTOR_TOOL_NAMES = Object.freeze([
  PLAN_DIRECTOR_EDIT_TOOL_NAME,
  COMMIT_DIRECTOR_EDIT_TOOL_NAME,
]);

export const DIRECTOR_MODE_GUIDANCE =
  'Director Mode: for a multi-beat edit grounded in the media, call analyze_media and search_media first, then plan_director_edit with a CreativeBrief, Storyboard, and EditProposal. ' +
  'Every storyboard beat and every cut must cite at least one ev_ evidence ID returned by search_media. Never invent an evidence ID or a timestamp. ' +
  'plan_director_edit is a dry run: it checks the proposal against the real media index and returns a preview (intervals, evidence IDs, steps, critic result). It never changes the clip. ' +
  'If the critic rejects the proposal, revise it from the violation codes and call plan_director_edit again. ' +
  'Call commit_director_edit with the approved proposalId only after the critic passes and the user wants the edit applied. ' +
  'Only the index summary (counts and statuses) and search_media hits may be used; do not ask for the full index or a transcript dump.';

const evidenceIdsSchema = Object.freeze({
  type: 'array',
  minItems: 1,
  items: Object.freeze({ type: 'string', minLength: 19, maxLength: 19 }),
  description: 'Evidence IDs from search_media (ev_ plus 16 hex characters). At least one real ID from the media index.',
});

const intervalProps = Object.freeze({
  start: Object.freeze({ type: 'number', description: 'Source-time start in seconds.' }),
  end: Object.freeze({ type: 'number', description: 'Source-time end in seconds, greater than start.' }),
  evidenceIds: evidenceIdsSchema,
});

export const PLAN_DIRECTOR_EDIT_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: PLAN_DIRECTOR_EDIT_TOOL_NAME,
    description: 'Dry-run a Director Mode edit. Builds or checks a CreativeBrief, Storyboard, and EditProposal against the clip\'s media index, runs the deterministic critic, and returns a preview of the chosen intervals, cited evidence IDs, compiled run_edit_plan steps, and the critic result. ' +
      'Read-only — it never changes the media. Call analyze_media and search_media first so every beat and cut cites a real ev_ evidence ID. If the critic fails, revise the proposal from the violation codes. After a pass, call commit_director_edit to apply.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: Object.freeze({
        brief: Object.freeze({
          type: 'object',
          description: 'CreativeBrief: schemaVersion 1 and intent (what the user asked for). Optional constraints.maxDurationSeconds.',
          properties: Object.freeze({
            schemaVersion: Object.freeze({ type: 'integer' }),
            intent: Object.freeze({ type: 'string' }),
            assetId: Object.freeze({ type: 'string' }),
            constraints: Object.freeze({
              type: 'object',
              properties: Object.freeze({
                maxDurationSeconds: Object.freeze({ type: 'number' }),
                minDurationSeconds: Object.freeze({ type: 'number' }),
              }),
            }),
          }),
          required: Object.freeze(['schemaVersion', 'intent']),
        }),
        storyboard: Object.freeze({
          type: 'object',
          description: 'Storyboard: schemaVersion 1 and beats. Each beat has id, start, end, action (keep, remove, emphasize), and evidenceIds.',
          properties: Object.freeze({
            schemaVersion: Object.freeze({ type: 'integer' }),
            beats: Object.freeze({
              type: 'array',
              items: Object.freeze({
                type: 'object',
                properties: Object.freeze({
                  id: Object.freeze({ type: 'string' }),
                  action: Object.freeze({ type: 'string', enum: Object.freeze(['keep', 'remove', 'emphasize']) }),
                  label: Object.freeze({ type: 'string' }),
                  ...intervalProps,
                }),
                required: Object.freeze(['id', 'start', 'end', 'action', 'evidenceIds']),
              }),
            }),
          }),
          required: Object.freeze(['schemaVersion', 'beats']),
        }),
        proposal: Object.freeze({
          type: 'object',
          description: 'Optional EditProposal. When omitted, cuts are taken from storyboard beats whose action is keep or remove.',
        }),
        cuts: Object.freeze({
          type: 'array',
          description: 'Optional cuts for the proposal. Each cut has start, end, action (keep or remove), and evidenceIds.',
          items: Object.freeze({
            type: 'object',
            properties: Object.freeze({
              action: Object.freeze({ type: 'string', enum: Object.freeze(['keep', 'remove']) }),
              ...intervalProps,
            }),
            required: Object.freeze(['start', 'end', 'action', 'evidenceIds']),
          }),
        }),
      }),
      required: Object.freeze(['brief', 'storyboard']),
    }),
  }),
});

export const COMMIT_DIRECTOR_EDIT_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: COMMIT_DIRECTOR_EDIT_TOOL_NAME,
    description: 'Apply a critic-approved Director Mode proposal. Re-runs the critic against the current media index, then executes the compiled run_edit_plan and verifies the output duration. ' +
      'Requires a proposalId from a successful plan_director_edit dry-run. Does nothing when the critic fails. This is the only Director Mode tool that changes the clip.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: Object.freeze({
        proposalId: Object.freeze({
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: 'proposalId returned by a critic-approved plan_director_edit dry-run.',
        }),
      }),
      required: Object.freeze(['proposalId']),
    }),
  }),
});

export const DIRECTOR_TOOLS = Object.freeze([PLAN_DIRECTOR_EDIT_TOOL, COMMIT_DIRECTOR_EDIT_TOOL]);
