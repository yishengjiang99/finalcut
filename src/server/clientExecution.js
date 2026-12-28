// Helpers for POST /api/chat with `execution: "client"`: the model plans tool calls,
// the native client executes them on device (media is never uploaded) and posts
// results back as OpenAI-style `role: "tool"` messages.
import { TOOLS_SCHEMA_VERSION } from './toolsSchema.js';
import { IOS_TIMELINE_TOOL_NAMES } from './iosTimelineTools.js';

export const CLIENT_SCHEMA_VERSION = TOOLS_SCHEMA_VERSION;
export const MAX_THUMBNAILS = 4;
export const MAX_THUMBNAIL_BYTES = 300 * 1024;
/**
 * Max assistant tool-call rounds per user turn while each round makes progress
 * (a successful mutation, or a read the turn has not already seen). Once reached,
 * tools are withheld so the model must answer.
 */
export const MAX_TOOL_ROUNDS = 15;
/**
 * Consecutive rounds that fail or repeat a read. A stuck loop stops here,
 * before the total cap, with a message that names the stall.
 */
export const MAX_CONSECUTIVE_STALLED_ROUNDS = 3;

/** Reads and view queries. A repeat of the same call is not forward progress. */
export const INFO_TOOLS = new Set([
  'get_project_timeline', 'list_project_assets', 'get_clip_details',
  'get_audio_track_details', 'get_project_info', 'get_project_duration',
  'list_effects', 'get_video_dimensions', 'get_supported_formats', 'get_video_info',
  'read_speech',
]);
/** Tool-result error code meaning the user declined the step on device (not a failure). */
export const SKIPPED_BY_USER = 'skipped_by_user';
/** Tool-result code meaning the device cannot run this tool (safety net for the UA allowlist). */
export const UNSUPPORTED_ON_DEVICE = 'unsupported_on_device';
/** Timeline tool-result code: the project changed after the edit was planned (stale revision). */
export const PROJECT_REVISION_CONFLICT = 'project_revision_conflict';

export class ClientRequestError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'ClientRequestError';
    this.status = status;
  }
}

/** Models that accept image inputs on the xAI chat completions API. */
export function modelSupportsVision(model) {
  return /vision|grok-4|grok-5/i.test(String(model || ''));
}

function optionalNumber(value, field, { min = 0, max = Infinity } = {}) {
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new ClientRequestError(`media.${field} must be a number between ${min} and ${max}`);
  }
  return n;
}

/**
 * Validate `media: { type, duration, width, height, fps, hasAudio, codec? }`.
 * Returns a normalized object or null when absent.
 */
export function validateMedia(media) {
  if (media === undefined || media === null) return null;
  if (typeof media !== 'object' || Array.isArray(media)) {
    throw new ClientRequestError('media must be an object');
  }
  if (media.type !== 'video' && media.type !== 'image') {
    throw new ClientRequestError('media.type must be "video" or "image"');
  }
  const normalized = {
    type: media.type,
    duration: optionalNumber(media.duration, 'duration', { max: 24 * 3600 }),
    width: optionalNumber(media.width, 'width', { max: 32768 }),
    height: optionalNumber(media.height, 'height', { max: 32768 }),
    fps: optionalNumber(media.fps, 'fps', { max: 1000 }),
  };
  if (media.hasAudio !== undefined && media.hasAudio !== null) {
    if (typeof media.hasAudio !== 'boolean') throw new ClientRequestError('media.hasAudio must be a boolean');
    normalized.hasAudio = media.hasAudio;
  }
  if (media.codec !== undefined && media.codec !== null) {
    if (typeof media.codec !== 'string' || !/^[\w.\-+ ]{1,32}$/.test(media.codec)) {
      throw new ClientRequestError('media.codec must be a short codec name');
    }
    normalized.codec = media.codec;
  }
  return normalized;
}

/**
 * Validate `thumbnails: string[]` (raw base64 or data: URLs of JPEG/PNG).
 * ≤ MAX_THUMBNAILS items (else 400), each ≤ MAX_THUMBNAIL_BYTES decoded (else 413).
 * @returns {{ mime: string, dataUrl: string, bytes: number }[]}
 */
export const MAX_CLIPS = 20;

/**
 * Validate `clips: [{ id, label }]`, the video clips the web editor holds (uploads and edit results).
 * Returns a normalized array, empty when absent.
 */
export function validateClips(clips) {
  if (clips === undefined || clips === null) return [];
  if (!Array.isArray(clips) || clips.length > MAX_CLIPS) throw new ClientRequestError(`clips must be an array of at most ${MAX_CLIPS} items`);
  return clips.map((clip) => {
    if (!clip || typeof clip !== 'object' || typeof clip.id !== 'string' || !/^[\w.\-]{1,64}$/.test(clip.id)) {
      throw new ClientRequestError('each clip needs a short string id');
    }
    return { id: clip.id, label: typeof clip.label === 'string' ? clip.label.replace(/[\r\n]+/g, ' ').slice(0, 80) : '' };
  });
}

export function clipsContextText(clips) {
  return `Clips in the project (oldest first; the current media is the one the next edit applies to): ${clips.map(c => `${c.id} = "${c.label}"`).join(', ')}.`;
}

export function parseThumbnails(thumbnails) {
  if (thumbnails === undefined || thumbnails === null) return [];
  if (!Array.isArray(thumbnails)) throw new ClientRequestError('thumbnails must be an array of base64 JPEG strings');
  if (thumbnails.length > MAX_THUMBNAILS) {
    throw new ClientRequestError(`At most ${MAX_THUMBNAILS} thumbnails are allowed (got ${thumbnails.length})`);
  }
  return thumbnails.map((thumb, i) => {
    if (typeof thumb !== 'string' || !thumb.trim()) {
      throw new ClientRequestError(`thumbnails[${i}] must be a base64 string`);
    }
    let base64 = thumb.trim();
    const dataUrl = /^data:(image\/(?:jpeg|jpg|png));base64,(.*)$/is.exec(base64);
    if (dataUrl) base64 = dataUrl[2];
    base64 = base64.replace(/\s+/g, '');
    // Cheap size check before decoding (base64 is 4 chars per 3 bytes).
    if (Math.floor((base64.length * 3) / 4) > MAX_THUMBNAIL_BYTES + 3) {
      throw new ClientRequestError(`thumbnails[${i}] exceeds ${MAX_THUMBNAIL_BYTES / 1024}KB`, 413);
    }
    if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) {
      throw new ClientRequestError(`thumbnails[${i}] is not valid base64`);
    }
    const buf = Buffer.from(base64, 'base64');
    if (buf.length > MAX_THUMBNAIL_BYTES) {
      throw new ClientRequestError(`thumbnails[${i}] exceeds ${MAX_THUMBNAIL_BYTES / 1024}KB`, 413);
    }
    let mime;
    if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) mime = 'image/jpeg';
    else if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) mime = 'image/png';
    else throw new ClientRequestError(`thumbnails[${i}] must be a JPEG or PNG image`);
    return { mime, dataUrl: `data:${mime};base64,${base64}`, bytes: buf.length };
  });
}

/** Human-readable media context for the system prompt. */
export function mediaContextText(media, { thumbnailCount = 0, thumbnailsAsImages = false, stillVideoFromPhotos = false } = {}) {
  if (!media) return 'Media context: not provided by the client.';
  const parts = [`type=${media.type}`];
  if (media.width && media.height) parts.push(`resolution=${media.width}x${media.height}`);
  if (media.type === 'video') {
    if (media.duration !== undefined) parts.push(`duration=${media.duration}s`);
    if (media.fps !== undefined) parts.push(`fps=${media.fps}`);
    if (media.hasAudio !== undefined) parts.push(`hasAudio=${media.hasAudio}`);
  }
  if (media.codec) parts.push(`codec=${media.codec}`);
  let text = `Media context: ${parts.join(', ')}.`;
  if (media.type === 'video' && media.duration !== undefined) {
    text += ` The clip runs from 0s to ${media.duration}s. Use that duration when a cut names the middle or a dead section without timestamps.`;
  }
  if (thumbnailCount > 0) {
    text += thumbnailsAsImages
      ? ` ${thumbnailCount} thumbnail frame(s) are attached as images for visual context.`
      : ` ${thumbnailCount} thumbnail frame(s) were provided but this model has no image input; rely on the metadata.`;
  }
  if (media.type === 'image') {
    text += stillVideoFromPhotos
      ? ' The media is a PHOTO. Frame edits apply directly. For captions, soundtrack, trim, speed, or other timeline edits, call the tool: the client first turns the photo into a still video (requested duration, else soundtrack length, else 10 seconds) and export is a video. A still photo has no spoken audio, so captions need speech or a vocal soundtrack.'
      : ' The media is a PHOTO: only frame edits apply (no trim, speed, audio, captions, or transitions).';
  }
  return text;
}

export const CLIENT_EXECUTION_INSTRUCTIONS =
  'Tool calls in this conversation are executed on the user\'s device, not on the server. ' +
  'Each tool result arrives as a role "tool" message whose content is JSON: ' +
  '{ ok, error?, executedOn: "device"|"server", output?: { duration, width, height } }. ' +
  'If ok is false, explain the error or try an alternative; do not repeat the same failing call. ' +
  'error "skipped_by_user" means the user deliberately declined that step: it is not a failure, ' +
  'do not call that tool again in this turn, and continue to the final answer. ' +
  'code "unsupported_on_device" means the phone cannot run that edit yet: do not call that tool again ' +
  'in this turn, and briefly tell the user that edit is not available on the phone yet. ' +
  'Use output metadata (duration, width, height) from earlier results when planning later edits.';

function contentToString(content) {
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return '';
  return JSON.stringify(content);
}

/**
 * Normalize client-supplied conversation for the model. Drops client "system"
 * messages (the server owns the system prompt) and coerces tool results to strings.
 */
export function normalizeClientMessages(messages, { ios = false } = {}) {
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ClientRequestError('messages must be a non-empty array');
  }
  const out = [];
  for (const [i, msg] of messages.entries()) {
    if (!msg || typeof msg !== 'object') throw new ClientRequestError(`messages[${i}] must be an object`);
    switch (msg.role) {
      case 'system':
        break;
      case 'user': {
        const content = Array.isArray(msg.content)
          ? msg.content.filter(p => p && p.type === 'text' && typeof p.text === 'string')
            .map(p => ({ type: 'text', text: p.text }))
          : contentToString(msg.content);
        out.push({ role: 'user', content });
        break;
      }
      case 'assistant': {
        const next = { role: 'assistant', content: typeof msg.content === 'string' ? msg.content : (msg.content ?? null) };
        if (Array.isArray(msg.tool_calls) && msg.tool_calls.length) {
          next.tool_calls = msg.tool_calls.map((call, j) => {
            if (!call?.id || !call?.function?.name) {
              throw new ClientRequestError(`messages[${i}].tool_calls[${j}] needs id and function.name`);
            }
            return {
              id: String(call.id),
              type: 'function',
              function: {
                name: String(call.function.name),
                arguments: contentToString(call.function.arguments ?? '{}'),
              },
            };
          });
        }
        out.push(next);
        break;
      }
      case 'tool': {
        if (typeof msg.tool_call_id !== 'string' || !msg.tool_call_id) {
          throw new ClientRequestError(`messages[${i}].tool_call_id is required for tool results`);
        }
        out.push({
          role: 'tool',
          tool_call_id: msg.tool_call_id,
          content: annotateToolResult(contentToString(msg.content), toolNameForCall(out, msg.tool_call_id), { ios }),
        });
        break;
      }
      default:
        throw new ClientRequestError(`messages[${i}].role must be user, assistant, tool, or system`);
    }
  }
  return out;
}

function toolNameForCall(messages, toolCallId) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const call = messages[i].tool_calls?.find(c => c.id === toolCallId);
    if (call) return call.function.name;
  }
  return null;
}

export function parseToolResult(content) {
  try {
    const parsed = JSON.parse(content);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function isSkippedByUser(result) {
  return Boolean(result) && result.ok === false && result.error === SKIPPED_BY_USER;
}

/**
 * `{ ok:false, code:"unsupported_on_device" }`. `code` is the documented field (like the
 * server error codes); `reason` and `error` are accepted for tolerance.
 */
export function isUnsupportedOnDevice(result) {
  return Boolean(result) && result.ok === false
    && [result.code, result.reason, result.error].includes(UNSUPPORTED_ON_DEVICE);
}

export const LYRIC_CAPTIONS_NOT_AVAILABLE =
  'lyric_captions is not available in this version of the app. Tell the user Chinese captions need the latest app update, and offer captions in the video\'s own language.';
export const LYRIC_CAPTIONS_FAILED = 'Captions couldn\'t finish. Nothing was changed. Try again.';
const UNKNOWN_TOOL_CODES = new Set([UNSUPPORTED_ON_DEVICE, 'unknown_tool', 'unsupported_tool', 'tool_not_found', 'tool_not_supported', 'unsupported']);
const UNKNOWN_TOOL_TEXT = /unknown tool|unsupported|not (supported|available|found|implemented)|no such tool/i;

/**
 * FinalCap-iOS builds without the lyric_captions executor answer it with an error or an "unknown
 * tool" result. Before it reaches the model, an unknown/unsupported result is replaced by one fixed
 * message (so the model says the app needs the latest update and offers same-language captions) and
 * any other error by a short generic line, so no raw error text can be repeated to the user.
 * A successful result and `skipped_by_user` (a user decision) are left alone. Does not touch which
 * tools are offered. Returns the content unchanged for other tools and non-iOS clients.
 */
export function rewriteLyricCaptionsResult(content, { ios = false } = {}) {
  if (!ios) return content;
  const result = parseToolResult(content);
  if (result) {
    if (result.ok === true || isSkippedByUser(result)) return content;
    const failed = result.ok === false || (result.ok === undefined && (result.error || result.code || result.reason));
    if (!failed) return content;
    const unknown = [result.code, result.reason, result.error].some(v => typeof v === 'string' && UNKNOWN_TOOL_CODES.has(v));
    if (unknown) {
      return JSON.stringify({ ok: false, executedOn: 'device', code: UNSUPPORTED_ON_DEVICE, error: LYRIC_CAPTIONS_NOT_AVAILABLE, unsupportedOnDevice: true });
    }
    return JSON.stringify({ ok: false, executedOn: 'device', error: LYRIC_CAPTIONS_FAILED });
  }
  const text = String(content ?? '');
  if (UNKNOWN_TOOL_TEXT.test(text)) return JSON.stringify({ ok: false, executedOn: 'device', code: UNSUPPORTED_ON_DEVICE, error: LYRIC_CAPTIONS_NOT_AVAILABLE, unsupportedOnDevice: true });
  if (/error|fail|couldn'?t|unable|exception|timed? ?out/i.test(text)) return JSON.stringify({ ok: false, executedOn: 'device', error: LYRIC_CAPTIONS_FAILED });
  return content;
}

/**
 * Rewrite a `skipped_by_user` / `unsupported_on_device` tool result so the model reads it
 * correctly (a user decision / a device limitation, not a failure) and does not retry the
 * same tool this turn. Other results pass through unchanged.
 */
export function annotateToolResult(content, toolName, { ios = false } = {}) {
  if (toolName === 'lyric_captions') {
    const rewritten = rewriteLyricCaptionsResult(content, { ios });
    if (rewritten !== content) return rewritten;
  }
  const result = parseToolResult(content);
  const name = toolName || 'this tool';
  if (isSkippedByUser(result)) {
    return JSON.stringify({
      ...result,
      skipped: true,
      note: `The user intentionally skipped this step (${name}). This is NOT a failure — do not apologize or retry. ` +
        `Do not call ${name} again in this turn; continue with any remaining steps and then give the final answer.`,
    });
  }
  if (isUnsupportedOnDevice(result)) {
    if (name === 'undo_last_edit') {
      return JSON.stringify({
        ...result,
        unsupportedOnDevice: true,
        note: UNDO_FAILED_NOTE,
      });
    }
    return JSON.stringify({
      ...result,
      unsupportedOnDevice: true,
      note: `This edit (${name}) is not available on the phone yet, so nothing was changed. Do not call ${name} ` +
        'again in this turn and do not retry it with other arguments. Briefly tell the user this edit is not ' +
        'available on the phone yet, continue with any remaining steps, and then give the final answer.',
    });
  }
  if (name === 'undo_last_edit' && result && result.ok === false) {
    return JSON.stringify({
      ...result,
      note: UNDO_FAILED_NOTE,
    });
  }
  if (result && result.ok === false && result.error === PROJECT_REVISION_CONFLICT) {
    const current = result.output?.currentRevision;
    const hasSnapshot = Boolean(result.output?.project || result.output?.clipDurations || result.output?.videoClips);
    const note = hasSnapshot
      ? 'The project changed after this edit was planned, so the device rejected it and NOTHING was changed by this call. '
        + 'The current project snapshot is already in this result (revision, clips, and durations). Replan against it and continue. '
        + 'Do not repeat the same call, and do not call get_project_timeline unless that snapshot is missing.'
      : 'The project changed after this edit was planned, so the device rejected it and NOTHING was changed by this call. '
        + 'Do not repeat the same call. Call get_project_timeline once to read the current state'
        + (current !== undefined ? ` (current revision ${current})` : '')
        + ', replan against it, and continue — or explain to the user why the edit cannot be completed.';
    return JSON.stringify({
      ...result,
      revisionConflict: true,
      note,
    });
  }
  return content;
}

/** Messages after the most recent user message (the current turn's tool loop). */
function currentTurn(messages) {
  let lastUser = -1;
  messages.forEach((m, i) => { if (m.role === 'user') lastUser = i; });
  return messages.slice(lastUser + 1);
}

/** Assistant tool-call rounds in the current user turn. */
export function countToolRounds(messages) {
  return toolRoundsInTurn(messages).length;
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function parseCallArgs(call) {
  const raw = call?.function?.arguments ?? call?.arguments;
  if (raw && typeof raw === 'object') return raw;
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }
  return {};
}

/** One assistant tool-call round and the tool results that answered it. */
export function toolRoundsInTurn(messages) {
  const rounds = [];
  let round = null;
  for (const message of currentTurn(messages)) {
    if (message?.role === 'assistant' && Array.isArray(message.tool_calls) && message.tool_calls.length) {
      round = { calls: message.tool_calls, results: [] };
      rounds.push(round);
    } else if (message?.role === 'tool' && round) {
      round.results.push(message);
    }
  }
  return rounds;
}

function resultMadeProgress(round, resultMessage, seenInfo) {
  const result = parseToolResult(resultMessage.content);
  if (!result || result.ok !== true) return false;
  if (result.output?.noop === true || result.output?.changed === false) return false;
  const name = toolNameForCall([{ role: 'assistant', tool_calls: round.calls }, resultMessage], resultMessage.tool_call_id)
    || round.calls.find(call => call.id === resultMessage.tool_call_id)?.function?.name;
  if (!name || !INFO_TOOLS.has(name)) return true;
  const call = round.calls.find(item => item.id === resultMessage.tool_call_id);
  const signature = `${name}:${stableStringify(parseCallArgs(call))}`;
  if (seenInfo.has(signature)) return false;
  seenInfo.add(signature);
  return true;
}

/**
 * Progress-aware round budget. A round makes progress when any result is a
 * successful mutation or a read this turn has not already seen. Failed rounds
 * and duplicate reads are stalls. `stop` is true at 3 stalls in a row or at
 * 15 rounds, whichever comes first.
 */
export function assessToolRounds(messages) {
  const rounds = toolRoundsInTurn(messages);
  const seenInfo = new Set();
  const progressed = rounds.map((round) => {
    if (!round.results.length) return false;
    return round.results.some(result => resultMadeProgress(round, result, seenInfo));
  });
  let consecutiveStalled = 0;
  for (let i = progressed.length - 1; i >= 0; i -= 1) {
    if (progressed[i]) break;
    consecutiveStalled += 1;
  }
  const stalled = consecutiveStalled >= MAX_CONSECUTIVE_STALLED_ROUNDS;
  const capped = rounds.length >= MAX_TOOL_ROUNDS;
  let reason = null;
  if (stalled) reason = 'stalled';
  else if (capped) reason = 'cap';
  return {
    rounds: rounds.length,
    consecutiveStalled,
    stalled,
    capped,
    stop: stalled || capped,
    reason,
  };
}

/** What the model is told when the round budget stops the turn. */
export function toolRoundStopMessage(assessment) {
  if (assessment?.reason === 'stalled') {
    return `Stopped after ${MAX_CONSECUTIVE_STALLED_ROUNDS} rounds with no progress (each failed or repeated a read). `
      + 'Do not call tools; tell the user what completed and what is blocked.';
  }
  return `Tool-call limit (${MAX_TOOL_ROUNDS} rounds) reached for this turn: do not call tools; give the final answer now.`;
}

/** Result codes the model can fix itself by changing the call. */
const CORRECTABLE_ERRORS = new Set(['invalid_arguments', 'invalid_arguments_json']);

/**
 * The last edit in this turn that was rejected for its arguments, when no edit
 * has succeeded since. Reads (list_effects, get_*) do not count either way.
 * Returns { name, message } or null.
 */
export function unrecoveredArgumentError(messages) {
  let pending = null;
  for (const m of currentTurn(messages)) {
    if (m.role !== 'tool') continue;
    const name = toolNameForCall(messages, m.tool_call_id);
    if (!name || INFO_TOOLS.has(name)) continue;
    const result = parseToolResult(m.content);
    if (result?.ok === true) {
      pending = null;
    } else if (result && (CORRECTABLE_ERRORS.has(result.error) || CORRECTABLE_ERRORS.has(result.code))) {
      pending = { name, message: String(result.message || result.error || '').slice(0, 400) };
    }
  }
  return pending;
}

/** What the model is told before it may answer over an edit that never ran. */
export function argumentRetryMessage(failed) {
  return `Your ${failed.name} call was rejected for its arguments and no edit has succeeded since: ${failed.message} ` +
    'Nothing changed yet, so do not tell the user it is done. Call the tool again now with corrected arguments (the error and any list_effects result above name the valid ones). ' +
    'Only if no tool can do it, tell the user plainly that the edit did not run.';
}

/** Tool results with `ok: true` in the current user turn (edits the device applied). */
export function countOkToolResultsInTurn(messages) {
  return currentTurn(messages)
    .filter(m => m.role === 'tool' && parseToolResult(m.content)?.ok === true).length;
}

function toolsInTurnMatching(messages, predicate) {
  const turn = currentTurn(messages);
  const names = new Set();
  for (const m of turn) {
    if (m.role !== 'tool') continue;
    if (!predicate(parseToolResult(m.content))) continue;
    const name = toolNameForCall(messages, m.tool_call_id);
    if (name) names.add(name);
  }
  return [...names];
}

/** Tool names the user skipped in the current turn (from `skipped_by_user` results). */
export function skippedToolsInTurn(messages) {
  return toolsInTurnMatching(messages, isSkippedByUser);
}

/** Tool names the device reported as `unsupported_on_device` in the current turn. */
export function unsupportedToolsInTurn(messages) {
  return toolsInTurnMatching(messages, isUnsupportedOnDevice);
}

const TIMELINE_TOOL_NAME_SET = new Set(IOS_TIMELINE_TOOL_NAMES);

/**
 * Bounded per-turn agent telemetry for timeline work, derived from the tool
 * results already in the conversation (counts and codes only — never project
 * content, labels, or media). Folded into the chat interaction metadata.
 */
export function timelineTurnStats(messages) {
  const turn = currentTurn(messages);
  const stats = { timelineToolResults: 0, timelineOk: 0, timelineFailed: 0, revisionConflicts: 0, batchResults: 0 };
  for (const m of turn) {
    if (m.role !== 'tool') continue;
    const name = toolNameForCall(messages, m.tool_call_id);
    if (!name || (!TIMELINE_TOOL_NAME_SET.has(name) && name !== 'run_edit_plan')) continue;
    const result = parseToolResult(m.content);
    stats.timelineToolResults += 1;
    if (name === 'batch_timeline_edits' || name === 'run_edit_plan') stats.batchResults += 1;
    if (result?.ok === true) stats.timelineOk += 1;
    else {
      stats.timelineFailed += 1;
      if (result?.error === PROJECT_REVISION_CONFLICT) stats.revisionConflicts += 1;
    }
  }
  return stats;
}

/** Map model tool_calls to the client contract `{ id, name, arguments }` (arguments parsed). */
export function toClientToolCalls(toolCalls = []) {
  return toolCalls.map((call) => {
    const raw = call?.function?.arguments;
    let args = {};
    let argumentsError;
    if (raw && typeof raw === 'object') {
      args = raw;
    } else if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        args = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
      } catch {
        argumentsError = 'invalid_arguments_json';
      }
    }
    const out = { id: call.id, name: call?.function?.name, arguments: args };
    if (argumentsError) out.argumentsError = argumentsError;
    return out;
  });
}


const EDIT_INTENTS = [
  { id: 'trim', re: /\b(trim|keep only|cut (out|off)?|remove the first|take seconds|shorten)\b/i,
    tools: ['trim_video', 'trim_video_clip', 'remove_range', 'remove_silences', 'split_video_clip'] },
  { id: 'speed', re: /\b(\d+(\.\d+)?\s*[x×]\s*speed|speed (it )?up|slow (it )?down|half speed|faster|slower|\d+(\.\d+)?x)\b/i,
    tools: ['adjust_speed', 'set_clip_speed', 'speed'] },
  { id: 'saturation', re: /\b(saturation|saturat\w*|vivid|more colou?rful)\b/i,
    tools: ['adjust_saturation', 'apply_effect', 'apply_edits', 'color_adjust', 'run_filter_graph'] , effect: /saturation|color_controls|vivid/ },
  { id: 'bw', re: /\b(black and white|black & white|grayscale|greyscale|b&w)\b/i,
    tools: ['apply_color_filter', 'apply_effect', 'apply_edits', 'lut', 'adjust_saturation', 'color_adjust', 'run_filter_graph'] },
  { id: 'aspect', re: /\b(vertical|9\s*[:x]\s*16|square|1\s*[:x]\s*1|4\s*[:x]\s*5|portrait|aspect)\b/i,
    tools: ['resize_video', 'resize_video_preset', 'crop_video', 'apply_edits', 'run_filter_graph'] },
  { id: 'rotate', re: /\brotate\b/i, tools: ['rotate_video', 'apply_edits', 'apply_effect', 'run_filter_graph'] },
  { id: 'text', re: /\b(title|text|caption that says|overlay text)\b/i, tools: ['add_text', 'run_filter_graph'] },
  { id: 'mute', re: /\b(mute|muted|no audio|no sound)\b|\bsilence (the|it|that|this|them)\b|\bmake (it|the audio|the sound|that|this) silent\b/i,
    tools: ['adjust_audio_volume', 'volume', 'mute_audio_track', 'apply_effect', 'audio_effect', 'set_clip_original_audio', 'run_filter_graph'] },
  { id: 'volume', re: /\b(volume|louder|quieter|turn (it |the audio |the volume )?(up|down))\b/i,
    tools: ['adjust_audio_volume', 'volume', 'mute_audio_track', 'apply_effect', 'audio_effect', 'set_clip_original_audio', 'run_filter_graph'] },
  { id: 'captions', re: /\b(captions|subtitles)\b/i, tools: ['generate_captions', 'lyric_captions', 'style_captions'] },
  { id: 'blur', re: /\bblur\b/i, tools: ['blur_sharpen', 'run_ffmpeg', 'run_filter_graph', 'apply_effect'] },
  { id: 'vignette', re: /\bvignette\b/i, tools: ['vignette_grain', 'apply_effect', 'run_filter_graph'] },
];

function userText(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'user') {
      const c = messages[i].content;
      return typeof c === 'string' ? c : Array.isArray(c) ? c.map(p => p?.text || '').join(' ') : '';
    }
  }
  return '';
}

/** Successful edit calls in the current turn, with plan steps and apply_edits ops flattened. */
function successfulEdits(messages) {
  const out = [];
  const turn = currentTurn(messages);
  const results = new Map();
  for (const m of turn) if (m.role === 'tool') results.set(m.tool_call_id, parseToolResult(m.content));
  for (const m of turn) {
    if (m.role !== 'assistant' || !Array.isArray(m.tool_calls)) continue;
    for (const call of m.tool_calls) {
      const res = results.get(call.id);
      if (!res || res.ok !== true) continue;
      const name = call.function?.name;
      let args = {};
      try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = {}; }
      out.push({ name, args });
      if (name === 'run_edit_plan' && Array.isArray(args.steps)) {
        for (const s of args.steps) out.push({ name: s?.tool, args: s?.arguments || {} });
      }
      if ((name === 'apply_edits' || args.edits) && Array.isArray(args.edits)) {
        for (const e of args.edits) out.push({ name: e?.op, args: e || {} });
      }
    }
  }
  return out;
}

const UNDO_FAILED_NOTE =
  'Undo did not run, so nothing was changed. Do not call undo_last_edit again in this turn. ' +
  'Do not clear effects, restore colour, apply a filter, or rebuild the earlier version with other tools. ' +
  'Tell the user to tap the Undo button in the editor, mention undo, and say nothing was changed.';

const UNDO_REQUEST_RE = /\bundo\b|\brevert (?:that|this|it|the last (?:edit|change)|the (?:edit|change))\b|\btake (?:that|it) back\b/i;
const UNDO_KEEP_TOOLS = new Set([
  ...INFO_TOOLS,
  'undo_last_edit',
  'list_effects',
  'analyze_media',
  'search_media',
  'search_capabilities',
]);

function effectName(args) {
  return String(args?.effect || '').toLowerCase();
}

function numericVolume(args) {
  const raw = args?.params?.volume ?? args?.volume ?? args?.level ?? args?.value ?? args?.gain;
  if (raw == null || raw === '') return null;
  if (typeof raw === 'string') {
    const pct = raw.trim().match(/^(\d+(?:\.\d+)?)\s*%$/);
    if (pct) return Number(pct[1]) / 100;
  }
  const n = Number(raw);
  return Number.isFinite(n) ? n : null;
}

/** Filter text of a raw ffmpeg/filter-graph call, for coverage checks. */
function graphText(call) {
  const args = call.args || {};
  const parts = [args.video_filters, args.audio_filters, args.filter, args.command, args.graph]
    .filter(part => typeof part === 'string');
  return parts.length ? parts.join(' ') : JSON.stringify(args || {});
}

function callCoversSaturation(call) {
  if (call.name === 'adjust_saturation') return true;
  if (call.name === 'apply_effect') {
    const effect = effectName(call.args);
    if (effect === 'saturation') return true;
    if (effect === 'color_controls' && call.args?.params?.saturation != null && Number(call.args.params.saturation) !== 1) return true;
    return false;
  }
  if (call.name === 'color_adjust') {
    const adjusts = Array.isArray(call.args?.adjust) ? call.args.adjust.map(String) : [];
    if (adjusts.some(item => /saturation|vibrance|vivid/.test(item))) return true;
    return typeof call.args?.values?.saturation === 'number';
  }
  // A raw filter-graph/ffmpeg call covers saturation only when its filters
  // actually touch saturation (#238): previously ANY such call counted as
  // covering saturation AND mute AND volume regardless of its arguments.
  if (call.name === 'run_filter_graph' || call.name === 'run_ffmpeg') {
    return /saturation|vibrance|colorbalance|hue\s*=|eq\s*=[^,]*saturation/.test(graphText(call));
  }
  return false;
}

function callCoversMute(call) {
  if (call.name === 'mute_audio_track') return call.args?.muted !== false;
  if (call.name === 'audio_effect') {
    return String(call.args?.effect || '') === 'mute' || numericVolume(call.args) === 0;
  }
  if (call.name === 'apply_effect') {
    const effect = effectName(call.args);
    if (effect === 'mute') return true;
    return effect === 'volume' && numericVolume(call.args) === 0;
  }
  if (call.name === 'set_clip_original_audio') {
    return call.args?.enabled === false || numericVolume(call.args) === 0;
  }
  if (call.name === 'adjust_audio_volume' || call.name === 'volume') {
    return numericVolume(call.args) === 0;
  }
  if (call.name === 'run_filter_graph' || call.name === 'run_ffmpeg') {
    const text = graphText(call);
    if (/anull|mute/.test(text)) return true;
    const volumeMatch = /volume\s*=\s*([0-9]*\.?[0-9]+)/.exec(text);
    return volumeMatch ? Number(volumeMatch[1]) === 0 : false;
  }
  return false;
}

function callCoversVolume(call) {
  if (['adjust_audio_volume', 'volume', 'mute_audio_track', 'audio_effect', 'set_clip_original_audio'].includes(call.name)) {
    return true;
  }
  if (call.name === 'apply_effect') {
    const effect = effectName(call.args);
    return effect === 'volume' || effect === 'mute';
  }
  if (call.name === 'run_filter_graph' || call.name === 'run_ffmpeg') {
    return /volume\s*=|loudnorm|dynaudnorm/.test(graphText(call));
  }
  return false;
}

function callCoversIntent(call, intent) {
  if (!call?.name) return false;
  if (intent.id === 'saturation') return callCoversSaturation(call);
  if (intent.id === 'mute') return callCoversMute(call);
  if (intent.id === 'volume') return callCoversVolume(call);
  if (call.name === 'apply_edits') return false;
  return intent.tools.includes(call.name);
}

/**
 * Compound request completion check. When the user's message asks for three or
 * more distinct edits and the model gives a final answer, return the requested
 * edits that no successful tool call covers. Conservative: only fires for 3+
 * detected edits, so single and two-part requests are never re-prompted.
 * apply_effect covers saturation, mute, or volume only when the effect matches that edit.
 * Mute/silence requests need volume 0; louder/quieter/volume requests accept any volume change.
 */
export function missingCompoundEdits(messages) {
  const text = userText(messages);
  if (!text) return [];
  const asked = EDIT_INTENTS.filter(intent => intent.re.test(text));
  if (asked.length < 3) return [];
  const done = successfulEdits(messages);
  return asked.filter(intent => !done.some(call => callCoversIntent(call, intent))).map(intent => intent.id);
}

export function completionCheckMessage(missing) {
  return 'Before you answer: this request asks for several edits, and these parts have no successful tool call in this turn: ' +
    missing.join(', ') + '. Do the missing edits now with the right tools. ' +
    'If speed already ran, mute ranges such as "the last 3 seconds" use the current duration after that speed change. ' +
    'If a part cannot be done, tell the user plainly which part did not happen instead of saying it is done.';
}

export function undoRequested(messages) {
  return UNDO_REQUEST_RE.test(userText(messages));
}

export function undoSucceededInTurn(messages) {
  return successfulEdits(messages).some(call => call.name === 'undo_last_edit');
}

export function undoFailedInTurn(messages) {
  const turn = currentTurn(messages);
  const results = new Map();
  for (const m of turn) if (m.role === 'tool') results.set(m.tool_call_id, parseToolResult(m.content));
  for (const m of turn) {
    for (const call of m.tool_calls || []) {
      if (call.function?.name !== 'undo_last_edit') continue;
      const res = results.get(call.id);
      if (res && res.ok !== true) return true;
    }
  }
  return false;
}

/**
 * Mutating calls that would fake an undo. Only after undo_last_edit was tried
 * and failed, or when that tool is not offered. Forward edits that come before
 * an undo in the same request are left alone.
 */
export function undoRebuildCalls(messages, calls, { undoOffered = true } = {}) {
  if (!undoRequested(messages) || undoSucceededInTurn(messages)) return [];
  if (!undoFailedInTurn(messages) && undoOffered) return [];
  return (calls || []).filter(call => {
    const name = call.function?.name ?? call.name;
    return Boolean(name) && !UNDO_KEEP_TOOLS.has(name);
  });
}

export function undoRecoveryMessage(messages, { undoOffered = true } = {}) {
  if (undoFailedInTurn(messages) || !undoOffered) {
    return 'The user asked to undo. undo_last_edit did not succeed, so nothing was changed. ' +
      'Do not clear effects, restore colour, or rebuild the earlier version with other tools. ' +
      'Tell the user to tap the Undo button in the editor, mention undo, and say nothing was changed.';
  }
  return 'The user asked to undo. Call undo_last_edit now. ' +
    'Do not clear effects, restore colour, or rebuild the earlier version with other tools. ' +
    'If undo_last_edit cannot run, tell the user to tap the Undo button in the editor, mention undo, and say nothing was changed.';
}

export function undoReplyNeedsRecovery(messages, reply) {
  if (!undoRequested(messages) || undoSucceededInTurn(messages)) return false;
  return !/\bundo\b/i.test(String(reply || ''));
}

function canonicalArgs(raw) {
  try {
    const parsed = typeof raw === 'string' ? JSON.parse(raw || '{}') : (raw || {});
    return stableStringify(parsed);
  } catch {
    return String(raw);
  }
}

/**
 * Calls in `calls` ({ name, arguments }) that repeat, unchanged, a call that already
 * failed in this turn. Retrying the identical call cannot succeed.
 */
export function repeatedFailedCalls(messages, calls) {
  const failed = new Map();
  const succeeded = new Map();
  const turn = currentTurn(messages);
  const results = new Map();
  for (const m of turn) if (m.role === 'tool') results.set(m.tool_call_id, parseToolResult(m.content));
  for (const m of turn) {
    for (const call of m.tool_calls || []) {
      const res = results.get(call.id);
      if (!res) continue;
      const key = call.function?.name + ' ' + canonicalArgs(call.function?.arguments);
      if (res.ok === false || /^failed\b/i.test(String(res.message || ''))) {
        failed.set(key, String(res.message || res.error || ''));
      } else if (call.function?.name === 'run_ffmpeg' && res.ok === true) {
        // Repeating an identical run_ffmpeg that already succeeded applies the same
        // filter again (a vignette stacks and gets darker), so treat it as a repeat.
        succeeded.set(key, 'it already ran and succeeded');
      }
    }
  }
  return (calls || [])
    .map(call => ({ name: call.function?.name ?? call.name, key: (call.function?.name ?? call.name) + ' ' + canonicalArgs(call.function?.arguments ?? call.arguments) }))
    .filter(c => failed.has(c.key) || succeeded.has(c.key))
    .map(c => ({ name: c.name, message: (failed.get(c.key) || succeeded.get(c.key)).slice(0, 300), alreadyDone: !failed.has(c.key) }));
}

export function repeatedCallMessage(repeated) {
  const first = repeated[0];
  if (first.alreadyDone) {
    return `You just sent ${first.name} with exactly the same command that already ran successfully in this turn. It was not run again, because repeating it would apply the same filter twice. Check the earlier result: if it succeeded, tell the user what was done.`;
  }
  return `You just sent ${first.name} with exactly the same arguments that already failed in this turn: ${first.message} ` +
    'Sending it again will fail the same way, so it was not run. Change the arguments as the error says, use a different tool, or tell the user plainly which edit did not happen.';
}

/**
 * A reply that says the edit cannot be done / no tool exists for it. Only the
 * tool-availability and can't-do stems: an honest "that part failed because X"
 * does not match, and the caller additionally requires a detected edit intent
 * whose covering tool IS offered and uncovered before acting on a match.
 */
const CAPABILITY_REFUSAL_RE = /\b(?:don'?t|do not) have (?:a |any |the )?tools?\b|\bno tools? (?:available|exists|for)\b|\bthere(?:'s| is) no tool\b|\b(?:can'?t|cannot|unable to) (?:apply|make|do|edit|change|add|remove|set)\b|\bnot (?:possible|supported) to (?:apply|make|edit|change)\b/i;

const WHOLE_PROJECT_RE = /\bwhole project\b|\bentire project\b|\ball (?:the )?clips\b|\bevery clip\b|\bwhole video\b|\bentire video\b/i;

/**
 * False-refusal recovery. The model answered a single-purpose edit request by
 * claiming it has no tool for it, while a tool that covers the detected intent
 * is in the offered set and no successful call covers the intent this turn.
 * Returns [{ id, tools }] for each such intent (tools = the offered covering
 * tool names), or [] when the refusal is not provably false: no refusal stem,
 * no detected intent, no covering tool offered (the refusal may be true), or
 * the intent already has a successful call.
 */
export function refusedEditIntents(messages, reply, offeredToolNames) {
  const text = userText(messages);
  if (!text || !reply || !CAPABILITY_REFUSAL_RE.test(String(reply))) return [];
  const offered = new Set(offeredToolNames || []);
  if (!offered.size) return [];
  const done = successfulEdits(messages);
  return EDIT_INTENTS
    .filter(intent => intent.re.test(text)
      && intent.tools.some(name => offered.has(name))
      && !done.some(call => callCoversIntent(call, intent)))
    .map(intent => ({ id: intent.id, tools: intent.tools.filter(name => offered.has(name)) }));
}

export function refusedEditMessage(refused, messages) {
  const names = [...new Set(refused.flatMap(entry => entry.tools))].slice(0, 4);
  const parts = [
    `You told the user this edit cannot be done, but that is not true in this conversation: ${names.join(', ')} can do it and ${names.length === 1 ? 'it is' : 'they are'} in your tool list. ` +
    'Do the edit now with the right tool instead of refusing it.',
  ];
  if (WHOLE_PROJECT_RE.test(userText(messages)) && names.includes('apply_effect')) {
    parts.push('The request names the whole project: call apply_effect with target { "project": true } — that applies the edit to every clip in the project.');
  }
  parts.push('Only decline again if the tool call itself fails, and then name the actual error it returned.');
  return parts.join(' ');
}

/**
 * A reply claiming film grain / noise was removed. Mirrors the dishonest-success
 * class: the claim is only legitimate when a denoise actually ran this turn.
 */
const GRAIN_REMOVAL_CLAIM_RE = /\b(?:removed|took|stripped|cleared|eliminated)\b[\s\S]{0,60}?\b(?:grain|noise)\b|\btook\b[\s\S]{0,40}?\boff\b[\s\S]{0,40}?\bgrain\b|\b(?:grain|noise) (?:has been |is |was )?(?:removed|gone|eliminated|stripped|cleared)\b|\bgrain[- ]free\b|\bno more (?:grain|noise)\b|\bdenoised\b/i;

const DENOISE_FILTER_RE = /nlmeans|hqdn3d|removegrain|atadenoise|bm3d|dctdnoiz|owdenoise|vaguedenoiser|afftdn|denoise/i;

/** True when a successful call this turn really denoised (not just changed a look). */
function callDenoises(call) {
  if (call.name === 'blur_sharpen') return String(call.args?.mode || '') === 'denoise';
  if (call.name === 'run_ffmpeg' || call.name === 'run_filter_graph') return DENOISE_FILTER_RE.test(graphText(call));
  return false;
}

/**
 * False grain-removal claim: the reply says the grain/noise was removed, but no
 * successful call in this turn denoised anything. Changing a colour filter (the
 * run-72 failure: apply color_filter "warm", claim the grain is gone) does not
 * count — a color_filter preset is one baked look with no separable grain.
 */
export function grainClaimNeedsRecovery(messages, reply) {
  if (!reply || !GRAIN_REMOVAL_CLAIM_RE.test(String(reply))) return false;
  return !successfulEdits(messages).some(callDenoises);
}

export function grainClaimRecoveryMessage() {
  return 'Stop: your reply says the grain was removed, but no tool result in this turn removed any grain — no denoise ran, and changing a colour filter does not remove grain. ' +
    'A color_filter preset such as vintage is one baked look (a colour-curves preset) with no separate grain component a tool can strip, and the effect index has no grain-removal effect. ' +
    'Correct your answer now: either run an actual denoise and report only what its result shows (if it fails or does not finish, say so), ' +
    'or tell the user plainly that the grain cannot be taken off on its own while keeping the current look, and offer the real alternatives (keep the look, or choose a different look). ' +
    'Do not describe a filter change as grain removal.';
}
