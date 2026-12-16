// Highlight reel (FinalCap iOS build 70+).
//
// The model calls make_highlight_reel once. The device scores the footage
// (motion, faces, audio energy, scene changes; a media index from
// analyze_media supplies scene, silence, and black intervals when one is
// already stored) and applies the chosen moments as one run_edit_plan undo.
// The tool result lists each moment and the measurements behind it. The
// model must repeat those, not invent timestamps or reasons.

import { EDIT_TARGET_SCHEMA, EDIT_RANGE_SCHEMA } from './editTarget.js';

export const HIGHLIGHT_REEL_TOOL_NAME = 'make_highlight_reel';

export const HIGHLIGHT_REEL_GUIDANCE =
  'HIGHLIGHT REEL: when the user asks for a highlight reel, a montage of the best moments, or a short cut of the best parts of long footage ' +
  '(for example "make a 30 second highlight reel"), call make_highlight_reel once. Do not also pick trims yourself. ' +
  'Pass durationSeconds for the target length (omit it for 30 seconds). Pass crossfadeSeconds (0.3 to 0.6) only when they want dissolves; omit it for hard cuts. ' +
  'Pass order "score" only when they want the strongest moments first; otherwise omit it so the reel stays in timeline order. ' +
  'Pass target.clipId only when they name one clip; omit target to score the whole video track. ' +
  'Pass range only when the reel should be drawn from that project-time window and the rest of the video track should be left out. ' +
  'The device scores motion, faces, audio energy, and scene changes, reuses a media index from analyze_media when one is already stored, ' +
  'and applies the trims, order, and crossfades as one run_edit_plan undo. ' +
  'In the reply, list each moment from the tool result and its reasons. Do not invent a moment, a timestamp, or a reason the result does not contain. ' +
  'Do not call analyze_media first unless the user asked where something happens.';

export const HIGHLIGHT_REEL_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: HIGHLIGHT_REEL_TOOL_NAME,
    description: 'Cut a highlight reel from the current video: score moments by motion, faces, audio energy, and scene changes, ' +
      'keep the best stretches up to durationSeconds, and assemble them as one undoable edit (trims, order, optional crossfades). ' +
      'Uses a media index from analyze_media when one is already stored (scene cuts, silences, black frames) and never invents a measurement the footage did not produce. ' +
      'Replaces the video track with the reel. Music and narration tracks stay. ' +
      'Omit durationSeconds for 30 seconds. Omit crossfadeSeconds for hard cuts. Omit order for timeline order ("score" plays the strongest moments first). ' +
      'Omit target to score every video clip. Pass range only when footage outside that project-time window should be left out of the reel. ' +
      'The result lists each kept moment, its project-time range, and why it was kept. Videos only — not photos.',
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        durationSeconds: Object.freeze({
          type: 'number',
          minimum: 2,
          maximum: 180,
          description: 'Target length of the reel in seconds. Omit for 30. The reel is at most this long.',
        }),
        crossfadeSeconds: Object.freeze({
          type: 'number',
          minimum: 0,
          maximum: 2,
          description: 'Crossfade between kept moments, in seconds. Omit or 0 for hard cuts. Use about 0.4 when the user wants dissolves.',
        }),
        order: Object.freeze({
          type: 'string',
          enum: Object.freeze(['chronological', 'score']),
          description: 'chronological keeps timeline order. score plays the strongest moments first. Omit for chronological.',
        }),
        target: EDIT_TARGET_SCHEMA,
        range: EDIT_RANGE_SCHEMA,
      }),
      required: Object.freeze([]),
    }),
  }),
});
