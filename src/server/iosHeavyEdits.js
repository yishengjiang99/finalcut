// Stabilize and remove-silences are recipes of run_filter_graph, not tools offered
// to the model. These names stay as the job operations and as aliases the iOS
// client still accepts. The phone uploads the flattened clip to the process-video
// jobs API and rebases the result, so Undo restores the previous base.
//
// run_filter_graph is offered from CLOUD_MEDIA_EDITS_MIN_BUILD. That build is the
// first app binary whose ToolCatalog executes the job. Older binaries keep
// ffmpeg_cli. It is not a switch: every build at or above it is offered the tool.

export const STABILIZE_VIDEO_TOOL_NAME = 'stabilize_video';
export const REMOVE_SILENCES_TOOL_NAME = 'remove_silences';

/**
 * First FinalCap-iOS build that executes run_filter_graph (and these recipes).
 * TestFlight run 61 (2026-12-09) is the suggestion-chip build and does not
 * contain the client. The next TestFlight run is 62.
 */
export const CLOUD_MEDIA_EDITS_MIN_BUILD = 62;

export const CLOUD_MEDIA_EDIT_GUIDANCE =
  'Shaky footage and quiet gaps are run_filter_graph recipes, not separate tools. ' +
  'Call run_filter_graph with recipe "stabilize" when the user asks to stabilize, steady, or deshake the clip, or to reduce camera shake. ' +
  'Call run_filter_graph with recipe "remove_silences" when they ask to remove silences, cut the pauses, trim silence, or cut quiet gaps. ' +
  'remove_silences defaults are threshold -35 dB, minimum gap 0.5 seconds, and 0.15 seconds of padding so speech is not clipped. ' +
  'Pass threshold_db, min_gap, or padding only when the user names a different value. ' +
  'A clip with no audio track is left unchanged. ' +
  'Plan before run. Both recipes run on the server and need Cloud processing. If the result is unsupported_on_device, say that edit needs Cloud processing and do not call it again this turn. ' +
  'Videos only — not supported for photos.';

const videoOnly = ' Videos only — not supported for photos.';

export const STABILIZE_VIDEO_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: STABILIZE_VIDEO_TOOL_NAME,
    description: 'Stabilize a shaky video. Use when the user says stabilize, steady, deshake, or reduce camera shake ("stabilize this", "make it less shaky", "fix the camera shake"). ' +
      'Runs on the server as a two-pass vidstabdetect/vidstabtransform when that FFmpeg build includes libvidstab (production Ubuntu 22.04 does), otherwise a single deshake pass. ' +
      'The picture is smoothed and the audio is copied so it stays in sync. The result replaces the clip and can be undone. ' +
      'shakiness is 1 (gentle) to 10 (aggressive); default 5. Needs Cloud processing.' + videoOnly,
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        shakiness: Object.freeze({
          type: 'integer',
          description: 'How hard to correct camera shake, from 1 to 10. Default 5.',
          minimum: 1,
          maximum: 10,
          default: 5,
        }),
      }),
      required: Object.freeze([]),
    }),
  }),
});

export const REMOVE_SILENCES_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: REMOVE_SILENCES_TOOL_NAME,
    description: 'Cut quiet gaps out of a video and join the remaining pieces so audio and video stay in sync. ' +
      'Use for "remove the silences", "cut the pauses", "trim silence", "remove the dead air", or "cut the quiet parts". ' +
      'This is not mute, and it is not audio_silence_remove (that only trims silence at the very start and end and leaves the picture untouched). ' +
      'Defaults: a gap quieter than -35 dB lasting at least 0.5 seconds is cut, leaving 0.15 seconds of padding against the speech so words are not clipped. ' +
      'A clip with no audio track is returned unchanged. The result replaces the clip and can be undone. Needs Cloud processing.' + videoOnly,
    parameters: Object.freeze({
      type: 'object',
      properties: Object.freeze({
        threshold_db: Object.freeze({
          type: 'number',
          description: 'Loudness below which audio counts as silence, in dB. Default -35.',
          minimum: -90,
          maximum: -5,
          default: -35,
        }),
        min_gap: Object.freeze({
          type: 'number',
          description: 'Shortest quiet gap to cut, in seconds. Default 0.5.',
          minimum: 0.05,
          maximum: 30,
          default: 0.5,
        }),
        padding: Object.freeze({
          type: 'number',
          description: 'Seconds of the quiet gap to leave next to speech. Default 0.15.',
          minimum: 0,
          maximum: 2,
          default: 0.15,
        }),
      }),
      required: Object.freeze([]),
    }),
  }),
});

export const IOS_HEAVY_EDIT_TOOLS = Object.freeze([STABILIZE_VIDEO_TOOL, REMOVE_SILENCES_TOOL]);

export const HEAVY_EDIT_TOOL_NAMES = Object.freeze([STABILIZE_VIDEO_TOOL_NAME, REMOVE_SILENCES_TOOL_NAME]);
