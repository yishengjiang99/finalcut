// iOS-only Vision tools. The Node server is Linux and cannot run Vision; these
// definitions are offered only through iosToolAllowlist.js (VISION_TOOLS_MIN_BUILD)
// and are never added to src/tools.js or webToolsFor. Later vision tools
// (pick_thumbnail, face-blur keep) reuse this module and the same build gate.
//
// level_horizon measures a horizon on the device and applies one CIStraightenFilter.
// It does not accept an angle: a tilt the model guessed would be an estimate, and
// signals are measured or skipped, never estimated (docs/ios/ON_DEVICE_TOOLS.md §5).

export const LEVEL_HORIZON_TOOL_NAME = 'level_horizon';

export const LEVEL_HORIZON_GUIDANCE =
  'When the user asks to straighten, level, or fix a tilted or crooked horizon, call level_horizon once. ' +
  'Do not guess a rotation and do not call rotate_video for this. ' +
  'The result is a measurement (provenance vision-horizon): status applied, skipped, partial, or failed. ' +
  'If status is skipped, the clip was left unchanged — say so and quote the detail (no horizon detected, or the measured tilt is under 0.5 degrees). ' +
  'Never invent a tilt angle.';

export const LEVEL_HORIZON_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: LEVEL_HORIZON_TOOL_NAME,
    description:
      'Straighten a tilted horizon on the device. Samples about five frames per clip (one frame for a photo), ' +
      'takes the median VNDetectHorizonRequest angle, and applies one CIStraightenFilter at the negated angle. ' +
      'The filter rotates and scales to fill, so the frame size stays the same. ' +
      'Call this for straighten, level the horizon, fix the tilt, or a crooked shot. ' +
      'Do not guess an angle and do not call rotate_video for this. ' +
      'If no horizon is detected, or the measured tilt is under 0.5 degrees, nothing is changed and the result status is skipped — tell the user that, and do not invent an angle. ' +
      'Works on videos and photos.',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({}),
      required: Object.freeze([]),
    }),
  }),
});

export const IOS_VISION_TOOLS = Object.freeze([LEVEL_HORIZON_TOOL]);

/** Video and photo. Audio has no picture to level. */
export const IOS_VISION_TOOL_MEDIA_TYPES = Object.freeze({
  [LEVEL_HORIZON_TOOL_NAME]: Object.freeze(['video', 'image']),
});

export function isIosVisionTool(name) {
  return Object.prototype.hasOwnProperty.call(IOS_VISION_TOOL_MEDIA_TYPES, name);
}

/** System-prompt line when the tool is actually offered. Empty otherwise. */
export function levelHorizonContextLine(offeredTools) {
  if (!Array.isArray(offeredTools)) return '';
  const offered = offeredTools.some(tool => tool?.function?.name === LEVEL_HORIZON_TOOL_NAME);
  return offered ? LEVEL_HORIZON_GUIDANCE : '';
}
