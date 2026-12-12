// Shared target + range for edit tools.
//
// `target` picks a clip, an audio track, or the whole project.
// `range` is an optional project-timeline window in seconds. When it is set,
// the device applies the edit only inside that window in one call (it splits
// a clip at the window edges internally when the timeline model needs a
// boundary). Callers must not split, edit, and rejoin to fake a window.
//
// Upgrade 2 (`apply_effect`) should take these same objects. Keep the schema
// fragments and the validators here so that tool does not grow a second copy.

function deepFreeze(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const v of Object.values(value)) deepFreeze(v);
    Object.freeze(value);
  }
  return value;
}

const id = (description) => ({ type: 'string', minLength: 1, maxLength: 128, description });

/** JSON Schema for `{ clipId | trackId | project }`. Exactly one is enforced by validateEditTarget. */
export const EDIT_TARGET_SCHEMA = deepFreeze({
  type: 'object',
  additionalProperties: false,
  description: 'What this edit applies to. Set exactly one of clipId (one clip), trackId (every clip on that audio track), or project:true (the whole project). Video edits accept clipId or project, not trackId. Omit target to keep using the tool\'s own clipId or trackId.',
  properties: {
    clipId: id('Stable clip ID (video or audio, depending on the tool). Never invent an ID.'),
    trackId: id('Stable audio-track ID. Never invent an ID. Not valid on video-clip edits (speed, picture, original camera audio).'),
    project: {
      type: 'boolean',
      description: 'true targets the entire project (every video clip for a picture/speed edit, every audio clip or track for an audio edit). false is invalid.',
    },
  },
});

/** JSON Schema for `{ start, end }` in project-timeline seconds. end > start is enforced by validateEditRange. */
export const EDIT_RANGE_SCHEMA = deepFreeze({
  type: 'object',
  additionalProperties: false,
  description: 'Optional project-timeline window in seconds. The edit applies only where the target overlaps [start, end). Omit to edit the whole target. A window past the end of the target is clamped; a window that misses the target is rejected. Do not split, edit, and rejoin to limit an edit to a time range — pass range on the edit.',
  properties: {
    start: { type: 'number', minimum: 0, description: 'Window start in PROJECT-timeline seconds (inclusive).' },
    end: { type: 'number', minimum: 0, description: 'Window end in PROJECT-timeline seconds. Must be greater than start.' },
  },
  required: ['start', 'end'],
});

export const EDIT_SCOPE_PROPERTIES = deepFreeze({
  target: EDIT_TARGET_SCHEMA,
  range: EDIT_RANGE_SCHEMA,
});

/**
 * Timeline tools that accept target + range, and how a missing target is read.
 * `legacy` is the pre-existing id argument. `allowOmit` means "no id and no
 * target" still means every clip (set_clip_effect). `domain` rejects a target
 * kind the tool cannot apply (a video edit has no track id).
 */
export const RANGED_EDIT_TOOLS = deepFreeze({
  set_clip_speed: { domain: 'video', legacy: 'clipId', allowOmit: false },
  set_clip_effect: { domain: 'video', legacy: 'clipId', allowOmit: true },
  set_clip_original_audio: { domain: 'video', legacy: 'clipId', allowOmit: false },
  set_audio_clip_volume: { domain: 'audioClip', legacy: 'clipId', allowOmit: false },
  set_audio_track_volume: { domain: 'audioTrack', legacy: 'trackId', allowOmit: false },
  mute_audio_track: { domain: 'audioTrack', legacy: 'trackId', allowOmit: false },
});

const RANGE_HINT = ' Optional target selects the scope ({clipId}, {trackId}, or {project:true} — exactly one) and optional range {start, end} (PROJECT-timeline seconds) limits the edit to that window in one call. Do not split, edit, and rejoin to do that. Omit target to keep using clipId/trackId. Video edits accept clipId or project, not trackId.';

/** Append the shared scope sentence to an edit-tool description. */
export function withRangeHint(description) {
  if (typeof description !== 'string' || description.includes('Optional target')) return description;
  return `${description}${RANGE_HINT}`;
}

/**
 * Copy a tool definition and add optional target + range. Used for the grouped
 * effect tools, whose source parameters stay locked to the build-11 proposal.
 * Timeline tools declare the properties themselves.
 */
export function withEditScope(tool) {
  const copy = JSON.parse(JSON.stringify(tool));
  const params = copy?.function?.parameters;
  if (!params || typeof params !== 'object') return copy;
  params.properties = params.properties || {};
  if (!params.properties.target) params.properties.target = JSON.parse(JSON.stringify(EDIT_TARGET_SCHEMA));
  if (!params.properties.range) params.properties.range = JSON.parse(JSON.stringify(EDIT_RANGE_SCHEMA));
  if (typeof copy.function.description === 'string') {
    copy.function.description = withRangeHint(copy.function.description);
  }
  return copy;
}

/**
 * Validate a target object. Returns an error string, or null when it is a
 * single clip, a single track, or the whole project.
 */
export function validateEditTarget(target, where = 'target') {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return `${where} must be an object`;
  const keys = ['clipId', 'trackId', 'project'].filter(key => target[key] !== undefined);
  if (keys.length !== 1) {
    return `${where} must set exactly one of clipId, trackId, or project`;
  }
  if (keys[0] === 'project') {
    return target.project === true ? null : `${where}.project must be true`;
  }
  const value = target[keys[0]];
  if (typeof value !== 'string' || value.length < 1 || value.length > 128) {
    return `${where}.${keys[0]} must be a non-empty string`;
  }
  return null;
}

/** Validate a range object. Returns an error string, or null when start < end and both are finite and ≥ 0. */
export function validateEditRange(range, where = 'range') {
  if (!range || typeof range !== 'object' || Array.isArray(range)) return `${where} must be an object`;
  for (const key of ['start', 'end']) {
    const value = range[key];
    if (typeof value !== 'number' || !Number.isFinite(value)) return `${where}.${key} must be a finite number`;
    if (value < 0) return `${where}.${key} must be >= 0`;
  }
  if (range.end <= range.start) return `${where}.end must be greater than ${where}.start`;
  return null;
}

/**
 * Scope rules for one ranged edit call, after JSON Schema has accepted the
 * shape. Returns an error string, or null. Tools that are not ranged edits
 * return null (their schemas already reject a stray target).
 */
export function validateEditScope(name, args) {
  const spec = RANGED_EDIT_TOOLS[name];
  if (!spec || !args || typeof args !== 'object') return null;
  if (args.target !== undefined) {
    const targetError = validateEditTarget(args.target);
    if (targetError) return targetError;
    const kind = args.target.clipId !== undefined ? 'clipId' : args.target.trackId !== undefined ? 'trackId' : 'project';
    if (spec.domain === 'video' && kind === 'trackId') {
      return 'target.trackId is not valid for a video edit; use clipId or project:true';
    }
    if (spec.domain === 'audioTrack' && kind === 'clipId') {
      return 'target.clipId is not valid for a track edit; use trackId or project:true';
    }
    const legacy = args[spec.legacy];
    if (legacy !== undefined) {
      const same = kind !== 'project' && legacy === args.target[kind];
      if (!same) return `${spec.legacy} conflicts with target; pass one scope`;
    }
  } else if (args[spec.legacy] === undefined && !spec.allowOmit) {
    return `${spec.legacy} or target is required`;
  }
  if (args.range !== undefined) {
    const rangeError = validateEditRange(args.range);
    if (rangeError) return rangeError;
  }
  return null;
}
