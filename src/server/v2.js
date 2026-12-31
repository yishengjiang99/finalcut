// /api/v2: the web app's in-browser FFmpeg editor. Grok plans on the server; the browser runs
// the tool calls in ffmpeg.wasm and posts back small results (durations, probe info). No route
// here accepts video. These routes are additions: nothing under /api/* that the FinalCap iOS app
// calls is changed.
import express from 'express';
import vm from 'vm';
import multer from 'multer';
import { promises as fs, readFileSync } from 'fs';
import path from 'path';
import { randomUUID } from 'crypto';
import { fileURLToPath } from 'url';
import { OPENAI_API_KEY, TMP_DIR } from './config.js';
import { apiLimiter, videoProcessLimiter, requireAuthenticatedUser, requireInferenceAccess } from './middleware.js';
import { handleClientExecution } from './chat.js';
import { parseSuggestionMedia, suggestionsFor, suggestionsStore } from './iosSuggestions.js';
import { userActionHistoryStore } from './userActionHistory.js';
import { EDIT_PLAN_PROMPT } from '../editPlan.js';
import { toolsForMediaType, undoLastEditToolDefinition, UNDO_LAST_EDIT_TOOL_NAME } from './toolsSchema.js';
import { MEDIA_ANALYSIS_TOOLS } from './mediaAnalysisTools.js';
import { mediaAnalysisEnabled } from './mediaAnalysis.js';
import { STABILIZE_VIDEO_TOOL, REMOVE_SILENCES_TOOL } from './iosHeavyEdits.js';
import { DIRECTOR_TOOLS, DIRECTOR_MODE_GUIDANCE } from './directorTools.js';
import { EDIT_BRANCH_TOOLS, EDIT_BRANCH_GUIDANCE } from './editBranchTools.js';
import { TRANSCRIPT_EDIT_TOOLS, TRANSCRIPT_EDIT_GUIDANCE } from './transcriptEditTools.js';
import { editingSkillsRouter } from './editingSkillsRouter.js';
import { splitAudioIfNeeded, transcribeWithOpenAI, mergeDiarizedSegmentsWithOffsets } from './captions.js';
import { buildSrtAndVtt } from './utils.js';
import { normalizeLanguageCode, srtHasSpeech, wavPeakAmplitude } from './captionHelpers.js';
import { DEFAULT_CLIP_LIMITS } from '../wasm/clipLimits.js';
import { CLI_OUTPUT_FORMATS } from '../wasm/ops/multi.js';
import { runProcess, FFMPEG_BIN } from '../../server/ffmpeg/ffmpeg-executor.js';
import { searchYouTubeVideos } from '../../server/tools/youtube-search-tool.js';
import { detectTextRegions, TextDetectionError } from '../../server/tools/text-detection-tool.js';

const DIR = path.dirname(fileURLToPath(import.meta.url));
export const WASM_CATALOG_PATH = path.join(DIR, '..', '..', 'server', 'ffmpeg', 'wasm-capabilities.json');

// ─── Capability catalog of the wasm FFmpeg build ─────────────────────────────

// Commands known to work in the browser core, for requests the typed tools do not cover.
export const RECIPES = [
  { task: 'make a GIF', command: 'ffmpeg -i input -vf "fps=10,scale=480:-2:flags=lanczos" output.gif' },
  { task: 'grab one frame as an image', command: 'ffmpeg -ss 1 -i input -frames:v 1 output.png' },
  { task: 'remove the audio', command: 'ffmpeg -i input -c:v copy -an output.mp4' },
  { task: 'reverse the video and audio', command: 'ffmpeg -i input -vf reverse -af areverse output.mp4' },
  { task: 'blur', command: 'ffmpeg -i input -vf "gblur=sigma=8" -c:a copy output.mp4' },
  { task: 'sharpen', command: 'ffmpeg -i input -vf "unsharp=5:5:1.0" -c:a copy output.mp4' },
  { task: 'vignette', command: 'ffmpeg -i input -vf vignette -c:a copy output.mp4' },
  { task: 'change the frame rate', command: 'ffmpeg -i input -r 24 -c:a copy output.mp4' },
  { task: 'compress to a smaller file', command: 'ffmpeg -i input -c:v libx264 -preset veryfast -crf 30 -c:a aac -b:a 96k output.mp4' },
  { task: 'pad to a square with black bars', command: 'ffmpeg -i input -vf "pad=max(iw\\,ih):max(iw\\,ih):(ow-iw)/2:(oh-ih)/2" -c:a copy output.mp4' },
  { task: 'loop the clip twice', command: 'ffmpeg -stream_loop 1 -i input -c copy output.mp4' },
  { task: 'picture-in-picture of the same clip', command: 'ffmpeg -i input -i input -filter_complex "[1:v]scale=iw/4:-2[pip];[0:v][pip]overlay=W-w-20:H-h-20" -c:a copy output.mp4' },
];

const EMPTY_CATALOG = { generated: null, ffmpeg: null, core: null, filters: [], encoders: [], decoders: [], muxers: [], demuxers: [] };
let catalogCache = null;

/** The catalog written by scripts/generate-wasm-capabilities.mjs (empty when the file is missing). */
export function loadWasmCatalog(file = WASM_CATALOG_PATH) {
  if (catalogCache && file === WASM_CATALOG_PATH) return catalogCache;
  let catalog = EMPTY_CATALOG;
  try {
    catalog = { ...EMPTY_CATALOG, ...JSON.parse(readFileSync(file, 'utf8')) };
  } catch (error) {
    console.warn('WARNING: wasm FFmpeg capability catalog is missing or unreadable:', error.message);
  }
  if (file === WASM_CATALOG_PATH) catalogCache = catalog;
  return catalog;
}

// ─── FFmpeg help lookup (the model's `ffmpeg -h ... | grep`) ─────────────────

// The help commands the lookup may run on the server's FFmpeg. None of them reads media.
const HELP_LISTS = ['filters', 'encoders', 'decoders', 'codecs', 'muxers', 'demuxers', 'formats', 'bsfs', 'pix_fmts', 'sample_fmts', 'layouts', 'dispositions'];
const HELP_COMMAND = new RegExp(`^(?:-h(?: (?:long|full|(?:filter|encoder|decoder|muxer|demuxer|bsf)=[A-Za-z0-9_]{1,64}))?|-(?:${HELP_LISTS.join('|')}))$`);
const DEFAULT_HELP = '-h full';
const HELP_TIMEOUT_MS = 15_000;
const MAX_HELP_CACHE = 400;
const MAX_PATTERN_LEN = 200;
const MAX_CONTEXT_LINES = 30;
const MAX_OUTPUT_LINES = 80;
const MAX_OUTPUT_CHARS = 6000;
const GREP_TIMEOUT_MS = 250;
const GREP_SCRIPT = new vm.Script('lines.map((line, i) => (re.test(line) ? i : -1)).filter(i => i >= 0)');

const helpCache = new Map();

/** "ffmpeg -h full", "-h filter=overlay", "-filters" → the normalised help arguments, or null. */
export function normalizeHelpCommand(help) {
  const text = String(help ?? '').trim().replace(/^ffmpeg\s+/, '').replace(/^-hide_banner\s+/, '').replace(/^(?:-help|--help|-\?)(?=\s|$)/, '-h').replace(/\s+/g, ' ') || DEFAULT_HELP;
  return HELP_COMMAND.test(text) ? text : null;
}

/** Output of `ffmpeg -hide_banner <help>` on the server, kept in memory after the first call. */
async function helpText(help, { run, bin }) {
  const cacheable = run === runProcess && bin === FFMPEG_BIN;
  if (cacheable && helpCache.has(help)) return helpCache.get(help);
  const res = await run(bin, ['-hide_banner', ...help.split(' ')], { timeoutMs: HELP_TIMEOUT_MS });
  const text = (res.stdout || '').trim();
  if (!text) throw new Error(res.spawnError ? `ffmpeg could not be started (${res.spawnError})` : (res.stderr || '').trim().split('\n').pop() || `ffmpeg ${help} printed nothing`);
  if (cacheable && helpCache.size < MAX_HELP_CACHE) helpCache.set(help, text);
  return text;
}

/** The server FFmpeg's version ("4.4.2-..."), cached for the real runner; null when ffmpeg cannot run. */
let serverFfmpegVersion = null;
let serverFfmpegVersionTried = false;
async function ffmpegVersion({ run = runProcess, bin = FFMPEG_BIN } = {}) {
  const cacheable = run === runProcess && bin === FFMPEG_BIN;
  if (cacheable && serverFfmpegVersionTried) return serverFfmpegVersion;
  let version = null;
  try {
    const res = await run(bin, ['-hide_banner', '-version'], { timeoutMs: HELP_TIMEOUT_MS });
    version = /ffmpeg version (\S+)/.exec(res.stdout || '')?.[1] || null;
  } catch { version = null; }
  if (cacheable) { serverFfmpegVersion = version; serverFfmpegVersionTried = true; }
  return version;
}

/** `grep -i -E`: a pattern that is not a valid regular expression is matched literally. */
function grepRegex(pattern) {
  try {
    return new RegExp(pattern, 'i');
  } catch {
    return new RegExp(pattern.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  }
}

const contextLines = value => Math.min(MAX_CONTEXT_LINES, Math.max(0, Math.trunc(Number(value)) || 0));
const shellQuote = text => `'${text.replace(/'/g, `'\\''`)}'`;

/**
 * What `ffmpeg <help> | grep -i -E <pattern> -A <after> -B <before>` prints, from the server's
 * FFmpeg. Without a pattern the start of the help text is returned. `query` (keywords) is the
 * older form of `pattern`: any keyword may match.
 */
export async function searchCapabilities({ help, pattern, after, before, query } = {}, { run = runProcess, bin = FFMPEG_BIN } = {}) {
  const topic = normalizeHelpCommand(help);
  if (!topic) {
    return { ok: false, error: `help must be one of: -h, -h long, -h full, -h filter=NAME, -h encoder=NAME, -h decoder=NAME, -h muxer=NAME, -h demuxer=NAME, -h bsf=NAME, ${HELP_LISTS.map(l => `-${l}`).join(', ')}` };
  }
  const grep = String(pattern ?? '').trim() || String(query ?? '').trim().split(/\s+/).filter(Boolean).join('|');
  if (grep.length > MAX_PATTERN_LEN) return { ok: false, error: `pattern is longer than ${MAX_PATTERN_LEN} characters` };
  const A = contextLines(after);
  const B = contextLines(before);

  let lines;
  try {
    lines = (await helpText(topic, { run, bin })).split('\n');
  } catch (error) {
    return { ok: false, error: error.message };
  }

  let command = `ffmpeg ${topic}`;
  let matches = null;
  let shown = [];
  if (grep) {
    command += ` | grep -i -E ${shellQuote(grep)}${A ? ` -A ${A}` : ''}${B ? ` -B ${B}` : ''}`;
    let hits;
    try {
      hits = GREP_SCRIPT.runInNewContext({ lines, re: grepRegex(grep) }, { timeout: GREP_TIMEOUT_MS });
    } catch {
      return { ok: false, command, error: 'pattern took too long to match; use a simpler one' };
    }
    matches = hits.length;
    // Like grep: context lines around each match, "--" between groups that are not adjacent.
    let last = -1;
    for (const hit of hits) {
      const from = Math.max(hit - B, last + 1);
      const to = Math.min(hit + A, lines.length - 1);
      if (from > to) continue;
      if (shown.length && from > last + 1) shown.push('--');
      for (let i = from; i <= to; i++) shown.push(lines[i]);
      last = to;
    }
  } else {
    shown = lines;
  }

  const total = shown.length;
  let output = shown.slice(0, MAX_OUTPUT_LINES).join('\n');
  if (output.length > MAX_OUTPUT_CHARS) output = output.slice(0, output.lastIndexOf('\n', MAX_OUTPUT_CHARS));
  const printed = output ? output.split('\n').length : 0;
  // This help comes from the server's FFmpeg, not the browser's 5.1 wasm core: a filter, encoder
  // or option named here may not exist in the browser (the browser validates run_ffmpeg against
  // its own catalog from /api/v2/capabilities and the command itself fails loudly if not).
  const version = await ffmpegVersion({ run, bin });
  const result = { ok: true, command, ...(version ? { ffmpegVersion: version } : {}), ...(matches === null ? {} : { matches }), output };
  if (printed < total) result.truncated = `showing ${printed} of ${total} lines; narrow the pattern${grep ? '' : ' (none was given)'} or pick a more specific help`;
  else if (matches === 0) result.hint = 'no lines matched; try other words (FFmpeg\'s own terms), fewer of them, or another help';
  if (grep) {
    const re = grepRegex(grep);
    const recipes = RECIPES.filter(r => re.test(r.task) || re.test(r.command)).slice(0, 4);
    if (recipes.length) result.recipes = recipes;
  }
  return result;
}

// ─── Web toolset for the model ───────────────────────────────────────────────

export const RUN_FFMPEG_TOOL_NAME = 'run_ffmpeg';
export const SEARCH_CAPABILITIES_TOOL_NAME = 'search_ffmpeg_capabilities';

export const runFfmpegToolDefinition = {
  type: 'function',
  function: {
    name: RUN_FFMPEG_TOOL_NAME,
    description: 'FALLBACK ONLY. Runs one FFmpeg command on the current file in the user\'s browser. Use it when none of the other tools can do what the user asks, ' +
      `after ${SEARCH_CAPABILITIES_TOOL_NAME} has shown the filters or encoders exist. The only input file is named "input" (it may be passed to -i more than once). ` +
      `Write exactly one output, named output.<ext>, as the last argument; <ext> is one of ${CLI_OUTPUT_FORMATS.join(', ')}. ` +
      'No other files, URLs, fonts or devices exist and no shell syntax is available.',
    parameters: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'A single ffmpeg command line, e.g. ffmpeg -i input -vf "gblur=sigma=8" -c:a copy output.mp4' },
        explanation: { type: 'string', description: 'One short sentence telling the user what the command does.' },
      },
      required: ['command'],
    },
  },
};

export const searchCapabilitiesToolDefinition = {
  type: 'function',
  function: {
    name: SEARCH_CAPABILITIES_TOOL_NAME,
    description: 'Reads the server FFmpeg\'s own help, like running `ffmpeg <help> | grep -i -E <pattern>` in a shell, and returns the matching lines. ' +
      'The result names the server FFmpeg version: it is a different build from the browser\'s 5.1 wasm core, so a filter, encoder or option ' +
      'listed here may not exist in the browser (the browser checks run_ffmpeg against its own catalog and the command fails loudly if not). ' +
      'Use it to discover how FFmpeg does something: search broadly first, read the lines, then search again for the option or filter they name ' +
      '(for example "-h" with "thumb|cover|attach" shows -disposition; then "-h full" with "disposition" and after=20 lists its values; then "-h muxer=mp4"). ' +
      `Several calls in a row are expected. It only reads help text; ${RUN_FFMPEG_TOOL_NAME} runs the command you work out.`,
    parameters: {
      type: 'object',
      properties: {
        help: {
          type: 'string',
          description: 'Which help to read. "-h" (main options), "-h long", "-h full" (every option of every codec, format and filter; the default), ' +
            '"-h filter=NAME", "-h encoder=NAME", "-h decoder=NAME", "-h muxer=NAME", "-h demuxer=NAME", "-h bsf=NAME", ' +
            `or a list: ${HELP_LISTS.map(l => `"-${l}"`).join(', ')}.`,
        },
        pattern: { type: 'string', description: 'Case-insensitive extended regular expression matched against each line, e.g. "thumb|cover|attach" or "^ *-map". Leave out to read the start of the help.' },
        after: { type: 'integer', description: `Lines of context to print after each match (grep -A), 0-${MAX_CONTEXT_LINES}. Use it to read the values listed under an option.` },
        before: { type: 'integer', description: `Lines of context to print before each match (grep -B), 0-${MAX_CONTEXT_LINES}.` },
      },
      required: [],
    },
  },
};

export const YOUTUBE_SEARCH_TOOL_NAME = 'youtube_search';

export const youtubeSearchToolDefinition = {
  type: 'function',
  function: {
    name: YOUTUBE_SEARCH_TOOL_NAME,
    description: 'Search YouTube for a soundtrack when the user names a song, piece or artist but does NOT paste a link. ' +
      'Returns matching videos with title, channel, duration and a url for each. Present the best few to the user and let them pick, ' +
      'unless they told you to just choose (e.g. "the first one", "surprise me"). Then call youtube_soundtrack with the picked result\'s url ' +
      '(or its videoId — both work). If the result is an error saying search is not set up, say so plainly and ask the user to paste a YouTube link instead. ' +
      'Never invent a video, a link or a videoId that the search did not return.',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'What to search for, in the user\'s terms: song/piece title, artist, or both, e.g. "Beethoven 5th symphony first movement".' },
      },
      required: ['query'],
    },
  },
};

export const RECOLOR_TEXT_TOOL_NAME = 'recolor_text';

export const recolorTextToolDefinition = {
  type: 'function',
  function: {
    name: RECOLOR_TEXT_TOOL_NAME,
    description: 'Recolour text that is already IN the open photo (printed, written or baked into the image) to a new colour, in place: ' +
      'the same words, letterforms, size and position stay; only the colour of the existing lettering changes. ' +
      'Use this when the user asks to change the colour of existing text/font/lettering in a photo — do NOT use add_text for that (add_text draws NEW text on top). ' +
      'The browser locates the text first (the photo is sent to the server once for that lookup; the recolour itself runs in the browser) ' +
      'and recolours every text block it finds. If the tool reports that no text could be detected, relay that plainly — never claim the colour changed anyway.',
    parameters: {
      type: 'object',
      properties: {
        color: { type: 'string', description: 'The target colour for the existing text: a colour name ("yellow", "sky blue") or a hex value ("#ffcc00").' },
      },
      required: ['color'],
    },
  },
};

export const WEB_TEXT_RECOLOR_GUIDANCE =
  `Text that is already in a photo CAN be identified and recoloured: when the user asks to change the colour of existing text in the open photo ("make the text/font yellow", "the sign should be blue"), call ${RECOLOR_TEXT_TOOL_NAME} with the colour — never answer that baked-in text cannot be edited or that the photo is a flat image with no editable text layers. ` +
  'If the user also asks what the text says, the tool result names the words it found; report them. ' +
  `Use add_text only for NEW text the user wants added. If ${RECOLOR_TEXT_TOOL_NAME} reports no text was detected, say exactly that and offer add_text as the alternative for adding new text.`;

export const WEB_YOUTUBE_GUIDANCE =
  `Soundtrack from YouTube: when the user pastes a YouTube link, call youtube_soundtrack with it. When they only NAME the music ("Beethoven's Fifth", "that lo-fi track by ..."), call ${YOUTUBE_SEARCH_TOOL_NAME} first, present the best few results (title, channel, duration) and ask which one — unless they told you to just pick. ` +
  'Then call youtube_soundtrack with the chosen result\'s url or videoId. ' +
  'A range ("the first 20 seconds", "from 0:30 for half a minute") maps to youtube_soundtrack\'s start_offset and duration_seconds; without a range the whole track plays, trimmed to the video\'s length. ' +
  'Videos over 10 minutes cannot be used as a soundtrack at all, even for a short range — if every good search result is over 10 minutes, say so and show the durations.';

export const WEB_EXECUTION_INSTRUCTIONS =
  'Tool calls in this conversation run in the user\'s browser with FFmpeg (WebAssembly); media is uploaded only for steps the user explicitly agrees to (e.g. media analysis). ' +
  'Each tool result arrives as a role "tool" message whose content is JSON: ' +
  '{ ok, error?, message?, executedOn: "browser"|"server", output?: { type, duration, width, height, fps, hasAudio, sizeBytes } }. ' +
  'If ok is false, explain the error or try an alternative; do not repeat the same failing call. ' +
  'A failed or unavailable undo_last_edit is not a cue to try an alternative: do not clear effects or rebuild the earlier version. Tell the user to tap the Undo button and say nothing was changed. ' +
  'error "skipped_by_user" means the user declined a step that would have uploaded their file: it is not a failure, ' +
  'do not call that tool again in this turn, and continue to the final answer. ' +
  'Use the output metadata (duration, width, height) from earlier results when planning later edits.';

const WEB_FALLBACK_GUIDANCE =
  `Routing (edit requests only): always prefer the dedicated editing tools. Only if NONE of them can fulfil the edit, call ${SEARCH_CAPABILITIES_TOOL_NAME} to find how FFmpeg can do it: grep its help, read what comes back and grep again until you know the options, ` +
  `then ${RUN_FFMPEG_TOOL_NAME} with the command. One empty search is not an answer: try FFmpeg's own terms before deciding. ` +
  'The help comes from the server\'s FFmpeg, which is a different version and build from the browser\'s 5.1 core: it can name filters, encoders or options the browser cannot run. ' +
  'If the command fails on an unknown filter, encoder or option, use an older or simpler equivalent. ' +
  'Never answer that an edit is unsupported before those searches show FFmpeg cannot do it here. ' +
  'A vignette is supported: run_ffmpeg with ffmpeg -i input -vf vignette -c:a copy output.mp4 (a smaller angle, e.g. vignette=PI/5, is lighter). Blur, sharpen and reverse are supported the same way.';

const WEB_GRAIN_GUIDANCE =
  'Grain and noise: the effect index has no denoise or grain-removal effect, and no colour filter removes grain. ' +
  'A color_filter preset is one baked look — vintage is a colour-curves preset — so its texture cannot be taken off separately while keeping the look. ' +
  'Never apply a different filter (warm, sepia, …) and present that as removing grain. ' +
  'If the user asks to take the grain off a look, say plainly that the grain is part of that look and cannot be removed on its own, and offer the real choices: keep the look, or switch to a different look. ' +
  'A whole-picture denoise through run_ffmpeg (a denoise filter such as hqdn3d) is a different edit that softens the whole frame; only say grain or noise was removed when such a command actually ran and succeeded.';

// The browser engine letterboxes or crops resize_video_preset (src/toolFunctions.js) and knows the
// Instagram feed shape. Only the web profile is offered these, so iOS builds keep their exact schema.
export const WEB_ASPECT_PRESETS = ['9:16', '4:5', '16:9', '1:1', '2:3', '3:2'];

function withWebAddText(tool) {
  if (tool.function?.name !== 'add_text') return tool;
  const params = tool.function.parameters;
  return {
    ...tool,
    function: {
      ...tool.function,
      description: tool.function.description +
        ' Size words map to pixels: tiny 18, small 28, medium 44, big/large 68, huge/giant 92. Pass fontsize as a number or as one of those words (or size: "big"). ' +
        'position may be top, centre/center, middle, or bottom. If a title is already on the open clip, calling add_text again replaces that title (re-renders from the clip before the title) instead of stacking a second title. To reword, resize, or move the current title, call add_text with the new values; omit text to keep the current wording.',
      parameters: {
        ...params,
        properties: {
          ...params.properties,
          fontsize: {
            description: 'Font size in pixels, or a size word: tiny, small, medium, big, large, huge, giant. "big"/"large" is 68px so "in big letters" renders visibly big. Default 24.',
          },
          size: {
            type: 'string',
            description: 'Qualitative size when fontsize is omitted: tiny, small, medium, big, large, huge, giant, bigger, smaller.',
          },
          position: {
            type: 'string',
            description: 'Where to place the title: top, centre/center, middle, bottom, left, or right.',
          },
        },
        required: [],
      },
    },
  };
}

function withWebResizePreset(tool) {
  if (tool.function?.name !== 'resize_video_preset') return tool;
  const params = tool.function.parameters;
  return {
    ...tool,
    function: {
      ...tool.function,
      description: tool.function.description + ' The picture is never stretched: it is letterboxed (fit "pad", default) or filled and cropped (fit "crop").',
      parameters: {
        ...params,
        properties: {
          ...params.properties,
          preset: {
            ...params.properties.preset,
            description: 'The aspect ratio preset. 9:16 = Instagram Reels/Stories, TikTok, Shorts; 4:5 = Instagram feed post (portrait); 1:1 = square post; 16:9 = YouTube/landscape.',
            enum: WEB_ASPECT_PRESETS,
          },
          fit: {
            type: 'string',
            description: 'How to fit a different shape: "pad" (default) keeps the whole picture with bars; "crop" fills the frame and trims the edges.',
            enum: ['pad', 'crop'],
          },
        },
      },
    },
  };
}

// The web copy of youtube_soundtrack gains a range length: the shared src/tools.js definition
// (and the versioned iOS schema built from it) stays untouched, so iOS builds keep exactly the
// parameters they know. The browser executor honours duration_seconds when it mixes the track.
function withWebSoundtrackRange(tool) {
  if (tool.function?.name !== 'youtube_soundtrack') return tool;
  const params = tool.function.parameters;
  return {
    ...tool,
    function: {
      ...tool.function,
      description: tool.function.description + ' On web you may also pass duration_seconds to use only part of the track (together with start_offset: the soundtrack is the range [start_offset, start_offset + duration_seconds)).',
      parameters: {
        ...params,
        properties: {
          ...params.properties,
          duration_seconds: {
            type: 'number',
            description: 'Length of the soundtrack range in seconds, starting at start_offset (e.g. 20 for "the first 20 seconds"). Default: from start_offset to the end of the track.',
            minimum: 0,
            exclusiveMinimum: 0,
            maximum: 600,
          },
        },
      },
    },
  };
}

export const WEB_SHAPE_GUIDANCE =
  'Platform shapes: "Instagram shape" or "for Instagram" with no other hint means a feed post, so use resize_video_preset with preset 4:5; ' +
  'Reels or Stories mean 9:16 and "square" means 1:1. When you choose the shape yourself, name it in your reply and say the user can ask for 9:16 (Reels), 1:1, or a crop that fills the frame without bars instead. ' +
  'Pass fit "crop" only when the user asks to fill or crop the frame; otherwise leave the default letterbox. ' +
  'Tools that run in one response run one after another, each on the previous result.';

export const APPLY_EDITS_TOOL_NAME = 'apply_edits';
export const applyEditsToolDefinition = {
  type: 'function',
  function: {
    name: APPLY_EDITS_TOOL_NAME,
    description: 'Apply SEVERAL frame edits (color look, resize/aspect preset, crop, rotate, flip, brightness, contrast, hue, saturation) to the video or photo in ONE pass: ' +
      'one filter graph, one encode, so it is faster and loses less quality than calling the single tools one after another. Edits apply in list order. ' +
      'It edits the open clip only. For a look on another clip, on several clips, or on the whole project, use apply_effect with target { clipId } or { project: true } instead.',
    parameters: {
      type: 'object',
      properties: {
        edits: {
          type: 'array',
          minItems: 2,
          maxItems: 8,
          description: 'Ordered edits. Each is { op, ...the same arguments as the single tool of that name }. ' +
            'For an aspect-ratio change use { op: "resize_video", preset: "9:16"|"4:5"|"16:9"|"1:1"|"2:3"|"3:2", fit: "pad"|"crop" } (pad = letterbox, default). ' +
            'Examples: { op: "apply_color_filter", filter: "black_and_white" }, { op: "adjust_saturation", saturation: 1.4 }, { op: "crop_video", width: 720, height: 720, x: 0, y: 0 }, { op: "rotate_video", angle: 90 }. ' +
            'crop_video size goes ONLY in width and height (never brightness, contrast or saturation, which are color settings). To crop to a square after rotating, use width and height equal to the shorter side, e.g. { op: "crop_video", width: 720, height: 720 }. ' +
            'A vignette is not an apply_edits op: add it with run_ffmpeg, e.g. ffmpeg -i input -vf vignette -c:a copy output.mp4.',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['apply_color_filter', 'resize_video', 'crop_video', 'rotate_video', 'flip_video_horizontal', 'flip_video_vertical', 'adjust_brightness', 'adjust_contrast', 'adjust_hue', 'adjust_saturation'] },
              filter: { type: 'string', description: 'apply_color_filter: the look.', enum: ['red', 'green', 'blue', 'yellow', 'cyan', 'magenta', 'sepia', 'grayscale', 'black_and_white', 'invert', 'warm', 'cool', 'vintage'] },
              intensity: { type: 'number', description: 'apply_color_filter: 0-1, default 1.' },
              preset: { type: 'string', description: 'resize_video: aspect preset (9:16 Reels/Stories/TikTok, 4:5 Instagram feed, 1:1 square, 16:9 landscape).', enum: ['9:16', '4:5', '16:9', '1:1', '2:3', '3:2'] },
              fit: { type: 'string', description: 'resize_video with preset: pad (letterbox, default) or crop (fill).', enum: ['pad', 'crop'] },
              width: { type: 'number', description: 'resize_video (instead of preset) or crop_video: width in pixels; -1 keeps aspect for resize.' },
              height: { type: 'number', description: 'resize_video (instead of preset) or crop_video: height in pixels.' },
              x: { type: 'number', description: 'crop_video: left edge.' },
              y: { type: 'number', description: 'crop_video: top edge.' },
              angle: { type: 'number', description: 'rotate_video: degrees (90, 180, 270).' },
              brightness: { type: 'number', description: 'adjust_brightness: -1 to 1.' },
              contrast: { type: 'number', description: 'adjust_contrast: 0 to 3, 1 = no change.' },
              degrees: { type: 'number', description: 'adjust_hue: hue shift in degrees.' },
              saturation: { type: 'number', description: 'adjust_saturation: 0 to 3, 1 = no change, 0 = grayscale.' },
            },
            required: ['op'],
          },
        },
      },
      required: ['edits'],
    },
  },
};

export const CONCAT_TOOL_NAME = 'concat_videos';

export const concatToolDefinition = {
  type: 'function',
  function: {
    name: CONCAT_TOOL_NAME,
    description: 'Join two or more of the project\'s video clips end to end into one new video. Use for "concat", "merge", "combine" or "join" requests. ' +
      'Clips of different sizes are fitted to the first clip\'s frame. The clip ids come from the clips list in the context.',
    parameters: {
      type: 'object',
      properties: {
        clipIds: { type: 'array', minItems: 2, maxItems: 20, items: { type: 'string' }, description: 'Clip ids in playing order.' },
      },
      required: ['clipIds'],
    },
  },
};

export const WEB_CONCAT_GUIDANCE =
  `To join clips use ${CONCAT_TOOL_NAME} with the ids from the clips list, in the order the user wants (upload order unless they say otherwise). ` +
  'Only say a second clip is needed when the clips list is missing or has one clip.';

export const REMOVE_RANGE_TOOL_NAME = 'remove_range';

export const removeRangeToolDefinition = {
  type: 'function',
  function: {
    name: REMOVE_RANGE_TOOL_NAME,
    description: 'Remove a section of the open video and join the parts before and after it into one video, in a single step. ' +
      'Use for "cut out X–Y", "remove the middle", "cut out the dead black silent bit in the middle and join the good parts", or "delete the dead air / black part and join the rest". It applies to the open clip. ' +
      'Pass start and end when the user named times. When they did not, omit start and end: the tool measures the interior silent/black section (or the middle third of the clip duration) and cuts that. Do not ask the user for timestamps. ' +
      'This is NOT trim_video: trim_video keeps only the window it is given and discards everything else, so it can never remove a middle section. ' +
      'The result is verified against the kept parts before it replaces the clip; a mismatch is reported as a failure, not a join.',
    parameters: {
      type: 'object',
      properties: {
        start: { type: 'number', description: 'Start of the range to remove, in seconds from the beginning of the open clip. Omit when the user did not give times; the tool then finds the dead/silent/black middle or the middle third.' },
        end: { type: 'number', description: 'End of the range to remove, in seconds. Everything outside [start, end] is kept and joined. Omit together with start when times were not given.' },
      },
      required: [],
    },
  },
};

export const WEB_REMOVE_RANGE_GUIDANCE =
  `To remove a section from the middle of the open clip and join the rest ("cut out 8–14s", "remove the boring/dead part", "there's a dead black silent bit in the middle — cut that part out and join the good parts"), call ${REMOVE_RANGE_TOOL_NAME} ONCE — it keeps both sides and joins them. ` +
  'When the user named timestamps, pass those start and end values. When they identified the section by content or position (dead, silent, black, or "the middle") without times, still call remove_range immediately and omit start and end: the tool measures the interior silent/black section, or uses the middle third of the clip duration from the media context. Never ask the user for timestamps on these requests. ' +
  'Never simulate it with a single trim_video (that keeps only one side and throws the other away), never claim a join happened when only a trim ran, and never ask the user for clip ids: remove_range works on the open clip directly.';

export const WEB_COMPOUND_GUIDANCE =
  `When one request asks for two or more frame edits (color look, resize/aspect, crop, rotate, flip, brightness, contrast, hue, saturation), use a single ${APPLY_EDITS_TOOL_NAME} call listing them in order instead of separate tools. ` +
  'Edits that change timing or audio (trim, speed, volume, captions, audio effects) are not part of it: call their own tools, in the order the user wants, before or after it. ' +
  `${APPLY_EDITS_TOOL_NAME} only edits the open clip: when the user names another clip ("clip 1", "the first clip") or the whole project, all clips or every clip, use apply_effect with target { clipId } or { project: true } for each look instead. ` +
  'Before the final answer, check every part of the request against the tool results: if a part failed or was skipped, retry it or say plainly which part did not happen. ' +
  'A request such as "make it 2x speed, boost the saturation, and mute the last 3 seconds" needs all three edits. After the speed change, "the last 3 seconds" is the last 3 seconds of the new duration, not a timestamp from the original clip.';

/** Tools offered to the web app: every tool in src/tools.js for the media type, then the FFmpeg fallback pair. */
export function webToolsFor({ mediaType } = {}) {
  const typed = toolsForMediaType(mediaType).map(withWebAddText).map(withWebResizePreset).map(withWebSoundtrackRange);
  const withCompound = mediaType === 'audio'
    ? typed
    : mediaType === 'image'
      ? [...typed, applyEditsToolDefinition]
      : [...typed, applyEditsToolDefinition, concatToolDefinition, removeRangeToolDefinition, STABILIZE_VIDEO_TOOL, REMOVE_SILENCES_TOOL];
  // Phase A media analysis (analyze_media / search_media): the browser executes these itself —
  // with the user's consent it uploads the open clip to the jobs API and answers from the
  // returned evidence (src/mediaAnalysisClient.js). This is the web path only: the iOS build
  // gate (MEDIA_ANALYSIS_MIN_BUILD in iosToolAllowlist.js) is a separate mechanism and is not
  // weakened by offering the tools here. The MEDIA_ANALYSIS=off kill switch applies to web too.
  const withAnalysis = mediaType !== 'image' && mediaAnalysisEnabled()
    ? [...withCompound, ...MEDIA_ANALYSIS_TOOLS]
    : withCompound;
  // Director Mode rides on the media index: dry-run + critic, then an explicit commit.
  const withDirector = mediaType !== 'image' && mediaAnalysisEnabled()
    ? [...withAnalysis, ...DIRECTOR_TOOLS]
    : withAnalysis;
  // Phase F: named alternative edits bound to the clip fingerprint. Offered
  // for every web video/audio chat; photos have no run_edit_plan timeline.
  const withBranches = mediaType !== 'image'
    ? [...withDirector, ...EDIT_BRANCH_TOOLS]
    : withDirector;
  // Phase E transcript-first editing: cite search_media evidence IDs, compile
  // remove_range steps, verify duration. Web executor only.
  const withTranscript = mediaType !== 'image' && mediaAnalysisEnabled()
    ? [...withBranches, ...TRANSCRIPT_EDIT_TOOLS]
    : withBranches;
  const offered = mediaType === 'image' ? [...withTranscript, recolorTextToolDefinition] : [...withTranscript, searchCapabilitiesToolDefinition, youtubeSearchToolDefinition, runFfmpegToolDefinition];
  return [...offered, undoLastEditToolDefinition];
}

export const WEB_TITLE_GUIDANCE =
  'Titles: map size words to pixels (tiny 18, small 28, medium 44, big/large 68, huge/giant 92) and pass that as add_text fontsize or size. "in big letters" means size big (68), not the default 24. ' +
  'If a title is already on the open clip and the user asks to resize, move, reword, or replace it ("make it bigger and move to centre"), call add_text again — that replaces the current title by re-rendering from the clip before the title. Never bake a second title on top of the first.';

export const WEB_UNDO_GUIDANCE =
  `When the user asks to undo, revert, or take back the last edit, call ${UNDO_LAST_EDIT_TOOL_NAME}. That restores the previous clip and removes the undone result from Project Media. Only say the edit was undone when the tool result confirms it. Do not rebuild the earlier version with other tools. ` +
  `If ${UNDO_LAST_EDIT_TOOL_NAME} fails, is unavailable, or returns unsupported_on_device, nothing was changed: do not call clear_effect, apply_color_filter, or any other tool to fake the undo. Tell the user to tap the Undo button in the editor, mention undo, and say nothing was changed.`;

export const WEB_CAPTION_SPEECH_GUIDANCE =
  'If generate_captions reports that no speech was detected, tell the user that plainly. Never claim captions were added, and never report caption lines, when the tool returned 0 caption lines.';

export const WEB_MEDIA_ANALYSIS_GUIDANCE =
  'analyze_media and search_media are the exception to local editing: the analysis runs on the server, so the browser asks the user before uploading the clip for it. ' +
  'Their results are measurements (scene changes, silences, loudness, transcript evidence with timestamps) — present them as measured on the server, never as computed on the device. ' +
  'Faces, people, animals, image labels, aesthetics, and horizon are skipped on the server (Vision runs on device only) and are never estimated; if the user asks where a dog or a face is, say this index does not contain that signal.';

export const WEB_PROFILE = {
  tools: webToolsFor,
  instructions: WEB_EXECUTION_INSTRUCTIONS,
  guidance: [WEB_FALLBACK_GUIDANCE, WEB_GRAIN_GUIDANCE, WEB_SHAPE_GUIDANCE, WEB_COMPOUND_GUIDANCE, WEB_CONCAT_GUIDANCE, WEB_REMOVE_RANGE_GUIDANCE, WEB_MEDIA_ANALYSIS_GUIDANCE, DIRECTOR_MODE_GUIDANCE, EDIT_BRANCH_GUIDANCE, TRANSCRIPT_EDIT_GUIDANCE, WEB_YOUTUBE_GUIDANCE, WEB_TEXT_RECOLOR_GUIDANCE, WEB_TITLE_GUIDANCE, WEB_UNDO_GUIDANCE, WEB_CAPTION_SPEECH_GUIDANCE, EDIT_PLAN_PROMPT],
  serverTools: {
    [SEARCH_CAPABILITIES_TOOL_NAME]: async (args) => searchCapabilities(args),
    // Answered on the server like the capabilities lookup: results go back to the model,
    // which presents them and then calls the client-executed youtube_soundtrack itself.
    [YOUTUBE_SEARCH_TOOL_NAME]: async (args) => ({ ok: true, results: await searchYouTubeVideos(args?.query) }),
  },
};

// ─── Routes ──────────────────────────────────────────────────────────────────

const router = express.Router();
// Phase H: public skill manifest + authenticated skill invoke (no feature flag).
router.use(editingSkillsRouter);

// What the browser needs before the first edit: the clip limits and caption availability.
// Editing always runs in the browser (ffmpeg.wasm); there is no engine flag.
router.get('/api/v2/config', apiLimiter, (req, res) => {
  res.set('Cache-Control', 'public, max-age=60');
  res.json({
    limits: { clip: DEFAULT_CLIP_LIMITS },
    captions: { onDevice: true, cloud: Boolean(OPENAI_API_KEY) },
    tools: { fallback: RUN_FFMPEG_TOOL_NAME },
  });
});

// The full catalog (static); the browser validates run_ffmpeg commands against it.
router.get('/api/v2/capabilities', apiLimiter, (req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  const catalog = loadWasmCatalog();
  res.json({ ...catalog, recipes: RECIPES, outputFormats: CLI_OUTPUT_FORMATS });
});

/**
 * The web starter row renders only the first two pills, so history ranking
 * alone can push the Chinese captions pill (v-captions-zh, second in the
 * catalog, right after Captions) out of the visible pair for a user whose
 * recent actions rank higher. The owner asked for that chip back on the
 * suggestion list (2026-12-30): keep it in its catalog seat, second, in the
 * web response. Ranking still decides the first chip and every later
 * position; a list without the pill (photos, or a catalog that drops it)
 * passes through unchanged. The iOS endpoint is not pinned.
 */
export function pinChineseCaptionsSecond(suggestions) {
  const list = Array.isArray(suggestions) ? [...suggestions] : [];
  const index = list.findIndex(s => s?.id === 'v-captions-zh');
  if (index <= 1) return list;
  const [pill] = list.splice(index, 1);
  list.splice(1, 0, pill);
  return list;
}

// Suggestion chips for the web editor, personalized by the signed-in user's
// recent action history (src/server/userActionHistory.js): the same pill
// catalog as GET /api/ios/suggestions, filtered by the web profile's tools
// for the media type and reordered so the user's frequent + recent actions
// come first. No history → config order, exactly what the static client
// defaults showed. Authenticated (session or Bearer) so the history is the
// caller's own; the response is never shared-cacheable.
router.get('/api/v2/suggestions', apiLimiter, requireAuthenticatedUser, async (req, res) => {
  const media = parseSuggestionMedia(req.query.media);
  let config;
  try {
    config = suggestionsStore.get();
  } catch (error) {
    console.warn(`[suggestions] ${error.message}`);
    config = { ttl: 3600, video: [], photo: [] };
  }
  const mediaType = media === 'photo' ? 'image' : 'video';
  const toolNames = new Set(webToolsFor({ mediaType }).map(t => t.function.name));
  const events = req.user?.id ? await userActionHistoryStore.recent(req.user.id) : [];
  res.set('Cache-Control', 'private, no-store');
  res.json({ suggestions: pinChineseCaptionsSecond(suggestionsFor(config, { media, toolNames, events })), ttl: config.ttl });
});

// ?help=-h full&q=<pattern>&after=<n>&before=<n>
router.get('/api/v2/capabilities/search', apiLimiter, async (req, res) => {
  const { help, q, after, before } = req.query;
  const found = await searchCapabilities({ help, pattern: typeof q === 'string' ? q : '', after, before });
  res.status(found.ok ? 200 : 400).json(found);
});

// Text location for the recolor_text tool: the browser posts the open photo's
// bytes; the server runs one vision call (server/tools/text-detection-tool.js)
// and returns the text blocks it found. An empty regions array is a successful
// "no text in this photo" answer, not an error.
router.post('/api/v2/text-regions', videoProcessLimiter, requireAuthenticatedUser, requireInferenceAccess, express.raw({ type: () => true, limit: '12mb' }), async (req, res) => {
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!contentType.startsWith('image/')) {
    return res.status(400).json({ ok: false, code: 'invalid_image', error: 'Expected an image upload' });
  }
  const bytes = req.body;
  if (!Buffer.isBuffer(bytes) || bytes.length === 0) {
    return res.status(400).json({ ok: false, code: 'invalid_image', error: 'Expected an image upload' });
  }
  try {
    const regions = await detectTextRegions(bytes, { contentType });
    return res.json({ ok: true, regions });
  } catch (error) {
    if (error instanceof TextDetectionError) {
      return res.status(error.status).json({ ok: false, code: error.code, error: error.message });
    }
    console.error('Error in /api/v2/text-regions:', error);
    return res.status(502).json({ ok: false, code: 'text_detection_failed', error: 'Text detection failed' });
  }
});

// The quota middleware treats a turn's continuations as free only in client-execution mode.
function asClientExecution(req, res, next) {
  if (!req.body || typeof req.body !== 'object' || Array.isArray(req.body)) return res.status(400).json({ error: 'Invalid request body' });
  req.body.execution = 'client';
  return next();
}

// Same contract as POST /api/chat with execution "client", with the web toolset.
router.post('/api/v2/chat', apiLimiter, requireAuthenticatedUser, asClientExecution, requireInferenceAccess, async (req, res) => {
  try {
    return await handleClientExecution(req, res, req.user?.id ?? null, WEB_PROFILE);
  } catch (error) {
    console.error('Error in /api/v2/chat:', error);
    if (!res.headersSent) res.status(500).json({ error: 'Internal server error' });
    return undefined;
  }
});

// Cloud transcription, opt-in only. Takes the audio the browser extracted (WAV), never video.
export const TRANSCRIBE_MAX_BYTES = 200 * 1024 * 1024;
const audioUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: TRANSCRIBE_MAX_BYTES, files: 1 } });

/** True for a RIFF/WAVE file: the only upload this route accepts. */
export function isWav(buffer) {
  return Buffer.isBuffer(buffer) && buffer.length > 44 && buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WAVE';
}

function uploadAudio(req, res, next) {
  audioUpload.single('audio')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ error: 'Audio is too long for cloud transcription', code: 'audio_too_large' });
    return res.status(400).json({ error: err.message || 'Upload failed' });
  });
}

router.post('/api/v2/transcribe-audio', videoProcessLimiter, requireAuthenticatedUser, requireInferenceAccess, uploadAudio, async (req, res) => {
  if (!OPENAI_API_KEY) return res.status(503).json({ error: 'Cloud transcription is not configured on this server.', code: 'cloud_transcription_unavailable' });
  if (!isWav(req.file?.buffer)) return res.status(400).json({ error: 'audio must be a WAV file (audio only; video is never accepted here)', code: 'invalid_audio' });
  const language = normalizeLanguageCode(req.body?.language || 'auto', { allowAuto: true });
  if (!language) return res.status(400).json({ error: 'language must be "auto" or a language code/name' });

  const wavPath = path.join(TMP_DIR, `v2-audio-${randomUUID()}.wav`);
  const tmpFiles = [wavPath];
  try {
    await fs.writeFile(wavPath, req.file.buffer);
    const chunks = await splitAudioIfNeeded(wavPath);
    for (const chunk of chunks) if (chunk.path !== wavPath) tmpFiles.push(chunk.path);
    const perChunk = await Promise.all(chunks.map(c => transcribeWithOpenAI(c.path, c.startSec, language === 'auto' ? null : language, { preferDiarization: false })));
    const segments = mergeDiarizedSegmentsWithOffsets(perChunk);
    const { srt, vtt } = buildSrtAndVtt(segments);
    // Audio evidence from the uploaded WAV itself (#240): filler-only words
    // over real sound are genuine speech; over silence, hallucinations.
    if (!srtHasSpeech(srt, { segments, audioPeak: wavPeakAmplitude(req.file.buffer) })) return res.status(422).json({ error: 'No speech detected in the audio.', code: 'no_speech' });
    return res.json({ srt, vtt, language });
  } catch (error) {
    console.error('Error in /api/v2/transcribe-audio:', error?.message || error);
    return res.status(500).json({ error: 'Cloud transcription failed' });
  } finally {
    for (const file of tmpFiles) fs.unlink(file).catch(() => {});
  }
});

export { router as v2Router };
