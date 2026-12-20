// Video, photo and audio editing tool functions.
// In "client" engine mode FFmpeg runs in the browser (ffmpeg.wasm, src/wasm/ffmpegEngine.js) and
// the media is not uploaded; a step the browser cannot do may run on the server, but only after
// the user agrees to the upload. In "server" engine mode every edit goes to the server API.

import { runEditPlan } from './editPlan.js';
import { captionSourceFor, videoHasBurnedCaptions } from './captionLineage.js';
import { setTrack, getTrack, updateTrackStyle, trackToSrt } from './captionTrack.js';
import { resolveTitleArgs } from './titleOverlay.js';
import { srtHasSpeech, NO_SPEECH_CLIP_MESSAGE, wavPeakAmplitude } from './server/captionHelpers.js';
import { runLyricCaptionsWeb, describeSong, friendlyLyricCaptionsError } from './lyricCaptionsClient.js';
import {
  streamingAvailable, runStreamingCaptions, friendlyStreamingError,
  CONTINUE_COPY, STREAMING_MESSAGES, StreamingCaptionsError,
} from './streamingCaptions.js';
import { createClientLog } from './clientLog.js';
import { keepAwake } from './wakeLock.js';
import { buildAss, LYRIC_FONT, resolveCaptionStyle, resolveCaptionStylePatch } from './lyricShared.js';
import { abortableFetch as fetch, getFetchAbortSignal } from './abortableFetch.js';
import { readProgressStream } from './progressStream.js';
import * as engine from './wasm/ffmpegEngine.js';
import { SUPPORTED_VIDEO_CODECS, SUPPORTED_AUDIO_BITRATES, PHOTO_OUTPUT_FORMATS } from './wasm/ops/process.js';
import { parseTimeToSeconds } from './wasm/ops/trim.js';
import { CLI_MIME_TYPES } from './wasm/ops/multi.js';
import { requestUploadConsent, UploadDeclinedError, getCloudCaptions } from './engineMode.js';
import { createMediaAnalysisExecutor, formatAnalyzeSummary, formatSearchResults, fingerprintBytes } from './mediaAnalysisClient.js';
import { criticForCommit, dryRunDirectorEdit } from './directorModeClient.js';
import {
  createEditBranchesClient,
  formatBranchDiff,
  formatBranchList,
  noteEditPlanApplied,
} from './editBranchesClient.js';
import { compileTranscriptEditPlan, formatTranscriptEditResult } from './server/transcriptEdit.js';
import { dedupeSrtCues, translatedTrackWithoutDuplicates, parseSrtCues } from './server/captionHelpers.js';
import { listEffects, resolveApplyEffect, resolveClearEffect } from './effects/effectModel.js';
import { resolveTargetColor, regionsToPixels, refineInkColor } from './textRecolor.js';
import { aliasCropArgs } from './wasm/ops/process.js';
import {
  parseSilenceDetectLog,
  silenceDetectFilter,
  silenceCutOptions,
  silenceRangesToKeepRanges,
  keepRangesAreWholeClip,
  SILENCE_DEFAULTS,
} from './server/silenceCut.js';
import {
  parseBlackDetectLog,
  resolveRemoveRangeTimes,
  REMOVE_RANGE_BLACK_DETECT_FILTER,
} from './removeRange.js';
import { STABILIZE_VIDEO_TOOL_NAME, REMOVE_SILENCES_TOOL_NAME } from './server/iosHeavyEdits.js';

// Aspect ratio presets for social media platforms
const ASPECT_RATIO_PRESETS = {
  '9:16': { width: 1080, height: 1920, description: 'Instagram Reels & Stories, TikTok, Shorts' },
  '4:5': { width: 1080, height: 1350, description: 'Instagram feed posts (portrait)' },
  '16:9': { width: 1920, height: 1080, description: 'YT thumbnails & Cinematic widescreen' },
  '1:1': { width: 1080, height: 1080, description: 'X feed posts & Profile pics' },
  '2:3': { width: 1080, height: 1620, description: 'Posters, Pinterest & Tall Portraits' },
  '3:2': { width: 1620, height: 1080, description: 'Classic photography, Landscape' }
};

// Supported conversion formats (kept in sync with tools.js enums and server.js)
const SUPPORTED_VIDEO_FORMATS = ['mp4', 'webm', 'mov', 'avi', 'mkv', 'flv', 'ogv'];
const SUPPORTED_AUDIO_FORMATS = ['mp3', 'wav', 'aac', 'ogg', 'flac', 'm4a', 'wma'];
const SUPPORTED_EXTRACT_FORMATS = ['mp3', 'wav', 'aac', 'ogg', 'flac', 'm4a'];

const VIDEO_MIME_TYPES = {
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime',
  avi: 'video/x-msvideo', mkv: 'video/x-matroska', flv: 'video/x-flv', ogv: 'video/ogg'
};
const AUDIO_MIME_TYPES = {
  mp3: 'audio/mpeg', wav: 'audio/wav', aac: 'audio/aac',
  ogg: 'audio/ogg', flac: 'audio/flac', m4a: 'audio/mp4', wma: 'audio/x-ms-wma'
};

let sampleModeEnabled = false;
let sampleModeAccessToken = null;
let currentFileMimeType = 'video/mp4';

export function setSampleModeEnabled(enabled) {
  sampleModeEnabled = Boolean(enabled);
}

export function setSampleModeAccessToken(token) {
  sampleModeAccessToken = typeof token === 'string' && token ? token : null;
}

export function setCurrentFileMimeType(mimeType) {
  currentFileMimeType = (typeof mimeType === 'string' && mimeType) ? mimeType : 'video/mp4';
}

export function getCurrentFileMimeType() {
  return currentFileMimeType;
}

function normalizeAudioFileInput(audioFile) {
  if (typeof audioFile === 'string') {
    const trimmed = audioFile.trim();
    if (!trimmed) {
      throw new Error('audioFile cannot be empty');
    }
    return trimmed;
  }

  if (audioFile instanceof Uint8Array) {
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < audioFile.length; i += chunkSize) {
      binary += String.fromCharCode(...audioFile.subarray(i, i + chunkSize));
    }
    return `data:audio/mpeg;base64,${btoa(binary)}`;
  }

  if (audioFile instanceof ArrayBuffer) {
    return normalizeAudioFileInput(new Uint8Array(audioFile));
  }

  throw new Error('audioFile must be a base64 string, Uint8Array, or ArrayBuffer');
}

// Collect all chunks from a ReadableStreamDefaultReader into a single Uint8Array
async function collectStreamChunks(reader) {
  const chunks = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    totalBytes += value.length;
  }
  if (totalBytes === 0) {
    throw new Error('Server returned an empty media file');
  }
  const result = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    result.set(chunk, offset);
    offset += chunk.length;
  }
  return result;
}

// Helper function to call server API using streaming:
// video data is sent as the raw request body; operation, args, and file type go in headers.
// Response is streamed via ReadableStream and accumulated into a Uint8Array.
async function processVideoOnServer(operation, args, videoFileData) {
  const fileMimeType = currentFileMimeType || 'video/mp4';

  const response = await fetch('/api/process-video', {
    method: 'POST',
    headers: {
      'Content-Type': fileMimeType,
      'x-operation': operation,
      'x-args': JSON.stringify(args),
      ...(sampleModeEnabled && sampleModeAccessToken ? { 'sample-access-token': sampleModeAccessToken } : {})
    },
    body: videoFileData
  });

  if (!response.ok) {
    const errorData = await response.json();
    throw new Error(errorData.error || 'Server processing failed');
  }

  lastResultContentType = response.headers?.get?.('content-type') || null;
  return collectStreamChunks(response.body.getReader());
}

// ─── Where the last tool ran ─────────────────────────────────────────────────
// The chat loop reports this to the model with each tool result.

let lastExecution = { executedOn: null, errorCode: null };

/** Reset before a tool call; read after it: { executedOn: 'browser'|'server'|null, errorCode }. */
export function resetLastExecution() {
  lastExecution = { executedOn: null, errorCode: null };
}

export function getLastExecution() {
  return lastExecution;
}

let toolStatusListener = null;
/** `listener({ text, progress? })` gets progress of slow steps inside a tool (model download…). */
export function setToolStatusListener(listener) {
  toolStatusListener = typeof listener === 'function' ? listener : null;
}
const toolStatus = (text, progress, hint) => toolStatusListener?.({ text, ...(Number.isFinite(progress) ? { progress } : {}), ...(hint ? { hint } : {}) });
// A named stage of a long tool run; the chat shows it with the elapsed seconds.
const toolStage = (text) => toolStatusListener?.({ text, stage: true });

export const sampleAuthHeaders = () => (sampleModeEnabled && sampleModeAccessToken ? { 'sample-access-token': sampleModeAccessToken } : {});

// Failures that mean "this browser cannot do it", as opposed to a bad request or a bad file.
const CAN_FALL_BACK = new Set(['unsupported_in_browser', 'wasm_load_failed', 'wasm_timeout']);

/**
 * Run `inBrowser`; if the browser cannot do the step, ask before running `onServer` (which
 * uploads `uploads`: "video", "photo" or "audio"). Declining throws UploadDeclinedError.
 */
async function browserFirst(tool, inBrowser, onServer, uploads = 'video') {
  try {
    const result = await inBrowser();
    lastExecution.executedOn = 'browser';
    return result;
  } catch (error) {
    lastExecution.errorCode = error?.code || null;
    if (!CAN_FALL_BACK.has(error?.code) || !onServer) throw error;
    if (!(await requestUploadConsent({ tool, reason: error.message, uploads }))) {
      lastExecution.errorCode = 'skipped_by_user';
      throw new UploadDeclinedError(tool);
    }
    const result = await onServer();
    lastExecution = { executedOn: 'server', errorCode: null };
    return result;
  }
}

// One single-input edit: in the browser, falling back to the server (with consent) if the browser cannot do it.
async function processMedia(operation, args, videoFileData) {
  const isPhoto = (currentFileMimeType || '').startsWith('image/');
  return browserFirst(operation, async () => {
    const { data, contentType } = await engine.processMedia(operation, args, videoFileData, currentFileMimeType);
    lastResultContentType = contentType;
    return data;
  }, () => processVideoOnServer(operation, args, videoFileData), isPhoto ? 'photo' : 'video');
}

// ─── Result verification ─────────────────────────────────────────────────────
// An edit that changes duration must be checked against the duration it was
// supposed to produce before it is reported as a success: a join that
// silently dropped a segment once came back "Joined" at half the expected
// length, and the chat repeated the claim. The probe is the same one the
// engine already runs for the chat loop's media summary. When either side
// cannot be measured the check is skipped (null) — verification must never
// block an edit it cannot measure — but a measured gross mismatch is a
// failure result, not a success the model can parrot.

/** The duration of in-memory media in seconds, or null when it cannot be probed. */
export async function probeDurationSeconds(bytes, mimeType) {
  try {
    const { duration } = engine.summarizeProbe(await engine.probeMedia(bytes, mimeType));
    return Number.isFinite(duration) && duration > 0 ? duration : null;
  } catch {
    return null;
  }
}

async function probeFrameSize(bytes, mimeType) {
  try {
    const { width, height } = engine.summarizeProbe(await engine.probeMedia(bytes, mimeType));
    return width && height ? { width, height } : null;
  } catch {
    return null;
  }
}

// Effect ledger for the web editor: apply_effect bakes onto a remembered base
// so clear_effect can drop one effect and re-render the rest (Dec 12 bugs 2.4 / 2.6).
let effectLedger = { base: null, rendered: null, stack: [] };

export function resetEffectLedgerForTests() {
  effectLedger = { base: null, rendered: null, stack: [] };
}

// Title ledger: add_text bakes onto a remembered pre-title base so a later
// resize / move / reword / replace re-renders that title instead of stacking
// a second overlay on the already-titled clip. Keyed per clip by the
// rendered bytes object (#240): a single global entry meant titling a
// second clip silently forgot the first clip's pre-title base, so going
// back and rewording the first title stacked a second overlay.
let titleLedger = new Map();
const TITLE_LEDGER_MAX = 4;

export function resetTitleLedgerForTests() {
  titleLedger = new Map();
}

function titleBaseFor(bytes) {
  const entry = titleLedger.get(bytes);
  return entry?.base || bytes;
}

function titlePreviousFor(bytes) {
  return titleLedger.get(bytes)?.args || null;
}

function ledgerBaseFor(bytes) {
  if (effectLedger.rendered && bytes === effectLedger.rendered && effectLedger.base) return effectLedger.base;
  return bytes;
}

function ledgerStackFor(bytes) {
  if (effectLedger.rendered && bytes === effectLedger.rendered) return effectLedger.stack.slice();
  return [];
}

async function renderEffectStack(base, stack) {
  let current = base;
  for (const entry of stack) {
    current = await processMedia(entry.operation, entry.args, current);
  }
  return current;
}

function rangesOverlap(a, b) {
  if (!a || !b) return false;
  return a.start < b.end && b.start < a.end;
}

/**
 * Compare a measured duration with the expected one.
 * @returns {null | {actual: number, expected: number, tolerance: number}} null when they
 * agree within tolerance (or either side is unmeasured), else the mismatch.
 */
export function durationMismatch(actual, expected, { floor = 1, ratio = 0.06 } = {}) {
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return null;
  const tolerance = Math.max(floor, expected * ratio);
  return Math.abs(actual - expected) <= tolerance ? null : { actual, expected, tolerance };
}

const round1 = (n) => Math.round(n * 10) / 10;

const AUDIO_EXT_BY_SUBTYPE = { mpeg: 'mp3', mp3: 'mp3', wav: 'wav', 'x-wav': 'wav', aac: 'aac', ogg: 'ogg', flac: 'flac', mp4: 'm4a', 'x-m4a': 'm4a', webm: 'webm' };

// The audio for add_audio_track as bytes: a data URL, bare base64, or binary.
function decodeAudioInput(audioFile) {
  if (audioFile instanceof ArrayBuffer) return { bytes: new Uint8Array(audioFile), extension: 'mp3' };
  if (audioFile instanceof Uint8Array) return { bytes: audioFile, extension: 'mp3' };
  if (typeof audioFile !== 'string' || !audioFile.trim()) throw new Error('audioFile must be a base64 string, Uint8Array, or ArrayBuffer');
  const match = /^data:audio\/([a-z0-9.+-]+)[^,]*;base64,(.*)$/is.exec(audioFile.trim());
  const base64 = (match ? match[2] : audioFile.trim()).replace(/\s+/g, '');
  let binary;
  try {
    binary = atob(base64);
  } catch {
    throw new Error('audioFile is not valid base64 audio');
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return { bytes, extension: AUDIO_EXT_BY_SUBTYPE[match?.[1]?.toLowerCase()] || 'mp3' };
}

const FFMPEG_CLI_MIME_TYPES = {
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', mkv: 'video/x-matroska', gif: 'image/gif',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', flac: 'audio/flac',
  jpg: 'image/jpeg', png: 'image/png'
};

const ffmpegCliAuthHeaders = () => (sampleModeEnabled && sampleModeAccessToken ? { 'sample-access-token': sampleModeAccessToken } : {});

// Uploads the current media to POST /api/ffmpeg-cli/run and shows the result. Throws on failure,
// with the FFmpeg stderr tail on error.stderr.
async function runFfmpegOnServer(params, videoFileData, setVideoFileData, addMessage, authHeaders, signal) {
  const formData = new FormData();
  formData.append('video', new Blob([videoFileData], { type: currentFileMimeType || 'video/mp4' }), 'input');
  formData.append('args', JSON.stringify(params));
  const response = await fetch('/api/ffmpeg-cli/run', { method: 'POST', headers: authHeaders, body: formData, ...(signal ? { signal } : {}) });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const detail = body.errors?.length ? `${body.errors.join('; ')}${body.suggestions && Object.keys(body.suggestions).length ? ` Suggestions: ${JSON.stringify(body.suggestions)}` : ''}` : (body.error || 'FFmpeg CLI failed');
    throw Object.assign(new Error(detail), { stderr: body.stderr || '' });
  }
  const format = response.headers.get('X-Output-Format') || 'mp4';
  const command = decodeURIComponent(response.headers.get('X-FFmpeg-Command') || '');
  const explanation = decodeURIComponent(response.headers.get('X-FFmpeg-Explanation') || '');
  const data = new Uint8Array(await response.arrayBuffer());
  const mimeType = FFMPEG_CLI_MIME_TYPES[format] || 'application/octet-stream';
  if (mimeType.startsWith('video/') && format !== 'gif') setVideoFileData(data);
  addMessage({ text: `Processed with FFmpeg: ${explanation}`, videoUrl: URL.createObjectURL(new Blob([data], { type: mimeType })), mimeType });
  return `FFmpeg command ran successfully (${command}). ${explanation}`;
}

// Fetches a YouTube link's audio (AAC/m4a) from POST /api/youtube-audio/fetch: the server runs
// yt-dlp, the browser only ever receives audio bytes. Resolves to { bytes, duration, title,
// videoId }; failures throw with the server's stable code on error.code (see
// docs/api/YOUTUBE_SOUNDTRACK.md).
async function fetchYouTubeAudio(url) {
  const response = await fetch('/api/youtube-audio/fetch', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...ffmpegCliAuthHeaders() },
    body: JSON.stringify({ url })
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const error = new Error(body.error || 'YouTube audio fetch failed');
    error.code = body.code || null;
    throw error;
  }
  const header = (name) => response.headers?.get?.(name) || '';
  let title = '';
  try { title = decodeURIComponent(header('X-Audio-Title')); } catch { title = header('X-Audio-Title'); }
  return {
    bytes: new Uint8Array(await response.arrayBuffer()),
    duration: Number(header('X-Audio-Duration')) || 0,
    title,
    videoId: header('X-Video-Id')
  };
}

// Generated soundtrack (add_soundtrack): POST /api/soundtrack/generate runs GBK and returns a WAV.
// Asks for SSE progress (stage + heartbeat events); an older server answers with the raw WAV.
async function fetchGeneratedSoundtrack(args) {
  const response = await fetch('/api/soundtrack/generate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream, audio/wav', ...ffmpegCliAuthHeaders() },
    body: JSON.stringify(args)
  });
  if (!response.ok) {
    const body = await response.json().catch(() => ({}));
    const error = new Error(body.error || 'Soundtrack generation failed');
    error.code = body.code || null;
    throw error;
  }
  if (!/text\/event-stream/.test(response.headers.get('content-type') || '')) return new Uint8Array(await response.arrayBuffer());
  const result = await readProgressStream(response, (e) => { if (e.type === 'progress' && e.label) toolStage(e.label); });
  return Uint8Array.from(atob(result.audioBase64 || ''), c => c.charCodeAt(0));
}

export const MAX_CLI_STRING_ATTEMPTS = 3;

/**
 * No tool matched the request: ask inference for the FFmpeg CLI string and run it, sending each
 * failure (validation error or FFmpeg stderr) back for a corrected command. Returns null when
 * inference says the message is not an edit FFmpeg can do, otherwise the result string.
 */
export async function ffmpegCliStringFallback(request, videoFileData, setVideoFileData, addMessage, { signal, onRun } = {}) {
  const authHeaders = ffmpegCliAuthHeaders();
  const attempts = [];
  for (let i = 0; i < MAX_CLI_STRING_ATTEMPTS; i++) {
    const response = await fetch('/api/ffmpeg-cli', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...authHeaders },
      body: JSON.stringify({ action: 'command', request, attempts }),
      ...(signal ? { signal } : {})
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || 'FFmpeg CLI request failed');
    if (!body.command) return attempts.length ? `Failed to run FFmpeg: ${attempts.at(-1).error}` : null;
    onRun?.();
    try {
      return await runFfmpegOnServer({ command: body.command }, videoFileData, setVideoFileData, addMessage, authHeaders, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      attempts.push({ command: body.command, error: [error.message, error.stderr].filter(Boolean).join('\n') });
    }
  }
  return `Failed to run FFmpeg: ${attempts.at(-1).error}`;
}

// Content-Type of the most recent /api/process-video result (image/* for photos).
let lastResultContentType = null;

// Shared runner for frame-only edits that work on both videos and photos.
async function runVisualEdit(operation, args, videoFileData, setVideoFileData, addMessage, label) {
  try {
    const data = await processMedia(operation, args || {}, videoFileData);
    setVideoFileData(data);
    const resultType = (lastResultContentType || 'video/mp4').split(';')[0].trim();
    const isPhoto = resultType.startsWith('image/');
    const url = URL.createObjectURL(new Blob([data], { type: resultType }));
    addMessage({ text: `Processed ${isPhoto ? 'photo' : 'video'} (${label}):`, videoUrl: url, mimeType: resultType });
    return `${label.charAt(0).toUpperCase()}${label.slice(1)} applied successfully.`;
  } catch (error) {
    addMessage({ text: `Error applying ${label}: ` + error.message });
    return `Failed to apply ${label}: ` + error.message;
  }
}

/**
 * Locate the text baked into the open photo: POST its bytes to the server's
 * vision lookup (POST /api/v2/text-regions). Returns the sanitised relative
 * regions; an empty array means the photo has no detectable text.
 */
async function detectTextRegionsInPhoto(bytes, mimeType) {
  const response = await fetch('/api/v2/text-regions', {
    method: 'POST',
    headers: { 'Content-Type': mimeType, ...sampleAuthHeaders() },
    body: bytes,
  });
  let payload = null;
  try { payload = await response.json(); } catch { /* handled below */ }
  if (!response.ok || !payload?.ok) {
    const error = new Error(payload?.error || `Text detection failed (${response.status})`);
    error.code = payload?.code || 'text_detection_failed';
    throw error;
  }
  return Array.isArray(payload.regions) ? payload.regions : [];
}

/** Packed RGB pixels of a photo, decoded with the browser's own image decoder. */
async function photoPixels(bytes, mimeType) {
  const bitmap = await createImageBitmap(new Blob([bytes], { type: mimeType }));
  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  ctx.drawImage(bitmap, 0, 0);
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const rgb = new Uint8Array(canvas.width * canvas.height * 3);
  for (let p = 0, q = 0; p < data.length; p += 4, q += 3) {
    rgb[q] = data[p];
    rgb[q + 1] = data[p + 1];
    rgb[q + 2] = data[p + 2];
  }
  return { rgb, width: canvas.width, height: canvas.height };
}

// Filter and encoder names of the browser FFmpeg build, used to reject a bad run_ffmpeg command
// before it starts. Without the catalog the command still runs; FFmpeg then reports the error.
let catalogPromise = null;
function loadCapabilityCatalog() {
  if (!catalogPromise) {
    catalogPromise = fetch('/api/v2/capabilities')
      .then(response => (response.ok ? response.json() : null))
      .then(catalog => (catalog ? { filters: (catalog.filters || []).map(f => f.name), encoders: (catalog.encoders || []).map(e => e.name) } : null))
      .catch(() => null);
  }
  return catalogPromise;
}

// ffprobe metadata as the text shown in the chat (and returned to the model).
function describeMediaInfo(metadata, sizeBytes) {
  const videoInfo = metadata.format || {};
  const videoStream = metadata.streams?.find(s => s.codec_type === 'video') || {};
  const size = Number(videoInfo.size) || sizeBytes;
  return `Video Information:
- Duration: ${videoInfo.duration ? Math.round(videoInfo.duration) + 's' : 'Unknown'}
- Size: ${size ? (size / 1024 / 1024).toFixed(2) + ' MB' : 'Unknown'}
- Resolution: ${videoStream.width || '?'} x ${videoStream.height || '?'}
- Codec: ${videoStream.codec_name || 'Unknown'}
- Frame Rate: ${videoStream.r_frame_rate || 'Unknown'}`;
}

// Speech to SRT/VTT without uploading the video: on this device by default, or in the cloud
// (audio only) when the user turned that on. Returns { srt, vtt, how }.
async function transcribeSpeech(videoFileData, fileMimeType, language) {
  toolStatus('Extracting audio…');
  const wav = await engine.extractSpeechAudio(videoFileData, fileMimeType);
  // Measured audio evidence for the speech guard (#240): filler-only words
  // over real sound are genuine speech; over silence they are hallucinations.
  const audioPeak = wavPeakAmplitude(wav);
  if (getCloudCaptions()) {
    toolStatus('Transcribing in the cloud (audio only)…');
    const form = new FormData();
    form.append('audio', new Blob([wav], { type: 'audio/wav' }), 'audio.wav');
    form.append('language', language);
    const response = await fetch('/api/v2/transcribe-audio', { method: 'POST', headers: sampleAuthHeaders(), body: form });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) {
      const err = new Error(body.error || `Cloud transcription failed (${response.status})`);
      if (body.code) err.code = body.code;
      throw err;
    }
    return { srt: body.srt, vtt: body.vtt, audioPeak, how: `cloud transcription (uploaded ${Math.round(wav.length / 1024)} KB of audio, no video)` };
  }
  const { transcribeOnDevice } = await import('./whisper.js');
  const { srt, vtt, device } = await transcribeOnDevice(wav, {
    language,
    onStatus: ({ phase, progress }) => toolStatus(phase === 'downloading' ? 'Downloading the speech model (first time only)…' : 'Transcribing on your device…', progress),
  });
  return { srt, vtt, audioPeak, how: `transcribed on this device (${device === 'webgpu' ? 'WebGPU' : 'WebAssembly'}), nothing uploaded` };
}

// generate_captions in the browser: transcribe locally (or cloud audio-only if opted in),
// translate as text, burn with ffmpeg.wasm (never on the server).
async function generateCaptionsInBrowser(args, inputVideoFileData, setVideoFileData, addMessage) {
  const { bytes: videoFileData, replacing } = captionSourceFor(inputVideoFileData);
  const fileMimeType = currentFileMimeType || 'video/mp4';
  if (fileMimeType.startsWith('image/')) throw new Error('Captions are not supported for photos');
  const language = args.language || 'auto';
  const translateLanguage = args.translate_language || null;
  const burnIn = args.burn_in !== false;
  const langDesc = language === 'auto' ? 'auto-detected' : language;

  const { srt, vtt, how, audioPeak } = await transcribeSpeech(videoFileData, fileMimeType, language);
  if (!srtHasSpeech(srt, { audioPeak })) {
    const err = new Error(NO_SPEECH_CLIP_MESSAGE);
    err.code = 'no_speech';
    throw err;
  }
  lastExecution.executedOn = 'browser';

  let translatedSrt = null;
  let translatedVtt = null;
  if (translateLanguage) {
    toolStatus(`Translating captions to ${translateLanguage}…`);
    // Text only: the caption lines go to the server for translation, never the media.
    const response = await fetch('/api/translate-captions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...sampleAuthHeaders() },
      body: JSON.stringify({ srtContent: srt, targetLanguage: translateLanguage }),
    });
    const body = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(body.error || 'Failed to translate captions');
    translatedSrt = body.srt;
    translatedVtt = body.vtt;
  }

  const srtUrl = URL.createObjectURL(new Blob([srt], { type: 'text/plain' }));
  const vttUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt' }));
  const originalVideoUrl = URL.createObjectURL(new Blob([videoFileData], { type: fileMimeType }));
  const softTracks = (text) => {
    addMessage({ text, videoUrl: originalVideoUrl, mimeType: fileMimeType, vttUrl: translatedVtt ? URL.createObjectURL(new Blob([translatedVtt], { type: 'text/vtt' })) : vttUrl });
    addMessage({ text: 'SRT download:', videoUrl: srtUrl, videoType: 'subtitle-srt', mimeType: 'text/plain' });
    if (translatedSrt) addMessage({ text: `Translated SRT (${translateLanguage}):`, videoUrl: URL.createObjectURL(new Blob([translatedSrt], { type: 'text/plain' })), videoType: 'subtitle-srt', mimeType: 'text/plain' });
  };
  if (!burnIn) {
    softTracks(`Captions generated (${langDesc}): soft subtitles.`);
    return `Captions generated (${langDesc})${translatedSrt ? ` and translated to ${translateLanguage}` : ''}; ${how}. Soft subtitle track only (burn_in=false).`;
  }

  // The captions are not baked in here: they become the caption track of this video (live overlay on the
  // preview), and Export burns them into the frames in the browser (WebCodecs, src/captionExport.js). Same
  // clean-up as before: merge repeated lines, drop translation cues that only repeat the original.
  const primary = dedupeSrtCues(srt);
  const translatedTrack = translatedSrt ? translatedTrackWithoutDuplicates(primary, dedupeSrtCues(translatedSrt)) : '';
  const lines = srtToLines(primary, translatedTrack);
  if (!lines.length || !srtHasSpeech(primary, { audioPeak })) {
    const err = new Error(NO_SPEECH_CLIP_MESSAGE);
    err.code = 'no_speech';
    throw err;
  }
  const { height } = engine.summarizeProbe(await engine.probeMedia(videoFileData, fileMimeType));
  const styleSummary = attachCaptionTrack({
    source: videoFileData, lines, language, targetLanguage: translateLanguage || language, replacing, addMessage, videoHeight: height,
    args: { position: args.position === 'top' ? 'top' : 'bottom' },
  });
  addMessage({ text: 'SRT download:', videoUrl: srtUrl, videoType: 'subtitle-srt', mimeType: 'text/plain' });
  if (translatedSrt) addMessage({ text: `Translated SRT (${translateLanguage}):`, videoUrl: URL.createObjectURL(new Blob([translatedSrt], { type: 'text/plain' })), videoType: 'subtitle-srt', mimeType: 'text/plain' });
  return `Captions generated (${langDesc})${translatedSrt ? ` and translated to ${translateLanguage}` : ''} with burn-in on export; ${how}. They are a live overlay on the video preview (style: ${styleSummary}); Export burns them into the video in the browser, so they show everywhere. Nothing was uploaded except the audio. End your reply with one short line offering a change, such as "Want a different font or position?"; if they ask, call style_captions (never re-run the captioning).${replacing ? ' Replaced the earlier captions.' : ''}`;
}

// lyric_captions in the browser. Song lookup and translation need the audio on the server, so the
// audio (never the video) is uploaded, and only after the user agrees (or has turned on cloud
// captions). Shows a live overlay; Export burns it into the frames in the browser.
async function lyricCaptionsInBrowser(args, videoFileData, replacing, setVideoFileData, addMessage) {
  const fileMimeType = currentFileMimeType || 'video/mp4';
  if (!getCloudCaptions() && !(await requestUploadConsent({ tool: 'lyric_captions', uploads: 'audio', reason: 'Lyric captions identify the song and translate the lyrics on the server.' }))) {
    lastExecution.errorCode = 'skipped_by_user';
    throw new UploadDeclinedError('lyric_captions');
  }
  const headers = sampleAuthHeaders();
  const { width, height } = engine.summarizeProbe(await engine.probeMedia(videoFileData, fileMimeType));
  toolStatus('Extracting audio and transcribing lyrics…');
  const { summary, result, audioBytes } = await runLyricCaptionsWeb(args, videoFileData, {
    headers,
    size: width && height ? { width, height } : null,
    extract: (bytes) => engine.extractSpeechAudio(bytes, fileMimeType),
  });
  const displayLines = args?.translation_only ? translationOnlyLines(result.lines || []) : (result.lines || []);
  const lines = displayLines.length;
  const songText = describeSong(result.song);
  const styleSummary = attachCaptionTrack({ source: videoFileData, lines: displayLines, language: result.language, targetLanguage: result.targetLanguage, args, replacing, addMessage, videoHeight: height });
  return `lyric_captions done: ${lines} lines, ${result.language || 'auto'} → ${result.targetLanguage} (${summary?.translatedCount ?? lines} translated), mode ${result.mode}. ${songText} The captions are a live overlay on the video preview (style: ${styleSummary}). When the user presses Export, the captions are burned into the video frames in the browser, so they show in Photos and every player. End your reply with one short line offering a change, such as "Want a different font or position?"; if they ask, call style_captions (never re-run the captioning).${replacing ? ' They replace the captions burned earlier.' : ''} Uploaded ${Math.round(audioBytes / 1024)} KB of audio for transcription (no video).${args?.bidirectional_with ? ' Note: both-ways translation is only supported in the streaming flow, so these captions were translated into the target language only.' : ''}`;
}

// Streaming captions: the video's audio (never the picture) is streamed from this browser straight to
// A streaming failure before any session was accepted may fall back to the upload-based flow.
const NO_FALLBACK = new Set(['cancelled', 'skipped_by_user', 'no_audio', 'audio_too_long', 'no_speech', 'declined_continue', 'daily_limit_reached']);
export function canFallBackToUpload(err) {
  if (!err || err.name === 'UploadDeclinedError' || NO_FALLBACK.has(err.code)) return false;
  if (err.status === 401 || err.status === 402 || err.status === 403 || err.status === 429) return false;
  return err.neverStarted === true;
}
// The chat offers a Retry button for failures that a second try can fix.
export function isRetryable(err) {
  return Boolean(err) && err.name !== 'UploadDeclinedError' && !['cancelled', 'skipped_by_user', 'no_audio', 'audio_too_long', 'no_speech', 'declined_continue'].includes(err.code);
}

// ElevenLabs realtime speech-to-text, started as soon as the user asks for captions (no prompt; the privacy page says so). Our server
// only mints the single-use token and translates the committed text; the burn runs in ffmpeg.wasm.
async function streamingCaptionsInBrowser(args, videoFileData, replacing, setVideoFileData, addMessage, clog = createClientLog()) {
  const headers = sampleAuthHeaders();
  // Technical stage events go to the server journal (see src/clientLog.js); never audio, text or tokens.
  try {
    return await streamingCaptionsFlow(args, videoFileData, replacing, setVideoFileData, addMessage, headers, clog);
  } catch (err) {
    clog.log('run_fail', { code: err?.code, name: err?.name, neverStarted: err?.neverStarted, msg: String(err?.message || '').slice(0, 100) });
    throw err;
  }
}

const isMobileBrowser = () => {
  const nav = globalThis.navigator || {};
  return /iPhone|iPad|iPod|Android/i.test(nav.userAgent || '') || (nav.platform === 'MacIntel' && nav.maxTouchPoints > 1);
};
export const KEEP_OPEN_HINT = 'Keep this tab open until captions finish';
export const PICKING_UP_HINT = 'Picking up where we left off…';

async function streamingCaptionsFlow(args, videoFileData, replacing, setVideoFileData, addMessage, headers, clog) {
  const releaseWake = keepAwake({ onEvent: (e, detail) => clog.log('wakelock', { st: e, detail }) });
  try {
    return await streamingCaptionsSteps(args, videoFileData, replacing, setVideoFileData, addMessage, headers, clog);
  } finally {
    releaseWake();
  }
}

async function streamingCaptionsSteps(args, videoFileData, replacing, setVideoFileData, addMessage, headers, clog) {
  const fileMimeType = currentFileMimeType || 'video/mp4';
  const probeStart = Date.now();
  const { width, height } = engine.summarizeProbe(await engine.probeMedia(videoFileData, fileMimeType));
  clog.log('probe_end', { ms: Date.now() - probeStart, w: width, h: height });
  const signal = getFetchAbortSignal();
  toolStatus('Preparing the audio… 1%', 0.01, isMobileBrowser() ? KEEP_OPEN_HINT : null);
  const extractStart = Date.now();
  clog.log('extract_start');
  let wav;
  try { wav = await engine.extractSpeechAudio(videoFileData, fileMimeType); } catch (err) {
    clog.log('extract_error', { code: err?.code, name: err?.name, msg: String(err?.message || '').slice(0, 100), ms: Date.now() - extractStart });
    throw err;
  }
  clog.log('extract_end', { ms: Date.now() - extractStart, bytes: wav?.byteLength });
  const result = await runStreamingCaptions(args, wav, {
    headers,
    log: clog.log,
    signal: signal || undefined,
    onProgress: ({ percent, text, pickingUp }) => toolStatus(`${text} ${percent}%`, percent / 100, pickingUp ? PICKING_UP_HINT : (isMobileBrowser() ? KEEP_OPEN_HINT : null)),
    // A dropped connection keeps the finished lines; resuming needs a fresh token from the first unfinished range.
    confirmContinue: ({ atSec, reason }) => requestUploadConsent({
      tool: 'lyric_captions', kind: 'connection_dropped', uploads: 'audio',
      body: reason === 'time_limit' ? STREAMING_MESSAGES.timeLimit(atSec) : STREAMING_MESSAGES.connectionDropped(atSec),
      ...CONTINUE_COPY,
    }),
  });
  clog.log('streamed', { lines: result.lines.length, translated: result.translatedCount });
  // No burn here: the captions are a live overlay on the preview, burned in only when the user exports.
  clog.log('run_done', { lines: result.lines.length, overlay: true });
  toolStatus('Captions ready', 1);
  const displayLines = args?.translation_only ? translationOnlyLines(result.lines) : result.lines;
  const count = displayLines.length;
  const styleSummary = attachCaptionTrack({ source: videoFileData, lines: displayLines, language: result.language, targetLanguage: result.targetLanguage, args, replacing, addMessage, clog, videoHeight: height });
  const direction = result.bidirectional
    ? `translated both ways between ${languageLabel(result.targetLanguage)} and ${languageLabel(result.bidirectional)}`
    : `${result.language || 'auto'} → ${result.targetLanguage}`;
  return `lyric_captions done: ${count} lines, ${direction} (${result.translatedCount} translated), mode speech, streamed. The captions are shown as a live overlay on the video preview (style: ${styleSummary}). When the user presses Export, the captions are burned into the video frames in the browser, so they show in Photos and every player. End your reply with one short line offering a change, such as "Want a different font or position?"; if they ask, call style_captions (never re-run the captioning). ${replacing ? 'They replace the captions burned earlier. ' : ''}The video's audio (not the picture) was streamed to ElevenLabs for transcription and ElevenLabs may keep it, so do not tell the user it was deleted.`;
}

const srtSeconds = (stamp) => {
  const [h, m, rest] = String(stamp).split(':');
  return Number(h) * 3600 + Number(m) * 60 + Number(String(rest).replace(',', '.'));
};

/**
 * translation_only: the caption shows the translation instead of the original line. Lines with
 * no translation keep their original text. The word timings belong to the original wording, so
 * they are dropped along with it.
 */
export const translationOnlyLines = (lines) => (lines || []).map((l) => (
  l?.translation && l.translation !== l.text
    ? { start: l.start, end: l.end, text: l.translation, translation: '' }
    : l
));

/** SRT cues (and an optional translated SRT with the same timing) as caption track lines. */
export function srtToLines(srt, translatedSrt = '') {
  const translated = parseSrtCues(translatedSrt);
  return parseSrtCues(srt).map((cue) => {
    const match = translated.find(t => t.start === cue.start && t.end === cue.end) || null;
    return {
      start: srtSeconds(cue.start),
      end: srtSeconds(cue.end),
      text: cue.text.replace(/\s*\n\s*/g, ' ').trim(),
      translation: match ? match.text.replace(/\s*\n\s*/g, ' ').trim() : '',
    };
  }).filter(l => l.text || l.translation);
}

/** Keep the finished lines as the caption track of `source` and post the "Captions · A → B" card. */
function attachCaptionTrack({ source, lines, language, targetLanguage, args = {}, replacing, addMessage, clog, videoHeight = 0 }) {
  // The style the model chose in chat (font, size, position), validated and clamped; the default is the agreed style.
  const { style, ignored } = resolveCaptionStyle(args, { videoHeight });
  if (ignored.length) clog?.log('style_ignored', { fields: ignored.join(',') });
  const track = setTrack(source, { lines, language, targetLanguage, style });
  clog?.log('captions_attached', { lines: lines.length, replacing: Boolean(replacing) });
  addMessage({ text: `Captions · ${languageLabel(language)} \u2192 ${languageLabel(targetLanguage)}`, captions: { bytes: source, lines: lines.length } });
  return describeStyle(track.style);
}

/** "Noto Sans CJK SC, size x1, bottom, 20% up": what the model is told about the current look. */
function describeStyle(style) {
  const where = { 2: 'bottom', 5: 'middle', 8: 'top' }[style.alignment];
  return `${style.font}, size x${style.sizeScale}, ${where}${style.alignment === 2 ? `, ${style.positionFromBottomPct}% up` : ''}`;
}

/**
 * style_captions: re-apply font, size and position to the clip's existing caption track. Local only: no audio,
 * no transcription, no translation, no network, so nothing is charged and nothing is redone. The lines stay.
 */
async function restyleCaptions(args, inputVideoFileData) {
  if ((currentFileMimeType || '').startsWith('image/')) return 'Captions are not supported for photos.';
  const { bytes: source } = captionSourceFor(inputVideoFileData);
  const holder = getTrack(source) ? source : (getTrack(inputVideoFileData) ? inputVideoFileData : null);
  if (!holder) return 'There are no captions on this video yet, so there is nothing to restyle. Add captions first (lyric_captions), passing the style the user wants.';
  let videoHeight = 0;
  if (args?.font_size != null && args.size == null) {
    try { ({ height: videoHeight } = engine.summarizeProbe(await engine.probeMedia(source, currentFileMimeType || 'video/mp4'))); } catch { videoHeight = 0; }
  }
  const { patch, ignored } = resolveCaptionStylePatch(args, { videoHeight });
  const before = getTrack(holder).style;
  if (!Object.keys(patch).length) {
    return `No style change was applied${ignored.length ? ` (could not use: ${ignored.join(', ')})` : ''}. The captions stay as they are (style: ${describeStyle(before)}).`;
  }
  const track = updateTrackStyle(holder, patch);
  return `Captions restyled (style: ${describeStyle(track.style)}). The same caption lines were kept: no transcription or translation was redone and no audio was uploaded. The overlay shows the new look now, and Export burns it into the video.${ignored.length ? ` Could not use: ${ignored.join(', ')}.` : ''}`;
}

const LANGUAGE_NAMES = { en: 'English', 'zh-hans': 'Chinese', 'zh-hant': 'Chinese (Traditional)', zh: 'Chinese', es: 'Spanish', fr: 'French', de: 'German', ja: 'Japanese', ko: 'Korean', pt: 'Portuguese', it: 'Italian', ru: 'Russian', ar: 'Arabic', hi: 'Hindi' };
export const languageLabel = (code) => {
  const raw = String(code || '').trim();
  if (!raw || raw === 'auto') return 'Original';
  return LANGUAGE_NAMES[raw.toLowerCase()] || LANGUAGE_NAMES[raw.toLowerCase().split('-')[0]] || raw;
};

// ─── Soft-track export: the fallback when this browser cannot burn the captions in (src/captionExport.js) ───
// ISO 639-2 codes for the track's language tag (players list the track by it).
const TRACK_LANGUAGES = { en: 'eng', zh: 'zho', es: 'spa', fr: 'fra', de: 'deu', ja: 'jpn', ko: 'kor', pt: 'por', it: 'ita', ru: 'rus', ar: 'ara', hi: 'hin' };
export const trackLanguageCode = (code) => TRACK_LANGUAGES[String(code || '').toLowerCase().split('-')[0]] || 'und';
const MOV_TEXT_CONTAINERS = new Set(['video/mp4', 'video/x-m4v', 'video/m4v', 'video/quicktime']);
const MOV_TEXT_VIDEO = new Set(['h264', 'hevc', 'mpeg4']);
const MOV_TEXT_AUDIO = new Set(['aac', 'mp3', 'alac']);

/**
 * Add the caption track to `bytes` as a mov_text (MP4 Timed Text) track with `-c copy`, in the browser:
 * no re-encode, no font, nothing uploaded, so it takes a moment even on a phone. The video and audio
 * are byte-for-byte the originals. Throws code 'soft_track_unsupported' when the container or codecs
 * cannot hold the track (the caller then saves the captions as an SRT file instead).
 * Logs export_start, mux_end and mux_error.
 */
export async function muxCaptionTrack({ bytes, mime = 'video/mp4', track, clog = createClientLog({ headers: sampleAuthHeaders() }) }) {
  const type = String(mime || '').split(';')[0].trim().toLowerCase();
  const startedAt = Date.now();
  clog.log('export_start', { bytes: bytes.byteLength, type, lines: track.lines.length, mode: 'soft_track' });
  try {
    if (!MOV_TEXT_CONTAINERS.has(type)) throw Object.assign(new Error('This video format cannot hold a caption track.'), { code: 'soft_track_unsupported' });
    const info = engine.summarizeProbe(await engine.probeMedia(bytes, mime));
    if (!MOV_TEXT_VIDEO.has(info.videoCodec) || (info.hasAudio && !MOV_TEXT_AUDIO.has(info.audioCodec))) {
      throw Object.assign(new Error('This video\u2019s codecs cannot hold a caption track without re-encoding.'), { code: 'soft_track_unsupported' });
    }
    const out = await engine.muxSoftSubtitles({ srt: trackToSrt(track), language: trackLanguageCode(track.targetLanguage) }, bytes, mime);
    clog.log('mux_end', { ms: Date.now() - startedAt, bytes: out?.byteLength });
    return { bytes: out, mime: type === 'video/quicktime' ? 'video/quicktime' : 'video/mp4' };
  } catch (error) {
    clog.log('mux_error', { code: error?.code, msg: String(error?.message || '').replace(/[^\x20-\x7e]/g, '').slice(0, 100), ms: Date.now() - startedAt });
    throw error;
  }
}

// ─── Media analysis (Phase A): analyze_media / search_media ──────────────────
// The executor (src/mediaAnalysisClient.js) uploads the open clip — only after
// the user agrees — to the jobs API, and answers from the server-built media
// index. One executor per page session, so its cache carries across turns:
// follow-up searches reuse the same analysis instead of re-uploading.

const mediaAnalysisExecutor = createMediaAnalysisExecutor({
  fetch: (...args) => fetch(...args),
  headers: () => sampleAuthHeaders(),
  requestConsent: ({ uploads }) => requestUploadConsent({
    tool: 'analyze_media',
    reason: 'Media analysis runs on the server, so the clip has to be uploaded.',
    uploads,
  }),
});

const editBranchesClient = createEditBranchesClient({
  fetch: (...args) => fetch(...args),
  headers: () => sampleAuthHeaders(),
});

/**
 * A new user turn starts (called by the chat loop): a decline from an earlier
 * turn no longer mutes the analysis consent prompt, so an explicit new
 * request asks again. Grants stay remembered for the whole session.
 */
export function noteMediaAnalysisTurnStart() {
  mediaAnalysisExecutor.resetDeclinedConsent();
}

/** Test seam: simulate a fresh page session for the analysis consent memory. */
export function resetMediaAnalysisConsentMemory() {
  mediaAnalysisExecutor.resetConsentMemory();
}

/** Transcript segments for the open clip, when analyze_media has already run. Not for model context. */
export async function loadClipTranscript(bytes) {
  return mediaAnalysisExecutor.loadTranscriptForClip({ bytes });
}

/**
 * Analyze the clip if needed (upload consent applies), then return its
 * transcript segments for the editor panel. Never sent to the model.
 */
export async function ensureClipTranscript({ bytes, mimeType, filename = 'clip' } = {}) {
  if (!bytes) throw new Error('No clip is open');
  let transcript = await mediaAnalysisExecutor.loadTranscriptForClip({ bytes });
  if (transcript?.segments?.length) return transcript;
  await mediaAnalysisExecutor.analyzeClip({
    bytes,
    mimeType,
    filename,
    transcriptSegments: captionSegmentsFor(bytes),
  });
  transcript = await mediaAnalysisExecutor.loadTranscriptForClip({ bytes });
  return transcript;
}

/** Full MediaIndex for a clip analyze_media already ran. Callers keep this out of model context. */
export async function loadClipMediaIndex(bytes) {
  return mediaAnalysisExecutor.loadIndexForClip({ bytes });
}

/**
 * Load (or build) a MediaIndex that includes face/person/animal boxes for
 * intelligent reframing. Upload consent still applies. Callers keep the
 * index out of model context.
 */
export async function ensureClipVisionIndex({ bytes, mimeType, filename = 'clip' } = {}) {
  if (!bytes) throw new Error('No clip is open');
  let index = await mediaAnalysisExecutor.loadIndexForClip({ bytes });
  const hasVision = Boolean(
    index && (
      (Array.isArray(index.faces) && index.faces.length)
      || (Array.isArray(index.people) && index.people.length)
      || (Array.isArray(index.animals) && index.animals.length)
    ),
  );
  if (hasVision) return index;
  await mediaAnalysisExecutor.analyzeClip({
    bytes,
    mimeType,
    filename,
    features: ['faces', 'people', 'animals'],
  });
  index = await mediaAnalysisExecutor.loadIndexForClip({ bytes });
  return index;
}

/** Frame size of in-memory media, or null when it cannot be probed. */
export async function probeClipFrameSize(bytes, mimeType) {
  try {
    const { width, height, duration } = engine.summarizeProbe(await engine.probeMedia(bytes, mimeType || currentFileMimeType));
    return {
      width: width || 0,
      height: height || 0,
      duration: Number.isFinite(duration) ? duration : 0,
    };
  } catch {
    return null;
  }
}

/** Run a Phase D reframe crop in the browser engine, with the usual server fallback. */
export async function runReframeVideo(args, bytes) {
  return processMedia('reframe_video', args, bytes);
}

let transcriptIndexLoaderForTests = null;

/** Test seam: supply a MediaIndex without hitting the jobs API. */
export function setTranscriptIndexLoaderForTests(loader) {
  transcriptIndexLoaderForTests = typeof loader === 'function' ? loader : null;
}

async function indexForTranscriptEdit(bytes) {
  if (transcriptIndexLoaderForTests) return transcriptIndexLoaderForTests(bytes);
  return mediaAnalysisExecutor.loadIndexForClip({ bytes });
}

/** Caption segments for exactly these bytes, when the clip already has a caption track. */
function captionSegmentsFor(bytes) {
  const track = getTrack(bytes);
  if (!track?.lines?.length) return undefined;
  const segments = track.lines
    .filter(l => l && typeof l.text === 'string' && l.text.trim())
    .map(l => ({ start: l.start, end: l.end, text: l.text }));
  return segments.length ? segments : undefined;
}

/**
 * Which clips a media-analysis call applies to. No target (or a project
 * target on a single-clip project) is the open clip; a clipId target loads
 * that clip's bytes through the project (the chat loop passes it as the 5th
 * argument, like concat_videos); project:true analyzes every video clip.
 * `range` is passed to the analyzer as the clip's own source-time window.
 */
async function resolveAnalysisClips(args, activeBytes, project) {
  const target = args?.target;
  if (target?.trackId) {
    throw new Error('media analysis targets a clip or the whole project, not an audio track — ask for a clip instead');
  }
  const clips = typeof project?.listClips === 'function' ? project.listClips() : [];
  if (target?.clipId) {
    if (typeof project?.loadClips !== 'function') throw new Error(`Clip ${target.clipId} is not open in this editor`);
    const [loaded] = await project.loadClips([target.clipId]);
    if (!loaded) throw new Error(`Clip ${target.clipId} could not be loaded`);
    return [{ id: target.clipId, label: clips.find(c => c.id === target.clipId)?.label || target.clipId, bytes: loaded.bytes, mimeType: loaded.mimeType }];
  }
  if (target?.project && clips.length > 1 && typeof project?.loadClips === 'function') {
    const loaded = await project.loadClips(clips.map(c => c.id));
    return clips.map((clip, i) => ({ id: clip.id, label: clip.label, bytes: loaded[i].bytes, mimeType: loaded[i].mimeType }));
  }
  return [{ id: undefined, label: 'the open clip', bytes: activeBytes, mimeType: currentFileMimeType }];
}

export const toolFunctions = {
  resize_video: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.width === null || args.width === undefined || args.height === null || args.height === undefined) {
        throw new Error('Width and height are required');
      }
      if (args.width <= 0 || args.height <= 0) {
        throw new Error('Width and height must be positive numbers');
      }

      const data = await processMedia('resize_video', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (resized):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Video resized successfully.';
    } catch (error) {
      addMessage({ text: 'Error resizing video: ' + error.message });
      return 'Failed to resize video: ' + error.message;
    }
  },
  
  crop_video: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const crop = aliasCropArgs(args || {});
      if (crop.x === null || crop.x === undefined) crop.x = 0;
      if (crop.y === null || crop.y === undefined) crop.y = 0;
      // Validate inputs - use strict equality to allow 0 values
      if (crop.width === null || crop.width === undefined || crop.height === null || crop.height === undefined) {
        throw new Error('width and height are required for cropping');
      }
      if (crop.x < 0 || crop.y < 0 || crop.width <= 0 || crop.height <= 0) {
        throw new Error('Crop dimensions must be valid positive numbers');
      }

      const before = await probeFrameSize(videoFileData, currentFileMimeType || 'video/mp4');
      const data = await processMedia('crop_video', crop, videoFileData);
      const after = await probeFrameSize(data, lastResultContentType || 'video/mp4');
      if (before && after && before.width === after.width && before.height === after.height
        && (before.width !== Number(crop.width) || before.height !== Number(crop.height))) {
        throw new Error(`crop did not change the frame size (still ${after.width}×${after.height})`);
      }
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (cropped):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return `Video cropped successfully${after ? ` (${after.width}×${after.height})` : ''}.`;
    } catch (error) {
      addMessage({ text: 'Error cropping video: ' + error.message });
      return 'Failed to crop video: ' + error.message;
    }
  },
  
  rotate_video: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.angle === null || args.angle === undefined) {
        throw new Error('Angle is required for rotation');
      }

      const before = await probeFrameSize(videoFileData, currentFileMimeType || 'video/mp4');
      const data = await processMedia('rotate_video', args, videoFileData);
      const after = await probeFrameSize(data, lastResultContentType || 'video/mp4');
      const quarter = Math.abs(Number(args.angle)) % 180 === 90;
      if (quarter && before && after && before.width === after.width && before.height === after.height && before.width !== before.height) {
        throw new Error(`rotate did not change the frame size (still ${after.width}×${after.height})`);
      }
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (rotated):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return `Video rotated successfully${after ? ` (${after.width}×${after.height})` : ''}.`;
    } catch (error) {
      addMessage({ text: 'Error rotating video: ' + error.message });
      return 'Failed to rotate video: ' + error.message;
    }
  },
  
  flip_video_horizontal: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const data = await processMedia('flip_video_horizontal', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (flipped horizontally):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Video flipped horizontally successfully.';
    } catch (error) {
      addMessage({ text: 'Error flipping video horizontally: ' + error.message });
      return 'Failed to flip video horizontally: ' + error.message;
    }
  },
  
  add_text: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const previous = titlePreviousFor(videoFileData);
      const resolved = resolveTitleArgs(args || {}, previous);
      if (typeof resolved.text !== 'string' || resolved.text.trim() === '') {
        throw new Error('Text is required and cannot be empty');
      }

      const base = titleBaseFor(videoFileData);
      const data = await processMedia('add_text', resolved, base);
      titleLedger.set(data, { base, args: resolved });
      // Bound retention: only the most recent few titled clips keep a base.
      while (titleLedger.size > TITLE_LEDGER_MAX) {
        titleLedger.delete(titleLedger.keys().next().value);
      }
      setVideoFileData(data);
      const videoUrl = URL.createObjectURL(new Blob([data], { type: lastResultContentType || 'video/mp4' }));
      const mimeType = (lastResultContentType || 'video/mp4').split(';')[0].trim();
      addMessage({
        text: previous ? 'Processed video (title replaced):' : 'Processed video (text added):',
        videoUrl,
        mimeType,
      });
      return previous
        ? `Title replaced successfully (${resolved.fontsize}px).`
        : `Text added to video successfully (${resolved.fontsize}px).`;
    } catch (error) {
      addMessage({ text: 'Error adding text to video: ' + error.message });
      return 'Failed to add text to video: ' + error.message;
    }
  },

  undo_last_edit: async (_args, videoFileData, setVideoFileData, addMessage, project) => {
    try {
      if (typeof project?.undoLastEdit !== 'function') {
        throw new Error('Undo is not available in this editor session');
      }
      const result = await project.undoLastEdit();
      if (!result?.ok) {
        throw new Error(result?.message || 'There is no edit to undo.');
      }
      if (result.bytes) setVideoFileData(result.bytes);
      addMessage({ text: result.message || 'Undid the last edit.' });
      return result.message || 'Undid the last edit. The previous clip is active again, and the undone result was removed from Project Media.';
    } catch (error) {
      addMessage({ text: 'Error undoing: ' + error.message });
      return 'Failed to undo: ' + error.message + '. Nothing was changed.';
    }
  },
  
  recolor_text: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const target = resolveTargetColor(typeof args?.color === 'string' ? args.color : '');
      if (!target) {
        throw new Error(`"${args?.color ?? ''}" is not a colour I can use — name a colour like yellow, blue or red, or give a hex value like #ffcc00`);
      }
      const mimeType = currentFileMimeType || '';
      if (!mimeType.startsWith('image/')) {
        throw new Error('recolor_text only works on a photo — the open media is not an image');
      }
      toolStatus('Looking for text in the photo…');
      const relativeRegions = await detectTextRegionsInPhoto(videoFileData, mimeType);
      if (!relativeRegions.length) {
        // Honest no-text answer: nothing was changed and nothing is claimed.
        lastExecution.errorCode = 'no_text_detected';
        addMessage({ text: 'No text could be detected in this photo, so nothing was changed.' });
        return 'Failed to recolor text: no text could be detected in this photo.';
      }
      const { width, height } = engine.summarizeProbe(await engine.probeMedia(videoFileData, mimeType));
      if (!width || !height) throw new Error('Could not read the photo dimensions');
      const regions = regionsToPixels(relativeRegions, width, height);
      // The vision colour is an estimate; snap each region's ink to the
      // colour the pixels actually have, or the mask runs weak. Best-effort:
      // a decode failure keeps the estimated colours.
      try {
        const pixels = await photoPixels(videoFileData, mimeType);
        for (const region of regions) {
          const refined = refineInkColor(pixels.rgb, pixels.width, pixels.height, region, region.color);
          if (refined) region.color = refined;
        }
      } catch { /* keep the vision estimates */ }
      toolStatus('Recolouring the text…');
      const data = await processMedia('recolor_text', { regions, color: target.hex, width, height }, videoFileData);
      setVideoFileData(data);
      const resultType = (lastResultContentType || mimeType).split(';')[0].trim();
      const url = URL.createObjectURL(new Blob([data], { type: resultType }));
      const found = relativeRegions.map(r => r.text).filter(Boolean);
      addMessage({ text: `Processed photo (text recoloured to ${args.color}):`, videoUrl: url, mimeType: resultType });
      return `Recoloured the text${found.length ? ` ("${found.join('", "')}")` : ''} in the photo to ${target.name || target.hex} successfully.`;
    } catch (error) {
      lastExecution.errorCode = lastExecution.errorCode || error?.code || null;
      addMessage({ text: 'Error recolouring text: ' + error.message });
      return 'Failed to recolor text: ' + error.message;
    }
  },

  trim_video: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      // Validate inputs - use strict equality to allow 0 as a valid start time
      if (args.start === null || args.start === undefined || args.end === null || args.end === undefined) {
        throw new Error('Start and end times are required for trimming');
      }

      const data = await processMedia('trim_video', args, videoFileData);
      // Verify before installing the result: the trimmed length must match
      // the requested window. The tolerance is generous because the default
      // trim is a stream copy that snaps to keyframes — it exists to catch a
      // gross mismatch (the wrong window entirely), not frame drift.
      const start = parseTimeToSeconds(args.start, 'start');
      const end = parseTimeToSeconds(args.end, 'end');
      if (start !== null && end !== null && end > start) {
        const actual = await probeDurationSeconds(data, lastResultContentType || currentFileMimeType);
        const mismatch = durationMismatch(actual, end - start, { floor: 2, ratio: 0.2 });
        if (mismatch) {
          addMessage({ text: `Error trimming video: the result is ${round1(mismatch.actual)}s but the requested window is ${round1(mismatch.expected)}s, so it was not applied.` });
          return `Failed to trim video: the result is ${round1(mismatch.actual)}s but the requested window is ${round1(mismatch.expected)}s. Nothing was changed.`;
        }
      }
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (trimmed):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Video trimmed successfully.';
    } catch (error) {
      addMessage({ text: 'Error trimming video: ' + error.message });
      return 'Failed to trim video: ' + error.message;
    }
  },
  
  adjust_speed: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.speed === null || args.speed === undefined || args.speed <= 0) {
        throw new Error('Speed must be a positive number');
      }

      const data = await processMedia('speed_video', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (speed adjusted):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Video speed adjusted successfully. Later ranges use the current timeline after this speed change: "the last 3 seconds" means the last 3 seconds of the new duration.';
    } catch (error) {
      addMessage({ text: 'Error adjusting video speed: ' + error.message });
      return 'Failed to adjust video speed: ' + error.message;
    }
  },
  
  adjust_volume: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.volume === null || args.volume === undefined || args.volume < 0) {
        throw new Error('Volume must be a non-negative number');
      }

      const data = await processMedia('adjust_volume', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (volume adjusted):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Audio volume adjusted successfully.';
    } catch (error) {
      addMessage({ text: 'Error adjusting volume: ' + error.message });
      return 'Failed to adjust audio volume: ' + error.message;
    }
  },
  
  audio_fade: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (!args.type || (args.type !== 'in' && args.type !== 'out')) {
        throw new Error('Type must be "in" or "out"');
      }
      if (args.duration === null || args.duration === undefined || args.duration <= 0) {
        throw new Error('Duration must be a positive number');
      }
      if (args.start !== null && args.start !== undefined
        && (typeof args.start !== 'number' || !Number.isFinite(args.start) || args.start < 0)) {
        throw new Error('Start must be a non-negative number of seconds');
      }

      const data = await processMedia('audio_fade', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (audio fade applied):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return `Audio fade ${args.type} applied successfully.`;
    } catch (error) {
      addMessage({ text: 'Error applying audio fade: ' + error.message });
      return 'Failed to apply audio fade: ' + error.message;
    }
  },
  
  highpass_filter: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.frequency === null || args.frequency === undefined || args.frequency <= 0) {
        throw new Error('Frequency must be a positive number');
      }

      const data = await processMedia('highpass_filter', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (highpass filter applied):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Highpass filter applied successfully.';
    } catch (error) {
      addMessage({ text: 'Error applying highpass filter: ' + error.message });
      return 'Failed to apply highpass filter: ' + error.message;
    }
  },
  
  lowpass_filter: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.frequency === null || args.frequency === undefined || args.frequency <= 0) {
        throw new Error('Frequency must be a positive number');
      }

      const data = await processMedia('lowpass_filter', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (lowpass filter applied):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Lowpass filter applied successfully.';
    } catch (error) {
      addMessage({ text: 'Error applying lowpass filter: ' + error.message });
      return 'Failed to apply lowpass filter: ' + error.message;
    }
  },
  
  echo_effect: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.delay === null || args.delay === undefined || args.decay === null || args.decay === undefined) {
        throw new Error('Delay and decay are required');
      }
      if (args.decay <= 0 || args.decay >= 1) {
        throw new Error('Decay must be between 0 and 1 (exclusive)');
      }

      const data = await processMedia('echo_effect', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (echo effect applied):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Echo effect applied successfully.';
    } catch (error) {
      addMessage({ text: 'Error applying echo effect: ' + error.message });
      return 'Failed to apply echo effect: ' + error.message;
    }
  },
  
  bass_adjustment: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.gain === null || args.gain === undefined) {
        throw new Error('Gain is required');
      }
      if (args.gain < -20 || args.gain > 20) {
        throw new Error('Gain must be between -20 and 20 dB');
      }

      const data = await processMedia('bass_adjustment', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (bass adjusted):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Bass adjusted successfully.';
    } catch (error) {
      addMessage({ text: 'Error adjusting bass: ' + error.message });
      return 'Failed to adjust bass: ' + error.message;
    }
  },
  
  treble_adjustment: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.gain === null || args.gain === undefined) {
        throw new Error('Gain is required');
      }

      const data = await processMedia('treble_adjustment', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (treble adjusted):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Treble adjusted successfully.';
    } catch (error) {
      addMessage({ text: 'Error adjusting treble: ' + error.message });
      return 'Failed to adjust treble: ' + error.message;
    }
  },
  
  equalizer: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.frequency === null || args.frequency === undefined || args.gain === null || args.gain === undefined) {
        throw new Error('Frequency and gain are required');
      }

      const data = await processMedia('equalizer', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (equalizer applied):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Equalizer applied successfully.';
    } catch (error) {
      addMessage({ text: 'Error applying equalizer: ' + error.message });
      return 'Failed to apply equalizer: ' + error.message;
    }
  },
  
  normalize_audio: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.target === null || args.target === undefined) {
        throw new Error('Target loudness is required');
      }
      if (args.target > 0) {
        throw new Error('Target must be a negative value (LUFS), e.g. -16');
      }
      const data = await processMedia('normalize_audio', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (audio normalized):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Audio normalized successfully.';
    } catch (error) {
      addMessage({ text: 'Error normalizing audio: ' + error.message });
      return 'Failed to normalize audio: ' + error.message;
    }
  },

  audio_compressor: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const threshold = args.threshold ?? 0;
      const ratio = args.ratio ?? 4;
      const attack = args.attack ?? 20;
      const release = args.release ?? 250;

      if (threshold < -60 || threshold > 0) {
        throw new Error('Threshold must be between -60 and 0 dB');
      }
      if (ratio < 1 || ratio > 20) {
        throw new Error('Ratio must be between 1 and 20');
      }
      if (attack < 0.01 || attack > 2000) {
        throw new Error('Attack must be between 0.01 and 2000 milliseconds');
      }
      if (release < 0.01 || release > 9000) {
        throw new Error('Release must be between 0.01 and 9000 milliseconds');
      }

      const data = await processMedia('audio_compressor', {
        threshold,
        ratio,
        attack,
        release
      }, videoFileData);
      setVideoFileData(data);
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (dynamic compression applied):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Dynamic audio compression applied successfully.';
    } catch (error) {
      addMessage({ text: 'Error applying dynamic compression: ' + error.message });
      return 'Failed to apply dynamic compression: ' + error.message;
    }
  },

  audio_dynamic_normalize: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const mode = args.mode ?? 'dynaudnorm';
      if (!['dynaudnorm', 'compand'].includes(mode)) {
        throw new Error('Mode must be either "dynaudnorm" or "compand"');
      }

      let normalizedArgs;
      if (mode === 'compand') {
        const attacks = args.attacks ?? 0.3;
        const decays = args.decays ?? 0.8;
        const points = args.points ?? '-70/-70|-40/-30|-20/-15|0/-12';
        const gain = args.gain ?? 3;

        if (attacks <= 0 || decays <= 0) {
          throw new Error('Attack and decay times must be positive');
        }
        if (typeof points !== 'string' || !/^(-?\d+(?:\.\d+)?\/-?\d+(?:\.\d+)?)(\|-?\d+(?:\.\d+)?\/-?\d+(?:\.\d+)?)*$/.test(points)) {
          throw new Error('Points must use input/output dB pairs like "-70/-70|-40/-30|-20/-15|0/-12"');
        }
        if (gain < -20 || gain > 20) {
          throw new Error('Gain must be between -20 and 20 dB');
        }

        normalizedArgs = { mode, attacks, decays, points, gain };
      } else {
        const frame_length = args.frame_length ?? 150;
        const gaussian_size = args.gaussian_size ?? 31;

        if (frame_length < 10 || frame_length > 8000) {
          throw new Error('Frame length must be between 10 and 8000 milliseconds');
        }
        if (!Number.isInteger(gaussian_size) || gaussian_size < 3 || gaussian_size > 301 || gaussian_size % 2 === 0) {
          throw new Error('Gaussian size must be an odd integer between 3 and 301');
        }

        normalizedArgs = { mode, frame_length, gaussian_size };
      }

      const data = await processMedia('audio_dynamic_normalize', normalizedArgs, videoFileData);
      setVideoFileData(data);
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (dynamic audio normalized):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return mode === 'compand'
        ? 'Gentle compand dynamic control applied successfully.'
        : 'Dynamic audio normalization applied successfully.';
    } catch (error) {
      addMessage({ text: 'Error applying dynamic audio normalization: ' + error.message });
      return 'Failed to apply dynamic audio normalization: ' + error.message;
    }
  },
  
  delay_audio: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.delay === null || args.delay === undefined) {
        throw new Error('Delay is required');
      }
      if (args.delay < 0) {
        throw new Error('Delay must be a non-negative value');
      }

      const data = await processMedia('delay_audio', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (audio delayed):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Audio delayed successfully.';
    } catch (error) {
      addMessage({ text: 'Error delaying audio: ' + error.message });
      return 'Failed to delay audio: ' + error.message;
    }
  },
  
  adjust_brightness: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.brightness === null || args.brightness === undefined) {
        throw new Error('Brightness value is required');
      }
      if (args.brightness < -1 || args.brightness > 1) {
        throw new Error('Brightness must be between -1 and 1');
      }

      const data = await processMedia('adjust_brightness', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (brightness adjusted):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Brightness adjusted successfully.';
    } catch (error) {
      addMessage({ text: 'Error adjusting brightness: ' + error.message });
      return 'Failed to adjust brightness: ' + error.message;
    }
  },
  
  adjust_hue: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.degrees === null || args.degrees === undefined) {
        throw new Error('Hue degrees value is required');
      }
      if (args.degrees < -360 || args.degrees > 360) {
        throw new Error('Degrees must be between -360 and 360');
      }

      const data = await processMedia('adjust_hue', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (hue adjusted):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Hue adjusted successfully.';
    } catch (error) {
      addMessage({ text: 'Error adjusting hue: ' + error.message });
      return 'Failed to adjust hue: ' + error.message;
    }
  },
  
  adjust_saturation: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.saturation === null || args.saturation === undefined) {
        throw new Error('Saturation value is required');
      }
      if (args.saturation < 0 || args.saturation > 3) {
        throw new Error('Saturation must be between 0 and 3');
      }

      const data = await processMedia('adjust_saturation', args, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: 'Processed video (saturation adjusted):', videoUrl: videoUrl, mimeType: 'video/mp4' });
      return 'Saturation adjusted successfully.';
    } catch (error) {
      addMessage({ text: 'Error adjusting saturation: ' + error.message });
      return 'Failed to adjust saturation: ' + error.message;
    }
  },
  
  get_video_info: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const fileMimeType = currentFileMimeType || 'video/mp4';
      const metadata = await engine.probeMedia(videoFileData, fileMimeType);
      lastExecution.executedOn = 'browser';
      const info = describeMediaInfo(metadata, videoFileData.length);
      addMessage({ text: info });
      return info;
    } catch (error) {
      addMessage({ text: 'Error getting video info: ' + error.message });
      return 'Failed to get video info: ' + error.message;
    }
  },
  
  add_audio_track: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (args.audioFile === null || args.audioFile === undefined) {
        throw new Error('audioFile is required');
      }

      const mode = args.mode || 'replace';
      if (mode !== 'replace' && mode !== 'mix') {
        throw new Error('Mode must be either "replace" or "mix"');
      }

      const volume = args.volume ?? 1.0;
      if (typeof volume !== 'number' || Number.isNaN(volume) || volume < 0 || volume > 2) {
        throw new Error('Volume must be between 0.0 and 2.0');
      }

      const audio = decodeAudioInput(args.audioFile);
      const data = await engine.addAudioTrack({ mode, volume }, videoFileData, currentFileMimeType, audio);
      lastExecution.executedOn = 'browser';
      setVideoFileData(data);
      addMessage({ text: `Processed video (audio track ${mode === 'mix' ? 'mixed' : 'replaced'}):`, videoUrl: URL.createObjectURL(new Blob([data], { type: 'video/mp4' })), mimeType: 'video/mp4' });
      return mode === 'mix' ? 'Audio track mixed successfully.' : 'Audio track replaced successfully.';
    } catch (error) {
      addMessage({ text: 'Error adding audio track: ' + error.message });
      return 'Failed to add audio track: ' + error.message;
    }
  },

  // A pasted YouTube link becomes the soundtrack: the server extracts the audio
  // (POST /api/youtube-audio/fetch), the mix itself runs in ffmpeg.wasm like add_audio_track.
  youtube_soundtrack: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if ((currentFileMimeType || '').startsWith('image/')) {
        throw new Error('YouTube soundtrack is not supported for photos');
      }
      const url = typeof args?.url === 'string' ? args.url.trim() : '';
      if (!url) {
        throw new Error('url is required');
      }
      const startOffset = args?.start_offset ?? 0;
      if (typeof startOffset !== 'number' || Number.isNaN(startOffset) || startOffset < 0 || startOffset > 600) {
        throw new Error('start_offset must be between 0 and 600');
      }
      const durationSeconds = args?.duration_seconds ?? undefined;
      if (durationSeconds !== undefined && (typeof durationSeconds !== 'number' || Number.isNaN(durationSeconds) || durationSeconds <= 0 || durationSeconds > 600)) {
        throw new Error('duration_seconds must be more than 0 and at most 600');
      }
      const originalVolume = args?.original_volume ?? 0;
      if (typeof originalVolume !== 'number' || Number.isNaN(originalVolume) || originalVolume < 0 || originalVolume > 1) {
        throw new Error('original_volume must be between 0.0 and 1.0');
      }

      const fetched = await fetchYouTubeAudio(url);
      if (fetched.duration > 0 && startOffset >= fetched.duration) {
        throw new Error(`Start offset ${startOffset}s is past the end of that audio (${Math.round(fetched.duration)}s)`);
      }
      const data = await engine.addAudioTrack(
        { mode: originalVolume > 0 ? 'mix' : 'replace', volume: 1, startOffset, originalVolume, padToVideoEnd: true, ...(durationSeconds !== undefined ? { duration: durationSeconds } : {}) },
        videoFileData,
        currentFileMimeType,
        { bytes: fetched.bytes, extension: 'm4a' }
      );
      lastExecution.executedOn = 'browser';
      setVideoFileData(data);
      const label = fetched.title || 'YouTube audio';
      addMessage({ text: `Processed video (soundtrack: ${label}):`, videoUrl: URL.createObjectURL(new Blob([data], { type: 'video/mp4' })), mimeType: 'video/mp4' });
      const rangeText = durationSeconds !== undefined
        ? `, using ${startOffset}s–${startOffset + durationSeconds}s of the song`
        : (startOffset > 0 ? `, starting at ${startOffset}s into the song` : '');
      return `Soundtrack applied: "${label}" from YouTube${rangeText}, trimmed to the video's length. The original audio is ${originalVolume > 0 ? `kept at ${Math.round(originalVolume * 100)}% under the music` : 'muted'}.`;
    } catch (error) {
      lastExecution.errorCode = lastExecution.errorCode || error?.code || null;
      addMessage({ text: 'Error adding YouTube soundtrack: ' + error.message });
      return 'Failed to add YouTube soundtrack: ' + error.message;
    }
  },

  // Original music from GBK (server), mixed in ffmpeg.wasm like youtube_soundtrack.
  add_soundtrack: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if ((currentFileMimeType || '').startsWith('image/')) throw new Error('Soundtrack is not supported for photos yet');
      const originalVolume = args?.original_volume ?? 0.3;
      if (typeof originalVolume !== 'number' || Number.isNaN(originalVolume) || originalVolume < 0 || originalVolume > 1) {
        throw new Error('original_volume must be between 0.0 and 1.0');
      }
      toolStage('Composing track…');
      const bytes = await fetchGeneratedSoundtrack(args || {});
      toolStage('Mixing into video…');
      const data = await engine.addAudioTrack(
        { mode: originalVolume > 0 ? 'mix' : 'replace', volume: 1, startOffset: 0, originalVolume, padToVideoEnd: true },
        videoFileData,
        currentFileMimeType,
        { bytes, extension: 'wav' }
      );
      lastExecution.executedOn = 'browser';
      setVideoFileData(data);
      addMessage({ text: 'Processed video (generated soundtrack):', videoUrl: URL.createObjectURL(new Blob([data], { type: 'video/mp4' })), mimeType: 'video/mp4' });
      return `Original soundtrack generated and added. The original audio is ${originalVolume > 0 ? `kept at ${Math.round(originalVolume * 100)}% under the music` : 'muted'}.`;
    } catch (error) {
      lastExecution.errorCode = lastExecution.errorCode || error?.code || null;
      addMessage({ text: 'Error adding soundtrack: ' + error.message });
      return 'Failed to add soundtrack: ' + error.message;
    }
  },

  convert_to_format: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      addMessage({ text: 'Format conversion is not yet implemented on server-side' });
      return 'Feature not yet available with server-side processing';
    } catch (error) {
      addMessage({ text: 'Error converting format: ' + error.message });
      return 'Failed to convert format: ' + error.message;
    }
  },

  convert_video_format: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (!args.format) {
        throw new Error('Target format is required');
      }
      if (!SUPPORTED_VIDEO_FORMATS.includes(args.format)) {
        throw new Error(`Unsupported format: ${args.format}. Supported formats: ${SUPPORTED_VIDEO_FORMATS.join(', ')}`);
      }

      const mimeType = VIDEO_MIME_TYPES[args.format] || 'video/mp4';

      const data = await processMedia('convert_video_format', args, videoFileData);
      setVideoFileData(data);
      const videoUrl = URL.createObjectURL(new Blob([data], { type: mimeType }));
      addMessage({ text: `Converted video to ${args.format.toUpperCase()} format:`, videoUrl: videoUrl, mimeType: mimeType });
      return `Video converted to ${args.format} successfully.`;
    } catch (error) {
      addMessage({ text: 'Error converting video format: ' + error.message });
      return 'Failed to convert video format: ' + error.message;
    }
  },

  convert_audio_format: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (!args.format) {
        throw new Error('Target audio format is required');
      }
      if (!SUPPORTED_AUDIO_FORMATS.includes(args.format)) {
        throw new Error(`Unsupported format: ${args.format}. Supported formats: ${SUPPORTED_AUDIO_FORMATS.join(', ')}`);
      }

      const mimeType = AUDIO_MIME_TYPES[args.format] || 'audio/mpeg';

      const data = await processMedia('convert_audio_format', args, videoFileData);
      setVideoFileData(data);
      const audioUrl = URL.createObjectURL(new Blob([data], { type: mimeType }));
      addMessage({ text: `Converted audio to ${args.format.toUpperCase()} format:`, videoUrl: audioUrl, mimeType: mimeType });
      return `Audio converted to ${args.format} successfully.`;
    } catch (error) {
      addMessage({ text: 'Error converting audio format: ' + error.message });
      return 'Failed to convert audio format: ' + error.message;
    }
  },

  extract_audio: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const format = args.format || 'mp3';
      if (!SUPPORTED_EXTRACT_FORMATS.includes(format)) {
        throw new Error(`Unsupported format: ${format}. Supported formats: ${SUPPORTED_EXTRACT_FORMATS.join(', ')}`);
      }

      const mimeType = AUDIO_MIME_TYPES[format] || 'audio/mpeg';

      const data = await processMedia('extract_audio', { ...args, format }, videoFileData);
      setVideoFileData(data);
      const audioUrl = URL.createObjectURL(new Blob([data], { type: mimeType }));
      addMessage({ text: `Extracted audio as ${format.toUpperCase()}:`, videoUrl: audioUrl, mimeType: mimeType });
      return `Audio extracted as ${format} successfully.`;
    } catch (error) {
      addMessage({ text: 'Error extracting audio: ' + error.message });
      return 'Failed to extract audio: ' + error.message;
    }
  },

  get_supported_formats: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      lastExecution.executedOn = 'browser';
      const info = `Supported conversion formats:
- Video formats: ${SUPPORTED_VIDEO_FORMATS.join(', ')}
- Video codecs: ${SUPPORTED_VIDEO_CODECS.join(', ')}
- Audio formats: ${SUPPORTED_AUDIO_FORMATS.join(', ')}
- Audio bitrates: ${SUPPORTED_AUDIO_BITRATES.join(', ')}
- Extract audio formats: ${SUPPORTED_EXTRACT_FORMATS.join(', ')}
- Photo formats: ${PHOTO_OUTPUT_FORMATS.join(', ')}`;
      addMessage({ text: info });
      return info;
    } catch (error) {
      addMessage({ text: 'Error fetching supported formats: ' + error.message });
      return 'Failed to fetch supported formats: ' + error.message;
    }
  },
  
  resize_to_aspect_ratio: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (!args.ratio || !ASPECT_RATIO_PRESETS[args.ratio]) {
        throw new Error('Invalid aspect ratio. Must be one of: ' + Object.keys(ASPECT_RATIO_PRESETS).join(', '));
      }
      
      const preset = ASPECT_RATIO_PRESETS[args.ratio];
      const fitMode = args.fit || 'contain';
      
      // For now, use simple resize - more complex fitting logic would need server implementation
      const data = await processMedia('resize_video', { 
        width: preset.width, 
        height: preset.height 
      }, videoFileData);
      setVideoFileData(data); // Update video data for subsequent edits
      
      const videoUrl = URL.createObjectURL(new Blob([data], { type: 'video/mp4' }));
      addMessage({ text: `Processed video (resized to ${args.ratio}):\n${preset.description}`, videoUrl: videoUrl, mimeType: 'video/mp4' });
      return `Video resized to ${args.ratio} aspect ratio successfully.`;
    } catch (error) {
      addMessage({ text: 'Error resizing to aspect ratio: ' + error.message });
      return 'Failed to resize to aspect ratio: ' + error.message;
    }
  },
  
  // `project` is { loadClips(ids) -> [{ bytes, mimeType }] } from the editor; clip ids come from the model's clip list.
  concat_videos: async (args, videoFileData, setVideoFileData, addMessage, project) => {
    try {
      const ids = Array.isArray(args.clipIds) ? args.clipIds : [];
      if (ids.length < 2) throw new Error('clipIds needs at least two clip ids, in the order they should play.');
      if (!project?.loadClips) throw new Error('The clips are not available.');
      const clips = await project.loadClips(ids);
      const data = await engine.concatClips(clips);
      lastExecution.executedOn = 'browser';
      // Verify before installing the result: the joined length must be the
      // sum of the clips. A join that dropped a clip once reported success
      // at half the expected length — that is a failure, not a join.
      const durations = [];
      for (const clip of clips) durations.push(await probeDurationSeconds(clip.bytes, clip.mimeType));
      if (durations.every(d => d !== null)) {
        const expected = durations.reduce((sum, d) => sum + d, 0);
        const actual = await probeDurationSeconds(data, 'video/mp4');
        const mismatch = durationMismatch(actual, expected);
        if (mismatch) {
          addMessage({ text: `Error joining videos: the joined video is ${round1(mismatch.actual)}s but the ${clips.length} clips add up to ${round1(mismatch.expected)}s, so it was not applied.` });
          return `Failed to join videos: the joined video is ${round1(mismatch.actual)}s but the ${clips.length} clips add up to ${round1(mismatch.expected)}s — a clip was likely dropped. Nothing was changed.`;
        }
      }
      setVideoFileData(data);
      addMessage({ text: `Joined ${clips.length} clips:`, videoUrl: URL.createObjectURL(new Blob([data], { type: 'video/mp4' })), mimeType: 'video/mp4' });
      return `Joined ${clips.length} clips into one video.`;
    } catch (error) {
      addMessage({ text: 'Error joining videos: ' + error.message });
      return 'Failed to join videos: ' + error.message;
    }
  },

  // Remove the [start, end] range from the open clip and join what remains —
  // the "cut out the middle" operation — as ONE step: precise trims of the
  // kept segments, then the same concat the join tool uses. The alternative
  // the model used to improvise (one trim_video, which keeps only one side,
  // reported as a join) silently discarded the far segment. The result is
  // duration-verified against the kept segments before it is installed.
  remove_range: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const mimeType = currentFileMimeType || 'video/mp4';
      const total = await probeDurationSeconds(videoFileData, mimeType);
      if (total === null) throw new Error('The clip length could not be measured, so the range cannot be removed safely');

      let start = args?.start === undefined || args?.start === null || args?.start === ''
        ? null
        : parseTimeToSeconds(args.start, 'start');
      let end = args?.end === undefined || args?.end === null || args?.end === ''
        ? null
        : parseTimeToSeconds(args.end, 'end');

      // Missing times are not a reason to stall: find the interior dead /
      // silent / black section and cut that. If none is found — or detection
      // itself fails — cut nothing and say so; guessing a middle third
      // would silently delete good content (#235).
      let resolvedSource = 'explicit';
      if (start === null || end === null) {
        let silences = [];
        let blacks = [];
        let detectionFailed = false;
        try {
          const silenceLog = await engine.captureAnalysisLog(videoFileData, mimeType, ({ input }) => [
            '-hide_banner', '-nostdin', '-i', input, '-af', silenceDetectFilter(SILENCE_DEFAULTS), '-vn', '-f', 'null', '-',
          ]);
          const parsedSilence = parseSilenceDetectLog(silenceLog);
          silences = parsedSilence.ranges.slice();
          if (parsedSilence.openStart != null) silences.push({ start: parsedSilence.openStart, end: total });
          const blackLog = await engine.captureAnalysisLog(videoFileData, mimeType, ({ input }) => [
            '-hide_banner', '-nostdin', '-i', input, '-vf', REMOVE_RANGE_BLACK_DETECT_FILTER, '-an', '-f', 'null', '-',
          ]);
          const parsedBlack = parseBlackDetectLog(blackLog);
          blacks = parsedBlack.ranges.slice();
          if (parsedBlack.openStart != null) blacks.push({ start: parsedBlack.openStart, end: total });
          lastExecution.executedOn = 'browser';
        } catch {
          detectionFailed = true;
          silences = [];
          blacks = [];
        }
        const resolved = resolveRemoveRangeTimes({ start, end, duration: total, silences, blacks });
        if (!resolved) {
          throw new Error(detectionFailed
            ? 'The clip could not be analyzed for a silent or black section, and no start/end times were given — nothing was cut. Give the start and end times to remove.'
            : 'No silent or black section was found in this clip, and no start/end times were given — nothing was cut. Give the start and end times to remove.');
        }
        resolvedSource = resolved.source;
        start = resolved.start;
        end = resolved.end;
      }

      if (end <= start) throw new Error('The end of the range to remove must be after its start');
      const removeEnd = Math.min(end, total);
      const segments = [];
      if (start > 0.05) segments.push({ start: 0, end: start });
      if (removeEnd < total - 0.05) segments.push({ start: removeEnd, end: total });
      if (!segments.length) throw new Error('That range covers the whole clip — nothing would be left to join');

      const parts = [];
      for (const segment of segments) {
        // Precise (re-encoded) trims: a stream copy would snap the cut to a
        // keyframe and could keep seconds of the removed range.
        parts.push(await processMedia('trim_video', { start: segment.start, end: segment.end, precise: true }, videoFileData));
      }
      let data = parts[0];
      if (parts.length > 1) {
        data = await engine.concatClips(parts.map(bytes => ({ bytes, mimeType: lastResultContentType || mimeType })));
        lastExecution.executedOn = 'browser';
      }

      const expected = segments.reduce((sum, s) => sum + (s.end - s.start), 0);
      const actual = await probeDurationSeconds(data, lastResultContentType || mimeType);
      const mismatch = durationMismatch(actual, expected, { floor: 1.5, ratio: 0.08 });
      if (mismatch) {
        addMessage({ text: `Error removing range: the result is ${round1(mismatch.actual)}s but the kept parts add up to ${round1(mismatch.expected)}s, so it was not applied.` });
        return `Failed to remove range: the result is ${round1(mismatch.actual)}s but the parts outside ${round1(start)}–${round1(removeEnd)}s add up to ${round1(mismatch.expected)}s. Nothing was changed.`;
      }
      setVideoFileData(data);
      const videoUrl = URL.createObjectURL(new Blob([data], { type: lastResultContentType || 'video/mp4' }));
      addMessage({ text: `Processed video (removed ${round1(start)}–${round1(removeEnd)}s and joined the rest):`, videoUrl, mimeType: lastResultContentType || 'video/mp4' });
      // Say how the range was chosen: a measured dead section or a lone
      // explicit bound must not read as if both times were given (#235).
      const sourceNote = {
        silence: ' That range was the detected silent section.',
        black: ' That range was the detected black section.',
        silence_and_black: ' That range was the detected silent/black section.',
        explicit_start: ' That cut ran from the start time given to the end of the clip.',
        explicit_end: ' That cut ran from the start of the clip to the end time given.',
      }[resolvedSource] || '';
      return `Removed ${round1(start)}–${round1(removeEnd)}s and joined the remaining parts into one video${actual !== null ? ` (${round1(actual)}s)` : ''}.${sourceNote}`;
    } catch (error) {
      addMessage({ text: 'Error removing range: ' + error.message });
      return 'Failed to remove range: ' + error.message;
    }
  },

  add_video_transition: async (args, videoFileData, setVideoFileData, addMessage, uploadedVideos) => {
    try {
      // Use uploaded videos if available, otherwise expect videos in args
      let videosToProcess = [];
      
      if (uploadedVideos && uploadedVideos.length >= 2) {
        videosToProcess = uploadedVideos.map(v => v.data);
      } else if (args.videos && Array.isArray(args.videos) && args.videos.length >= 2) {
        // Fallback to videos passed in args (for testing or direct calls)
        videosToProcess = args.videos;
      } else {
        throw new Error('At least two video clips are required for transitions. Please upload multiple videos first.');
      }
      
      if (!args.transition) {
        throw new Error('Transition type is required');
      }

      const data = await engine.joinClips({ transition: args.transition, duration: args.duration || 1 }, videosToProcess);
      lastExecution.executedOn = 'browser';
      setVideoFileData(data);
      addMessage({ text: `Processed video with ${args.transition} transition between ${videosToProcess.length} clips:`, videoUrl: URL.createObjectURL(new Blob([data], { type: 'video/mp4' })), mimeType: 'video/mp4' });
      return `Video transition (${args.transition}) applied successfully to ${videosToProcess.length} clips.`;
    } catch (error) {
      addMessage({ text: 'Error applying video transition: ' + error.message });
      return 'Failed to apply video transition: ' + error.message;
    }
  },
  
  apply_color_filter: async (args, videoFileData, setVideoFileData, addMessage) => {
    if (!args || !args.filter) {
      addMessage({ text: 'Error applying color filter: filter is required' });
      return 'Failed to apply color filter: filter is required';
    }
    return runVisualEdit('apply_color_filter', args, videoFileData, setVideoFileData, addMessage, `${args.filter} color filter`);
  },

  adjust_contrast: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('adjust_contrast', args, videoFileData, setVideoFileData, addMessage, 'contrast adjustment'),

  flip_video_vertical: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('flip_video_vertical', args, videoFileData, setVideoFileData, addMessage, 'vertical flip'),

  convert_image_format: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('convert_image_format', args, videoFileData, setVideoFileData, addMessage, `conversion to ${args?.format || 'image'}`),

  adjust_audio_volume: async (args, videoFileData, setVideoFileData, addMessage) => 
    toolFunctions.adjust_volume(args, videoFileData, setVideoFileData, addMessage),
  audio_highpass: async (args, videoFileData, setVideoFileData, addMessage) => 
    toolFunctions.highpass_filter(args, videoFileData, setVideoFileData, addMessage),
  audio_lowpass: async (args, videoFileData, setVideoFileData, addMessage) => 
    toolFunctions.lowpass_filter(args, videoFileData, setVideoFileData, addMessage),
  audio_echo: async (args, videoFileData, setVideoFileData, addMessage) => 
    toolFunctions.echo_effect(args, videoFileData, setVideoFileData, addMessage),
  adjust_bass: async (args, videoFileData, setVideoFileData, addMessage) => 
    toolFunctions.bass_adjustment(args, videoFileData, setVideoFileData, addMessage),
  adjust_treble: async (args, videoFileData, setVideoFileData, addMessage) => 
    toolFunctions.treble_adjustment(args, videoFileData, setVideoFileData, addMessage),
  audio_equalizer: async (args, videoFileData, setVideoFileData, addMessage) => 
    toolFunctions.equalizer(args, videoFileData, setVideoFileData, addMessage),
  audio_delay: async (args, videoFileData, setVideoFileData, addMessage) => 
    toolFunctions.delay_audio(args, videoFileData, setVideoFileData, addMessage),
  // The remaining audio effects: the engine runs them (and the consent fallback covers the ones
  // the browser cannot, like vibrato). They were offered to the model without an implementation.
  audio_chorus: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('audio_chorus', args, videoFileData, setVideoFileData, addMessage, 'chorus effect'),
  audio_flanger: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('audio_flanger', args, videoFileData, setVideoFileData, addMessage, 'flanger effect'),
  audio_phaser: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('audio_phaser', args, videoFileData, setVideoFileData, addMessage, 'phaser effect'),
  audio_tremolo: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('audio_tremolo', args, videoFileData, setVideoFileData, addMessage, 'tremolo effect'),
  audio_vibrato: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('audio_vibrato', args, videoFileData, setVideoFileData, addMessage, 'vibrato effect'),
  audio_gate: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('audio_gate', args, videoFileData, setVideoFileData, addMessage, 'noise gate'),
  audio_stereo_widen: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('audio_stereo_widen', args, videoFileData, setVideoFileData, addMessage, 'stereo widening'),
  audio_reverse: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('audio_reverse', args, videoFileData, setVideoFileData, addMessage, 'audio reversal'),
  audio_limiter: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('audio_limiter', args, videoFileData, setVideoFileData, addMessage, 'limiter'),
  audio_silence_remove: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('audio_silence_remove', args, videoFileData, setVideoFileData, addMessage, 'silence removal'),
  audio_pan: async (args, videoFileData, setVideoFileData, addMessage) =>
    runVisualEdit('audio_pan', args, videoFileData, setVideoFileData, addMessage, 'stereo pan'),
  apply_edits: async (args, videoFileData, setVideoFileData, addMessage) => {
    const edits = (Array.isArray(args?.edits) ? args.edits : []).map(step => (
      step?.op === 'crop_video' ? { ...step, ...aliasCropArgs(step) } : step
    ));
    const label = edits.map(e => e?.op === 'resize_video' && e.preset ? `resize ${e.preset}` : String(e?.op || '').replace(/_/g, ' ')).join(' + ') || 'edits';
    try {
      const before = await probeFrameSize(videoFileData, currentFileMimeType || 'video/mp4');
      const data = await processMedia('apply_edits', { edits }, videoFileData);
      const after = await probeFrameSize(data, lastResultContentType || 'video/mp4');
      const crop = edits.find(e => e?.op === 'crop_video');
      const rotate = edits.find(e => e?.op === 'rotate_video');
      if (before && after && crop && before.width === after.width && before.height === after.height
        && (Number(crop.width) !== before.width || Number(crop.height) !== before.height)) {
        throw new Error(`crop did not change the frame size (still ${after.width}×${after.height})`);
      }
      if (before && after && rotate && Math.abs(Number(rotate.angle)) % 180 === 90
        && before.width === after.width && before.height === after.height && before.width !== before.height) {
        throw new Error(`rotate did not change the frame size (still ${after.width}×${after.height})`);
      }
      setVideoFileData(data);
      const resultType = (lastResultContentType || 'video/mp4').split(';')[0].trim();
      addMessage({ text: `Processed video (${label}):`, videoUrl: URL.createObjectURL(new Blob([data], { type: resultType })), mimeType: resultType });
      return `${label.charAt(0).toUpperCase()}${label.slice(1)} applied successfully${after ? ` (${after.width}×${after.height})` : ''}.`;
    } catch (error) {
      addMessage({ text: `Error applying ${label}: ` + error.message });
      return `Failed to apply ${label}: ` + error.message;
    }
  },
  resize_video_preset: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      if (!args.preset) {
        throw new Error('Preset is required');
      }
      if (!ASPECT_RATIO_PRESETS[args.preset]) {
        throw new Error('Invalid preset: ' + args.preset + '. Must be one of: ' + Object.keys(ASPECT_RATIO_PRESETS).join(', '));
      }
      const preset = ASPECT_RATIO_PRESETS[args.preset];
      // Letterbox into the preset frame (or fill and crop) instead of stretching the picture.
      const fit = args.fit === 'crop' ? 'crop' : 'pad';
      const data = await processMedia('resize_video', {
        width: preset.width,
        height: preset.height,
        fit
      }, videoFileData);
      setVideoFileData(data);
      // A photo comes back as an image, not an mp4.
      const resultType = (lastResultContentType || 'video/mp4').split(';')[0].trim();
      const isPhoto = resultType.startsWith('image/');
      const videoUrl = URL.createObjectURL(new Blob([data], { type: resultType }));
      addMessage({ text: `Processed ${isPhoto ? 'photo' : 'video'} (resized to ${args.preset}):\n${preset.description}`, videoUrl: videoUrl, mimeType: resultType });
      return `${isPhoto ? 'Photo' : 'Video'} resized to ${args.preset} aspect ratio successfully.`;
    } catch (error) {
      addMessage({ text: 'Error resizing video to preset: ' + error.message });
      return 'Failed to resize video to preset: ' + error.message;
    }
  },
  get_video_dimensions: async (args, videoFileData, setVideoFileData, addMessage) =>
    toolFunctions.get_video_info(args, videoFileData, setVideoFileData, addMessage),

  // Read-only media intelligence: build (or reuse) the clip's media index on
  // the server and report the summary. Never changes the media.
  analyze_media: async (args, videoFileData, setVideoFileData, addMessage, project) => {
    try {
      const targets = await resolveAnalysisClips(args || {}, videoFileData, project);
      const parts = [];
      for (const target of targets) {
        const { summary, cached } = await mediaAnalysisExecutor.analyzeClip({
          bytes: target.bytes,
          mimeType: target.mimeType,
          filename: target.label,
          assetId: target.id,
          features: args?.features,
          range: args?.range,
          transcriptSegments: captionSegmentsFor(target.bytes),
        });
        if (summary.status === 'failed') {
          lastExecution = { executedOn: 'server', errorCode: 'analysis_failed' };
          const detail = summary.featureDetails ? ` ${Object.values(summary.featureDetails)[0]}` : '';
          const text = `Failed to analyze ${target.label === 'the open clip' ? 'the open clip' : `"${target.label}"`}: the media could not be measured.${detail} Nothing was changed.`;
          addMessage({ text });
          return text;
        }
        parts.push(formatAnalyzeSummary(summary, target.label, { cached }));
      }
      lastExecution = { executedOn: 'server', errorCode: null };
      const text = parts.join(' ');
      addMessage({ text });
      return text;
    } catch (error) {
      lastExecution = { executedOn: 'server', errorCode: error?.code || null };
      addMessage({ text: 'Error analyzing media: ' + error.message });
      return 'Failed to analyze media: ' + error.message;
    }
  },

  // Dry-run: critic-check a Director Mode proposal against the real index.
  // Never mutates the clip. The model sees the preview, not the index.
  plan_director_edit: async (args, videoFileData, setVideoFileData, addMessage, project) => {
    try {
      const [target] = await resolveAnalysisClips(args || {}, videoFileData, project);
      const index = await mediaAnalysisExecutor.loadIndexForClip({ bytes: target.bytes });
      const result = await dryRunDirectorEdit({ args: args || {}, index });
      lastExecution = { executedOn: 'browser', errorCode: result.ok ? null : 'critic_rejected' };
      addMessage({ text: result.message });
      return result.ok ? result.message : `Failed: ${result.message}`;
    } catch (error) {
      lastExecution = { executedOn: 'browser', errorCode: error?.code || null };
      addMessage({ text: 'Error planning director edit: ' + error.message });
      return 'Failed to plan director edit: ' + error.message;
    }
  },

  // Explicit commit: re-run the critic, then execute the compiled plan and
  // verify the output duration before keeping the result.
  commit_director_edit: async (args, videoFileData, setVideoFileData, addMessage, project) => {
    const snapshot = videoFileData;
    try {
      const [target] = await resolveAnalysisClips(args || {}, videoFileData, project);
      const index = await mediaAnalysisExecutor.loadIndexForClip({ bytes: target.bytes });
      const checked = await criticForCommit({ proposalId: args?.proposalId, index });
      if (!checked.ok) {
        lastExecution = { executedOn: 'browser', errorCode: 'critic_rejected' };
        addMessage({ text: checked.message });
        return checked.message.startsWith('Failed') ? checked.message : `Failed: ${checked.message}`;
      }
      let current = videoFileData;
      const setCurrent = (next) => {
        current = next;
        setVideoFileData(next);
      };
      const result = await runEditPlan({ steps: checked.plan.steps }, {
        allowTool: (name) => name !== 'run_edit_plan' && name !== 'commit_director_edit' && typeof toolFunctions[name] === 'function',
        runStep: async (tool, stepArgs) => {
          const text = await toolFunctions[tool](stepArgs, current, setCurrent, addMessage);
          if (!text || /^Failed\b/i.test(String(text))) {
            return { ok: false, error: 'failed', message: String(text || 'failed') };
          }
          return { ok: true, output: { message: String(text) } };
        },
      });
      if (!result.ok) {
        setCurrent(snapshot);
        lastExecution = { executedOn: 'browser', errorCode: result.error || 'failed' };
        return `Failed: ${result.message || 'the director edit failed'}. Nothing was changed.`;
      }
      const mimeType = currentFileMimeType || 'video/mp4';
      const actual = await probeDurationSeconds(current, mimeType);
      const mismatch = durationMismatch(actual, checked.expectedDurationSeconds);
      if (mismatch) {
        setCurrent(snapshot);
        lastExecution = { executedOn: 'browser', errorCode: 'duration_mismatch' };
        const text = `Failed: the director edit produced ${round1(mismatch.actual)}s but the critic-approved plan expected ${round1(mismatch.expected)}s. Nothing was changed.`;
        addMessage({ text });
        return text;
      }
      lastExecution = { executedOn: 'browser', errorCode: null };
      const done = `Committed director edit ${checked.proposal.proposalId}: ${checked.plan.steps.length} step${checked.plan.steps.length === 1 ? '' : 's'}, result ${actual != null ? `${round1(actual)}s` : 'applied'}.`;
      addMessage({ text: done });
      return done;
    } catch (error) {
      setVideoFileData(snapshot);
      lastExecution = { executedOn: 'browser', errorCode: error?.code || null };
      addMessage({ text: 'Error committing director edit: ' + error.message });
      return 'Failed to commit director edit: ' + error.message;
    }
  },

  // Transcript-first cut: resolve cited evidence IDs against the clip's
  // MediaIndex, compile remove_range steps in descending time order, apply
  // them as one plan, and verify the resulting duration.
  delete_transcript_segments: async (args, videoFileData, setVideoFileData, addMessage, project) => {
    const snapshot = videoFileData;
    const previousMime = currentFileMimeType;
    let editingOtherClip = false;
    try {
      if (args?.target?.project) {
        lastExecution = { executedOn: 'browser', errorCode: 'invalid_arguments' };
        const text = 'Failed to delete transcript segments: target.project is invalid — transcript evidence IDs belong to one clip\'s media index. Pass target.clipId or omit target. Nothing was changed.';
        addMessage({ text });
        return text;
      }
      if (args?.target?.trackId) {
        lastExecution = { executedOn: 'browser', errorCode: 'invalid_arguments' };
        const text = 'Failed to delete transcript segments: target.trackId is invalid — transcript edits apply to one clip. Nothing was changed.';
        addMessage({ text });
        return text;
      }
      const [target] = await resolveAnalysisClips(args || {}, videoFileData, project);
      editingOtherClip = Boolean(args?.target?.clipId) && target.bytes !== videoFileData;
      if (editingOtherClip && typeof project?.replaceClip !== 'function') {
        lastExecution = { executedOn: 'browser', errorCode: 'invalid_arguments' };
        const text = 'Failed to delete transcript segments: that clip cannot be written back in this editor. Nothing was changed.';
        addMessage({ text });
        return text;
      }
      let index = await indexForTranscriptEdit(target.bytes);
      if (!index) {
        await mediaAnalysisExecutor.analyzeClip({
          bytes: target.bytes,
          mimeType: target.mimeType,
          filename: target.label,
          assetId: target.id,
          transcriptSegments: captionSegmentsFor(target.bytes),
        });
        index = await indexForTranscriptEdit(target.bytes);
      }
      if (!index) {
        lastExecution = { executedOn: 'browser', errorCode: 'no_index' };
        const text = 'Failed to delete transcript segments: this clip has not been analyzed yet. Nothing was changed.';
        addMessage({ text });
        return text;
      }
      const compiled = compileTranscriptEditPlan(index, args || {});
      if (!compiled.ok) {
        lastExecution = { executedOn: 'browser', errorCode: compiled.code || 'invalid_arguments' };
        const text = `Failed to delete transcript segments: ${compiled.error}. Nothing was changed.`;
        addMessage({ text });
        return text;
      }
      if (target.mimeType) setCurrentFileMimeType(target.mimeType);
      let current = target.bytes;
      const setCurrent = (next) => {
        current = next;
        if (!editingOtherClip) setVideoFileData(next);
      };
      const stepAddMessage = editingOtherClip ? () => {} : addMessage;
      const result = await runEditPlan(compiled.plan, {
        allowTool: (name) => name === 'remove_range',
        runStep: async (tool, stepArgs) => {
          const text = await toolFunctions[tool](stepArgs, current, setCurrent, stepAddMessage);
          if (!text || /^Failed\b/i.test(String(text))) {
            return { ok: false, error: 'failed', message: String(text || 'failed') };
          }
          return { ok: true, output: { message: String(text) } };
        },
      });
      if (!result.ok) {
        if (!editingOtherClip) setVideoFileData(snapshot);
        lastExecution = { executedOn: 'browser', errorCode: result.error || 'failed' };
        return `Failed: ${result.message || 'the transcript edit failed'}. Nothing was changed.`;
      }
      const mimeType = target.mimeType || currentFileMimeType || 'video/mp4';
      const actual = await probeDurationSeconds(current, mimeType);
      const mismatch = durationMismatch(actual, compiled.expectedDurationSec);
      if (mismatch) {
        if (!editingOtherClip) setVideoFileData(snapshot);
        lastExecution = { executedOn: 'browser', errorCode: 'duration_mismatch' };
        const text = `Failed to delete transcript segments: the result is ${round1(mismatch.actual)}s but the plan expected ${round1(mismatch.expected)}s. Nothing was changed.`;
        addMessage({ text });
        return text;
      }
      if (editingOtherClip) project.replaceClip(target.id, current, mimeType);
      lastExecution = { executedOn: 'browser', errorCode: null };
      const done = formatTranscriptEditResult(compiled, { actualDurationSec: actual });
      addMessage({ text: done });
      return done;
    } catch (error) {
      if (!editingOtherClip) setVideoFileData(snapshot);
      lastExecution = { executedOn: 'browser', errorCode: error?.code || null };
      addMessage({ text: 'Error deleting transcript segments: ' + error.message });
      return 'Failed to delete transcript segments: ' + error.message;
    } finally {
      setCurrentFileMimeType(previousMime);
    }
  },

  // Read-only: query the index analyze_media built for the clip and return
  // evidence (IDs, intervals, snippets). Never changes the media.
  search_media: async (args, videoFileData, setVideoFileData, addMessage, project) => {
    try {
      const targets = await resolveAnalysisClips(args || {}, videoFileData, project);
      const parts = [];
      for (const target of targets) {
        const body = await mediaAnalysisExecutor.searchClip({
          bytes: target.bytes,
          query: args?.query,
          kinds: args?.kinds,
          range: args?.range,
          limit: args?.limit,
          cursor: args?.cursor,
        });
        parts.push(formatSearchResults(body, target.label));
      }
      lastExecution = { executedOn: 'server', errorCode: null };
      const text = parts.join(' ');
      addMessage({ text });
      return text;
    } catch (error) {
      lastExecution = { executedOn: 'server', errorCode: error?.code || null };
      addMessage({ text: 'Error searching media: ' + error.message });
      return 'Failed to search media: ' + error.message;
    }
  },

  generate_captions: async (args, inputVideoFileData, setVideoFileData, addMessage) => {
    try {
      return await generateCaptionsInBrowser(args, inputVideoFileData, setVideoFileData, addMessage);
    } catch (error) {
      if (error?.code === 'no_speech' || /no speech detected/i.test(error?.message || '')) {
        lastExecution.errorCode = 'no_speech';
        addMessage({ text: NO_SPEECH_CLIP_MESSAGE });
        return `Failed to generate captions: ${NO_SPEECH_CLIP_MESSAGE}. 0 caption lines. Nothing was changed.`;
      }
      addMessage({ text: 'Error generating captions: ' + error.message });
      return 'Failed to generate captions: ' + error.message;
    }
  },

  // Re-style the existing captions (font, size, position) without redoing anything.
  style_captions: async (args, inputVideoFileData) => restyleCaptions(args, inputVideoFileData),

  // Audio-in, captions-out: transcription runs on the server or in the browser; the burn happens on export.
  lyric_captions: async (args, inputVideoFileData, setVideoFileData, addMessage) => {
    let streaming = false;
    // Plain speech is logged from its very first step (before the status check, consent and decode).
    const clog = args?.mode !== 'lyrics' ? createClientLog({ headers: sampleAuthHeaders() }) : null;
    clog?.attach();
    clog?.env();
    clog?.log('tool_start', { lang: String(args?.target_language || '').slice(0, 12), bytes: inputVideoFileData?.byteLength });
    try {
      // Same rule as generate_captions: never burn on top of burned captions.
      const { bytes: videoFileData, replacing } = captionSourceFor(inputVideoFileData);
      if ((currentFileMimeType || '').startsWith('image/')) throw new Error('Lyric captions are not supported for photos');
      if (!args?.target_language) throw new Error('target_language is required');
      // Plain speech ("add captions in Chinese") streams to realtime STT when the server has it; songs
      // (mode "lyrics") keep the upload-based flow that looks the lyrics up.
      const available = args.mode !== 'lyrics' && await streamingAvailable({ headers: sampleAuthHeaders() });
      clog?.log('status_check', { available: Boolean(available) });
      if (available) {
        streaming = true;
        try {
          return await streamingCaptionsInBrowser(args, videoFileData, replacing, setVideoFileData, addMessage, clog);
        } catch (err) {
          // Streaming could not even start (token refused, socket never accepted, nothing answered):
          // fall back to the upload-based flow, which asks before uploading the audio.
          if (!canFallBackToUpload(err)) throw err;
          clog?.log('fallback_upload', { code: err?.code });
          streaming = false;
        }
      }
      return await lyricCaptionsInBrowser(args, videoFileData, replacing, setVideoFileData, addMessage);
    } catch (error) {
      if (error?.code === 'cancelled') throw error;
      clog?.log('tool_fail', { code: error?.code, name: error?.name });
      // One short message for the user (never "Job not found"); the model is told to say just that.
      const friendly = streaming || error instanceof StreamingCaptionsError ? friendlyStreamingError(error) : friendlyLyricCaptionsError(error);
      addMessage({ text: friendly, retry: isRetryable(error) });
      return `Failed to create lyric captions${error.code ? ` (${error.code})` : ''}. Nothing was changed. Reply to the user with exactly this message and nothing else (no apology, no extra explanation): "${friendly}"`;
    } finally {
      clog?.detach();
    }
  },

  // The generic fallback of the in-browser editor: one validated FFmpeg command, run in ffmpeg.wasm.
  run_ffmpeg: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const { data, format } = await engine.runCliCommand(args?.command, videoFileData, currentFileMimeType, await loadCapabilityCatalog());
      lastExecution.executedOn = 'browser';
      const mimeType = CLI_MIME_TYPES[format] || 'application/octet-stream';
      if (mimeType.startsWith('video/')) setVideoFileData(data);
      const explanation = typeof args.explanation === 'string' && args.explanation.trim() ? args.explanation.trim() : args.command;
      addMessage({ text: `Processed with FFmpeg: ${explanation}`, videoUrl: URL.createObjectURL(new Blob([data], { type: mimeType })), mimeType });
      return `FFmpeg command ran successfully (${args.command}).`;
    } catch (error) {
      lastExecution.errorCode = lastExecution.errorCode || error?.code || null;
      addMessage({ text: 'Error running FFmpeg: ' + error.message });
      return 'Failed to run FFmpeg: ' + error.message;
    }
  },

  ffmpeg_cli: async (args, videoFileData, setVideoFileData, addMessage) => {
    const authHeaders = ffmpegCliAuthHeaders();
    try {
      const { action, ...params } = args || {};
      if (action === 'discover' || action === 'plan') {
        const response = await fetch('/api/ffmpeg-cli', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', ...authHeaders },
          body: JSON.stringify({ action, ...params })
        });
        const body = await response.json().catch(() => ({}));
        if (!response.ok && !body.errors) throw new Error(body.error || 'FFmpeg CLI request failed');
        return JSON.stringify(body);
      }
      if (action !== 'run') throw new Error('action must be discover, plan or run');

      return await runFfmpegOnServer(params, videoFileData, setVideoFileData, addMessage, authHeaders);
    } catch (error) {
      addMessage({ text: 'Error running FFmpeg: ' + error.message });
      return 'Failed to run FFmpeg: ' + error.message;
    }
  },

  // target.clipId edits that clip, not whichever clip happens to be open: the
  // edited copy becomes the open clip, like any other edit result.
  apply_effect: async (args, videoFileData, setVideoFileData, addMessage, project) => {
    try {
      const resolved = resolveApplyEffect(args || {});
      const callArgs = { ...resolved.args };
      if (resolved.range) callArgs.range = resolved.range;
      const note = Object.keys(resolved.clamped).length
        ? ` (clamped ${Object.entries(resolved.clamped).map(([name, span]) => `${name} ${span.from}→${span.to}`).join(', ')})`
        : '';
      const label = `${resolved.summary}${note}`;
      const clips = typeof project?.listClips === 'function' ? project.listClips() : [];
      const entry = { effect: resolved.effect, operation: resolved.operation, args: callArgs, range: resolved.range };

      const applyToBytes = async (sourceBytes, sourceLabel) => {
        const base = ledgerBaseFor(sourceBytes);
        const stack = [...ledgerStackFor(sourceBytes), entry];
        const data = await renderEffectStack(base, stack);
        effectLedger = { base, rendered: data, stack };
        setVideoFileData(data);
        const resultType = (lastResultContentType || 'video/mp4').split(';')[0].trim();
        addMessage({ text: `Processed video (${sourceLabel}):`, videoUrl: URL.createObjectURL(new Blob([data], { type: resultType })), mimeType: resultType });
        return data;
      };

      if (resolved.target.scope === 'project' && clips.length > 1 && typeof project?.loadClips === 'function') {
        const loaded = await project.loadClips(clips.map(clip => clip.id));
        let openResult = null;
        let openLedger = null;
        for (let i = 0; i < clips.length; i += 1) {
          const data = await applyToBytes(loaded[i].bytes, `${label} on ${clips[i].label || clips[i].id}`);
          if (loaded[i].bytes === videoFileData) {
            openResult = data;
            openLedger = { base: effectLedger.base, rendered: effectLedger.rendered, stack: effectLedger.stack.slice() };
          }
        }
        if (openResult) {
          setVideoFileData(openResult);
          if (openLedger) effectLedger = openLedger;
        }
        return `${label} applied successfully to all ${clips.length} clips.`;
      }

      const clipId = resolved.target.scope === 'clip' ? String(resolved.target.clipId) : null;
      if (clipId && clips.length && typeof project?.loadClips === 'function') {
        const clip = clips.find(item => String(item.id) === clipId);
        if (!clip) throw Object.assign(new Error(`clip ${clipId} is not in the clips list; use one of: ${clips.map(item => item.id).join(', ')}`), { code: 'invalid_arguments' });
        const [loaded] = await project.loadClips([clip.id]);
        await applyToBytes(loaded.bytes, `${label} on ${clip.label || clip.id}`);
        return `${label} applied successfully on ${clip.label || clip.id}.`;
      }

      await applyToBytes(videoFileData, label);
      return `${label.charAt(0).toUpperCase()}${label.slice(1)} applied successfully.`;
    } catch (error) {
      lastExecution.errorCode = lastExecution.errorCode || error?.code || null;
      addMessage({ text: 'Error applying effect: ' + error.message });
      return 'Failed to apply effect: ' + error.message;
    }
  },

  clear_effect: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const resolved = resolveClearEffect(args || {});
      if (!effectLedger.stack.length || (effectLedger.rendered && videoFileData !== effectLedger.rendered && videoFileData !== effectLedger.base)) {
        throw new Error('no tracked effects to remove from the current clip');
      }
      const nextStack = effectLedger.stack.filter((entry) => {
        if (resolved.effect && entry.effect !== resolved.effect) return true;
        if (resolved.range) {
          if (!entry.range) return true;
          return !rangesOverlap(entry.range, resolved.range);
        }
        return false;
      });
      if (nextStack.length === effectLedger.stack.length) {
        throw new Error(resolved.effect ? `effect ${resolved.effect} is not on the current clip` : 'no matching effects to clear');
      }
      const data = nextStack.length ? await renderEffectStack(effectLedger.base, nextStack) : effectLedger.base;
      effectLedger = { base: effectLedger.base, rendered: data, stack: nextStack };
      setVideoFileData(data);
      const resultType = (lastResultContentType || 'video/mp4').split(';')[0].trim();
      addMessage({
        text: resolved.effect ? `Cleared ${resolved.effect} and re-rendered the clip:` : 'Cleared effects and restored the clip:',
        videoUrl: URL.createObjectURL(new Blob([data], { type: resultType })),
        mimeType: resultType,
      });
      return resolved.effect ? `Cleared ${resolved.effect} and re-rendered the clip.` : 'Cleared effects and re-rendered the clip.';
    } catch (error) {
      lastExecution.errorCode = lastExecution.errorCode || error?.code || null;
      addMessage({ text: 'Error clearing effect: ' + error.message });
      return `Failed to clear effect: ${error.message}. Nothing was changed.`;
    }
  },

  [STABILIZE_VIDEO_TOOL_NAME]: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const data = await processMedia('stabilize_video', args || {}, videoFileData);
      setVideoFileData(data);
      addMessage({ text: 'Processed video (stabilized):', videoUrl: URL.createObjectURL(new Blob([data], { type: 'video/mp4' })), mimeType: 'video/mp4' });
      return 'Video stabilized successfully.';
    } catch (error) {
      addMessage({ text: 'Error stabilizing video: ' + error.message });
      return 'Failed to stabilize video: ' + error.message;
    }
  },

  [REMOVE_SILENCES_TOOL_NAME]: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const options = silenceCutOptions(args || {});
      const mimeType = currentFileMimeType || 'video/mp4';
      const total = await probeDurationSeconds(videoFileData, mimeType);
      if (total === null) throw new Error('The clip length could not be measured, so silences cannot be removed safely');
      let log = '';
      try {
        log = await engine.captureAnalysisLog(videoFileData, mimeType, ({ input }) => [
          '-hide_banner', '-nostdin', '-i', input, '-af', silenceDetectFilter(options), '-vn', '-f', 'null', '-',
        ]);
        lastExecution.executedOn = 'browser';
      } catch (error) {
        if (!['unsupported_in_browser', 'wasm_load_failed', 'wasm_timeout'].includes(error?.code)) throw error;
        const data = await processVideoOnServer('remove_silences', args || {}, videoFileData);
        setVideoFileData(data);
        addMessage({ text: 'Processed video (silences removed):', videoUrl: URL.createObjectURL(new Blob([data], { type: 'video/mp4' })), mimeType: 'video/mp4' });
        return 'Removed silent gaps and joined the remaining parts.';
      }
      const parsed = parseSilenceDetectLog(log);
      const silences = parsed.ranges.slice();
      if (parsed.openStart != null) silences.push({ start: parsed.openStart, end: total });
      const keep = silenceRangesToKeepRanges(silences, total, options);
      if (keepRangesAreWholeClip(keep, total)) {
        return 'No silent gaps long enough to cut; the clip was left unchanged.';
      }
      const parts = [];
      for (const segment of keep) {
        parts.push(await processMedia('trim_video', { start: segment.start, end: segment.end, precise: true }, videoFileData));
      }
      let data = parts[0];
      if (parts.length > 1) {
        data = await engine.concatClips(parts.map(bytes => ({ bytes, mimeType: lastResultContentType || mimeType })));
      }
      const expected = keep.reduce((sum, s) => sum + (s.end - s.start), 0);
      const actual = await probeDurationSeconds(data, lastResultContentType || mimeType);
      const mismatch = durationMismatch(actual, expected, { floor: 1.5, ratio: 0.08 });
      if (mismatch) {
        throw new Error(`the result is ${round1(mismatch.actual)}s but the kept parts add up to ${round1(mismatch.expected)}s`);
      }
      setVideoFileData(data);
      addMessage({ text: 'Processed video (silences removed):', videoUrl: URL.createObjectURL(new Blob([data], { type: lastResultContentType || 'video/mp4' })), mimeType: lastResultContentType || 'video/mp4' });
      return `Removed silent gaps and joined the remaining parts${actual !== null ? ` (${round1(actual)}s)` : ''}.`;
    } catch (error) {
      addMessage({ text: 'Error removing silences: ' + error.message });
      return 'Failed to remove silences: ' + error.message;
    }
  },

  list_effects: async (args, _videoFileData, _setVideoFileData, addMessage) => {
    try {
      const effects = listEffects({ category: args?.category });
      addMessage({ text: `Effects: ${effects.map(effect => effect.id).join(', ')}` });
      return JSON.stringify({ effects });
    } catch (error) {
      addMessage({ text: 'Error listing effects: ' + error.message });
      return 'Failed to list effects: ' + error.message;
    }
  },

  // The chat loop runs this as one transaction (see clientTurn). This entry
  // exists so a direct call still applies the steps in order and restores the
  // file if a later step fails.
  save_edit_branch: async (args, videoFileData, setVideoFileData, addMessage, project) => {
    try {
      const branch = await editBranchesClient.saveBranch({
        bytes: videoFileData,
        project,
        name: args?.name,
        steps: args?.steps,
        citedEvidenceIds: args?.citedEvidenceIds,
        summary: args?.summary,
        parentBranchId: args?.parentBranchId,
      });
      lastExecution = { executedOn: 'server', errorCode: null };
      const text = `Saved edit branch ${branch.id} "${branch.name}" (${branch.plan.steps.length} step${branch.plan.steps.length === 1 ? '' : 's'}) for this clip.`;
      addMessage({ text });
      return text;
    } catch (error) {
      lastExecution = { executedOn: 'server', errorCode: error?.code || null };
      addMessage({ text: 'Error saving edit branch: ' + error.message });
      return 'Failed to save edit branch: ' + error.message;
    }
  },

  list_edit_branches: async (args, videoFileData, setVideoFileData, addMessage, project) => {
    try {
      const { branches, baseFingerprint } = await editBranchesClient.listBranches({ bytes: videoFileData, project });
      lastExecution = { executedOn: 'server', errorCode: null };
      const text = formatBranchList(branches, baseFingerprint);
      addMessage({ text });
      return text;
    } catch (error) {
      lastExecution = { executedOn: 'server', errorCode: error?.code || null };
      addMessage({ text: 'Error listing edit branches: ' + error.message });
      return 'Failed to list edit branches: ' + error.message;
    }
  },

  compare_edit_branches: async (args, videoFileData, setVideoFileData, addMessage) => {
    try {
      const diff = await editBranchesClient.compareBranches({ leftId: args?.leftId, rightId: args?.rightId });
      lastExecution = { executedOn: 'server', errorCode: null };
      const text = formatBranchDiff(diff);
      addMessage({ text });
      return text;
    } catch (error) {
      lastExecution = { executedOn: 'server', errorCode: error?.code || null };
      addMessage({ text: 'Error comparing edit branches: ' + error.message });
      return 'Failed to compare edit branches: ' + error.message;
    }
  },

  switch_edit_branch: async (args, videoFileData, setVideoFileData, addMessage, project) => {
    const snapshot = videoFileData;
    try {
      const loaded = await editBranchesClient.loadBranchForSwitch({
        bytes: videoFileData,
        project,
        branchId: args?.branchId,
      });
      let current = loaded.baseBytes;
      const setCurrent = (next) => {
        current = next;
        setVideoFileData(next);
      };
      setCurrent(loaded.baseBytes);
      const result = await runEditPlan({ steps: loaded.branch.plan.steps }, {
        allowTool: (name) => name !== 'run_edit_plan' && name !== 'switch_edit_branch' && typeof toolFunctions[name] === 'function',
        runStep: async (tool, stepArgs) => {
          const text = await toolFunctions[tool](stepArgs, current, setCurrent, addMessage);
          if (!text || /^Failed\b/i.test(String(text))) {
            return { ok: false, error: 'failed', message: String(text || 'failed') };
          }
          return { ok: true, output: { message: String(text) } };
        },
      });
      if (!result.ok) {
        setVideoFileData(snapshot);
        lastExecution = { executedOn: 'browser', errorCode: result.error || 'failed' };
        return `Failed: ${result.message || 'the branch plan failed'}. Nothing was changed.`;
      }
      noteEditPlanApplied(loaded.branch.plan.steps, loaded.fingerprint);
      lastExecution = { executedOn: 'browser', errorCode: null };
      const text = `Switched to edit branch ${loaded.branch.id} "${loaded.branch.name}" and replayed ${loaded.branch.plan.steps.length} step${loaded.branch.plan.steps.length === 1 ? '' : 's'}.`;
      addMessage({ text });
      return text;
    } catch (error) {
      setVideoFileData(snapshot);
      lastExecution = { executedOn: error?.code === 'fingerprint_mismatch' ? 'browser' : 'server', errorCode: error?.code || null };
      addMessage({ text: 'Error switching edit branch: ' + error.message });
      return 'Failed to switch edit branch: ' + error.message;
    }
  },

  run_edit_plan: async (args, videoFileData, setVideoFileData, addMessage) => {
    const snapshot = videoFileData;
    let current = videoFileData;
    const setCurrent = (next) => {
      current = next;
      setVideoFileData(next);
    };
    const result = await runEditPlan(args, {
      allowTool: (name) => name !== 'run_edit_plan' && typeof toolFunctions[name] === 'function',
      runStep: async (tool, stepArgs) => {
        const text = await toolFunctions[tool](stepArgs, current, setCurrent, addMessage);
        if (!text || /^Failed\b/i.test(String(text))) {
          return { ok: false, error: 'failed', message: String(text || 'failed') };
        }
        return { ok: true, output: { message: String(text) } };
      },
    });
    if (!result.ok) {
      setCurrent(snapshot);
      return `Failed: ${result.message || 'the edit plan failed'}`;
    }
    try {
      noteEditPlanApplied(args?.steps, await fingerprintBytes(snapshot));
    } catch {
      noteEditPlanApplied(args?.steps);
    }
    return 'Applied the edit plan.';
  },

};
