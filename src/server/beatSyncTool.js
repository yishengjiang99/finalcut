// Beat-synced cuts. The model calls sync_cuts_to_beats (usually as the only
// step of run_edit_plan) when the user asks to cut to the beat or sync clips
// to the music. The device detects onsets in the music track, estimates the
// tempo, and snaps cut points and transitions onto that grid as one undo.
//
// iOS-only: the web editor has no multi-clip project to snap. Gated at
// BEAT_SYNC_MIN_BUILD in iosToolAllowlist.js.

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export const SYNC_CUTS_TO_BEATS_TOOL_NAME = 'sync_cuts_to_beats';

export const BEAT_SYNC_GUIDANCE =
  'BEAT SYNC: when the user asks to cut to the beat, sync clips to the music, snap cuts or transitions onto the beat, or cut on every beat, every second beat, or every bar, send ONE run_edit_plan that includes sync_cuts_to_beats (it can be the only step, so Undo is one step). ' +
  'interval is "beat" (every beat, the default), "every_2nd" (every second beat), or "bar" (every bar, 4/4). Optional transition is "cut", "crossDissolve", or "fadeThroughBlack". ' +
  'The device finds the music track, detects the beats, and moves the cuts. Put this step before any step that uses range {start, end}, because a transition can change the project duration. ' +
  'If the result is no_music_track or no_clear_beat, nothing changed: tell the user in one sentence, and do not invent beat times or call split or trim to fake a sync. Do not call it again this turn.';

const INTERVALS = Object.freeze(['beat', 'every_2nd', 'bar']);
const TRANSITIONS = Object.freeze(['cut', 'crossDissolve', 'fadeThroughBlack']);
const STEP_REF = /^\$([A-Za-z_][\w-]{0,31})\.([A-Za-z_][\w]{0,63})$/;

function isId(value, allowStepRefs) {
  if (typeof value !== 'string') return false;
  const text = value.trim();
  if (text.length < 1 || text.length > 128) return false;
  if (text.startsWith('$')) return allowStepRefs && STEP_REF.test(text);
  return true;
}

/**
 * Structural check for sync_cuts_to_beats. Returns an error string, or null.
 * Step references are legal for ids and range edges only inside a plan.
 */
export function validateBeatSyncArguments(args, { allowStepRefs = false } = {}) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return 'arguments must be an object';
  const allowed = new Set([
    'interval', 'transition', 'transitionDuration', 'trackId', 'clipId', 'range',
    'expectedRevision', 'idempotencyKey',
  ]);
  for (const key of Object.keys(args)) {
    if (!allowed.has(key)) return `arguments.${key} is not a supported argument`;
  }
  if (args.interval !== undefined && !INTERVALS.includes(args.interval)) {
    return 'interval must be one of beat, every_2nd, bar';
  }
  if (args.transition !== undefined && !TRANSITIONS.includes(args.transition)) {
    return 'transition must be one of cut, crossDissolve, fadeThroughBlack';
  }
  if (args.transitionDuration !== undefined) {
    const value = args.transitionDuration;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 5) {
      return 'transitionDuration must be a number from 0 to 5';
    }
  }
  for (const key of ['trackId', 'clipId']) {
    if (args[key] !== undefined && !isId(args[key], allowStepRefs)) {
      return `${key} must be a non-empty string`;
    }
  }
  if (args.range !== undefined) {
    const range = args.range;
    if (!range || typeof range !== 'object' || Array.isArray(range)) return 'range must be an object';
    for (const key of Object.keys(range)) {
      if (key !== 'start' && key !== 'end') return `range.${key} is not a supported argument`;
    }
    for (const key of ['start', 'end']) {
      const value = range[key];
      if (typeof value === 'string' && allowStepRefs && STEP_REF.test(value.trim())) continue;
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return `range.${key} must be a number >= 0`;
    }
    if (typeof range.start === 'number' && typeof range.end === 'number' && range.end <= range.start) {
      return 'range.end must be greater than range.start';
    }
  }
  if (args.expectedRevision !== undefined) {
    if (!Number.isInteger(args.expectedRevision) || args.expectedRevision < 0) {
      return 'expectedRevision must be an integer >= 0';
    }
  }
  if (args.idempotencyKey !== undefined) {
    if (typeof args.idempotencyKey !== 'string' || args.idempotencyKey.length < 1 || args.idempotencyKey.length > 64) {
      return 'idempotencyKey must be a string of 1 to 64 characters';
    }
  }
  return null;
}

export const SYNC_CUTS_TO_BEATS_TOOL = deepFreeze({
  type: 'function',
  function: {
    name: SYNC_CUTS_TO_BEATS_TOOL_NAME,
    description: 'Snap video cut points and the transitions on those cuts onto the beats of the project music track. ' +
      'Use this when the user says "cut to the beat", "sync my clips to the music", "cut on every other beat", or "cut on the bar". ' +
      'The device detects beats in the music track (not the camera audio), estimates the tempo, and applies every snap as one undo inside run_edit_plan. ' +
      'interval "beat" cuts on every beat (default), "every_2nd" on every second beat, and "bar" on every bar (4 beats). ' +
      'With several video clips, existing cuts move onto the nearest grid point. With one clip, the clip is split on the grid. ' +
      'Optional transition sets the join at each aligned cut. Optional trackId picks the music track; omit it to use the music track. ' +
      'Optional clipId or range limits which cuts move. If there is no music track the call changes nothing and returns no_music_track. ' +
      'If the music has no clear beat it changes nothing and returns no_clear_beat. Do not invent beat times. Videos only — not supported for photos.',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        interval: {
          type: 'string',
          enum: INTERVALS,
          default: 'beat',
          description: 'Which beats to cut on. "beat" = every beat (default). "every_2nd" = every second beat. "bar" = every bar (4 beats).',
        },
        transition: {
          type: 'string',
          enum: TRANSITIONS,
          description: 'Optional. Transition placed on each cut that lands on the grid. Omit to keep the transitions already on those cuts.',
        },
        transitionDuration: {
          type: 'number',
          minimum: 0,
          maximum: 5,
          description: 'Optional transition length in seconds. Omit for a short dissolve that fits the beat. Ignored when transition is "cut".',
        },
        trackId: {
          type: 'string',
          description: 'Optional music-track id. Omit to use the project music track. Never invent an id.',
        },
        clipId: {
          type: 'string',
          description: 'Optional. Only snap cuts that touch this video clip. Omit for every clip.',
        },
        range: {
          type: 'object',
          additionalProperties: false,
          description: 'Optional project-timeline window in seconds. Only cuts inside [start, end) move.',
          properties: {
            start: { type: 'number', minimum: 0, description: 'Window start in PROJECT-timeline seconds (inclusive).' },
            end: { type: 'number', minimum: 0, description: 'Window end in PROJECT-timeline seconds. Must be greater than start.' },
          },
          required: ['start', 'end'],
        },
        expectedRevision: {
          type: 'integer',
          minimum: 0,
          description: 'Optional. The project revision this edit was planned against. A stale plan is rejected and nothing is applied.',
        },
        idempotencyKey: {
          type: 'string',
          description: 'Optional. A stable key for this exact edit within this turn so a retry does not apply it twice.',
        },
      },
      required: [],
    },
  },
});

export const BEAT_SYNC_TOOLS = Object.freeze([SYNC_CUTS_TO_BEATS_TOOL]);
