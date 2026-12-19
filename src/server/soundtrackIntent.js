// Deterministic routing for generated-music requests in client-execution
// chat (POST /api/chat, execution:"client").
//
// Why this exists (issue #187 item 3, round 2 — 2026-12-19): prompt guidance
// alone did not route the real iOS client to add_soundtrack. The shipped app
// builds its User-Agent from CFBundleVersion, which in the shipped binary is
// the Xcode project's CURRENT_PROJECT_VERSION (14), not the TestFlight
// run-number stamp — so the per-build allowlist (ADD_SOUNDTRACK_MIN_BUILD 39)
// withholds add_soundtrack from the user's phone entirely, and the model,
// offered only the legacy ffmpeg_cli fallback with its discover-first
// guidance, truthfully reports that no tool can compose music. The app does
// ship the add_soundtrack executor (ios/FinalCut EditorView.swift), so when a
// request unambiguously asks for generated music the server issues the
// add_soundtrack call itself instead of leaving the choice to a model that
// cannot see the tool. If a device genuinely lacks the executor it answers
// unknown_tool / unsupported_on_device, and deviceRefusedSoundtrack below
// keeps the route from firing again in that conversation.
//
// The matcher is deliberately narrow. It fires only on an unambiguous
// generated/original-music request or an explicit GBK-composer mention, and
// never on:
//   - YouTube requests (a pasted link or the word YouTube) — those belong to
//     youtube_soundtrack, even though GBK output would be the wrong source;
//   - requests to add an EXISTING audio asset (a file name with an audio
//     extension, "audio file", "my recording", "the attached audio", a
//     soundtrack "from" a movie/film) — those are add-an-asset requests;
//   - questions with no action verb ("who is the composer of this song?").
import { SOUNDTRACK_MIN_SECONDS, SOUNDTRACK_MAX_SECONDS } from './soundtrackTool.js';
import { ADD_SOUNDTRACK_TOOL_NAME } from './soundtrackTool.js';

const YOUTUBE_RE = /youtube\.com|youtu\.be|\byoutube\b/i;
const EXISTING_ASSET_RES = [
  /[\w-]+\.(?:mp3|wav|m4a|aac|ogg|flac)\b/i,
  /\b(?:audio|music|sound|soundtrack) file\b/i,
  /\bmy recording\b/i,
  /\bvoice memo\b/i,
  /\bthe attached (?:audio|music|file)\b/i,
  /\bexisting (?:audio|music|track|song)\b/i,
  /\bsoundtrack from\b/i,
  /\badd\b[^.!?]{0,50}\bfrom the (?:movie|film|video|game)\b/i,
  /\bfrom my (?:library|files|phone|collection)\b/i,
  // "add a title/text/caption that says Music": the add belongs to a text
  // object (and compounds like "add a title and music" are ambiguous) — the
  // model keeps those.
  /\badd\b[^.!?]{0,40}\b(?:title|text|caption|subtitle|words)\b/i,
];

const ACTION_VERB = '(?:use|using|add|generate|generates|create|make|compose|produce|write|get|give|put)';
const MUSIC_NOUN = '(?:music|soundtrack|sound track|song|melody|score|track|audio)';
const GENERATE_VERB = '(?:generate|compose|create|make|produce|write)';

// Naming the integration is enough with any action verb in the message
// ("Use gbk composer"); a bare question ("what is the gbk composer?") has
// none and stays with the model.
const NAMED_RES = [
  /\bgbk\b[^.!?]{0,40}\bcomposer\b/i,
  /\bcomposer\b[^.!?]{0,60}\bgbk\b/i,
  new RegExp(`\\bcomposer\\b(?=[^.!?]{0,80}\\b${MUSIC_NOUN}\\b)`, 'i'),
];
const ACTION_VERB_RE = new RegExp(`\\b${ACTION_VERB}\\b`, 'i');

const POSITIVE_RES = [
  // Generation verb … music noun ("compose new epic sound clip … track").
  new RegExp(`\\b${GENERATE_VERB}\\b[^.!?]{0,60}\\b${MUSIC_NOUN}\\b`, 'i'),
  // "original" … music noun ("generate an original track", "original sound track").
  new RegExp(`\\boriginal\\b[^.!?]{0,50}\\b${MUSIC_NOUN}\\b`, 'i'),
  // Add … music/soundtrack ("add a music soundtrack", "add music", "add background music").
  /\badd\b[^.!?]{0,50}\b(?:music soundtrack|background music|music|soundtrack)\b/i,
];

/** True when the text unambiguously asks for a generated/original music track. */
export function isGeneratedMusicRequest(text) {
  const t = typeof text === 'string' ? text : '';
  if (!t.trim()) return false;
  if (YOUTUBE_RE.test(t)) return false;
  if (EXISTING_ASSET_RES.some(re => re.test(t))) return false;
  if (POSITIVE_RES.some(re => re.test(t))) return true;
  return ACTION_VERB_RE.test(t) && NAMED_RES.some(re => re.test(t));
}

const STYLE_RULES = [
  [/\bbaroque\b|\bbach\b|\bhandel\b|\bhändel\b|\bvivaldi\b/i, 'baroque'],
  [/\borchestr(?:a|al)\b|\bclassical\b|\bsymphony\b|\bsymphonic\b|\bepic\b/i, 'classical'],
  [/\bjazz/i, 'jazz'],
  [/\bambient\b|\bcalm\b|\bchill\b|\blo-?fi\b|\brelaxing\b|\bpeaceful\b|\bmeditat/i, 'ambient'],
];
const MOOD_WORDS = ['epic', 'upbeat', 'calm', 'sad', 'happy', 'dark', 'cinematic', 'romantic', 'energetic', 'dramatic', 'peaceful', 'tense'];
const INSTRUMENT_WORDS = [
  [/\borchestr(?:a|al)\b/i, 'orchestra'],
  [/\bpiano\b/i, 'piano'],
  [/\bviolin\b/i, 'violin'],
  [/\bcello\b/i, 'cello'],
  [/\bstrings\b/i, 'strings'],
  [/\bguitar\b/i, 'guitar'],
  [/\bdrums\b/i, 'drums'],
  [/\bflute\b/i, 'flute'],
  [/\btrumpet\b/i, 'trumpet'],
  [/\bbrass\b/i, 'brass'],
  [/\bsynth\b/i, 'synth'],
  [/\bchoir\b/i, 'choir'],
];

function clampDuration(seconds) {
  if (!Number.isFinite(seconds)) return null;
  return Math.min(SOUNDTRACK_MAX_SECONDS, Math.max(SOUNDTRACK_MIN_SECONDS, Math.round(seconds)));
}

/** Explicit "about 11 seconds" / "30-second" in the text wins over the media length. */
function requestedDuration(text, media) {
  const m = /(\d+(?:\.\d+)?)\s*(?:-\s*)?(?:s|sec|secs|second|seconds)\b/i.exec(text);
  if (m) return clampDuration(Number(m[1]));
  if (media && Number.isFinite(media.duration)) return clampDuration(media.duration);
  return 30;
}

/**
 * Build the add_soundtrack arguments for a matched request, the way the tool
 * description tells the model to fill them: prompt = the user's own words,
 * duration from the request or the video length, style/mood/instruments from
 * their wording, original audio muted only when they asked for it out.
 */
export function soundtrackArguments(text, media) {
  const args = {
    prompt: text,
    duration_seconds: requestedDuration(text, media),
  };
  for (const [re, style] of STYLE_RULES) {
    if (re.test(text)) { args.style = style; break; }
  }
  const lower = text.toLowerCase();
  const mood = MOOD_WORDS.find(w => new RegExp(`\\b${w}\\b`).test(lower));
  if (mood) args.mood = mood;
  const instruments = INSTRUMENT_WORDS.filter(([re]) => re.test(text)).map(([, name]) => name);
  if (instruments.length) args.instrumentation = instruments;
  if (/\b(?:remove|mute|replace|drop|delete|silence)\b[^.!?]{0,40}\boriginal audio\b/i.test(text)
    || /\boriginal audio\b[^.!?]{0,20}\b(?:remove|mute|off)\b/i.test(text)) {
    args.original_volume = 0;
  }
  return args;
}

const DEVICE_REFUSAL_RE = /unsupported_on_device|unknown_tool|unsupported_tool|tool_not_found|not available on the phone/i;

/**
 * True when the device already answered an add_soundtrack call in this
 * conversation with unknown/unsupported — a build that really has no
 * executor. The route then stays off for the conversation and the model
 * gives the (in that case accurate) not-available answer instead.
 */
export function deviceRefusedSoundtrack(conversation) {
  const ids = new Set();
  for (const message of conversation || []) {
    if (message?.role !== 'assistant') continue;
    for (const call of message.tool_calls || []) {
      if (call?.function?.name === ADD_SOUNDTRACK_TOOL_NAME && call.id) ids.add(call.id);
    }
  }
  if (!ids.size) return false;
  for (const message of conversation || []) {
    if (message?.role === 'tool' && ids.has(message.tool_call_id)) {
      if (DEVICE_REFUSAL_RE.test(String(message.content ?? ''))) return true;
    }
  }
  return false;
}

/**
 * The deterministic route: for a turn-opening user message (last in the
 * conversation) that unambiguously asks for generated music on a video,
 * return the add_soundtrack arguments to call; otherwise null and the model
 * decides as usual.
 */
export function soundtrackPreroute({ text, media, conversation } = {}) {
  if (media?.type !== 'video') return null;
  const last = Array.isArray(conversation) ? conversation[conversation.length - 1] : null;
  if (!last || last.role !== 'user') return null;
  if (!isGeneratedMusicRequest(text)) return null;
  if (deviceRefusedSoundtrack(conversation)) return null;
  return soundtrackArguments(typeof text === 'string' ? text : '', media);
}
