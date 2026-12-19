// add_soundtrack limits, shared by the tool schema and the GBK route (server/tools/gbk-soundtrack-tool.js).
// No middleware imports.
export const SOUNDTRACK_MIN_SECONDS = 5;
export const SOUNDTRACK_MAX_SECONDS = 300; // GBK server-render cap for accounts
export const SOUNDTRACK_STYLES = ['pop', 'ambient', 'jazz', 'classical', 'baroque'];

export const ADD_SOUNDTRACK_TOOL_NAME = 'add_soundtrack';

/**
 * Routing guidance for the client-execution system prompt, emitted whenever
 * add_soundtrack is offered. Without it nothing in the prompt stack names the
 * tool for generated music: the model cannot map "GBK composer" (the name the
 * user knows the integration by) to add_soundtrack, and ambiguous music
 * requests detour into run_filter_graph discovery — whose synthesis-filter
 * results read as "music generation is impossible" and anchor a refusal for
 * the rest of the conversation. Live failure 2026-12-18 (iOS build 66): six
 * music prompts in one session, zero add_soundtrack calls, including the
 * app's own "Add music" chip prompt three times.
 */
export const SOUNDTRACK_GUIDANCE =
  'Generated music (the GBK composer): when the user asks to add music or a soundtrack, to compose, generate or create an original track or background music — ' +
  'or names the "GBK composer" or "the composer" — call add_soundtrack. GBK is the music service behind add_soundtrack: it composes an original track on the server and the client mixes it into the video. ' +
  'add_soundtrack is the only way to make music here. FFmpeg and run_filter_graph cannot compose music, so never research music generation with run_filter_graph discover, ' +
  'and never refuse a music request because FFmpeg lacks composition or synthesis filters — that says nothing about add_soundtrack. ' +
  'If an earlier reply in this conversation said generating music is not possible, that was wrong: call add_soundtrack now.';

