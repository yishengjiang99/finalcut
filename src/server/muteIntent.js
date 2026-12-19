// Bare-mute steering for client-execution chat (POST /api/chat,
// execution:"client") — server-side mitigation for the silent-soundtrack
// defect (issue #187, diagnosis 2026-12-19).
//
// The defect is in the app: a project-wide `volume` effect — what the model
// picks for a bare "Mute audio" — sweeps EVERY audio track in a timeline
// project to the requested gain, including the Soundtrack track, and the
// zeroed track gain outlives every clip inserted into that track afterwards
// (a re-added soundtrack stays silent in preview and export). The Swift fix
// ships in the app; until builds with it are everywhere, this steering line
// keeps the model off the trigger: a bare mute / remove-original-audio
// request is routed to set_clip_original_audio (the video clips' own
// recorded audio) instead of a project-wide volume effect.
//
// The matcher is deliberately narrow, in the soundtrackIntent.js style. It
// fires only when the WHOLE message is a bare mute of the recorded audio —
// no track, clip, or level named. Anything else stays with the model
// untouched, in particular:
//   - named-track mutes ("mute the soundtrack", "mute the narration track")
//     — those are mute_audio_track / track-volume requests;
//   - explicit levels ("set the soundtrack volume to 0.5", "set the volume
//     to 50%") and relative level requests ("turn everything down",
//     "make it louder") — those are the volume tools' job;
//   - clip-specific mutes ("mute the audio in clip 2") — the timeline
//     agent instructions already target those at that clip's original
//     audio;
//   - unmutes and questions about mute state.

const NAMED_TARGET_RE = /\b(soundtrack|music|track|narration|voice ?over|background|microphone|mic)\b/i;
const LEVEL_RE = /\b(volume|louder|quieter|percent)\b|%|\b\d+(?:\.\d+)?\s*(?:db|decibels?)\b/i;
const CLIP_SPECIFIC_RE = /\bclip\s*(?:#|number|no\.?)?\s*\d+\b|\b(?:first|second|third|fourth|fifth|last)\s+clip\b|\bin\s+(?:the\s+)?clip\b/i;
const QUESTION_RE = /^\s*(?:is|was|are|why|how|what|when|did|does)\b/i;
const UNMUTE_RE = /\bunmute\b/i;

const BARE_MUTE_RES = [
  // "Mute audio" / "mute the audio" / "mute" / "mute it" / "please mute the
  // sound" / "can you mute the audio?" — optionally naming the video/clip
  // itself ("mute this video"), which still means its recorded audio.
  /^\s*(?:please\s+)?(?:can you\s+)?(?:please\s+)?mute(?:\s+it)?(?:\s+(?:the\s+)?(?:audio|sound|original\s+audio))?(?:\s+(?:this|the)\s+(?:video|clip))?\s*[.!?]?\s*$/i,
  // "remove/delete/silence the (original) audio" as the whole request.
  /^\s*(?:please\s+)?(?:can you\s+)?(?:please\s+)?(?:remove|delete|silence|kill)\s+(?:the\s+)?(?:original\s+)?(?:audio|sound)\s*[.!?]?\s*$/i,
  // "turn off the audio/sound" as the whole request.
  /^\s*(?:please\s+)?(?:can you\s+)?(?:please\s+)?turn\s+off\s+(?:the\s+)?(?:audio|sound)\s*[.!?]?\s*$/i,
];

/** True when the text is a bare mute of the video's own recorded audio. */
export function isBareMuteAudioRequest(text) {
  const t = typeof text === 'string' ? text : '';
  if (!t.trim()) return false;
  if (UNMUTE_RE.test(t)) return false;
  if (QUESTION_RE.test(t)) return false;
  if (NAMED_TARGET_RE.test(t)) return false;
  if (LEVEL_RE.test(t)) return false;
  if (CLIP_SPECIFIC_RE.test(t)) return false;
  return BARE_MUTE_RES.some(re => re.test(t));
}

export const MUTE_ORIGINAL_AUDIO_GUIDANCE =
  'MUTING THE RECORDED AUDIO: this request names no track, clip, or level, so it means the video\'s own recorded (camera) audio. Use set_clip_original_audio with enabled:false for the video clip(s). Do NOT use a project-wide volume effect (apply_effect with effect "volume", or any project volume call) for it: on the phone that sweep also zeroes independent audio tracks such as the soundtrack, and the zeroed track gain outlives any clip added to that track later, leaving re-added music silent. Named-track, named-clip, and explicit-level volume requests ("set the soundtrack volume to 0.5", "turn everything down") are unaffected by this rule — use the volume tools for those exactly as asked.';
