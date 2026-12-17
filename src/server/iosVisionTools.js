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



export function isIosVisionTool(name) {
  return Object.prototype.hasOwnProperty.call(IOS_VISION_TOOL_MEDIA_TYPES, name);
}

/** System-prompt line when the tool is actually offered. Empty otherwise. */
export function levelHorizonContextLine(offeredTools) {
  if (!Array.isArray(offeredTools)) return '';
  const offered = offeredTools.some(tool => tool?.function?.name === LEVEL_HORIZON_TOOL_NAME);
  return offered ? LEVEL_HORIZON_GUIDANCE : '';
}

// ── pick_thumbnail and segment `keep` (VISION_TRACKING_MIN_BUILD in iosToolAllowlist.js) ─────
// Ranked frames, faces, and tracks stay on the phone. Nothing is uploaded.

export const PICK_THUMBNAIL_TOOL_NAME = 'pick_thumbnail';

export const PICK_THUMBNAIL_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: PICK_THUMBNAIL_TOOL_NAME,
    description: 'Suggest a thumbnail or cover frame from the edited video, then save the one the user picks to Photos. ' +
      'Use for "pick a good thumbnail", "find a nice cover frame", "what frame should I use as the thumbnail". ' +
      'action "suggest" (default) ranks sampled frames on the iPhone and shows the top 3 in chat with their times and scores: ' +
      'Apple aesthetics scores on iOS 18 and later (utility shots such as screenshots and documents are dropped), ' +
      'otherwise face capture quality plus sharpness. The result says which signals were measured. ' +
      'action "save" saves the frame at time (project seconds) to the Photos library as a still image. ' +
      'Call "save" only after the user chose a suggested frame or named a time; never save without that confirmation. ' +
      'Neither action edits the video. Videos only — a photo is already its own thumbnail.',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        action: Object.freeze({
          type: 'string',
          enum: Object.freeze(['suggest', 'save']),
          default: 'suggest',
          description: 'suggest ranks frames and shows the top 3. save stores the frame at time in Photos, after the user confirmed it.',
        }),
        time: Object.freeze({
          type: 'number',
          minimum: 0,
          description: 'For save: project time in seconds of the chosen frame, usually one of the suggested times.',
        }),
      }),
      required: Object.freeze([]),
    }),
  }),
});

export const PICK_THUMBNAIL_GUIDANCE =
  'THUMBNAIL: for a thumbnail or cover frame call pick_thumbnail (action suggest), show the user the times and scores it returns, ' +
  'and call it again with action save and that time only after the user picks one. Repeat only times and scores the result contains. ' +
  'To blur everyone except the main person, call segment with action blur_faces and keep largest_face.';

/** segment `keep`, added for builds that track faces (VISION_TRACKING_MIN_BUILD+). */
export const SEGMENT_KEEP_PARAM = Object.freeze({
  type: 'string',
  enum: Object.freeze(['none', 'largest_face']),
  default: 'none',
  description: 'blur_faces / pixelate_faces only. largest_face keeps the largest face sharp and hides every other face ' +
    '("blur the people behind me", "blur the bystanders", "blur everyone except me"). none hides every face.',
});

/** segment description for builds with tracked faces and `keep`. */
export const SEGMENT_VISION_DESCRIPTION = 'Edit the background behind people, or hide faces, using on-device person detection: blur the background (portrait look), ' +
  'replace it with a colour, remove it, make the background black and white while the person stays in colour, darken the background, blur or pixelate faces. ' +
  'Use for \'blur the background\', \'remove the background\', \'make the background white\', \'keep me in colour\', \'blur faces\'. ' +
  'Faces are detected every few frames and tracked in between, and a face stays hidden for half a second after it is lost, so a missed detection does not reveal it. ' +
  'To hide everyone except the main person ("blur the people behind me", "blur the bystanders") use blur_faces with keep "largest_face". ' +
  'Works on videos and photos; on video it is slow to preview and background removal becomes a solid colour (videos have no transparency). ' +
  'subject \'any\' (pets, objects) is photos only. Out-of-range values are clamped. ' +
  'Strength: intensity 0.25 for \'a bit\'/\'slightly\', 0.5 when no strength is given, 0.8 for \'a lot\'/\'very\'; explicit values override it.';

export const IOS_VISION_TOOLS = Object.freeze([LEVEL_HORIZON_TOOL, PICK_THUMBNAIL_TOOL]);

/** level_horizon: video and photo (audio has no picture to level). pick_thumbnail: video only. */
export const IOS_VISION_TOOL_MEDIA_TYPES = Object.freeze({
  [LEVEL_HORIZON_TOOL_NAME]: Object.freeze(['video', 'image']),
  [PICK_THUMBNAIL_TOOL_NAME]: Object.freeze(['video']),
});

/** System-prompt line when pick_thumbnail is offered. Empty otherwise. */
export function pickThumbnailContextLine(offeredTools) {
  if (!Array.isArray(offeredTools)) return '';
  return offeredTools.some(tool => tool?.function?.name === PICK_THUMBNAIL_TOOL_NAME) ? PICK_THUMBNAIL_GUIDANCE : '';
}
