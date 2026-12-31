import express from 'express';
import { createHash } from 'crypto';
import { XAI_API_TOKEN } from './config.js';
import { XAI_CHAT_MODEL, XAI_CHAT_COMPLETIONS_URL } from './xai.js';
import {
  apiLimiter,
  requireAuthenticatedUser,
  requireActiveSubscription,
  requireInferenceAccess,
} from './middleware.js';
import { enqueueChatInteraction } from '../db.js';
import { PHOTO_SUPPORTED_OPS, PHOTO_OUTPUT_FORMATS, COLOR_FILTER_PRESETS } from './ffmpegOps.js';
import { buildToolsSchema, mediaTypesForTool, offeredToolsFor, toolsForMediaType } from './toolsSchema.js';
import { EFFECT_INDEX_PROMPT, EFFECT_PARAMS_PROMPT } from '../effects/effectModel.js';
import {
  CLIENT_SCHEMA_VERSION,
  CLIENT_EXECUTION_INSTRUCTIONS,
  ClientRequestError,
  MAX_TOOL_ROUNDS,
  assessToolRounds,
  countOkToolResultsInTurn,
  mediaContextText,
  toolRoundStopMessage,
  modelSupportsVision,
  normalizeClientMessages,
  parseThumbnails,
  skippedToolsInTurn,
  timelineTurnStats,
  toClientToolCalls,
  unsupportedToolsInTurn,
  unrecoveredArgumentError,
  argumentRetryMessage,
  missingCompoundEdits,
  completionCheckMessage,
  refusedEditIntents,
  refusedEditMessage,
  grainClaimNeedsRecovery,
  grainClaimRecoveryMessage,
  undoRebuildCalls,
  undoRecoveryMessage,
  undoReplyNeedsRecovery,
  repeatedFailedCalls,
  repeatedCallMessage,
  validateMedia,
  validateClips,
  clipsContextText,
} from './clientExecution.js';
import {
  projectContextText,
  thumbnailRefsText,
  validateProject,
  validateThumbnailRefs,
} from './projectContext.js';
import {
  IOS_TIMELINE_TOOL_NAMES,
  timelineAgentInstructions,
  validateBatchOperations,
  validateTimelineToolArguments,
} from './iosTimelineTools.js';
import { EDIT_PLAN_PROMPT, RUN_EDIT_PLAN_TOOL_NAME, validatePlanStructure } from '../editPlan.js';
import { isIosClient, parseFinalCapIosUserAgent } from './clientInfo.js';
import { CAPTION_STYLE_GUIDANCE } from '../lyricShared.js';
import { issueTurnToken, turnIdFor } from './turnToken.js';
import { filterToolsForUserAgent, CAPTION_OVERLAY_MIN_BUILD, EFFECT_REGISTRY_MIN_BUILD, FFMPEG_CLI_MIN_BUILD, READ_SPEECH_MIN_BUILD, STILL_VIDEO_PHOTOS_MIN_BUILD, supportsStillVideoFromPhotos } from './iosToolAllowlist.js';
import { IOS_CAPTION_OVERLAY_GUIDANCE } from './iosCaptionTools.js';
import { READ_SPEECH_TOOL_NAME, SPEECH_ANSWER_GUIDANCE } from './iosSpeechTools.js';
import { ANALYZE_MEDIA_TOOL_NAME, MEDIA_ANALYSIS_GUIDANCE } from './mediaAnalysisTools.js';
import { DIRECTOR_MODE_GUIDANCE, PLAN_DIRECTOR_EDIT_TOOL_NAME } from './directorTools.js';
import { EDIT_BRANCH_GUIDANCE, SAVE_EDIT_BRANCH_TOOL_NAME } from './editBranchTools.js';
import { BEAT_SYNC_GUIDANCE, SYNC_CUTS_TO_BEATS_TOOL_NAME, validateBeatSyncArguments } from './beatSyncTool.js';
import { ADD_SOUNDTRACK_TOOL_NAME, SOUNDTRACK_GUIDANCE, SOUNDTRACK_PREROUTE_NOTE } from './soundtrackTool.js';
import { isBareMuteAudioRequest, MUTE_ORIGINAL_AUDIO_GUIDANCE } from './muteIntent.js';
import { recordSuccessfulTurnActions } from './userActionHistory.js';
import { suggestionsStore } from './iosSuggestions.js';
import { soundtrackPreroute } from './soundtrackIntent.js';
import { HIGHLIGHT_REEL_GUIDANCE, HIGHLIGHT_REEL_TOOL_NAME } from './highlightReelTools.js';
import { REFRAME_GUIDANCE, REFRAME_TOOL_NAME } from './reframeVideo.js';
import { EDIT_RECIPE_GUIDANCE, EDIT_RECIPE_TOOL_NAME } from './editRecipeTools.js';
import { levelHorizonContextLine, pickThumbnailContextLine } from './iosVisionTools.js';
import { CLOUD_MEDIA_EDIT_GUIDANCE, HEAVY_EDIT_TOOL_NAMES, RUN_FILTER_GRAPH_MIN_BUILD } from './iosHeavyEdits.js';
import { FFMPEG_FALLBACK_GUIDANCE, FFMPEG_FALLBACK_GUIDANCE_IOS, FFMPEG_CLI_STRING_GUIDANCE, ffmpegCliToolDefinition, FFMPEG_CLI_TOOL_NAME } from '../ffmpegFallback.js';
import { RUN_FILTER_GRAPH_GUIDANCE, runFilterGraphToolDefinition, RUN_FILTER_GRAPH_TOOL_NAME } from '../runFilterGraph.js';

const router = express.Router();

// Verbose request/response tracing for local debugging (DEBUG_CHAT=1 npm run dev).
const DEBUG_CHAT = process.env.DEBUG_CHAT === '1';
function debugChat(...args) {
  if (DEBUG_CHAT) console.log('[chat]', ...args);
}

// ─── Streaming filter helpers (exported for unit tests) ──────────────────────

/**
 * Create a new streaming filter state object.
 * The filter strips the "Answer:" heading and anything from a "Lesson:" line on
 * from the forwarded SSE stream. The model is no longer asked for either; this only
 * catches replies that still follow the old format.
 */
export function createStreamFilter() {
  return {
    passThrough: true,
    holdBuffer: '',
    answerPrefixHandled: false,
    HOLD_SIZE: 32,
  };
}

// Answer prefixes to strip from the start of the stream
const ANSWER_PREFIXES = ['- Answer:\n', 'Answer:\n'];
const MAX_PREFIX_LEN = Math.max(...ANSWER_PREFIXES.map(p => p.length));

// Lesson marker variants (with optional leading "- " bullet)
const LESSON_MARKERS = ['\n- Lesson:', '\nLesson:'];

/**
 * Process a new delta content chunk through the filter.
 * Returns the content that should be forwarded to the client (may be '').
 * Uses a small rolling hold-buffer to detect markers split across chunk boundaries.
 */
export function applyStreamFilter(filter, newContent) {
  if (!filter.passThrough) return '';

  filter.holdBuffer += newContent;

  // ── Strip "Answer:\n" / "- Answer:\n" prefix once at stream start ──────────
  if (!filter.answerPrefixHandled) {
    if (filter.holdBuffer.length >= MAX_PREFIX_LEN) {
      filter.answerPrefixHandled = true;
      for (const prefix of ANSWER_PREFIXES) {
        if (filter.holdBuffer.startsWith(prefix)) {
          // Strip the heading and any horizontal whitespace that follows
          filter.holdBuffer = filter.holdBuffer.slice(prefix.length).replace(/^[ \t]+/, '');
          break;
        }
      }
    } else {
      // Not enough data yet — only hold if buffer could still be a valid prefix
      const couldMatch = ANSWER_PREFIXES.some(p => p.startsWith(filter.holdBuffer));
      if (couldMatch) return '';
      filter.answerPrefixHandled = true; // Definitely not a prefix
    }
  }

  // ── Detect "Lesson:" marker (handles split across chunk boundaries) ─────────
  for (const marker of LESSON_MARKERS) {
    const idx = filter.holdBuffer.indexOf(marker);
    if (idx !== -1) {
      const toForward = filter.holdBuffer.slice(0, idx);
      filter.holdBuffer = '';
      filter.passThrough = false;
      return toForward;
    }
  }
  // "Lesson:" / "- Lesson:" at the very start of buffer (no preceding newline)
  if (filter.holdBuffer.startsWith('Lesson:') || filter.holdBuffer.startsWith('- Lesson:')) {
    filter.holdBuffer = '';
    filter.passThrough = false;
    return '';
  }

  // ── Forward content, holding back HOLD_SIZE chars to catch split markers ───
  if (filter.holdBuffer.length > filter.HOLD_SIZE) {
    const toForward = filter.holdBuffer.slice(0, filter.holdBuffer.length - filter.HOLD_SIZE);
    filter.holdBuffer = filter.holdBuffer.slice(filter.holdBuffer.length - filter.HOLD_SIZE);
    return toForward;
  }

  return '';
}

/**
 * Flush the remaining hold-buffer at stream end.
 * Returns any content that should still be forwarded.
 */
export function flushStreamFilter(filter) {
  if (!filter.passThrough) return '';
  const result = filter.holdBuffer;
  filter.holdBuffer = '';
  return result;
}

// ─── System prompt builder ───────────────────────────────────────────────────

const ROLE =
  'You are the editing assistant in FinalCap, a chat-based video, photo and audio editor. ' +
  'The user attaches a media file and describes edits in plain language; you carry them out by calling the provided tools, which run on the current media. ' +
  'Not every message is an edit. Greetings, small talk, and questions or requests on any topic (general knowledge, advice, writing, code, anything else) ' +
  'are ordinary conversation: answer them directly and helpfully, as a general-purpose assistant would, without calling tools. ' +
  'Never decline a message because it is not about editing, and do not steer the user back to editing. ' +
  'Only say an edit was made, changed or reverted when a tool result in this conversation confirms it; never describe an action you did not perform with a tool.';

const UNDO_UNAVAILABLE =
  'You cannot undo or redo: no tool does it, and calling other tools to rebuild an earlier version is not an undo. ' +
  'When the user asks to undo, redo or go back to an earlier version, tell them to tap the Undo button in the editor, and say nothing was changed.';

const UNDO_WITH_TOOL =
  'When the user asks to undo, revert, or take back the last edit, call undo_last_edit. ' +
  'Only say an edit was reverted when that tool result confirms it. Do not rebuild an earlier version with other tools. ' +
  'If undo_last_edit fails, is unavailable, or returns unsupported_on_device, nothing was changed: do not clear effects, restore colour, re-apply a look, or otherwise fake the undo. ' +
  'Tell the user to tap the Undo button in the editor, mention undo, and say nothing was changed.';

function photoToolHints(effectIndex) {
  const color = effectIndex
    ? 'Color looks such as "red filter", "sepia" or "black and white" use apply_effect with effect color_filter. '
    : 'Color looks such as "red filter", "sepia" or "black and white" use apply_color_filter. ';
  return 'Tools with "video" in their name, such as crop_video and rotate_video, edit a photo the same way. ' +
    color +
    `To change the file format of a photo use convert_image_format (${PHOTO_OUTPUT_FORMATS.join(', ')}), never convert_video_format.`;
}

function photoStillVideoHints(effectIndex) {
  return photoToolHints(effectIndex) + ' ' +
    'If the user asks for a caption (text overlay or lyric captions), a soundtrack, a trim, a speed change, or any other edit that needs a timeline, call that tool: ' +
    'the client first turns the photo into a still video. Duration is what they asked for, else the soundtrack length, else 10 seconds, and export is a video. ' +
    'Do not say captions or soundtracks are unavailable for photos. ' +
    'A still photo or photo slideshow has no spoken audio, so captions fail until the user adds a video with speech or a soundtrack with vocals.';
}

function photoRefuseTimelineHints(effectIndex) {
  return photoToolHints(effectIndex) + ' ' +
    'Trimming, speed changes, audio edits, captions and transitions need a timeline or a soundtrack, so they do not exist for a photo: ' +
    'say so briefly instead of calling a tool or looking for a workaround.';
}

/** Media type a streaming client declared ("video" | "image" | "audio"), or null when absent or unknown. */
export function streamingMediaType(media) {
  const type = media && typeof media === 'object' ? media.type : null;
  return type === 'video' || type === 'image' || type === 'audio' ? type : null;
}

/**
 * What the model is told about the current media. `mediaType` is "video" | "image" | "audio",
 * "none" when nothing is attached, or null when the client did not say (older clients).
 */
function mediaGuidance(mediaType, { ffmpegFallback = false, stillVideoFromPhotos = false, effectIndex = true } = {}) {
  const photoHints = stillVideoFromPhotos ? photoStillVideoHints(effectIndex) : photoRefuseTimelineHints(effectIndex);
  if (mediaType === 'none') return '';
  if (mediaType === 'video') return 'Current media: a video.';
  if (mediaType === 'audio') return 'Current media: an audio file.';
  if (mediaType === 'image') {
    return stillVideoFromPhotos
      ? 'Current media: a photo (still image). Frame edits apply directly. Timeline edits (captions, soundtrack, trim, speed, audio) convert it to a still video first, then apply. ' + photoHints
      : 'Current media: a photo (still image). Only tools that work on a single frame are offered. ' + photoHints;
  }
  return 'The current media may be a video or a photo (jpg, png, webp, heic); work out which from the conversation. ' +
    (stillVideoFromPhotos
      ? ('On a photo, frame edits apply directly; for captions, soundtrack, trim, or other timeline edits, call the tool — the client converts the photo to a still video first. ' + photoHints)
      : (`On a photo, call only these tools: ${toolsForMediaType('image').map(t => t.function.name).join(', ')}. ` + photoHints)) +
    (ffmpegFallback === 'cli_string' ? ' These photo limits take priority over the routing rule below: FFmpeg is never used on a photo.'
      : ffmpegFallback === 'filter_graph' ? ` These photo limits take priority over the routing rule below: never call ${RUN_FILTER_GRAPH_TOOL_NAME} on a photo.`
      : ffmpegFallback ? ` These photo limits take priority over the routing rule below: never call ${FFMPEG_CLI_TOOL_NAME} on a photo.` : '');
}

export function buildSystemMessage({ ffmpegFallback = false, mediaType = null, captionStyle = false, captionOverlay = false, stillVideoFromPhotos = false, speechAnswers = false, effectIndex = true, undoTool = false } = {}) {
  // The FFmpeg fallback handles videos and audio only, so it is never described for a photo.
  const fallbackGuidance = mediaType === 'image' || mediaType === 'none' ? ''
    : ffmpegFallback === 'filter_graph' ? RUN_FILTER_GRAPH_GUIDANCE
    : ffmpegFallback === 'ios' ? FFMPEG_FALLBACK_GUIDANCE_IOS
    : ffmpegFallback === 'cli_string' ? FFMPEG_CLI_STRING_GUIDANCE
    : ffmpegFallback ? FFMPEG_FALLBACK_GUIDANCE : '';
  const sections = [
    ROLE,
    undoTool ? UNDO_WITH_TOOL : UNDO_UNAVAILABLE,
    // Speech questions are not small talk: the audio is readable via read_speech.
    // Omitted unless that tool is offered, so web and older iOS builds are unchanged.
    speechAnswers ? SPEECH_ANSWER_GUIDANCE : '',
    mediaGuidance(mediaType, { ffmpegFallback: fallbackGuidance ? ffmpegFallback : false, stillVideoFromPhotos, effectIndex }),
    fallbackGuidance,
    effectIndex ? EFFECT_INDEX_PROMPT : '',
    effectIndex ? EFFECT_PARAMS_PROMPT : '',
    fallbackGuidance ? 'Looks the effect index does not list, such as vignette, blur, sharpen or reverse, are still available through run_ffmpeg (vignette: ffmpeg -i input -vf vignette -c:a copy output.mp4). Do not tell the user they are unsupported.' : '',
    'To mute or change the volume of only part of the clip, use apply_effect with effect "volume" (volume 0 to mute) and range { start, end } in seconds of the current timeline. ' +
    'After a speed change, the duration changes and later edits use the new timeline. Absolute timestamps from before the speed change move: a moment at T seconds is at T / speed afterwards. ' +
    'A phrase like "the last 3 seconds" or "the first 2 seconds" means that span of the current timeline after earlier edits, so use the new duration and do not scale it. ' +
    'Explicit trim or cut timestamps are always in the ORIGINAL clip timeline: when one request gives an explicit trim range (for example "trim from 0:05 to 0:15") and also a speed change, trim FIRST at exactly those timestamps, then apply the speed change to the trimmed clip — never speed up first and trim at the unscaled timestamps, which keeps the wrong span and the wrong duration. ' +
    'When one request asks for speed, a look such as saturation, and a mute range (but no explicit trim range), do every part: change speed first, then the look, then mute the requested span of the timeline that exists after the speed change.',
    'If an edit request leaves out something it needs, such as "shorten the video" or "trim it" without a length or times, do not guess a value: ask the user how much or which part, with a question, and make no edit. ' +
    'That ask-first rule does not apply when the user already identified the section to cut by content or position — a dead, silent, or black bit in the middle, or "cut out the middle and keep the rest". Those requests are complete: act immediately, using the clip duration from the media context, and never ask for timestamps. Honor explicit timestamps whenever they are provided. If remove_range reports that no dead section was found, relay that honestly and ask for the times — do not retry it hoping for a different result, and never invent a range.',
    'When a request needs several edits, emit one tool call per edit, in the order they should be applied. ' +
    'The calls run sequentially and each one operates on the output of the one before it, so work out the arguments of later calls ' +
    'from the result you expect from earlier ones: after a crop to 800x600 the frame is 800x600 and later coordinates are relative to it; ' +
    'after a trim, later timestamps are relative to the trimmed clip.',
    // Web only: the iOS app draws its own captions. Build 70+ gets captionOverlay instead.
    captionStyle && mediaType !== 'image' && mediaType !== 'none' ? CAPTION_STYLE_GUIDANCE : '',
    captionOverlay && mediaType !== 'image' && mediaType !== 'none' ? IOS_CAPTION_OVERLAY_GUIDANCE : '',
    'Write your reply to the user as plain text, once, with no heading or label.',
  ];

  return { role: 'system', content: sections.filter(Boolean).join('\n\n') };
}

function messageContentToText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';

  return content
    .map(part => {
      if (typeof part === 'string') return part;
      if (part?.type === 'text' && typeof part.text === 'string') return part.text;
      return '';
    })
    .filter(Boolean)
    .join('\n');
}

function getLatestUserMessageText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message?.role === 'user') {
      return messageContentToText(message.content);
    }
  }
  return '';
}

function serializeError(error) {
  if (!error) return 'Unknown error';
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  return JSON.stringify(error);
}

function enqueueChatError({ userId, message, source, requestMessageCount, metadata = {} }) {
  enqueueChatInteraction({
    userId,
    interactionType: 'error',
    content: message,
    metadata: {
      source,
      requestMessageCount,
      ...metadata,
    },
  });
}

/**
 * xAI prompt-cache routing id. xAI caches prompt prefixes per server, so every
 * request of one conversation should carry the same `x-grok-conv-id` header to
 * land on the server holding its cache. Derived from the user id + the first
 * user message of the conversation — stable across the rounds of a turn and
 * across the turns of a project conversation, whose resent history always
 * starts with the same message — and hashed, so no message content is exposed.
 */
export function grokConversationId(userId, messages) {
  const list = Array.isArray(messages) ? messages : [];
  const first = list.find(m => m?.role === 'user') || list[0];
  const text = first ? messageContentToText(first.content) : '';
  return `fc-${createHash('sha256').update(`${userId ?? 'anon'}\n${text}`).digest('hex').slice(0, 32)}`;
}

/** Flatten an xAI `usage` object into token counts for logging (null when absent). */
export function xaiUsageFields(usage) {
  if (!usage || typeof usage !== 'object') return null;
  return {
    promptTokens: usage.prompt_tokens ?? null,
    completionTokens: usage.completion_tokens ?? null,
    cachedTokens: usage.prompt_tokens_details?.cached_tokens ?? null,
  };
}

/** Add one call's usage fields into running totals (same shape as xaiUsageFields). */
function addUsageFields(totals, fields) {
  if (!fields) return totals;
  const next = totals || { promptTokens: 0, completionTokens: 0, cachedTokens: 0 };
  for (const key of Object.keys(next)) {
    if (typeof fields[key] === 'number') next[key] += fields[key];
  }
  return next;
}

// ─── History trim ────────────────────────────────────────────────────────────

/**
 * How many turns of conversation one xAI request carries. A turn is a user
 * message plus everything that answers it (assistant replies, tool calls,
 * tool results). Six matches the web client's own history bound
 * (HISTORY_MAX_MESSAGES = 12, "six exchanges" in src/chatHistory.js).
 */
export const HISTORY_TURNS_TO_KEEP = 6;

/**
 * Bound what one request sends to xAI to the most recent `keepTurns` turns.
 * The cut lands on a turn boundary (a user message), so a tool result is
 * never separated from the assistant tool call it answers. The full history
 * is untouched — it still lives on the client, is still echoed back in the
 * client-execution response payload, and still derives the conversation id —
 * only the model-bound copy is trimmed. Without the bound, every request
 * re-sends the whole growing history, and the per-turn token burn multiplies
 * until it trips xAI's token-based rate limit (the long-chat 429s).
 */
export function trimConversationHistory(messages, keepTurns = HISTORY_TURNS_TO_KEEP) {
  const list = Array.isArray(messages) ? messages : [];
  if (!list.length || !(keepTurns >= 1)) return list;
  let userSeen = 0;
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i]?.role !== 'user') continue;
    userSeen += 1;
    if (userSeen === keepTurns) {
      // i starts the oldest turn we keep; cut only when an older turn exists.
      return list.slice(0, i).some(m => m?.role === 'user') ? list.slice(i) : list;
    }
  }
  return list;
}

// ─── FinalCap-iOS tool allowlist (streaming mode) ────────────────────────────

/**
 * For a FinalCap-iOS User-Agent, keep only allowlisted client-sent `tools` (dropping `tools`
 * and `tool_choice` when none remain, or when tool_choice names a removed tool).
 * Any other UA gets the body back untouched (same object), so the web request is unchanged.
 */
export function restrictStreamingBodyForIos(body, userAgent) {
  if (!parseFinalCapIosUserAgent(userAgent).isFinalCapIos) return body;
  if (!('tools' in body) && !('tool_choice' in body)) return body;
  const next = { ...body };
  const tools = filterToolsForUserAgent(Array.isArray(body.tools) ? body.tools : [], userAgent);
  if (tools.length) {
    next.tools = tools;
    const forced = body.tool_choice?.function?.name;
    if (forced && !tools.some(t => t.function.name === forced)) delete next.tool_choice;
  } else {
    delete next.tools;
    delete next.tool_choice;
  }
  return next;
}

/**
 * Streaming mode: offer the server-side ffmpeg_cli fallback tool last, after the client's
 * built-in tools, to FinalCap-iOS only; restrictStreamingBodyForIos (applied after this) strips
 * it again via the build allowlist unless the build ships the fallback executor
 * (FFMPEG_CLI_MIN_BUILD). The web app gets no fallback tool: when no tool is called it asks
 * for the FFmpeg CLI string instead. Requests without tools are left as-is.
 */
export function addFfmpegFallbackTool(body, userAgent) {
  const info = parseFinalCapIosUserAgent(userAgent);
  if (!info.isFinalCapIos) return body;
  if (!Array.isArray(body.tools) || !body.tools.length) return body;
  const tool = info.build >= RUN_FILTER_GRAPH_MIN_BUILD ? runFilterGraphToolDefinition : ffmpegCliToolDefinition;
  if (body.tools.some(t => t?.function?.name === tool.function.name)) return body;
  return { ...body, tools: [...body.tools, tool] };
}

/**
 * Streaming mode: for a photo, keep only the tools that work on a single frame (this also drops
 * the videos-only ffmpeg_cli fallback). Any other media type gets the body back untouched.
 */
export function restrictStreamingToolsToMedia(body, mediaType) {
  if (mediaType !== 'image' || !Array.isArray(body.tools)) return body;
  const next = { ...body };
  const tools = body.tools.filter(t => mediaTypesForTool(t?.function?.name).includes('image'));
  if (tools.length) {
    next.tools = tools;
  } else {
    delete next.tools;
    delete next.tool_choice;
  }
  return next;
}

// ─── Client-execution mode (tools run on the device) ─────────────────────────

/** Strip a legacy "Answer:" heading and "Lesson:" section from a final reply. */
export function cleanFinalText(text) {
  const filter = createStreamFilter();
  const head = applyStreamFilter(filter, String(text || ''));
  return (head + flushStreamFilter(filter)).trim();
}

/** Model for client-execution turns (defaults to the same model as the streaming chat). */
export function getClientExecutionModel() {
  return process.env.XAI_CLIENT_MODEL || XAI_CHAT_MODEL;
}

/** Server-answered lookup rounds (profile.serverTools) allowed inside one request. */
const MAX_SERVER_LOOKUPS = 6;

/** A non-streaming xAI call may take this long before the request is answered with a 504. */
const XAI_REQUEST_TIMEOUT_MS = 120_000;

/** Fields of a streaming /api/chat body that are passed on to xAI; anything else is dropped. */
const FORWARDED_CHAT_FIELDS = ['tools', 'tool_choice', 'temperature', 'top_p'];

export function forwardedChatFields(body) {
  return Object.fromEntries(Object.entries(body || {}).filter(([key]) => FORWARDED_CHAT_FIELDS.includes(key)));
}

/**
 * POST /api/chat with `execution: "client"`.
 * One model call per request: returns either tool calls for the device to run or the final answer.
 * Never runs ffmpeg or touches uploaded media.
 */
/**
 * `profile` adapts the handler for another client that runs tools itself (the web app's
 * /api/v2/chat). Without one, behaviour is exactly the iOS contract of POST /api/chat:
 *   tools({ userAgent, mediaType })  the tools offered to the model
 *   instructions                     replaces CLIENT_EXECUTION_INSTRUCTIONS
 *   guidance                         extra system-prompt lines
 *   serverTools                      { name: async (args) => result } answered on the server
 *                                    (text lookups only), then the model is asked again
 */
export async function handleClientExecution(req, res, userId, profile = null) {
  let media;
  let thumbnails;
  let conversation;
  let project;
  let thumbnailRefs;
  let clips;
  try {
    media = validateMedia(req.body.media);
    clips = validateClips(req.body.clips);
    thumbnails = parseThumbnails(req.body.thumbnails);
    // Optional multi-clip project snapshot (top-level `project` or
    // `media.project`); absent for every legacy/single-media request.
    project = validateProject(req.body);
    thumbnailRefs = validateThumbnailRefs(req.body.thumbnailRefs, { thumbnailCount: thumbnails.length, project });
    conversation = normalizeClientMessages(req.body.messages, { ios: parseFinalCapIosUserAgent(req.get('user-agent')).isFinalCapIos });
  } catch (error) {
    if (error instanceof ClientRequestError) {
      return res.status(error.status).json({ error: error.message, schemaVersion: CLIENT_SCHEMA_VERSION });
    }
    throw error;
  }

  const latestUserText = getLatestUserMessageText(conversation);
  enqueueChatInteraction({
    userId,
    interactionType: 'human2ai',
    content: latestUserText,
    metadata: {
      authMethod: req.authMethod || (req.headers['sample-access-token'] ? 'sample' : null),
      messageCount: conversation.length,
      execution: 'client',
      mediaType: media?.type ?? null,
      // Counts only — project content/labels are never logged.
      projectPresent: Boolean(project),
      projectAssetCount: project?.assets.length ?? null,
      projectVideoClipCount: project?.videoClips.length ?? null,
      projectAudioTrackCount: project?.audioTracks.length ?? null,
    },
  });

  const model = getClientExecutionModel();
  // Thumbnails leave the server only when XAI_CLIENT_MODEL names a vision model: the default
  // model accepts images too, but forwarding frames stays an explicit choice.
  const thumbnailsAsImages = thumbnails.length > 0 && Boolean(process.env.XAI_CLIENT_MODEL) && modelSupportsVision(model);
  const roundBudget = assessToolRounds(conversation);
  const rounds = roundBudget.rounds;
  const skippedTools = skippedToolsInTurn(conversation);
  const unsupportedTools = unsupportedToolsInTurn(conversation);
  const roundCapReached = roundBudget.stop;

  // FinalCap-iOS UA → only allowlisted on-device tools (incl. iOS-only grouped tools); any other UA → unchanged.
  const userAgent = req.get('user-agent');
  const iosInfo = parseFinalCapIosUserAgent(userAgent);
  const stillVideoFromPhotos = supportsStillVideoFromPhotos(userAgent);
  // The full offer, before this turn's skipped / unsupported filter. The system
  // message and the tool list sent to xAI are built from THIS list so both stay
  // byte-identical across the rounds of a turn (see the prompt-cache note at the
  // system message below): when a tool the user skipped — or the device reported
  // unsupported — dropped out of either one mid-turn, every later round's prompt
  // diverged inside the first ~150 tokens and xAI served ~0 cached tokens for a
  // ~37k-token prompt (Dec 30, 2026: 128 of 37,114 tokens cached, 36–140 s per
  // step). The filtered `offeredTools` still governs everything else — the
  // guidance lines, the pre-route, validation, and the filter that drops
  // returned calls naming a filtered tool — and the trailing context lines
  // still tell the model not to call a skipped / unsupported tool again this
  // turn, so the model-facing behaviour is unchanged.
  const unfilteredOfferedTools = (profile?.tools || offeredToolsFor)({ userAgent, mediaType: media?.type });
  const offeredTools = unfilteredOfferedTools
    .filter(t => !skippedTools.includes(t.function.name) && !unsupportedTools.includes(t.function.name));
  // Deterministic generated-music route (iOS contract only, never the web
  // profile): when the turn-opening message unambiguously asks for generated
  // music, issue the add_soundtrack call directly instead of asking the
  // model. The per-build allowlist withholds add_soundtrack from clients
  // whose reported build predates ADD_SOUNDTRACK_MIN_BUILD — including the
  // shipped app, whose CFBundleVersion is the Xcode project's static version
  // rather than the TestFlight run number — so for those clients the model
  // has no music tool to choose and refuses, however the guidance reads. The
  // matcher (soundtrackIntent.js) is narrow: YouTube and existing-asset
  // requests are never routed here, and a device that answers the call with
  // unknown/unsupported disarms the route for the conversation.
  if (!profile && !roundCapReached) {
    const prerouteArgs = soundtrackPreroute({ text: latestUserText, media, conversation });
    if (prerouteArgs) {
      const callId = `call_preroute_${createHash('sha256')
        .update(`${userId ?? 'anon'}\n${conversation.length}\n${latestUserText}`)
        .digest('hex').slice(0, 24)}`;
      const assistantMessage = {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: callId,
          type: 'function',
          function: { name: ADD_SOUNDTRACK_TOOL_NAME, arguments: JSON.stringify(prerouteArgs) },
        }],
      };
      const turnToken = issueTurnToken({
        userId,
        turnId: turnIdFor(conversation),
        toolCallIds: [callId],
      });
      console.log('[chat] soundtrack pre-route', JSON.stringify({ userId, args: prerouteArgs }));
      return res.json({
        schemaVersion: CLIENT_SCHEMA_VERSION,
        status: 'tool_calls',
        toolCalls: toClientToolCalls(assistantMessage.tool_calls),
        messages: [...conversation, assistantMessage],
        round: rounds + 1,
        maxRounds: MAX_TOOL_ROUNDS,
        thumbnailsSentAsImages: thumbnailsAsImages,
        ...(project ? { project: { projectId: project.projectId, ...(project.revision !== undefined ? { revision: project.revision } : {}) } } : {}),
        ...(turnToken ? { turnToken } : {}),
      });
    }
  }
  // Prompt-cache shape: the system message (below) carries only lines that are stable
  // for the whole conversation, so the [system, ...history] prefix stays byte-identical
  // as the history grows and xAI can serve it from its prompt cache. Everything derived
  // from the current request state (media, project snapshot, this turn's skipped /
  // unsupported tools, the round cap) goes into `contextLines`, delivered as a trailing
  // system message after the conversation — same information, cache-friendly position.
  // The same stability rule is why the system message's tool-derived sections and the
  // tool list sent to xAI come from the unfiltered offer (see unfilteredOfferedTools).
  const stableLines = [
    profile?.instructions || CLIENT_EXECUTION_INSTRUCTIONS,
    ...(profile?.guidance || []),
  ];
  const contextLines = [
    mediaContextText(media, { thumbnailCount: thumbnails.length, thumbnailsAsImages, stillVideoFromPhotos }),
  ];
  // The server-side ffmpeg_cli fallback is offered to iOS builds that ship its executor
  // (see FFMPEG_CLI_MIN_BUILD): last resort when no on-device tool can handle the request.
  if (offeredTools.some(t => t.function.name === RUN_FILTER_GRAPH_TOOL_NAME)) {
    contextLines.push(RUN_FILTER_GRAPH_GUIDANCE);
  } else if (offeredTools.some(t => t.function.name === FFMPEG_CLI_TOOL_NAME)) {
    contextLines.push(FFMPEG_FALLBACK_GUIDANCE_IOS);
  }
  if (offeredTools.some(t => HEAVY_EDIT_TOOL_NAMES.includes(t.function.name))) {
    contextLines.push(CLOUD_MEDIA_EDIT_GUIDANCE);
  }
  // Timeline context + agent rules, only when the client sent a project AND
  // this build is actually offered timeline tools (never advertise tools the
  // device cannot execute).
  const timelineToolsOffered = offeredTools.some(t => IOS_TIMELINE_TOOL_NAMES.includes(t.function.name));
  const editPlanOffered = offeredTools.some(t => t.function.name === RUN_EDIT_PLAN_TOOL_NAME);
  if (project && timelineToolsOffered) {
    contextLines.push(projectContextText(project));
    contextLines.push(timelineAgentInstructions({ editPlan: editPlanOffered }));
  } else if (project) {
    contextLines.push('Project context: the client described a multi-clip project, but this app build has no timeline editing tools. Use only the offered tools (they act on the whole project output as before) and do not claim to reorder, trim, or mix individual clips or tracks.');
  }
  if (profile && clips.length > 1) contextLines.push(clipsContextText(clips));
  const refsLine = thumbnailRefsText(thumbnailRefs);
  if (refsLine) contextLines.push(refsLine);
  if (skippedTools.length) {
    contextLines.push(`The user declined these steps this turn (not failures): ${skippedTools.join(', ')}. Do not call them again in this turn.`);
  }
  if (unsupportedTools.length && profile) {
    contextLines.push(`These edits could not run in this browser: ${unsupportedTools.join(', ')}. Do not call them again in this turn; briefly tell the user.`);
  } else if (unsupportedTools.length) {
    contextLines.push(`These edits are not available on the phone yet: ${unsupportedTools.join(', ')}. Do not call them again in this turn; briefly tell the user they are not available on the phone yet.`);
  }
  if (editPlanOffered && !profile && !(project && timelineToolsOffered)) {
    contextLines.push(EDIT_PLAN_PROMPT);
  }
  // Evidence-grounded media questions, only when the analysis tools are offered.
  if (offeredTools.some(t => t.function.name === ANALYZE_MEDIA_TOOL_NAME)) {
    contextLines.push(MEDIA_ANALYSIS_GUIDANCE);
  }
  if (offeredTools.some(t => t.function.name === PLAN_DIRECTOR_EDIT_TOOL_NAME)) {
    contextLines.push(DIRECTOR_MODE_GUIDANCE);
  }
  if (offeredTools.some(t => t.function.name === SAVE_EDIT_BRANCH_TOOL_NAME)) {
    contextLines.push(EDIT_BRANCH_GUIDANCE);
  }
  if (offeredTools.some(t => t.function.name === SYNC_CUTS_TO_BEATS_TOOL_NAME)) {
    contextLines.push(BEAT_SYNC_GUIDANCE);
  }
  // Generated-music routing: names add_soundtrack as the GBK composer and
  // keeps music requests out of the run_filter_graph discover detour.
  if (offeredTools.some(t => t.function.name === ADD_SOUNDTRACK_TOOL_NAME)) {
    contextLines.push(SOUNDTRACK_GUIDANCE);
  }
  // Bare-mute steering (issue #187 silent-soundtrack mitigation): a bare
  // "mute audio" must land on set_clip_original_audio, not a project-wide
  // volume effect — on device that sweep zeroes the soundtrack track's
  // gain and the zero outlives later clips. Fires only when this turn's
  // message is a bare mute AND both the safe tool and a project-volume
  // route are on offer; the offered tool list itself is unchanged.
  if (isBareMuteAudioRequest(latestUserText)
    && offeredTools.some(t => t.function.name === 'set_clip_original_audio')
    && offeredTools.some(t => t.function.name === 'apply_effect' || t.function.name === 'adjust_audio_volume')) {
    contextLines.push(MUTE_ORIGINAL_AUDIO_GUIDANCE);
  }
  // Continuation of a pre-routed soundtrack turn: the call in the history is
  // the server router's, and a model that was never offered the tool must
  // still present its result (see SOUNDTRACK_PREROUTE_NOTE).
  {
    const turnStart = conversation.map(m => m?.role).lastIndexOf('user');
    const preroutedThisTurn = conversation.slice(turnStart + 1).some(m => m?.role === 'assistant'
      && (m.tool_calls || []).some(c => c?.function?.name === ADD_SOUNDTRACK_TOOL_NAME
        && String(c.id || '').startsWith('call_preroute_')));
    if (preroutedThisTurn) contextLines.push(SOUNDTRACK_PREROUTE_NOTE);
  }
  if (offeredTools.some(t => t.function.name === HIGHLIGHT_REEL_TOOL_NAME)) {
    contextLines.push(HIGHLIGHT_REEL_GUIDANCE);
  }
  const thumbnailLine = pickThumbnailContextLine(offeredTools);
  if (thumbnailLine) contextLines.push(thumbnailLine);
  if (offeredTools.some(t => t.function.name === REFRAME_TOOL_NAME)) {
    contextLines.push(REFRAME_GUIDANCE);
  }
  if (offeredTools.some(t => t.function.name === EDIT_RECIPE_TOOL_NAME)) {
    contextLines.push(EDIT_RECIPE_GUIDANCE);
  }
  const horizonLine = levelHorizonContextLine(offeredTools);
  if (horizonLine) contextLines.push(horizonLine);
  if (roundCapReached) {
    contextLines.push(toolRoundStopMessage(roundBudget));
  }
  // System-message sections derive from the UNFILTERED offer (see above): a
  // mid-turn skip / unsupported report must not rewrite the system prompt.
  const speechAnswers = unfilteredOfferedTools.some(t => t.function.name === READ_SPEECH_TOOL_NAME);
  const effectIndex = unfilteredOfferedTools.some(t => t.function.name === 'apply_effect');
  const captionOverlay = iosInfo.isFinalCapIos && Number.isSafeInteger(iosInfo.build) && iosInfo.build >= CAPTION_OVERLAY_MIN_BUILD;
  const undoTool = unfilteredOfferedTools.some(t => t.function.name === 'undo_last_edit');
  const baseSystem = buildSystemMessage({ mediaType: media?.type ?? null, captionStyle: !iosInfo.isFinalCapIos, captionOverlay, stillVideoFromPhotos, speechAnswers, effectIndex, undoTool });
  const systemMessage = { role: 'system', content: `${baseSystem.content}\n\n${stableLines.join('\n')}` };

  const modelMessages = [systemMessage];
  if (thumbnailsAsImages) {
    modelMessages.push({
      role: 'user',
      content: [
        { type: 'text', text: 'Thumbnail frame(s) of the current media, for visual context only:' },
        ...thumbnails.map(t => ({ type: 'image_url', image_url: { url: t.dataUrl, detail: 'low' } })),
      ],
    });
  }
  modelMessages.push(...trimConversationHistory(conversation));
  // Dynamic per-request context rides at the end (see the prompt-cache note above);
  // mediaContextText always returns a line, so this message is never empty.
  modelMessages.push({ role: 'system', content: contextLines.join('\n') });

  const requestBody = {
    model,
    messages: modelMessages,
    stream: false,
  };
  if (unfilteredOfferedTools.length && !roundCapReached) {
    requestBody.tools = unfilteredOfferedTools;
    requestBody.tool_choice = 'auto';
  }

  // Server-answered lookups (profile.serverTools) are resolved here and the model is asked again;
  // anything else goes back to the client. Without a profile this loop runs exactly once.
  const serverTools = profile?.serverTools || {};
  let choice = {};
  let servedModel = null;
  let modelToolCalls = [];
  const convId = grokConversationId(userId, conversation);
  let usageTotals = null;
  let argumentRetryAsked = false;
  let completionCheckAsked = false;
  let refusalRecoveryAsked = false;
  let grainClaimRecoveryAsked = false;
  let undoRecoveryAsked = false;
  let repeatedCallAsked = false;
  for (let lookups = 0; ; lookups += 1) {
    requestBody.messages = modelMessages;
    const callStartedAt = Date.now();
    let response;
    try {
      response = await fetch(XAI_CHAT_COMPLETIONS_URL, {
        method: 'POST',
        signal: AbortSignal.timeout(XAI_REQUEST_TIMEOUT_MS),
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${XAI_API_TOKEN}`,
          'x-grok-conv-id': convId,
        },
        body: JSON.stringify(requestBody),
      });
    } catch (error) {
      if (error?.name !== 'TimeoutError') throw error;
      enqueueChatError({
        userId,
        message: 'xAI API request timed out',
        source: 'xai_api',
        requestMessageCount: conversation.length,
        metadata: { timeoutMs: XAI_REQUEST_TIMEOUT_MS, execution: 'client' },
      });
      return res.status(504).json({ error: 'The model took too long to answer. Try again.', schemaVersion: CLIENT_SCHEMA_VERSION });
    }

    if (!response.ok) {
      let errorBody = {};
      try {
        errorBody = await response.json();
      } catch {
        errorBody = { message: response.statusText };
      }
      const message = errorBody.error?.message || errorBody.message || response.statusText || 'xAI API request failed';
      enqueueChatError({
        userId,
        message,
        source: 'xai_api',
        requestMessageCount: conversation.length,
        metadata: { status: response.status, statusText: response.statusText, execution: 'client' },
      });
      return res.status(response.status).json({ error: message, source: 'xai', schemaVersion: CLIENT_SCHEMA_VERSION });
    }

    const data = await response.json();
    usageTotals = addUsageFields(usageTotals, xaiUsageFields(data?.usage));
    servedModel = data?.model || null;
    // Per-call timing + cache visibility: the [xai-usage] line below only carries
    // per-request totals, which hid the Dec 30, 2026 cache collapse (a ~37k-token
    // prompt with 128 cached tokens looks the same as a healthy one in totals).
    console.log('[xai-call]', JSON.stringify({
      path: 'client',
      model: servedModel || model,
      durationMs: Date.now() - callStartedAt,
      round: lookups + 1,
      ...xaiUsageFields(data?.usage),
    }));
    choice = data?.choices?.[0]?.message || {};
    const allowedNames = new Set(offeredTools.map(t => t.function.name));
    modelToolCalls = (Array.isArray(choice.tool_calls) ? choice.tool_calls : [])
      .filter(call => !roundCapReached && allowedNames.has(call?.function?.name));

    // A final answer right after an edit was rejected for its arguments is the
    // "done" reply over an unchanged video. Ask once more, with the error in front
    // of the model, before letting that answer through.
    if (!modelToolCalls.length && !argumentRetryAsked && requestBody.tools) {
      const failed = unrecoveredArgumentError(conversation);
      if (failed) {
        argumentRetryAsked = true;
        modelMessages.push({ role: 'system', content: argumentRetryMessage(failed) });
        continue;
      }
    }
    // Compound request: the model answered while a requested edit was never
    // attempted (a skipped step with a false "done"). Ask once more.
    if (!modelToolCalls.length && !completionCheckAsked && requestBody.tools) {
      const missing = missingCompoundEdits(conversation);
      if (missing.length) {
        completionCheckAsked = true;
        modelMessages.push({ role: 'system', content: completionCheckMessage(missing) });
        continue;
      }
    }
    // False refusal: the model claimed it has no tool for an edit whose
    // covering tool IS offered and was never successfully called (the
    // bw-whole-project failure: "I don't have a tool available to apply
    // black-and-white to the project" with apply_effect on offer). Ask once
    // more, naming the tools it actually has.
    if (!modelToolCalls.length && !refusalRecoveryAsked && requestBody.tools) {
      const refused = refusedEditIntents(conversation, choice.content, offeredTools.map(t => t.function.name));
      if (refused.length) {
        refusalRecoveryAsked = true;
        modelMessages.push({ role: 'system', content: refusedEditMessage(refused, conversation) });
        continue;
      }
    }
    // False grain-removal claim: the reply says the grain is gone, but no
    // denoise ran this turn (the web-clear-grain-honesty failure: a "warm"
    // color_filter was applied and presented as grain removal). Ask once more.
    if (!modelToolCalls.length && !grainClaimRecoveryAsked && requestBody.tools) {
      if (grainClaimNeedsRecovery(conversation, choice.content)) {
        grainClaimRecoveryAsked = true;
        modelMessages.push({ role: 'system', content: grainClaimRecoveryMessage() });
        continue;
      }
    }
    // Undo request: a failed undo is not a cue to rebuild the earlier look with
    // clear_effect or another mutation. Ask once more, and drop those rebuild
    // calls so they never reach the editor. Do not drop the forward edit in a
    // "do X, then undo" request before undo has been tried.
    if (!undoRecoveryAsked) {
      const undoOffered = offeredTools.some(t => t.function.name === 'undo_last_edit');
      const rebuild = undoRebuildCalls(conversation, modelToolCalls, { undoOffered });
      if (rebuild.length) {
        const kept = modelToolCalls.filter(call => !rebuild.includes(call));
        if (kept.length) {
          modelToolCalls = kept;
        } else {
          undoRecoveryAsked = true;
          modelMessages.push({
            role: 'system',
            content: undoRecoveryMessage(conversation, { undoOffered }),
          });
          continue;
        }
      } else if (!modelToolCalls.length && undoReplyNeedsRecovery(conversation, choice.content)) {
        undoRecoveryAsked = true;
        modelMessages.push({
          role: 'system',
          content: undoRecoveryMessage(conversation, { undoOffered }),
        });
        continue;
      }
    }
    // An identical call that already failed this turn is not sent to the device again.
    if (modelToolCalls.length && !repeatedCallAsked) {
      const repeated = repeatedFailedCalls(conversation, modelToolCalls);
      if (repeated.length === modelToolCalls.length) {
        repeatedCallAsked = true;
        modelMessages.push({ role: 'system', content: repeatedCallMessage(repeated) });
        continue;
      }
    }
    const lookupCalls = modelToolCalls.filter(call => Object.hasOwn(serverTools, call.function.name));
    if (!lookupCalls.length) break;
    if (lookups >= MAX_SERVER_LOOKUPS) {
      modelToolCalls = modelToolCalls.filter(call => !lookupCalls.includes(call));
      break;
    }
    const lookupMessage = {
      role: 'assistant',
      content: typeof choice.content === 'string' ? choice.content : null,
      tool_calls: lookupCalls.map(call => ({
        id: call.id,
        type: 'function',
        function: { name: call.function.name, arguments: typeof call.function.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function.arguments ?? {}) },
      })),
    };
    const lookupResults = [];
    for (const call of lookupMessage.tool_calls) {
      let result;
      try {
        result = await serverTools[call.function.name](JSON.parse(call.function.arguments || '{}'));
      } catch (error) {
        result = { ok: false, error: error?.message || 'lookup failed' };
      }
      lookupResults.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
    }
    conversation.push(lookupMessage, ...lookupResults);
    modelMessages.push(lookupMessage, ...lookupResults);
    // After the last lookup the model has to act on what it found: the lookups are withdrawn.
    if (lookups + 1 >= MAX_SERVER_LOOKUPS && requestBody.tools) {
      requestBody.tools = requestBody.tools.filter(t => !Object.hasOwn(serverTools, t.function.name));
      modelMessages.push({ role: 'system', content: 'Lookup limit reached for this request: do not search again. Run the command you worked out, or give the final answer.' });
    }
  }

  if (modelToolCalls.length) {
    const assistantMessage = {
      role: 'assistant',
      content: typeof choice.content === 'string' ? choice.content : null,
      tool_calls: modelToolCalls.map(call => ({
        id: call.id,
        type: 'function',
        function: {
          name: call.function.name,
          arguments: typeof call.function.arguments === 'string'
            ? call.function.arguments
            : JSON.stringify(call.function.arguments ?? {}),
        },
      })),
    };
    // Echo on the continuation (body.turnToken) so it isn't charged as a new turn.
    const turnToken = issueTurnToken({
      userId,
      turnId: turnIdFor(conversation),
      toolCallIds: assistantMessage.tool_calls.map(c => c.id),
    });
    // Server-side schema validation for timeline calls (the device re-validates
    // against the real project). A malformed call is returned with empty
    // arguments + argumentsError so the device answers "invalid_arguments"
    // through the normal result path and the model can correct itself.
    let invalidTimelineCalls = 0;
    const knownTools = new Set(offeredTools.map(t => t.function.name));
    const clientToolCalls = toClientToolCalls(assistantMessage.tool_calls).map((call) => {
      if (call.argumentsError) return call;
      let error = null;
      if (call.name === RUN_EDIT_PLAN_TOOL_NAME) {
        error = validatePlanStructure(call.arguments, {
          surface: iosInfo.isFinalCapIos ? 'ios' : 'web',
          knownTools,
          checkStepArguments: (tool, args) => {
            if (IOS_TIMELINE_TOOL_NAMES.includes(tool)) {
              return validateTimelineToolArguments(tool, args, 0, { allowStepRefs: true });
            }
            if (tool === SYNC_CUTS_TO_BEATS_TOOL_NAME) return validateBeatSyncArguments(args, { allowStepRefs: true });
            return null;
          },
        });
      } else if (call.name === SYNC_CUTS_TO_BEATS_TOOL_NAME) {
        error = validateBeatSyncArguments(call.arguments);
      } else if (IOS_TIMELINE_TOOL_NAMES.includes(call.name)) {
        error = call.name === 'batch_timeline_edits'
          ? validateBatchOperations(call.arguments)
          : validateTimelineToolArguments(call.name, call.arguments);
      }
      if (!error) return call;
      invalidTimelineCalls += 1;
      return { ...call, arguments: {}, argumentsError: 'invalid_arguments', argumentsErrorDetail: error };
    });
    if (invalidTimelineCalls) {
      enqueueChatInteraction({
        userId,
        interactionType: 'error',
        content: `Rejected ${invalidTimelineCalls} malformed timeline tool call(s) from the model`,
        metadata: { source: 'timeline_tool_validation', execution: 'client', invalidTimelineCalls },
      });
    }
    if (usageTotals) console.log('[xai-usage]', JSON.stringify({ path: 'client', model: servedModel || model, ...usageTotals }));
    return res.json({
      schemaVersion: CLIENT_SCHEMA_VERSION,
      status: 'tool_calls',
      toolCalls: clientToolCalls,
      messages: [...conversation, assistantMessage],
      round: rounds + 1,
      maxRounds: MAX_TOOL_ROUNDS,
      thumbnailsSentAsImages: thumbnailsAsImages,
      ...(project ? { project: { projectId: project.projectId, ...(project.revision !== undefined ? { revision: project.revision } : {}) } } : {}),
      ...(turnToken ? { turnToken } : {}),
    });
  }

  const rawText = typeof choice.content === 'string' ? choice.content : '';
  const message = cleanFinalText(rawText)
    || (unsupportedTools.length
      ? (profile ? 'Sorry, that edit could not run in this browser.' : 'Sorry, that edit isn\'t available on the phone yet.')
      : (skippedTools.length ? 'Okay — I skipped the steps you declined.' : 'Done.'));
  enqueueChatInteraction({
    userId,
    interactionType: 'ai2human',
    content: rawText,
    // Usage numbers for on-device edits: a completed edit turn is a final answer after
    // at least one tool result with ok:true (each request is also counted by the quota).
    metadata: {
      model: servedModel || model,
      streamed: false,
      execution: 'client',
      ...(usageTotals || {}),
      toolRounds: rounds,
      okToolResults: countOkToolResultsInTurn(conversation),
      editTurnCompleted: countOkToolResultsInTurn(conversation) > 0,
      iosClient: isIosClient(req),
      // Bounded agent telemetry: counts/codes only, no project content.
      projectPresent: Boolean(project),
      ...timelineTurnStats(conversation),
    },
  });
  // History-aware suggestion chips: remember the actions this user actually
  // completed this turn, so their frequent + recent actions can be promoted
  // in the suggestion row (src/server/userActionHistory.js). Fire-and-forget;
  // action names / intent keys only, never prompt or media content. The pill
  // list is passed so an exact chip-prompt message is recognized as that
  // chip's action.
  if (userId && countOkToolResultsInTurn(conversation) > 0) {
    let chipPills = [];
    try {
      const chipConfig = suggestionsStore.get();
      chipPills = [...(chipConfig?.video || []), ...(chipConfig?.photo || [])];
    } catch { /* chip-prompt recognition is best-effort */ }
    recordSuccessfulTurnActions(userId, conversation, { userText: latestUserText, pills: chipPills });
  }
  return res.json({
    schemaVersion: CLIENT_SCHEMA_VERSION,
    status: 'final',
    message,
    messages: [...conversation, { role: 'assistant', content: message }],
    thumbnailsSentAsImages: thumbnailsAsImages,
    ...(project ? { project: { projectId: project.projectId, ...(project.revision !== undefined ? { revision: project.revision } : {}) } } : {}),
  });
}

// ─── Route ───────────────────────────────────────────────────────────────────

// Proxy endpoint for xAI API with streaming support
router.post('/api/chat', apiLimiter, requireAuthenticatedUser, requireInferenceAccess, async (req, res) => {
  const userId = req.user?.id ?? null;
  try {
    if (!req.body || typeof req.body !== 'object') {
      return res.status(400).json({ error: 'Invalid request body' });
    }

    if (req.body.execution !== undefined) {
      if (req.body.execution !== 'client') {
        return res.status(400).json({ error: 'execution must be "client" (omit it for the default streaming mode)' });
      }
      return await handleClientExecution(req, res, userId);
    }

    if (!req.body.messages || !Array.isArray(req.body.messages)) {
      return res.status(400).json({ error: 'Invalid messages format' });
    }

    const latestUserText = getLatestUserMessageText(req.body.messages);
    enqueueChatInteraction({
      userId,
      interactionType: 'human2ai',
      content: latestUserText,
      metadata: {
        authMethod: req.authMethod || (req.headers['sample-access-token'] ? 'sample' : null),
        messageCount: req.body.messages.length,
      },
    });

    // Keep the client payload focused on the latest actionable request, but
    // always restore the server-owned system contract.
    const iosInfo = parseFinalCapIosUserAgent(req.get('user-agent'));
    const fallbackMode = iosInfo.isFinalCapIos
      ? (iosInfo.build >= RUN_FILTER_GRAPH_MIN_BUILD ? 'filter_graph'
        : iosInfo.build >= FFMPEG_CLI_MIN_BUILD ? 'ios' : false)
      : 'cli_string';
    // `media` is the client's description of the attached file; it is not an xAI field.
    const { media: clientMedia, ...clientBody } = req.body;
    const hasTools = Array.isArray(clientBody.tools) && clientBody.tools.length > 0;
    const mediaType = hasTools ? streamingMediaType(clientMedia) : 'none';
    const speechAnswers = iosInfo.isFinalCapIos && iosInfo.build >= READ_SPEECH_MIN_BUILD && mediaType !== 'image' && mediaType !== 'none';
    const effectIndex = !iosInfo.isFinalCapIos || (Number.isSafeInteger(iosInfo.build) && iosInfo.build >= EFFECT_REGISTRY_MIN_BUILD);
    const captionOverlay = iosInfo.isFinalCapIos && Number.isSafeInteger(iosInfo.build) && iosInfo.build >= CAPTION_OVERLAY_MIN_BUILD;
    const systemMessage = buildSystemMessage({ ffmpegFallback: fallbackMode, mediaType, captionStyle: !iosInfo.isFinalCapIos, captionOverlay, stillVideoFromPhotos: iosInfo.isFinalCapIos && iosInfo.build >= STILL_VIDEO_PHOTOS_MIN_BUILD, speechAnswers, effectIndex });

    debugChat('request', JSON.stringify({
      userId,
      user: latestUserText,
      roles: req.body.messages.map(m => m?.role),
      tools: Array.isArray(req.body.tools) ? req.body.tools.length : 0,
    }));

    // Stop the xAI request when the client goes away, so nothing is generated for nobody.
    const upstream = new AbortController();
    res.on('close', () => upstream.abort());

    const convId = grokConversationId(userId, req.body.messages);
    const response = await fetch(XAI_CHAT_COMPLETIONS_URL, {
      method: 'POST',
      signal: upstream.signal,
      headers: {
        'Content-Type': 'application/json',
        'Authorization': `Bearer ${XAI_API_TOKEN}`,
        'x-grok-conv-id': convId,
      },
      body: JSON.stringify(restrictStreamingBodyForIos(restrictStreamingToolsToMedia(addFfmpegFallbackTool({
        messages: [systemMessage, ...trimConversationHistory(req.body.messages)],
        ...forwardedChatFields(clientBody),
        model: XAI_CHAT_MODEL,
        stream: true, // Enable streaming
        stream_options: { include_usage: true } // Final chunk carries usage (incl. cached tokens)
      }, req.get('user-agent')), mediaType), req.get('user-agent')))
    });

    if (!response.ok) {
      let errorBody = {};
      try {
        errorBody = await response.json();
      } catch {
        errorBody = { message: response.statusText };
      }
      const message = errorBody.error?.message || errorBody.message || response.statusText || 'xAI API request failed';
      enqueueChatError({
        userId,
        message,
        source: 'xai_api',
        requestMessageCount: req.body.messages.length,
        metadata: {
          status: response.status,
          statusText: response.statusText,
        },
      });
      return res.status(response.status).json({ error: message, source: 'xai' });
    }

    // Set headers for Server-Sent Events (SSE)
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    // Stream the response chunks to the client through the legacy Answer/Lesson filter
    const reader = response.body.getReader();
    const decoder = new TextDecoder();

    let lineBuffer = '';
    let assistantText = '';
    let servedModel = null; // the model xAI reports, which can differ from the one requested
    let streamUsage = null; // usage object from the final chunk (stream_options.include_usage)
    const filter = createStreamFilter();
    let doneFlushed = false;
    let lastParsed = null; // keep reference for flush emit
    const debugToolCalls = {}; // index → { name, arguments }, only filled when DEBUG_CHAT
    let debugFinishReason = null;

    // Emit a synthetic SSE data line with the given content, reusing parsed event structure
    function emitContent(parsed, content) {
      const modified = JSON.parse(JSON.stringify(parsed));
      modified.choices[0].delta.content = content;
      res.write(`data: ${JSON.stringify(modified)}\n\n`);
    }

    // Flush hold-buffer and emit remaining content (called once at stream end)
    function flushAndEmit(parsed) {
      if (doneFlushed) return;
      doneFlushed = true;
      const remaining = flushStreamFilter(filter);
      if (remaining && parsed) emitContent(parsed, remaining);
    }

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          flushAndEmit(lastParsed);
          break;
        }

        lineBuffer += decoder.decode(value, { stream: true });
        const lines = lineBuffer.split('\n');
        lineBuffer = lines.pop() || '';

        for (const rawLine of lines) {
          const line = rawLine.replace(/\r$/, ''); // handle \r\n line endings
          if (!line.startsWith('data: ')) {
            // Non-data SSE lines (event:, id:, comments) – forward as-is
            if (line.trim() !== '') {
              res.write(`${line}\n`);
            }
            continue;
          }

          const data = line.slice(6).trim();

          if (data === '[DONE]') {
            flushAndEmit(lastParsed);
            res.write('data: [DONE]\n\n');
            continue;
          }

          let parsed;
          try {
            parsed = JSON.parse(data);
          } catch {
            res.write(`${line}\n\n`);
            continue;
          }

          if (parsed.usage) {
            streamUsage = parsed.usage;
            // The usage-only final chunk is recorded for the interaction metadata
            // below and not forwarded: clients never asked for it and it carries
            // no choices to render.
            if (!Array.isArray(parsed.choices) || parsed.choices.length === 0) continue;
          }

          const delta = parsed.choices?.[0]?.delta;
          if (parsed.model) servedModel = parsed.model;

          if (delta?.content) {
            assistantText += delta.content;
            lastParsed = parsed;
            const toForward = applyStreamFilter(filter, delta.content);
            if (toForward.length > 0) {
              emitContent(parsed, toForward);
            }
          } else {
            if (DEBUG_CHAT) {
              for (const call of delta?.tool_calls || []) {
                const entry = debugToolCalls[call.index] ||= { name: '', arguments: '' };
                if (call.function?.name) entry.name = call.function.name;
                if (call.function?.arguments) entry.arguments += call.function.arguments;
              }
              debugFinishReason = parsed.choices?.[0]?.finish_reason || debugFinishReason;
            }
            // Non-content delta (role, tool_calls, finish_reason, etc.) – forward as-is
            res.write(`${line}\n\n`);
          }
        }
      }
      res.end();
      debugChat('response', JSON.stringify({
        finishReason: debugFinishReason,
        toolCalls: Object.values(debugToolCalls),
        text: assistantText,
      }));
    } catch (streamError) {
      // An aborted read means the client left; that is not a stream failure.
      if (!upstream.signal.aborted) {
        console.error('Error streaming response:', streamError);
        enqueueChatError({
          userId,
          message: serializeError(streamError),
          source: 'xai_stream',
          requestMessageCount: req.body.messages.length,
        });
      }
      res.end();
    }

    // Queue model response storage after stream ends; this never blocks the client.
    enqueueChatInteraction({
      userId,
      interactionType: 'ai2human',
      content: assistantText,
      metadata: {
        model: servedModel || XAI_CHAT_MODEL,
        streamed: true,
        ...(xaiUsageFields(streamUsage) || {}),
      },
    });
  } catch (error) {
    if (error?.name === 'AbortError') return; // the client left before xAI answered
    console.error('Error in /api/chat:', error);
    enqueueChatError({
      userId,
      message: serializeError(error),
      source: 'chat_route',
      requestMessageCount: Array.isArray(req.body?.messages) ? req.body.messages.length : null,
    });
    res.status(500).json({ error: 'Internal server error' });
  }
});

router.post('/api/chat-error', apiLimiter, requireAuthenticatedUser, requireActiveSubscription, (req, res) => {
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (!message) {
    return res.status(400).json({ error: 'Error message is required' });
  }

  enqueueChatError({
    userId: req.user?.id ?? null,
    message,
    source: 'client',
    requestMessageCount: Number.isInteger(req.body?.messageCount) ? req.body.messageCount : null,
    metadata: {
      name: typeof req.body?.name === 'string' ? req.body.name : null,
      stack: typeof req.body?.stack === 'string' ? req.body.stack.slice(0, 4000) : null,
      context: req.body?.context && typeof req.body.context === 'object' ? req.body.context : null,
    },
  });

  res.status(202).json({ ok: true });
});

// Versioned tool-schema contract for native clients (static; no quota).
// FinalCap-iOS UAs get only their allowlisted tools (same schemaVersion); others get all.
router.get('/api/tools/schema', apiLimiter, (req, res) => {
  res.set('Cache-Control', 'public, max-age=300');
  res.set('Vary', 'User-Agent');
  res.json(buildToolsSchema({ userAgent: req.get('user-agent') }));
});

router.get('/api/supported-formats', apiLimiter, requireAuthenticatedUser, requireActiveSubscription, (req, res) => {
  res.json({
    video: {
      formats: ['mp4', 'webm', 'mov', 'avi', 'mkv', 'flv', 'ogv'],
      codecs: ['libx264', 'libx265', 'libvpx-vp9', 'auto']
    },
    audio: {
      formats: ['mp3', 'wav', 'aac', 'ogg', 'flac', 'm4a', 'wma'],
      bitrates: ['64k', '128k', '192k', '256k', '320k']
    },
    extract: {
      formats: ['mp3', 'wav', 'aac', 'ogg', 'flac', 'm4a']
    },
    image: {
      inputFormats: ['jpg', 'png', 'webp', 'heic', 'gif', 'bmp', 'tiff'],
      outputFormats: PHOTO_OUTPUT_FORMATS,
      operations: PHOTO_SUPPORTED_OPS,
      colorFilters: COLOR_FILTER_PRESETS,
    }
  });
});

export { router as chatRouter };
