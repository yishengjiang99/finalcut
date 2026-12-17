// On-device Vision tools for FinalCap iOS (docs/ios/ON_DEVICE_TOOLS.md §5,
// docs/api/IOS_GROUPED_TOOLS.md "Vision tools").
//
// pick_thumbnail ranks frames for a cover image and, once the user picks one,
// saves it to Photos. level_horizon straightens a tilted clip or photo with one
// constant CIStraightenFilter. segment gains `keep` so "blur the people behind
// me" keeps the largest tracked face sharp.
//
// Everything runs on the phone with Apple's Vision framework: frames, faces,
// tracks and scores never leave the device, and the Linux server cannot run
// Vision. These definitions are iOS-only (offered through iosToolAllowlist.js
// from VISION_TOOLS_MIN_BUILD) and never reach the web editor.

import { EDIT_TARGET_SCHEMA, EDIT_RANGE_SCHEMA } from './editTarget.js';

/**
 * First FinalCap-iOS build with the pick_thumbnail and level_horizon executors,
 * tracked face blur, and segment `keep`. Must equal the first TestFlight build
 * (ios-testflight run_number on main) that contains them. The latest TestFlight
 * run on main was 71 (2026-12-17), so this is the next one. If 72 is built
 * from a commit without these executors, bump this before merging.
 */
export const VISION_TOOLS_MIN_BUILD = 72;

export const PICK_THUMBNAIL_TOOL_NAME = 'pick_thumbnail';
export const LEVEL_HORIZON_TOOL_NAME = 'level_horizon';
export const VISION_TOOL_NAMES = Object.freeze([PICK_THUMBNAIL_TOOL_NAME, LEVEL_HORIZON_TOOL_NAME]);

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
      'Read-only for the video: neither action edits it. Videos only — a photo is already its own thumbnail.',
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
        target: EDIT_TARGET_SCHEMA,
        range: EDIT_RANGE_SCHEMA,
      }),
      required: Object.freeze([]),
    }),
  }),
});

export const LEVEL_HORIZON_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: LEVEL_HORIZON_TOOL_NAME,
    description: 'Straighten a tilted horizon: Vision measures the horizon angle on a few frames (or reads it from an existing media index), ' +
      'takes the median, and rotates the clip by that constant angle while zooming just enough to fill the frame (no black corners). ' +
      'Use for "straighten this", "level the horizon", "the video is crooked", "fix the tilt". ' +
      'It is one undoable edit per clip, and preview and export look the same. ' +
      'Nothing changes, and the result says so, when the tilt is under 0.5° or no horizon is found — then tell the user and do not retry. ' +
      'For an exact angle the user names ("rotate 3 degrees") use rotate instead. Works on videos and photos.',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        target: EDIT_TARGET_SCHEMA,
        range: EDIT_RANGE_SCHEMA,
      }),
      required: Object.freeze([]),
    }),
  }),
});

export const IOS_VISION_TOOLS = Object.freeze([PICK_THUMBNAIL_TOOL, LEVEL_HORIZON_TOOL]);

export const IOS_VISION_TOOL_MEDIA_TYPES = Object.freeze({
  [PICK_THUMBNAIL_TOOL_NAME]: Object.freeze(['video']),
  [LEVEL_HORIZON_TOOL_NAME]: Object.freeze(['video', 'image']),
});

/** segment `keep`, added for builds that track faces (VISION_TOOLS_MIN_BUILD+). */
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

/** Appended to the system prompt when pick_thumbnail or level_horizon is offered. */
export const VISION_TOOLS_GUIDANCE =
  'VISION TOOLS: for a thumbnail or cover frame call pick_thumbnail (action suggest), show the user the times and scores it returns, ' +
  'and call it again with action save and that time only after the user picks one. ' +
  'To straighten a crooked video or photo call level_horizon once; if it reports no horizon or a tilt under 0.5°, say so and do not retry. ' +
  'To blur everyone except the main person call segment with action blur_faces and keep largest_face. ' +
  'Repeat only times, scores, and angles the tool results contain.';
