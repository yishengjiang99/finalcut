// iOS-only tool: read what is spoken and answer in chat.
// Not in src/tools.js — the web editor never sees it. The device runs the same
// on-device caption transcription as generate_captions (OnDeviceCaptioner) and
// returns the text. It does not burn captions or change the video.
// Offered from READ_SPEECH_MIN_BUILD in iosToolAllowlist.js.

export const READ_SPEECH_TOOL_NAME = 'read_speech';

/** Appended to the iOS system prompt when read_speech is actually offered. */
export const SPEECH_ANSWER_GUIDANCE =
  'When the user asks what is spoken in the video — print or show the words or a transcript, summarize the speech, ' +
  'find when a phrase is said, translate the speech as text, or copy, share, or export the transcript — call read_speech and answer from its result. ' +
  'Never say you cannot hear, access, or transcribe the audio. ' +
  'read_speech does not change the video and does not add captions. ' +
  'Call generate_captions or lyric_captions only when the user wants captions or subtitles added onto the video. ' +
  'Speaker labels are not available; do not invent who is speaking.';

export const READ_SPEECH_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: READ_SPEECH_TOOL_NAME,
    description: 'Read the words spoken in the video and return the transcript with timestamps. ' +
      'Does not add captions and does not change the video. ' +
      'Call this for any question about the speech: print or show the transcript, summarize what is said, ' +
      'find when a phrase is spoken, translate the speech as text, or copy, share, or export the transcript as .txt or .srt. ' +
      'Never say you cannot hear, access, or transcribe the audio — call this instead. ' +
      'Do not call generate_captions or lyric_captions for these questions; those add captions onto the video. ' +
      'Set task to transcript, summary, find, translate, or export. ' +
      'For find, put the phrase in query (the app seeks the preview to that time). ' +
      'For translate, set target_language (Chinese is "zh-Hans") — the reply is translated text, not burned captions. ' +
      'For export, set format to txt, srt, or share. ' +
      'Answer from the transcript in the result. Speaker labels are not available; say so if the user asks who is speaking. ' +
      'Videos only — not supported for photos.',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        task: Object.freeze({
          type: 'string',
          enum: Object.freeze(['transcript', 'summary', 'find', 'translate', 'export']),
          description: 'transcript (print the words), summary, find (locate a phrase), translate (text only), or export (txt/srt/share).',
          default: 'transcript',
        }),
        query: Object.freeze({
          type: 'string',
          description: 'For task "find": the phrase to locate, without surrounding quotes.',
        }),
        target_language: Object.freeze({
          type: 'string',
          description: 'For task "translate": language of the text reply. Chinese is "zh-Hans" unless they ask for Traditional ("zh-Hant").',
        }),
        format: Object.freeze({
          type: 'string',
          enum: Object.freeze(['txt', 'srt', 'share']),
          description: 'For task "export": txt, srt, or share (both, plus copy).',
        }),
        timestamps: Object.freeze({
          type: 'boolean',
          description: 'For task "transcript": true when the user asked for timestamps.',
          default: false,
        }),
        copy: Object.freeze({
          type: 'boolean',
          description: 'For task "export": true when the user asked to copy the transcript.',
          default: false,
        }),
      }),
      required: Object.freeze([]),
    }),
  }),
});

export const IOS_SPEECH_TOOLS = Object.freeze([READ_SPEECH_TOOL]);
