// Server-side tool filtering for the FinalCap iOS app, keyed on its User-Agent.
//
// The iOS app sends `User-Agent: FinalCap-iOS/<build>` (build = CFBundleVersion, an integer).
// For that UA the model is offered only tools the app can run on device: a tool is offered
// when it is listed here AND the app build is >= its minBuild (intersected with the tools
// valid for the media type). A FinalCap-iOS UA with a missing/unparseable build, or a build
// older than every entry, gets NO allowlisted tools — never the full list.
//
// Any other UA (web, older iOS builds that don't send this UA and still upload to the server)
// is unaffected and gets every tool exactly as before.
//
// Seeded from docs/ios/native-tools.md "iOS allowlist (build 10)" (21 tools,
// including generate_captions — on-device speech; translation removed from the iOS definition).
// To ship a tool natively in a new build, add `tool_name: <that build>` here. An entry is either
// a number (minBuild) or `{ minBuild, maxBuild }` (both inclusive) to retire a tool in later builds.
// The grouped effect tools (iOS-only definitions in iosGroupedTools.js) are gated on
// GROUPED_EFFECTS_MIN_BUILD; see docs/api/IOS_GROUPED_TOOLS.md. lyric_captions (shared definition,
// iOS description below) is offered to every FinalCap-iOS build, with no build gate; see docs/api/LYRIC_CAPTIONS.md.

import { parseFinalCapIosUserAgent } from './clientInfo.js';
import { APPLY_COLOR_FILTER_GROUPED_DESCRIPTION } from './iosGroupedTools.js';
import { STYLE_CAPTIONS_IOS_DESCRIPTION, withCaptionOverlayHint } from './iosCaptionTools.js';
import { CLOUD_MEDIA_EDITS_MIN_BUILD, RUN_FILTER_GRAPH_MIN_BUILD } from './iosHeavyEdits.js';
import { RUN_FILTER_GRAPH_TOOL_NAME } from '../runFilterGraph.js';
import { REFRAME_MIN_BUILD, REFRAME_TOOL_NAME } from './reframeVideo.js';
import { PICK_THUMBNAIL_TOOL_NAME, SEGMENT_KEEP_PARAM, SEGMENT_VISION_DESCRIPTION } from './iosVisionTools.js';

/**
 * First FinalCap-iOS build that runs the grouped effect tools (channel_mixer, color_adjust, ...).
 * Must equal the first TestFlight build that contains the executor (ios-testflight run_number).
 * Latest successful ios-testflight run on main was 42 (2026-11-10); this PR's first TestFlight
 * build will be 43.
 */
export const GROUPED_EFFECTS_MIN_BUILD = 43;

/**
 * First FinalCap-iOS build with the server-side ffmpeg_cli fallback executor: when no
 * on-device (AVFoundation) tool can handle the request, the app uploads the video to
 * POST /api/ffmpeg-cli/run and the processed result downloads back as the new clip.
 * Builds below this never get the tool offered. Measured: the on-device handler
 * first appears in TestFlight run 15 (absent at runs 11, 13 and 14).
 */
export const FFMPEG_CLI_MIN_BUILD = 15;

/**
 * First FinalCap-iOS build with the youtube_soundtrack executor: the user pastes a
 * YouTube link in chat, the app fetches the audio via POST /api/youtube-audio/fetch
 * (Cloud processing must be on) and mixes it on device as the video's soundtrack.
 * Builds below this never get the tool offered. Measured: the executor first
 * shipped in TestFlight build 20 (absent at run 19, present at run 20).
 */
export const YOUTUBE_SOUNDTRACK_MIN_BUILD = 20;

/**
 * Last FinalCap-iOS build offered youtube_soundtrack — turned OFF in the
 * agentic layer for the App Store 1.1 release (2026-10-28, at the user's
 * word). The { minBuild, maxBuild } range below is empty on purpose
 * (minBuild 20 > maxBuild 19): no build is offered the tool, so the
 * on-device executor cannot be reached from chat. The web YouTube overlay
 * is a separate path and unaffected. To re-enable, restore the plain
 * minBuild entry using YOUTUBE_SOUNDTRACK_MIN_BUILD (20, the executor's
 * first build) — do not lower it: builds 13–19 have no executor.
 */
export const YOUTUBE_SOUNDTRACK_MAX_BUILD = 19;

/**
 * First FinalCap-iOS build that runs the timeline tools (multi-clip projects,
 * multi-track audio; definitions in iosTimelineTools.js). Gating is by app
 * VERSION: the timeline executor first ships in app version 1.2, whose build
 * number is 14 (PR #124 sets CURRENT_PROJECT_VERSION = 14; TestFlight
 * workflow builds stamp the run_number, >= 21, which also passes). Build
 * numbers are monotonic, so build >= 14 is exactly "version 1.2 or later"
 * for every distributed build — no pre-1.2 build (<= 13) is offered a
 * timeline tool. Do NOT raise this to 20 (the first TestFlight run whose
 * catalog contains the executor): internal TestFlight builds 14–19 lacked
 * it, but the distributed App Store 1.2 binary self-reports 14 and has it,
 * so raising the gate would strip timeline tools from store 1.2 users.
 */
export const TIMELINE_TOOLS_MIN_BUILD = 14;

/** First FinalCap-iOS build with the add_soundtrack executor (GBK-generated music, next TestFlight build after run 38). */
export const ADD_SOUNDTRACK_MIN_BUILD = 39;

/**
 * First FinalCap-iOS build that turns a photo into a still video so captions,
 * soundtrack, trim, and other timeline edits can run. Must equal the first
 * TestFlight build that contains the client (ios-testflight run_number).
 * Latest successful ios-testflight run on main was 44 (2026-11-10); this PR's
 * first TestFlight build will be 45. Older builds keep the frame-only photo
 * tool list and the "unavailable for photos" prompt.
 */
export const STILL_VIDEO_PHOTOS_MIN_BUILD = 45;

/**
 * First FinalCap-iOS build whose chat can answer questions about the spoken
 * words (`read_speech`) without burning captions. Latest successful
 * ios-testflight run on main was 59 (2026-12-02); this ships in the next
 * TestFlight build. Older builds are not offered the tool.
 */
export const READ_SPEECH_MIN_BUILD = 60;

/**
 * First FinalCap-iOS build whose chat executor runs apply_effect, clear_effect,
 * and list_effects. Builds through 64 keep the single-purpose audio/color tools
 * and set_clip_effect: 62 is live, 63 is PR #177, and 64 is PR #181
 * (run_filter_graph). This PR's TestFlight build is 65.
 */
export const EFFECT_REGISTRY_MIN_BUILD = 65;

/**
 * First FinalCap-iOS build whose chat executor runs run_edit_plan as one
 * undo. Builds through 65 keep batch_timeline_edits (independent edits, no
 * step references). This PR's TestFlight build is 66. Web chat is not build
 * gated and is offered run_edit_plan immediately.
 */
export const EDIT_PLAN_MIN_BUILD = 66;

/**
 * First FinalCap-iOS build whose chat executor can run analyze_media and
 * search_media (Phase A media index; definitions in mediaAnalysisTools.js,
 * contract in docs/api/MEDIA_ANALYSIS.md; on-device executor
 * ios/FinalCut/NativeEditing/MediaAnalyzer.swift). The server contract shipped
 * at 67 ahead of the executor, and TestFlight 67–73 shipped without it: those
 * builds answered every call with invalid_arguments, so they are no longer
 * offered the tools. Run 73 is building from 8bc50a2 (#196), which does not
 * contain the executor, so the first build that can is 74. If 74 is built
 * from a commit without it, bump this.
 */
export const MEDIA_ANALYSIS_MIN_BUILD = 74;

/**
 * First FinalCap-iOS build with pick_thumbnail and tracked face blur with
 * segment `keep` (iosVisionTools.js). Same build as the on-device media
 * analyzer (74). level_horizon stays on VISION_TOOLS_MIN_BUILD (73).
 */
export const VISION_TRACKING_MIN_BUILD = 74;

export { REFRAME_MIN_BUILD };

/**
 * First FinalCap-iOS build whose chat executor runs level_horizon
 * (VNDetectHorizonRequest → one CIStraightenFilter; iosVisionTools.js).
 * ios-testflight run 72 is in progress from e0ad446
 * (https://github.com/yishengjiang99/finalcut/actions/runs/49947982805),
 * which does not contain this executor. The first build that can is 73.
 * If build 73 ships without it, bump this.
 */
export const VISION_TOOLS_MIN_BUILD = 73;

/**
 * First FinalCap-iOS build whose chat snaps clip cuts and transitions to the
 * music (`sync_cuts_to_beats`). Detection runs on device with Accelerate.
 * TestFlight builds 67 through 71 launched without this executor. Run 71 is
 * queued from main ae58a4c. The executor first ships in build 72.
 */
export const BEAT_SYNC_MIN_BUILD = 72;

/**
 * First FinalCap-iOS build whose chat executor runs make_highlight_reel:
 * on-device scoring (motion, faces, audio energy, scene changes, plus a
 * stored media index when analyze_media has one) assembled as one
 * run_edit_plan undo. TestFlight 67–69 shipped without it, and 70 launched
 * from e8aff4e without this executor. Builds through 70 are not offered the tool.
 */
export const HIGHLIGHT_REEL_MIN_BUILD = 71;

/**
 * First FinalCap-iOS build that restyles on-device captions (`style_captions`) and
 * removes them in one step (`clear_captions`). The gate is the first TestFlight
 * build that contains this executor. Builds 67 and 68 shipped without it, and 69
 * is building from main a3bcaae, which also does not. Older builds keep burned-in
 * captions with no restyle tool.
 */
export const CAPTION_OVERLAY_MIN_BUILD = 70;

/**
 * First FinalCap-iOS build whose chat can save and apply edit recipes
 * (`edit_recipe`). A recipe is the last on-device edit or run_edit_plan with
 * clip targets and time ranges removed. Applying one runs as one undo.
 * First shipped in TestFlight build 67. (Media analysis is gated separately
 * at 74, MEDIA_ANALYSIS_MIN_BUILD.)
 */
export const EDIT_RECIPE_MIN_BUILD = 67;

/** Inclusive range that ends the build before the effect registry ships. */
const untilEffectRegistry = (minBuild) => Object.freeze({ minBuild, maxBuild: EFFECT_REGISTRY_MIN_BUILD - 1 });

/** adjust_* are replaced by color_adjust from GROUPED_EFFECTS_MIN_BUILD on. */
const retiredAtGroupedEffects = () => Object.freeze({ minBuild: 10, maxBuild: GROUPED_EFFECTS_MIN_BUILD - 1 });

/** True when this UA is FinalCap-iOS at or after STILL_VIDEO_PHOTOS_MIN_BUILD. */
export function supportsStillVideoFromPhotos(userAgent) {
  const { isFinalCapIos, build } = parseFinalCapIosUserAgent(userAgent);
  return isFinalCapIos && Number.isSafeInteger(build) && build >= STILL_VIDEO_PHOTOS_MIN_BUILD;
}

/**
 * @type {Readonly<Record<string, number | Readonly<{ minBuild: number, maxBuild?: number }>>>}
 * tool name → minimum FinalCap-iOS build, or an inclusive { minBuild, maxBuild } range
 */
export const IOS_TOOL_ALLOWLIST = Object.freeze({
  trim_video: 10,
  adjust_speed: 10,
  crop_video: 10,
  rotate_video: 10,
  flip_video_horizontal: 10,
  flip_video_vertical: 10,
  resize_video: 10,
  resize_video_preset: 10,
  // Single-purpose color tools. adjust_* stop at the grouped-effects cutoff.
  // apply_color_filter stays until the shared effect registry.
  adjust_brightness: retiredAtGroupedEffects(),
  adjust_contrast: retiredAtGroupedEffects(),
  adjust_saturation: retiredAtGroupedEffects(),
  adjust_hue: retiredAtGroupedEffects(),
  apply_color_filter: untilEffectRegistry(10),
  add_text: 10,
  adjust_audio_volume: untilEffectRegistry(10),
  audio_fade: untilEffectRegistry(10),
  // Shared effect registry. Not offered through build 64 (62 live, 63 is PR #177, 64 is run_filter_graph).
  apply_effect: EFFECT_REGISTRY_MIN_BUILD,
  clear_effect: EFFECT_REGISTRY_MIN_BUILD,
  list_effects: EFFECT_REGISTRY_MIN_BUILD,
  get_video_dimensions: 10,
  get_supported_formats: 10,
  convert_video_format: 10, // mp4/mov only on device (narrowed below)
  convert_image_format: 10, // jpg/png only on device (narrowed below)
  generate_captions: 10, // on-device speech → SRT/VTT + burn-in; no translation (narrowed below)
  // Audio upload (with consent) → POST /api/lyric-captions → captions drawn on device (described below). No build gate.
  lyric_captions: 10,
  // Grouped effect tools (iOS-only definitions, iosGroupedTools.js).
  channel_mixer: GROUPED_EFFECTS_MIN_BUILD,
  color_adjust: GROUPED_EFFECTS_MIN_BUILD,
  apply_filter: GROUPED_EFFECTS_MIN_BUILD,
  stylize: GROUPED_EFFECTS_MIN_BUILD,
  blur_sharpen: GROUPED_EFFECTS_MIN_BUILD,
  lut: GROUPED_EFFECTS_MIN_BUILD,
  vignette_grain: GROUPED_EFFECTS_MIN_BUILD,
  segment: GROUPED_EFFECTS_MIN_BUILD,
  audio_effect: GROUPED_EFFECTS_MIN_BUILD,
  // ffmpeg_cli through the last binary that does not contain run_filter_graph.
  // Builds 62 and 63 shipped (or are in flight) with this executor and without run_filter_graph.
  ffmpeg_cli: { minBuild: FFMPEG_CLI_MIN_BUILD, maxBuild: RUN_FILTER_GRAPH_MIN_BUILD - 1 },
  [RUN_FILTER_GRAPH_TOOL_NAME]: RUN_FILTER_GRAPH_MIN_BUILD,
  // YouTube-link soundtrack: app fetches the audio from the server, mixes it on device.
  youtube_soundtrack: { minBuild: YOUTUBE_SOUNDTRACK_MIN_BUILD, maxBuild: YOUTUBE_SOUNDTRACK_MAX_BUILD },
  // Generated soundtrack: server runs GBK, app mixes the WAV on device.
  add_soundtrack: ADD_SOUNDTRACK_MIN_BUILD,
  // Timeline tools (iOS-only definitions, iosTimelineTools.js): multi-clip
  // video editing and multi-track audio on the on-device project model.
  get_project_timeline: TIMELINE_TOOLS_MIN_BUILD,
  list_project_assets: TIMELINE_TOOLS_MIN_BUILD,
  get_clip_details: TIMELINE_TOOLS_MIN_BUILD,
  get_audio_track_details: TIMELINE_TOOLS_MIN_BUILD,
  get_project_info: TIMELINE_TOOLS_MIN_BUILD,
  get_project_duration: TIMELINE_TOOLS_MIN_BUILD,
  append_video_clips: TIMELINE_TOOLS_MIN_BUILD,
  insert_video_clip: TIMELINE_TOOLS_MIN_BUILD,
  reorder_video_clips: TIMELINE_TOOLS_MIN_BUILD,
  split_video_clip: TIMELINE_TOOLS_MIN_BUILD,
  trim_video_clip: TIMELINE_TOOLS_MIN_BUILD,
  remove_video_clip: TIMELINE_TOOLS_MIN_BUILD,
  duplicate_video_clip: TIMELINE_TOOLS_MIN_BUILD,
  set_clip_speed: TIMELINE_TOOLS_MIN_BUILD,
  set_clip_effect: untilEffectRegistry(TIMELINE_TOOLS_MIN_BUILD),
  set_clip_original_audio: TIMELINE_TOOLS_MIN_BUILD,
  set_clip_transition: TIMELINE_TOOLS_MIN_BUILD,
  create_audio_track: TIMELINE_TOOLS_MIN_BUILD,
  add_audio_clip: TIMELINE_TOOLS_MIN_BUILD,
  move_audio_clip: TIMELINE_TOOLS_MIN_BUILD,
  trim_audio_clip: TIMELINE_TOOLS_MIN_BUILD,
  remove_audio_clip: TIMELINE_TOOLS_MIN_BUILD,
  set_audio_clip_volume: TIMELINE_TOOLS_MIN_BUILD,
  set_audio_track_volume: TIMELINE_TOOLS_MIN_BUILD,
  mute_audio_track: TIMELINE_TOOLS_MIN_BUILD,
  set_audio_clip_fade: TIMELINE_TOOLS_MIN_BUILD,
  loop_audio_clip: TIMELINE_TOOLS_MIN_BUILD,
  apply_audio_ducking: TIMELINE_TOOLS_MIN_BUILD,
  set_project_canvas: TIMELINE_TOOLS_MIN_BUILD,
  // Independent batch through build 65. Build 66+ runs run_edit_plan instead.
  batch_timeline_edits: { minBuild: TIMELINE_TOOLS_MIN_BUILD, maxBuild: EDIT_PLAN_MIN_BUILD - 1 },
  run_edit_plan: EDIT_PLAN_MIN_BUILD,
  select_timeline_clip: TIMELINE_TOOLS_MIN_BUILD,
  seek_playhead: TIMELINE_TOOLS_MIN_BUILD,
  // Read the spoken words into chat. Does not burn captions. See iosSpeechTools.js.
  read_speech: READ_SPEECH_MIN_BUILD,
  // Restyle and remove on-device captions. style_captions is the shared web tool;
  // clear_captions is iOS-only (iosCaptionTools.js).
  style_captions: CAPTION_OVERLAY_MIN_BUILD,
  clear_captions: CAPTION_OVERLAY_MIN_BUILD,
  // Read-only media index: analyze once, then search evidence. See mediaAnalysisTools.js.
  analyze_media: MEDIA_ANALYSIS_MIN_BUILD,
  search_media: MEDIA_ANALYSIS_MIN_BUILD,
  // On-device horizon straighten (iosVisionTools.js). Not offered on web.
  level_horizon: VISION_TOOLS_MIN_BUILD,
  // Snap video cuts and transitions onto the music. See beatSyncTool.js.
  sync_cuts_to_beats: BEAT_SYNC_MIN_BUILD,
  make_highlight_reel: HIGHLIGHT_REEL_MIN_BUILD,
  // On-device cover-frame picks (iosVisionTools.js). Not offered on web.
  [PICK_THUMBNAIL_TOOL_NAME]: VISION_TRACKING_MIN_BUILD,
  // Subject-tracked crop to 9:16, 1:1, or 4:5. Build 68+.
  [REFRAME_TOOL_NAME]: REFRAME_MIN_BUILD,
  // Saved looks: last on-device edit or plan, with targets and ranges removed.
  edit_recipe: EDIT_RECIPE_MIN_BUILD,
  // Cloud jobs on the shipped TestFlight binaries (62, and 63 in flight).
  // Build RUN_FILTER_GRAPH_MIN_BUILD runs these as run_filter_graph recipes instead.
  stabilize_video: { minBuild: CLOUD_MEDIA_EDITS_MIN_BUILD, maxBuild: RUN_FILTER_GRAPH_MIN_BUILD - 1 },
  remove_silences: { minBuild: CLOUD_MEDIA_EDITS_MIN_BUILD, maxBuild: RUN_FILTER_GRAPH_MIN_BUILD - 1 },
});

/**
 * iOS description of youtube_soundtrack. The tool itself is shared (src/tools.js —
 * the web editor shipped it first, mixing the fetched audio in ffmpeg.wasm); on
 * iOS the app runs it in client mode instead: the link goes to
 * POST /api/youtube-audio/fetch, the audio comes back, the mix is on device.
 * Gated by YOUTUBE_SOUNDTRACK_MIN_BUILD above. Server contract:
 * docs/api/YOUTUBE_SOUNDTRACK.md.
 */
export const YOUTUBE_SOUNDTRACK_IOS_DESCRIPTION = 'Give the video a soundtrack taken from a YouTube video: the user pastes a YouTube link and that video\'s audio becomes the video\'s soundtrack. ' +
  'This is the tool when the user pastes a YouTube link (youtube.com, youtu.be, music.youtube.com, a Shorts link) and asks to use its audio, music or song as the soundtrack or background music, ' +
  'or to replace the video\'s sound with it — e.g. "use this song as the soundtrack", "put this YouTube audio over my video", "add this as background music". The app sends only the link ' +
  '(never the video) to FinalCap, which extracts the audio (sources up to 10 minutes); the app downloads it and mixes it on the phone. The YouTube audio plays from start_offset, trimmed to ' +
  'the video\'s length, and by default the video\'s own audio is muted; set original_volume (0-1) when the user wants their audio kept under the music, and start_offset when they name a ' +
  'point in the song ("start at 1:12" — convert mm:ss to seconds). The soundtrack card in chat lets the user adjust both afterwards. This needs Cloud processing on: if it is off, the ' +
  'app shows a "Not available on iPhone yet" card and nothing is fetched — do not call it again this turn. If the user pastes a YouTube link without saying what to do with it, ask whether ' +
  'they want its audio as the soundtrack. Videos only — not supported for photos.';

/** iOS description of lyric_captions: same routing rules as the web one, plus the on-device flow. */
export const LYRIC_CAPTIONS_IOS_DESCRIPTION = 'Translated captions, run by the app: the original line plus a translation, for speech and for songs. ' +
  'This is the tool for any request to caption or subtitle the video in another language, e.g. "add Chinese captions", ' +
  '"add captions in Chinese", "Chinese subtitles", "translate the video into Chinese and burn the captions", ' +
  '"translate the speech to Spanish", and for music: "add lyrics captions", "subtitle the song in Chinese", ' +
  '"translate the lyrics on the video to Spanish". Set mode "speech" for ordinary talking (interviews, vlogs, dialogue: ' +
  'only obvious recognition errors are fixed, no song lookup), mode "lyrics" for a song or music video, and leave mode "auto" ' +
  'if unsure. Fill target_language from the language the user wants the translation in (Chinese is "zh-Hans" unless they ask ' +
  'for Traditional, then "zh-Hant"); the spoken or sung language is detected automatically, so set source_language only if ' +
  'they name it. If they name two languages ("in German and Chinese"), the sung language is the source and the other is ' +
  'target_language. If they name no translation language, ask which one they want. The app asks the user before uploading ' +
  'anything, then sends only this video\'s audio (never the picture) to FinalCap, which transcribes it, translates each line ' +
  '(for songs it also identifies the song and checks the words against the published lyrics); the app then draws two-line ' +
  'captions on the video (original on top, translation below, about 20% up from the bottom). If Cloud processing is off or the ' +
  'user says Not now, nothing is uploaded and the step is skipped: do not call it again this turn. The result names the ' +
  'language(s) and, for songs, the song, never the lyrics or the speech text; do not quote lines back. Use generate_captions only for same-language ' +
  'subtitles without translation. Videos only — not supported for photos.';

/**
 * generate_captions description for iOS: it is same-language only and translation goes to lyric_captions.
 */
export const GENERATE_CAPTIONS_WITH_LYRIC_DESCRIPTION = 'Generate same-language subtitles from the video audio with on-device speech ' +
  'recognition (SRT/VTT). Use ISO language codes when possible (en, es, fr, de, ja, zh). When burn_in is true (default), burns the ' +
  'captions into the video; when false, adds a soft subtitle track only. This tool never translates: for captions in another ' +
  'language ("add Chinese captions", "translate the video into Chinese") call lyric_captions instead. ' +
  'Use for accessibility or social content in the spoken language. Videos only — not supported for photos.';

/**
 * generate_captions once `read_speech` exists: captions on the video only.
 * Questions about the words go to read_speech and must not burn anything.
 */
export const GENERATE_CAPTIONS_SPEECH_READ_DESCRIPTION = 'Add same-language captions onto the video from its speech, with on-device speech ' +
  'recognition (SRT/VTT). Use ISO language codes when possible (en, es, fr, de, ja, zh). When burn_in is true (default), burns the ' +
  'captions into the video; when false, adds a soft subtitle track only. This tool never translates: for captions in another ' +
  'language ("add Chinese captions", "translate the video into Chinese") call lyric_captions instead. ' +
  'Do not call this to print, quote, summarize, or translate the speech in chat, or to export a transcript the user asked to read. ' +
  'Call read_speech for that — it does not change the video. ' +
  'Use this only when the user wants captions or subtitles added to the video. Videos only — not supported for photos.';

/**
 * lyric_captions once `read_speech` exists. "Translate the speech" as text is not a caption burn.
 */
export const LYRIC_CAPTIONS_SPEECH_READ_DESCRIPTION = 'Translated captions on the video: the original line plus a translation, for speech and for songs. ' +
  'Call this only when the user wants captions or subtitles added onto the video in another language, e.g. "add Chinese captions", ' +
  '"add captions in Chinese", "Chinese subtitles", "translate the video into Chinese and burn the captions", ' +
  'and for music: "add lyrics captions", "subtitle the song in Chinese", "translate the lyrics on the video to Spanish". ' +
  'Do not call this to translate the speech as text in chat, to print or summarize what was said, or to find when a phrase is spoken. ' +
  'Call read_speech for those (task "translate" for a text translation). read_speech does not add captions. ' +
  'Set mode "speech" for ordinary talking, mode "lyrics" for a song, and leave mode "auto" if unsure. ' +
  'Fill target_language from the language the user wants the translation in (Chinese is "zh-Hans" unless they ask ' +
  'for Traditional, then "zh-Hant"). The app sends only this video\'s audio (never the picture) to transcribe and translate it, ' +
  'then draws two-line captions on the video. The result names the language(s), never the speech text; do not quote lines back. ' +
  'Use generate_captions only for same-language captions on the video. Videos only — not supported for photos.';

/**
 * Definition narrowing for the FinalCap-iOS schema (device limits from native-tools.md).
 * Per tool: `params` patches (merged into a property), `addParams` (new optional properties),
 * `removeParams` (dropped, and removed
 * from `required`), an optional replacement `description`, and an optional `minBuild` (the
 * override only applies from that build on; without it, to every build).
 * Applied to copies; the shared tool definitions (web) are never mutated.
 */
export const IOS_TOOL_OVERRIDES = Object.freeze({
  convert_video_format: {
    params: { format: { enum: ['mp4', 'mov'], description: 'The target format to convert to: "mp4" or "mov".' } },
  },
  convert_image_format: {
    params: { format: { enum: ['jpg', 'png'], description: 'Target image format: "jpg" or "png".' } },
  },
  adjust_speed: {
    params: { speed: { minimum: 0.25, maximum: 4 } },
  },
  generate_captions: {
    // No on-device translator in the edit path, and nothing here runs on the server: translation is lyric_captions.
    removeParams: ['translate_language'],
    description: GENERATE_CAPTIONS_WITH_LYRIC_DESCRIPTION,
    params: {
      position: {
        description: 'Burn-in position for the captions: "bottom" (default) or "top".',
      },
      burn_in: {
        description: 'If true (default), burn subtitles into the video frames. If false, only a soft SRT/VTT track (no re-render).',
      },
    },
  },
  lyric_captions: {
    // The app runs it (client mode), not the server: the description says what the user will see.
    description: LYRIC_CAPTIONS_IOS_DESCRIPTION,
  },
  style_captions: {
    minBuild: CAPTION_OVERLAY_MIN_BUILD,
    description: STYLE_CAPTIONS_IOS_DESCRIPTION,
  },
  youtube_soundtrack: {
    // Same split as lyric_captions: shared tool, app-specific wording for the on-device flow.
    description: YOUTUBE_SOUNDTRACK_IOS_DESCRIPTION,
  },
  segment: {
    // Tracked face blur and `keep` (largest_face). Older builds must not receive `keep`:
    // their parser ignores it and would blur every face.
    minBuild: VISION_TRACKING_MIN_BUILD,
    addParams: { keep: SEGMENT_KEEP_PARAM },
    description: SEGMENT_VISION_DESCRIPTION,
  },
  apply_color_filter: {
    // Points film looks to lut, styles to stylize, amounts to color_adjust (grouped builds only).
    minBuild: GROUPED_EFFECTS_MIN_BUILD,
    description: APPLY_COLOR_FILTER_GROUPED_DESCRIPTION,
  },
});

function applyIosOverrides(tool, build) {
  const name = tool?.function?.name;
  const override = Object.prototype.hasOwnProperty.call(IOS_TOOL_OVERRIDES, name) ? IOS_TOOL_OVERRIDES[name] : null;
  if (!override) return tool;
  if (override.minBuild !== undefined && !(build >= override.minBuild)) return tool;
  const copy = JSON.parse(JSON.stringify(tool));
  const parameters = copy.function.parameters || {};
  const props = parameters.properties || {};
  for (const [param, patch] of Object.entries(override.params || {})) {
    if (props[param]) props[param] = { ...props[param], ...patch };
  }
  for (const [param, schema] of Object.entries(override.addParams || {})) {
    props[param] = JSON.parse(JSON.stringify(schema));
  }
  parameters.properties = props;
  for (const param of override.removeParams || []) {
    delete props[param];
    if (Array.isArray(parameters.required)) parameters.required = parameters.required.filter(r => r !== param);
  }
  if (override.description) copy.function.description = override.description;
  return speechReadDescription(copy, build);
}

/**
 * Grouped-tool descriptions name the colour-look and volume tools the build is
 * actually offered. Through build 64 that is apply_color_filter, adjust_audio_volume,
 * and audio_fade. From the effect registry on, those calls are apply_effect.
 */
function effectRegistryWording(tool, build) {
  if (!(build >= EFFECT_REGISTRY_MIN_BUILD)) return tool;
  const description = tool?.function?.description;
  if (typeof description !== 'string') return tool;
  let next = description;
  if (next.includes('apply_color_filter')) next = next.replaceAll('apply_color_filter', 'apply_effect with effect color_filter');
  if (next.includes('adjust_audio_volume and audio_fade')) {
    next = next.replaceAll('adjust_audio_volume and audio_fade', 'apply_effect with effect volume or fade');
  }
  if (next === description) return tool;
  const copy = JSON.parse(JSON.stringify(tool));
  copy.function.description = next;
  return copy;
}

/** Builds that can run read_speech learn that caption tools are for burns only. */
function speechReadDescription(tool, build) {
  if (!(build >= READ_SPEECH_MIN_BUILD)) return tool;
  const name = tool?.function?.name;
  const description = name === 'generate_captions' ? GENERATE_CAPTIONS_SPEECH_READ_DESCRIPTION
    : name === 'lyric_captions' ? LYRIC_CAPTIONS_SPEECH_READ_DESCRIPTION
    : null;
  if (!description) return tool;
  const copy = tool.function.description === description ? tool : JSON.parse(JSON.stringify(tool));
  copy.function.description = description;
  return copy;
}

export { parseFinalCapIosUserAgent };

/**
 * Normalize an allowlist entry to `{ minBuild, maxBuild }` (maxBuild Infinity when open-ended).
 * Returns null for anything that isn't a number or an object with a numeric minBuild.
 */
export function iosBuildRange(entry) {
  if (typeof entry === 'number') return Number.isFinite(entry) ? { minBuild: entry, maxBuild: Infinity } : null;
  if (!entry || typeof entry !== 'object' || typeof entry.minBuild !== 'number' || !Number.isFinite(entry.minBuild)) return null;
  const maxBuild = entry.maxBuild === undefined ? Infinity : entry.maxBuild;
  if (typeof maxBuild !== 'number' || Number.isNaN(maxBuild)) return null;
  return { minBuild: entry.minBuild, maxBuild };
}

/** True when `toolName` is allowlisted for this FinalCap-iOS build (minBuild <= build <= maxBuild). */
export function isToolAllowedForIosBuild(toolName, build, allowlist = IOS_TOOL_ALLOWLIST) {
  if (!Number.isSafeInteger(build)) return false;
  if (!Object.prototype.hasOwnProperty.call(allowlist, toolName)) return false;
  const range = iosBuildRange(allowlist[toolName]);
  return !!range && build >= range.minBuild && build <= range.maxBuild;
}

/**
 * Filter tool definitions (`{ type: "function", function: { name } }`) for a User-Agent.
 * Non-FinalCap-iOS UAs get the input array back unchanged (same reference).
 */
export function filterToolsForUserAgent(tools, userAgent, allowlist = IOS_TOOL_ALLOWLIST) {
  const { isFinalCapIos, build } = parseFinalCapIosUserAgent(userAgent);
  if (!isFinalCapIos) return tools;
  if (!Array.isArray(tools)) return [];
  return tools
    .filter(t => isToolAllowedForIosBuild(t?.function?.name, build, allowlist))
    .map(t => withCaptionOverlayHint(effectRegistryWording(applyIosOverrides(t, build), build), build, CAPTION_OVERLAY_MIN_BUILD));
}
