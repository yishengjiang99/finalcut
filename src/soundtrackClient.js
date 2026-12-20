// Browser client for Phase C adaptive soundtrack scoring in the web editor.
// Mood presets map onto the existing GBK soundtrack styles. Scoring goes
// through POST /api/skills/adaptive_score_brief/invoke; the WAV comes from
// POST /api/soundtrack/generate. Mix and ducking stay injectable so unit
// tests never spawn ffmpeg.

import { readProgressStream } from './progressStream.js';
import { humanizeSoundtrackError } from './server/soundtrackErrors.js';
import {
  SOUNDTRACK_MAX_SECONDS,
  SOUNDTRACK_MIN_SECONDS,
  SOUNDTRACK_STYLES,
} from './server/soundtrackTool.js';

export const DEFAULT_SOUNDTRACK_MOOD = 'upbeat';
export const DEFAULT_DUCK_UNDER_SPEECH = true;
export const ADAPTIVE_SCORE_SKILL_ID = 'adaptive_score_brief';
export const SOUNDTRACK_GENERATE_PATH = '/api/soundtrack/generate';

export const SOUNDTRACK_MOOD_PRESETS = Object.freeze([
  Object.freeze({
    id: 'upbeat',
    label: 'Upbeat',
    hint: 'Bright and driving',
    bpm: 120,
    energy: 0.82,
    style: 'pop',
    mood: 'upbeat',
  }),
  Object.freeze({
    id: 'cinematic',
    label: 'Cinematic',
    hint: 'Wide and scored',
    bpm: 90,
    energy: 0.55,
    style: 'classical',
    mood: 'cinematic',
  }),
  Object.freeze({
    id: 'lofi',
    label: 'Lo-fi',
    hint: 'Warm and laid-back',
    bpm: 84,
    energy: 0.38,
    style: 'jazz',
    mood: 'lo-fi',
  }),
  Object.freeze({
    id: 'dramatic',
    label: 'Dramatic',
    hint: 'Tense and bold',
    bpm: 72,
    energy: 0.7,
    style: 'baroque',
    mood: 'dramatic',
  }),
  Object.freeze({
    id: 'ambient',
    label: 'Ambient',
    hint: 'Soft and spacious',
    bpm: 70,
    energy: 0.24,
    style: 'ambient',
    mood: 'quiet',
  }),
]);

const PRESET_BY_ID = new Map(SOUNDTRACK_MOOD_PRESETS.map((preset) => [preset.id, preset]));
const PRESET_BY_LABEL = new Map(SOUNDTRACK_MOOD_PRESETS.map((preset) => [preset.label.toLowerCase(), preset]));

const INTERNAL_JARGON = /expectedRevision|STALE_REVISION|does not match current revision|re-read the composition/i;
const JSON_BLOB = /^\s*[{[]|"error"\s*:|"code"\s*:|"ok"\s*:/;
const RELOAD_ADVICE = /\b(?:please\s+)?(?:reload|refresh|reopen)\s+(?:the\s+)?(?:editor|page|tab|app|browser)\b/i;

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function isFiniteNumber(n) {
  return typeof n === 'number' && Number.isFinite(n);
}

export function isSoundtrackMood(value) {
  const key = String(value || '').trim().toLowerCase();
  return PRESET_BY_ID.has(key) || PRESET_BY_LABEL.has(key);
}

export function soundtrackMoodPreset(value) {
  const key = String(value || '').trim().toLowerCase();
  return PRESET_BY_ID.get(key) || PRESET_BY_LABEL.get(key) || PRESET_BY_ID.get(DEFAULT_SOUNDTRACK_MOOD);
}

export function isVideoClip({ mimeType, isAudio } = {}) {
  if (isAudio) return false;
  const mime = String(mimeType || '').toLowerCase();
  if (mime.startsWith('audio/') || mime.startsWith('image/')) return false;
  return mime.startsWith('video/') || mime === '';
}

export function generateSoundtrackDisabledReason({ busy = false, isVideo = false, hasClip = false } = {}) {
  if (!hasClip) return 'Add a video clip to generate a soundtrack.';
  if (!isVideo) return 'Soundtracks work on video clips. Select a video, not audio or a photo.';
  if (busy) return 'Wait for the current edit to finish before generating a soundtrack.';
  return '';
}

export function clampSoundtrackDuration(seconds) {
  const n = Number(seconds);
  if (!Number.isFinite(n) || n <= 0) return SOUNDTRACK_MIN_SECONDS;
  return Math.round(Math.min(SOUNDTRACK_MAX_SECONDS, Math.max(SOUNDTRACK_MIN_SECONDS, n)));
}

export function clipDurationSeconds({ mediaIndex = null, probedDuration = 0, fallback = 0 } = {}) {
  if (isFiniteNumber(mediaIndex?.durationSeconds) && mediaIndex.durationSeconds > 0) {
    return round3(mediaIndex.durationSeconds);
  }
  if (isFiniteNumber(probedDuration) && probedDuration > 0) return round3(probedDuration);
  if (isFiniteNumber(fallback) && fallback > 0) return round3(fallback);
  return 0;
}

/** Speech windows as start/end only — transcript text never leaves this helper. */
export function speechIntervalsFromIndex(mediaIndex) {
  const rows = Array.isArray(mediaIndex?.transcript) ? mediaIndex.transcript : [];
  const windows = [];
  for (const segment of rows) {
    const start = Number(segment?.start);
    const end = Number(segment?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || start < 0) continue;
    windows.push({ start: round3(start), end: round3(end) });
    if (windows.length >= 20) break;
  }
  return windows;
}

export function duckingWindowsFromScore(score, fallback = []) {
  const rows = Array.isArray(score?.ducking) ? score.ducking : fallback;
  const windows = [];
  for (const window of rows || []) {
    const start = Number(window?.start);
    const end = Number(window?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start || start < 0) continue;
    const gainDb = isFiniteNumber(window?.gainDb) ? window.gainDb : -8;
    windows.push({ start: round3(start), end: round3(end), gainDb });
  }
  return windows;
}

export function gainDbToLinear(gainDb) {
  const db = isFiniteNumber(gainDb) ? gainDb : -8;
  return Math.round((10 ** (db / 20)) * 1000) / 1000;
}

/** ffmpeg volume filters that duck a music bed during speech windows. */
export function buildDuckingAudioFilter(windows = []) {
  const parts = [];
  for (const window of windows) {
    const start = Number(window?.start);
    const end = Number(window?.end);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
    const linear = gainDbToLinear(window.gainDb);
    parts.push(`volume=${linear}:enable='between(t,${round3(start)},${round3(end)})'`);
  }
  return parts.join(',');
}

export function friendlySoundtrackClientError(error, fallback = 'The soundtrack could not be added. Please try again.') {
  if (!error) return fallback;
  if (typeof error === 'string') return friendlySoundtrackClientError({ message: error }, fallback);
  const code = error.code;
  if (code === 'needs_video') return 'Soundtracks work on video clips. Select a video, then try again.';
  if (code === 'busy') return 'Wait for the current edit to finish before generating a soundtrack.';
  if (code === 'skipped_by_user') {
    return 'Clip analysis was skipped, so the soundtrack used the mood preset only.';
  }
  if (code === 'unauthenticated' || error.status === 401) {
    return 'Sign in to generate a soundtrack for this clip.';
  }
  const raw = String(error.message || error.error || '').trim();
  if (/network|failed to fetch|offline/i.test(raw)) {
    return 'Could not reach the music service. Check the connection and try again.';
  }
  const mapped = humanizeSoundtrackError(error);
  const text = String(mapped?.message || raw).trim();
  if (!text) return fallback;
  if (INTERNAL_JARGON.test(text) || JSON_BLOB.test(text) || RELOAD_ADVICE.test(text)) {
    return mapped?.message && !INTERNAL_JARGON.test(mapped.message) && !RELOAD_ADVICE.test(mapped.message)
      ? mapped.message
      : fallback;
  }
  if (/network|failed to fetch|offline/i.test(text)) {
    return 'Could not reach the music service. Check the connection and try again.';
  }
  if (text.length > 220) return fallback;
  return text;
}

export function formatScoreSummary(score, { duckUnderSpeech = DEFAULT_DUCK_UNDER_SPEECH } = {}) {
  if (!score || typeof score !== 'object') return '';
  const bits = [];
  if (isFiniteNumber(score.tempoBpm)) bits.push(`${Math.round(score.tempoBpm)} BPM`);
  if (score.style) bits.push(String(score.style));
  if (score.mood) bits.push(String(score.mood));
  const hits = Array.isArray(score.hitPoints) ? score.hitPoints.length : 0;
  if (hits) bits.push(`${hits} hit point${hits === 1 ? '' : 's'} on the cuts`);
  const ducks = Array.isArray(score.ducking) ? score.ducking.length : 0;
  if (duckUnderSpeech && ducks) {
    bits.push(`music ducked under ${ducks} speech stretch${ducks === 1 ? '' : 'es'}`);
  } else if (!duckUnderSpeech) {
    bits.push('speech ducking off');
  }
  return bits.length ? bits.join(' · ') : '';
}

export function buildSoundtrackPrompt({
  preset = DEFAULT_SOUNDTRACK_MOOD,
  customStyle = '',
  durationSeconds = 0,
} = {}) {
  const chosen = soundtrackMoodPreset(preset);
  const duration = clampSoundtrackDuration(durationSeconds);
  const note = String(customStyle || '').trim().slice(0, 180);
  const moodBit = note ? `${chosen.label} (${note})` : chosen.label;
  return `Original ${moodBit} soundtrack, about ${duration} seconds, matching this video.`;
}

export function buildSoundtrackGenerateArgs({
  preset = DEFAULT_SOUNDTRACK_MOOD,
  customStyle = '',
  durationSeconds = 0,
  score = null,
} = {}) {
  const chosen = soundtrackMoodPreset(preset);
  const style = SOUNDTRACK_STYLES.includes(score?.style) ? score.style : chosen.style;
  const tempo = isFiniteNumber(score?.tempoBpm) ? score.tempoBpm : chosen.bpm;
  const note = String(customStyle || '').trim().slice(0, 120);
  const baseMood = String(score?.mood || chosen.mood);
  const mood = (note ? `${baseMood}; ${note}` : baseMood).slice(0, 120);
  return {
    prompt: buildSoundtrackPrompt({ preset: chosen.id, customStyle: note, durationSeconds }),
    duration_seconds: clampSoundtrackDuration(score?.durationSeconds || durationSeconds),
    style,
    tempo,
    mood,
  };
}

export function buildAdaptiveScoreInput({
  mediaIndex,
  preset = DEFAULT_SOUNDTRACK_MOOD,
  customStyle = '',
} = {}) {
  const chosen = soundtrackMoodPreset(preset);
  const note = String(customStyle || '').trim().slice(0, 120);
  return {
    mediaIndex,
    includeScore: true,
    style: chosen.style,
    mood: (note ? `${chosen.mood}; ${note}` : chosen.mood).slice(0, 120),
    tempoHint: chosen.bpm,
  };
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

export async function requestAdaptiveScore({
  mediaIndex,
  preset = DEFAULT_SOUNDTRACK_MOOD,
  customStyle = '',
  fetch: fetchImpl = (...args) => fetch(...args),
  headers = () => ({}),
} = {}) {
  if (!mediaIndex) return { brief: null, score: null };
  const response = await fetchImpl(`/api/skills/${ADAPTIVE_SCORE_SKILL_ID}/invoke`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...headers(),
    },
    body: JSON.stringify({
      input: buildAdaptiveScoreInput({ mediaIndex, preset, customStyle }),
    }),
  });
  const body = await readJson(response);
  if (!response.ok || body.ok === false) {
    const error = new Error(friendlySoundtrackClientError({
      status: response.status,
      code: body.code,
      message: body.error || body.message,
    }, 'Could not score music for this clip. The soundtrack can still be generated from the mood preset.'));
    error.code = body.code || (response.status === 401 ? 'unauthenticated' : 'score_failed');
    error.status = response.status;
    throw error;
  }
  const result = body.result && typeof body.result === 'object' ? body.result : body;
  return {
    brief: result.brief || null,
    score: result.score || null,
  };
}

export async function fetchGeneratedSoundtrackBytes({
  args,
  fetch: fetchImpl = (...args) => fetch(...args),
  headers = () => ({}),
  onProgress,
} = {}) {
  const response = await fetchImpl(SOUNDTRACK_GENERATE_PATH, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'text/event-stream, audio/wav',
      ...headers(),
    },
    body: JSON.stringify(args || {}),
  });
  if (!response.ok) {
    const body = await readJson(response);
    const error = new Error(friendlySoundtrackClientError({
      status: response.status,
      code: body.code,
      message: body.error || body.message,
    }));
    error.code = body.code || 'soundtrack_failed';
    error.status = response.status;
    throw error;
  }
  const contentType = response.headers?.get?.('content-type') || '';
  if (!/text\/event-stream/.test(contentType)) {
    return new Uint8Array(await response.arrayBuffer());
  }
  const result = await readProgressStream(response, (event) => {
    if (event.type === 'progress' && event.label && typeof onProgress === 'function') {
      onProgress(event.label);
    }
  });
  return Uint8Array.from(atob(result.audioBase64 || ''), (c) => c.charCodeAt(0));
}

async function loadOrAnalyzeIndex({ bytes, mimeType, filename, loadIndex, analyzeClip }) {
  let index = null;
  if (typeof loadIndex === 'function') {
    try { index = await loadIndex(bytes); } catch { index = null; }
  }
  if (index) return index;
  if (typeof analyzeClip !== 'function') return null;
  try {
    await analyzeClip({ bytes, mimeType, filename });
  } catch (error) {
    if (error?.code === 'skipped_by_user') return null;
    return null;
  }
  if (typeof loadIndex === 'function') {
    try { return await loadIndex(bytes); } catch { return null; }
  }
  return null;
}

/**
 * Score the open clip, generate a mood-matched track, duck it under speech
 * when asked, and mix it into the video.
 */
export async function generateAndMixAdaptiveSoundtrack({
  bytes,
  mimeType,
  filename = 'clip',
  isAudio = false,
  preset = DEFAULT_SOUNDTRACK_MOOD,
  customStyle = '',
  duckUnderSpeech = DEFAULT_DUCK_UNDER_SPEECH,
  busy = false,
  loadIndex,
  analyzeClip,
  probeDuration,
  fetchGenerated = fetchGeneratedSoundtrackBytes,
  requestScore = requestAdaptiveScore,
  mixClip,
  duckTrack,
  fetch: fetchImpl,
  headers,
  onProgress,
  setVideoFileData,
  addMessage,
} = {}) {
  if (busy) {
    const error = new Error(generateSoundtrackDisabledReason({ busy: true, isVideo: true, hasClip: true }));
    error.code = 'busy';
    throw error;
  }
  if (!bytes) {
    const error = new Error('Add a video clip to generate a soundtrack.');
    error.code = 'needs_video';
    throw error;
  }
  if (!isVideoClip({ mimeType, isAudio })) {
    const error = new Error(generateSoundtrackDisabledReason({ isVideo: false, hasClip: true }));
    error.code = 'needs_video';
    throw error;
  }
  if (typeof mixClip !== 'function') {
    const error = new Error('Soundtrack mixing is not ready in this editor session.');
    error.code = 'unavailable';
    throw error;
  }

  const report = (label) => {
    if (typeof onProgress === 'function' && label) onProgress(label);
  };

  report('Analyzing clip…');
  const mediaIndex = await loadOrAnalyzeIndex({
    bytes,
    mimeType,
    filename,
    loadIndex,
    analyzeClip,
  });

  let probedDuration = 0;
  if (typeof probeDuration === 'function') {
    try { probedDuration = Number(await probeDuration(bytes, mimeType)) || 0; } catch { probedDuration = 0; }
  }
  const durationSeconds = clipDurationSeconds({ mediaIndex, probedDuration });
  if (!(durationSeconds > 0)) {
    throw new Error('Could not read this clip’s length. Nothing was changed.');
  }

  const speechIntervals = speechIntervalsFromIndex(mediaIndex);
  let score = null;
  let brief = null;
  if (mediaIndex) {
    report('Scoring music to the picture…');
    try {
      const scored = await requestScore({
        mediaIndex,
        preset,
        customStyle,
        fetch: fetchImpl,
        headers,
      });
      brief = scored?.brief || null;
      score = scored?.score || null;
    } catch (error) {
      if (error?.code === 'unauthenticated' || error?.status === 401) throw error;
      score = null;
    }
  }

  const generateArgs = buildSoundtrackGenerateArgs({
    preset,
    customStyle,
    durationSeconds: score?.durationSeconds || brief?.durationSeconds || durationSeconds,
    score,
  });

  report('Composing track…');
  const audioBytes = await fetchGenerated({
    args: generateArgs,
    fetch: fetchImpl,
    headers,
    onProgress: report,
  });
  if (!audioBytes || !audioBytes.byteLength) {
    throw new Error('The music service finished without producing a soundtrack. Please try again.');
  }

  const windows = duckUnderSpeech
    ? duckingWindowsFromScore(score, speechIntervals.map((window) => ({ ...window, gainDb: -8 })))
    : [];

  let trackBytes = audioBytes;
  if (duckUnderSpeech && windows.length && typeof duckTrack === 'function') {
    report('Ducking music under speech…');
    try {
      const ducked = await duckTrack(trackBytes, windows);
      if (ducked?.byteLength) trackBytes = ducked;
    } catch {
      // Mix still proceeds; original speech stays audible under the bed.
    }
  }

  report('Mixing into video…');
  const mixed = await mixClip({
    bytes,
    mimeType,
    audioBytes: trackBytes,
    originalVolume: duckUnderSpeech ? 1 : 0.3,
    duckUnderSpeech: Boolean(duckUnderSpeech),
    duckingWindows: windows,
  });
  if (!mixed) throw new Error('The soundtrack mix did not return a clip. Nothing was changed.');

  if (typeof setVideoFileData === 'function') setVideoFileData(mixed);
  const chosen = soundtrackMoodPreset(preset);
  const summary = formatScoreSummary(score, { duckUnderSpeech })
    || `${chosen.label} soundtrack mixed into the video.`;
  const success = duckUnderSpeech && windows.length
    ? `${chosen.label} soundtrack added and ducked under speech.`
    : `${chosen.label} soundtrack added.`;
  if (typeof addMessage === 'function') {
    const resultType = String(mimeType || 'video/mp4').split(';')[0].trim() || 'video/mp4';
    addMessage({
      text: `Processed video (adaptive soundtrack):\n${success}`,
      videoUrl: URL.createObjectURL(new Blob([mixed], { type: resultType })),
      mimeType: resultType,
    });
  }
  return {
    ok: true,
    bytes: mixed,
    score,
    brief,
    durationSeconds,
    speechIntervals,
    duckingWindows: windows,
    generateArgs,
    summary: `${success} ${summary}`.trim(),
    scoreSummary: summary,
  };
}
