// Versioned tool-schema contract shared with native clients (iOS executes tools on device).
// Bump TOOLS_SCHEMA_VERSION and regenerate docs/api/tools-schema.v<N>.json
// (`npm run schema:tools`) whenever src/tools.js changes in a way clients must know about.
import { tools } from '../tools.js';
import { parseFinalCapIosUserAgent } from './clientInfo.js';
import { IOS_GROUPED_TOOLS, IOS_GROUPED_TOOL_MEDIA_TYPES } from './iosGroupedTools.js';
import { withEditScope } from './editTarget.js';
import { IOS_TIMELINE_TOOLS, IOS_TIMELINE_TOOL_MEDIA_TYPES } from './iosTimelineTools.js';
import { IOS_LEGACY_EFFECT_TOOLS } from './iosLegacyEffectTools.js';
import { IOS_SPEECH_TOOLS, READ_SPEECH_TOOL_NAME } from './iosSpeechTools.js';
import { IOS_CAPTION_TOOLS } from './iosCaptionTools.js';
import { MEDIA_ANALYSIS_TOOLS, MEDIA_ANALYSIS_TOOL_NAMES } from './mediaAnalysisTools.js';
import { DIRECTOR_TOOLS, DIRECTOR_TOOL_NAMES } from './directorTools.js';
import { EDIT_BRANCH_TOOLS, EDIT_BRANCH_TOOL_NAMES } from './editBranchTools.js';
import { TRANSCRIPT_EDIT_TOOL_NAMES } from './transcriptEditTools.js';
import { BEAT_SYNC_TOOLS, SYNC_CUTS_TO_BEATS_TOOL_NAME } from './beatSyncTool.js';
import { HIGHLIGHT_REEL_TOOL, HIGHLIGHT_REEL_TOOL_NAME } from './highlightReelTools.js';
import { IOS_VISION_TOOLS, IOS_VISION_TOOL_MEDIA_TYPES, LEVEL_HORIZON_TOOL_NAME, PICK_THUMBNAIL_TOOL_NAME } from './iosVisionTools.js';
import { EDIT_RECIPE_TOOL_NAME, EDIT_RECIPE_TOOLS } from './editRecipeTools.js';
import { HEAVY_EDIT_TOOL_NAMES, IOS_HEAVY_EDIT_TOOLS } from './iosHeavyEdits.js';
import { REFRAME_TOOL_NAME, REFRAME_VIDEO_TOOL } from './reframeVideo.js';
import { filterToolsForUserAgent, supportsStillVideoFromPhotos } from './iosToolAllowlist.js';
import { ffmpegCliToolDefinition, FFMPEG_CLI_TOOL_NAME } from '../ffmpegFallback.js';
import { runFilterGraphToolDefinition, RUN_FILTER_GRAPH_TOOL_NAME } from '../runFilterGraph.js';

/** Web-only: revert the last edit and drop the result clip. Not part of the iOS schema. */
export const UNDO_LAST_EDIT_TOOL_NAME = 'undo_last_edit';
export const undoLastEditToolDefinition = {
  type: 'function',
  function: {
    name: UNDO_LAST_EDIT_TOOL_NAME,
    description: 'Undo the last edit on the open clip: restore the clip that edit was made from, put that clip back as the edit target, and remove the undone result from Project Media. ' +
      'Use this whenever the user asks to undo, revert, or take back the last change ("undo that", "make it black and white, then undo"). ' +
      'Do not rebuild the earlier version with other tools. If there is nothing to undo, or this tool fails or is unavailable, nothing changes: do not clear effects or restore colour as a substitute. Tell the user to tap the Undo button.',
    parameters: { type: 'object', properties: {}, required: [] },
  },
};

export const TOOLS_SCHEMA_VERSION = '1';

/** Tools that operate on a single frame and therefore work on photos too. */
const PHOTO_AND_VIDEO_TOOLS = new Set([
  'resize_video',
  'resize_video_preset',
  'crop_video',
  'rotate_video',
  'flip_video_horizontal',
  'flip_video_vertical',
  'add_text',
  'adjust_brightness',
  'adjust_contrast',
  'adjust_hue',
  'adjust_saturation',
  'apply_color_filter',
  'get_video_dimensions',
  'get_supported_formats',
]);

const PHOTO_ONLY_TOOLS = new Set(['convert_image_format']);

/** One tool for every effect, on every media type. The effect itself rejects a mismatch. */
const EFFECT_TOOLS = new Set(['apply_effect', 'clear_effect', 'list_effects']);

/** Which media types each tool accepts. */
export function mediaTypesForTool(name) {
  if (name === UNDO_LAST_EDIT_TOOL_NAME) return ['video', 'image', 'audio'];
  if (name === REFRAME_TOOL_NAME) return ['video', 'image'];
  if (name === 'run_edit_plan' || name === EDIT_RECIPE_TOOL_NAME) return ['video', 'image', 'audio'];
  if (MEDIA_ANALYSIS_TOOL_NAMES.includes(name)) return ['video', 'audio'];
  if (DIRECTOR_TOOL_NAMES.includes(name)) return ['video', 'audio'];
  if (EDIT_BRANCH_TOOL_NAMES.includes(name)) return ['video', 'audio'];
  if (TRANSCRIPT_EDIT_TOOL_NAMES.includes(name)) return ['video', 'audio'];
  if (name === HIGHLIGHT_REEL_TOOL_NAME) return ['video'];
  if (Object.prototype.hasOwnProperty.call(IOS_VISION_TOOL_MEDIA_TYPES, name)) return [...IOS_VISION_TOOL_MEDIA_TYPES[name]];
  if (Object.prototype.hasOwnProperty.call(IOS_TIMELINE_TOOL_MEDIA_TYPES, name)) return [...IOS_TIMELINE_TOOL_MEDIA_TYPES[name]];
  if (Object.prototype.hasOwnProperty.call(IOS_GROUPED_TOOL_MEDIA_TYPES, name)) return [...IOS_GROUPED_TOOL_MEDIA_TYPES[name]];
  if (EFFECT_TOOLS.has(name)) return ['video', 'image', 'audio'];
  if (PHOTO_ONLY_TOOLS.has(name)) return ['image'];
  if (PHOTO_AND_VIDEO_TOOLS.has(name)) return ['video', 'image'];
  return ['video'];
}

function restrictToMediaType(list, mediaType) {
  if (mediaType !== 'video' && mediaType !== 'image') return list;
  return list.filter(t => mediaTypesForTool(t.function.name).includes(mediaType));
}

/**
 * Tools offered to a client: web/other UAs get src/tools.js (for a media type when given), the
 * same array/objects as before. FinalCap-iOS UAs pick from src/tools.js plus the iOS-only grouped
 * tools, filtered by the build allowlist (iosToolAllowlist.js; youtube_soundtrack is a shared
 * tool gated to YOUTUBE_SOUNDTRACK_MIN_BUILD there, with an iOS description override). The
 * server-side ffmpeg_cli fallback is appended last for iOS so the
 * model treats it as the last resort; the allowlist (FFMPEG_CLI_MIN_BUILD) keeps it away from
 * builds that can't execute it.
 *
 * From STILL_VIDEO_PHOTOS_MIN_BUILD, FinalCap-iOS can turn a photo into a still
 * video, so timeline-capable tools are also offered for image media (not the
 * FFmpeg fallback or the multi-clip timeline tools). Older iOS builds and web
 * keep the frame-only photo list.
 */
export const STILL_VIDEO_PHOTO_CLAUSE =
  ' Works on videos. On a photo, the client first turns it into a still video (requested duration, else soundtrack length, else 10 seconds) and export is a video.';

const VIDEOS_ONLY_SUFFIX = /(?: Videos only — not supported for photos\.| Videos only\.| Videos only \(not photos\)\.)$/;

function isStillVideoAnnotatable(name) {
  if (!name || PHOTO_AND_VIDEO_TOOLS.has(name) || PHOTO_ONLY_TOOLS.has(name) || EFFECT_TOOLS.has(name)) return false;
  if (name === FFMPEG_CLI_TOOL_NAME || name === RUN_FILTER_GRAPH_TOOL_NAME || name === READ_SPEECH_TOOL_NAME || name === REFRAME_TOOL_NAME) return false;
  if (MEDIA_ANALYSIS_TOOL_NAMES.includes(name)) return false;
  if (DIRECTOR_TOOL_NAMES.includes(name)) return false;
  if (EDIT_BRANCH_TOOL_NAMES.includes(name)) return false;
  if (TRANSCRIPT_EDIT_TOOL_NAMES.includes(name)) return false;
  if (name === SYNC_CUTS_TO_BEATS_TOOL_NAME) return false;
  if (name === HIGHLIGHT_REEL_TOOL_NAME || name === EDIT_RECIPE_TOOL_NAME) return false;
  if (name === LEVEL_HORIZON_TOOL_NAME) return false;
  if (HEAVY_EDIT_TOOL_NAMES.includes(name)) return false;
  if (Object.prototype.hasOwnProperty.call(IOS_TIMELINE_TOOL_MEDIA_TYPES, name)) return false;
  return true;
}

/** Append the still-video photo clause to a tool description (idempotent). */
export function withStillVideoPhotoDescription(tool) {
  const desc = tool?.function?.description;
  if (typeof desc !== 'string') return tool;
  if (desc.includes('turns the photo into a still video') || desc.includes('turns it into a still video')) return tool;
  const copy = JSON.parse(JSON.stringify(tool));
  copy.function.description = desc.replace(VIDEOS_ONLY_SUFFIX, '') + STILL_VIDEO_PHOTO_CLAUSE;
  return copy;
}

function annotateStillVideoPhotoDescriptions(list, userAgent) {
  if (!supportsStillVideoFromPhotos(userAgent) || !Array.isArray(list)) return list;
  return list.map(t => (isStillVideoAnnotatable(t?.function?.name) ? withStillVideoPhotoDescription(t) : t));
}

export function offeredToolsFor({ userAgent, mediaType } = {}) {
  const isIos = parseFinalCapIosUserAgent(userAgent).isFinalCapIos;
  const shared = tools;
  // Grouped effect tools gain optional target + range on the copy the model
  // sees. The source definitions stay equal to the build-11 proposal.
  const candidates = isIos
    ? [...shared, ...IOS_LEGACY_EFFECT_TOOLS, ...IOS_GROUPED_TOOLS.map(withEditScope), ...IOS_VISION_TOOLS.map(withEditScope), ...IOS_TIMELINE_TOOLS, ...BEAT_SYNC_TOOLS, ...IOS_SPEECH_TOOLS, ...IOS_CAPTION_TOOLS, ...MEDIA_ANALYSIS_TOOLS, ...DIRECTOR_TOOLS, ...EDIT_BRANCH_TOOLS, HIGHLIGHT_REEL_TOOL, ...EDIT_RECIPE_TOOLS, ...IOS_HEAVY_EDIT_TOOLS, REFRAME_VIDEO_TOOL, ffmpegCliToolDefinition, runFilterGraphToolDefinition]
    : shared;
  if (supportsStillVideoFromPhotos(userAgent) && mediaType === 'image') {
    const timeline = new Set(IOS_TIMELINE_TOOLS.map(t => t.function.name));
    return annotateStillVideoPhotoDescriptions(
      filterToolsForUserAgent(
        candidates.filter(t => {
          const n = t?.function?.name;
          // A photo has no speech to read and no timeline to analyze. Captions still promote it to a still video.
          return n && n !== FFMPEG_CLI_TOOL_NAME && n !== RUN_FILTER_GRAPH_TOOL_NAME && n !== READ_SPEECH_TOOL_NAME
            && n !== SYNC_CUTS_TO_BEATS_TOOL_NAME
            && !MEDIA_ANALYSIS_TOOL_NAMES.includes(n)
            && !DIRECTOR_TOOL_NAMES.includes(n)
            && !EDIT_BRANCH_TOOL_NAMES.includes(n)
            && !TRANSCRIPT_EDIT_TOOL_NAMES.includes(n)
            && n !== HIGHLIGHT_REEL_TOOL_NAME
            && n !== PICK_THUMBNAIL_TOOL_NAME
            && !HEAVY_EDIT_TOOL_NAMES.includes(n) && !timeline.has(n);
        }),
        userAgent,
      ),
      userAgent,
    );
  }
  return annotateStillVideoPhotoDescriptions(
    filterToolsForUserAgent(restrictToMediaType(candidates, mediaType), userAgent),
    userAgent,
  );
}

/**
 * The versioned tool schema. With a FinalCap-iOS `userAgent`, `tools` and `mediaTypes`
 * contain only that build's allowlisted tools; otherwise (and with no argument) all tools.
 */
export function buildToolsSchema({ userAgent } = {}) {
  const offered = offeredToolsFor({ userAgent });
  const mediaTypes = {};
  for (const tool of offered) {
    mediaTypes[tool.function.name] = mediaTypesForTool(tool.function.name);
  }
  return {
    schemaVersion: TOOLS_SCHEMA_VERSION,
    tools: offered,
    mediaTypes,
  };
}

/** Tool definitions applicable to a media type ("video" | "image"); all tools when unknown. */
export function toolsForMediaType(mediaType) {
  return restrictToMediaType(tools, mediaType);
}
