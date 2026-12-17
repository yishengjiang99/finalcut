// iOS caption overlay tools (build CAPTION_OVERLAY_MIN_BUILD, the first TestFlight
// build that contains the executor).
// style_captions already lives in src/tools.js (the web editor restyles in the browser).
// clear_captions is iOS-only: one undo removes every on-device caption. The web editor
// keeps its own caption-track store and is not offered this tool.
// Neither tool transcribes. The device runs them in NativeToolParser.

export const CLEAR_CAPTIONS_TOOL_NAME = 'clear_captions';

/** Appended to the iOS system prompt when clear_captions is actually offered. */
export const IOS_CAPTION_OVERLAY_GUIDANCE =
  'Auto captions: when the user asks to add captions or subtitles in the video\'s own language ("add captions", "subtitle this"), call generate_captions and do not ask about font or position first. If they already named a size or position, pass those arguments. Captions in another language still use lyric_captions. After captions are on the video, a request to change how they look calls style_captions with only the parts that change, and a request to remove every caption calls clear_captions once. Do not transcribe again to restyle or remove captions. If speech recognition is denied, no speech is found, or the clip is longer than 10 minutes, say so in one line and do not retry.';

export const STYLE_CAPTIONS_IOS_DESCRIPTION =
  'Change the size or position of captions already on the video. Nothing is transcribed again. ' +
  'Send only the parts that change (size, position, position_from_bottom_pct, or font_size). ' +
  'Use this when the user wants bigger, smaller, higher, lower, top, middle, or bottom captions. ' +
  'Do not call generate_captions or lyric_captions again just to change the look. ' +
  'To remove every caption, call clear_captions. Videos only — not supported for photos.';

const VIDEOS_ONLY = ' Videos only — not supported for photos.';
const OVERLAY_HINT =
  ' To change the look afterwards, call style_captions. To remove every caption, call clear_captions once. Do not transcribe again for either.';

/**
 * On caption-overlay builds, tell the model that generate_captions / lyric_captions are not
 * how you restyle or remove. The videos-only sentence stays at the end so the still-video
 * clause can replace it. Other tools, and older builds, are returned unchanged.
 */
export function withCaptionOverlayHint(tool, build, minBuild) {
  if (!(build >= minBuild)) return tool;
  const name = tool?.function?.name;
  if (name !== 'generate_captions' && name !== 'lyric_captions') return tool;
  const description = tool?.function?.description;
  if (typeof description !== 'string' || description.includes('clear_captions')) return tool;
  const copy = JSON.parse(JSON.stringify(tool));
  if (description.endsWith(VIDEOS_ONLY)) {
    copy.function.description = description.slice(0, -VIDEOS_ONLY.length) + OVERLAY_HINT + VIDEOS_ONLY;
  } else {
    copy.function.description = description + OVERLAY_HINT;
  }
  return copy;
}

export const CLEAR_CAPTIONS_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: CLEAR_CAPTIONS_TOOL_NAME,
    description:
      'Remove every caption and subtitle from the video in one step. ' +
      'Use when the user asks to remove, delete, hide, or turn off the captions or subtitles. ' +
      'Nothing is transcribed. One undo puts the captions back. Videos only — not supported for photos.',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({}),
      required: Object.freeze([]),
    }),
  }),
});

export const IOS_CAPTION_TOOLS = Object.freeze([CLEAR_CAPTIONS_TOOL]);
