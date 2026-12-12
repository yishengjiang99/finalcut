// Client-safe definition of the sandboxed server filter-graph job (no server imports).
// Offered to FinalCap-iOS builds that execute it. Older builds keep ffmpeg_cli.

export const RUN_FILTER_GRAPH_TOOL_NAME = 'run_filter_graph';

export const RUN_FILTER_GRAPH_GUIDANCE =
  'Prefer an on-device AVFoundation or Core Image edit whenever one of the other tools can do it ' +
  '(trim, crop, resize, rotate, flip, color, blur, titles, speed, volume, fades, EQ). ' +
  `Call ${RUN_FILTER_GRAPH_TOOL_NAME} only when the edit needs server FFmpeg. ` +
  'That is recipe "stabilize" for shaky footage, recipe "remove_silences" for quiet gaps, or a filter the phone cannot run: ' +
  'silencedetect, vidstabdetect, vidstabtransform, loudnorm, scdet, or drawtext with a bundled font (Inter, NotoSansSC, NotoSansJP). ' +
  'Never pass a file path, URL, fontfile, movie, subtitles, lut3d, or sendcmd. ' +
  'Call action "plan" first. Call action "run" only with the plan_id that plan returned. ' +
  'A plan that fails the allowlist, the on-device check, the cost cap, or the timeout is not run. ' +
  'stabilize uses vidstabdetect then vidstabtransform (shakiness 5, smoothing 30) when libvidstab is present, otherwise deshake, and copies audio or falls back to AAC. ' +
  'remove_silences cuts gaps quieter than -35 dB that last at least 0.5 seconds, leaving 0.15 seconds of padding. A clip with no audio track is left unchanged. ' +
  'Pass shakiness, threshold_db, min_gap, or padding only when the user names a different value. ' +
  'Videos only — not supported for photos.';

export const runFilterGraphToolDefinition = {
  type: 'function',
  function: {
    name: RUN_FILTER_GRAPH_TOOL_NAME,
    description: 'Run a sandboxed server FFmpeg filter graph. Prefer an on-device AVFoundation or Core Image tool whenever one can do the edit. ' +
      'Use this only for work that needs server FFmpeg: recipe "stabilize" (shaky footage; vidstab two-pass, deshake if libvidstab is absent), ' +
      'recipe "remove_silences" (cut quiet gaps; -35 dB, 0.5 s minimum, 0.15 s padding; a clip with no audio is unchanged), ' +
      'or a filter the device cannot run (silencedetect, vidstabdetect, vidstabtransform, loudnorm, scdet, drawtext with a bundled font only). ' +
      'File paths, URLs, fontfile, movie, subtitles, lut3d, and sendcmd are rejected. ' +
      'Call action "plan" and wait until it returns ok with a plan_id. Call action "run" only with that plan_id. ' +
      'The server enforces a cost cap and a timeout and will not execute a plan that failed. The result replaces the clip and can be undone. Videos only.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['discover', 'plan', 'run'],
          description: 'discover = search allowlisted filters; plan = validate without encoding (required before run); run = execute a plan_id.',
        },
        plan_id: {
          type: 'string',
          description: 'Required for action "run". The plan_id returned by a successful plan of these same arguments.',
        },
        recipe: {
          type: 'string',
          enum: ['stabilize', 'remove_silences'],
          description: 'Named filter-graph recipe. stabilize steadies the picture. remove_silences cuts quiet gaps and keeps picture and sound in sync.',
        },
        shakiness: {
          type: 'integer',
          description: 'stabilize only. How hard to correct camera shake, from 1 to 10. Default 5. Smoothing stays 30.',
          minimum: 1,
          maximum: 10,
          default: 5,
        },
        threshold_db: {
          type: 'number',
          description: 'remove_silences only. Loudness below which audio counts as silence, in dB. Default -35.',
          minimum: -90,
          maximum: -5,
          default: -35,
        },
        min_gap: {
          type: 'number',
          description: 'remove_silences only. Shortest quiet gap to cut, in seconds. Default 0.5.',
          minimum: 0.05,
          maximum: 30,
          default: 0.5,
        },
        padding: {
          type: 'number',
          description: 'remove_silences only. Seconds of the quiet gap to leave next to speech. Default 0.15.',
          minimum: 0,
          maximum: 2,
          default: 0.15,
        },
        query: { type: 'string', description: 'For discover: one or two keywords. Only allowlisted filters are returned.' },
        help_topic: { type: 'string', description: 'For discover: optional allowlisted filter name whose FFmpeg help to read.' },
        video_filters: { type: 'string', description: 'FFmpeg -vf chain using allowlisted filters only. No file, URL, or fontfile parameters.' },
        audio_filters: { type: 'string', description: 'FFmpeg -af chain using allowlisted filters only.' },
        font: {
          type: 'string',
          enum: ['Inter', 'NotoSansSC', 'NotoSansJP'],
          description: 'Bundled drawtext font. Default Inter. A fontfile path is rejected.',
        },
        video_codec: { type: 'string', description: 'Encoder name, e.g. libx264, or "copy".' },
        audio_codec: { type: 'string', description: 'Encoder name, e.g. aac, or "copy".' },
        output_format: { type: 'string', description: 'Output container/extension, e.g. mp4, gif, mp3. Default mp4.' },
        start_time: { type: 'number', description: 'Seek offset in seconds.' },
        duration: { type: 'number', description: 'Output duration in seconds.' },
        no_audio: { type: 'boolean' },
        no_video: { type: 'boolean' },
        crf: { type: 'number' },
        video_bitrate: { type: 'string' },
        audio_bitrate: { type: 'string' },
        frame_rate: { type: 'number' },
      },
      required: ['action'],
    },
  },
};
