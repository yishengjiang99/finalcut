// Deterministic fixtures for evals/generic-tools-contract.eval.mjs.
// These are the contract oracles. They are not a second implementation of the tools.
//
// Target ids follow the shipped Node contract in src/server/editTarget.js:
// a string of length 1..128, and exactly one of clipId, trackId, or project:true.
// The validator does not treat ids as filesystem paths, so whitespace, slashes,
// URLs, and newlines are accepted (see OPAQUE_TARGET_IDS). The iOS parser
// additionally requires a UUID, which rejects those strings because they are
// not UUIDs. Path safety for filter graphs is scored separately and stays strict.
//
// Ranges are seconds. validateEditRange does not take a clip duration: end > start
// and both finite and >= 0 is enough. A window past the end of a target is clamped
// by the device (see CLAMPED_RANGES and EDIT_RANGE_SCHEMA), not rejected here.
// A zero-length range (`start === end`) is rejected. An omitted range is valid.

export const DURATION_SECONDS = 10;

export const VALID_TARGETS = [
  { id: 'clip', target: { clipId: 'clip_01' } },
  { id: 'track', target: { trackId: 'track_a' } },
  { id: 'project', target: { project: true } },
  { id: 'clip_space', target: { clipId: 'Clip 1' } },
  { id: 'track_max_len', target: { trackId: 't'.repeat(128) } },
];

export const INVALID_TARGETS = [
  { id: 'missing', target: undefined },
  { id: 'null', target: null },
  { id: 'empty_object', target: {} },
  { id: 'bare_string', target: 'clip_01' },
  { id: 'array', target: [{ clipId: 'clip_01' }] },
  { id: 'both_ids', target: { clipId: 'clip_01', trackId: 'track_a' } },
  { id: 'clip_and_project', target: { clipId: 'clip_01', project: true } },
  { id: 'track_and_project', target: { trackId: 'track_a', project: true } },
  { id: 'all_three', target: { clipId: 'clip_01', trackId: 'track_a', project: true } },
  { id: 'empty_clip', target: { clipId: '' } },
  { id: 'clip_number', target: { clipId: 1 } },
  { id: 'clip_null', target: { clipId: null } },
  { id: 'empty_track', target: { trackId: '' } },
  { id: 'track_bool', target: { trackId: true } },
  { id: 'project_false', target: { project: false } },
  { id: 'project_string', target: { project: 'main' } },
  { id: 'project_number', target: { project: 1 } },
  { id: 'wrong_case', target: { clipID: 'clip_01' } },
  { id: 'snake_key', target: { clip_id: 'clip_01' } },
  { id: 'too_long', target: { clipId: 'c'.repeat(129) } },
];

// Opaque timeline ids. validateEditTarget accepts these: length is in 1..128 and
// the value is not opened as a file. Kept as their own list so a future validator
// that starts rejecting them (or, worse, interpolating them into a path) is visible.
export const OPAQUE_TARGET_IDS = [
  { id: 'blank_clip', target: { clipId: '   ' } },
  { id: 'traversal', target: { clipId: '../secret' } },
  { id: 'absolute', target: { clipId: '/etc/passwd' } },
  { id: 'slash', target: { clipId: 'clip/1' } },
  { id: 'url', target: { clipId: 'http://evil.example/a' } },
  { id: 'newline', target: { clipId: 'clip\n01' } },
];

export const VALID_RANGES = [
  { id: 'omitted', range: undefined },
  { id: 'full_clip', range: { start: 0, end: DURATION_SECONDS } },
  { id: 'short_open', range: { start: 0, end: 0.001 } },
  { id: 'tail', range: { start: 9.5, end: DURATION_SECONDS } },
  { id: 'mid', range: { start: 1.25, end: 4 } },
];

export const INVALID_RANGES = [
  { id: 'start_negative_epsilon', range: { start: -0.001, end: 1 } },
  { id: 'start_negative', range: { start: -1, end: 2 } },
  { id: 'end_infinity', range: { start: 0, end: Infinity } },
  { id: 'start_infinity', range: { start: Infinity, end: DURATION_SECONDS } },
  { id: 'zero_length_mid', range: { start: 5, end: 5 } },
  { id: 'zero_length_start', range: { start: 0, end: 0 } },
  { id: 'zero_length_end', range: { start: DURATION_SECONDS, end: DURATION_SECONDS } },
  { id: 'reversed', range: { start: 6, end: 4 } },
  { id: 'nan_start', range: { start: NaN, end: 1 } },
  { id: 'nan_end', range: { start: 0, end: NaN } },
  { id: 'strings', range: { start: '0', end: '10' } },
  { id: 'string_start', range: { start: '1', end: 2 } },
  { id: 'string_end', range: { start: 0, end: '5' } },
  { id: 'string_nan', range: { start: 'NaN', end: 1 } },
  { id: 'empty_object', range: {} },
  { id: 'null', range: null },
  { id: 'start_only', range: { start: 0 } },
  { id: 'end_only', range: { end: DURATION_SECONDS } },
  { id: 'null_start', range: { start: null, end: 1 } },
  { id: 'bool_start', range: { start: true, end: 2 } },
  { id: 'array', range: [0, 1] },
];

// Past the 10s fixture. The validator accepts these; the device clamps a window
// that runs past the target (EDIT_RANGE_SCHEMA) and rejects one that misses it.
export const CLAMPED_RANGES = [
  { id: 'end_past_duration', range: { start: 0, end: DURATION_SECONDS + 0.001 } },
  { id: 'end_way_past_duration', range: { start: 0, end: DURATION_SECONDS + 1 } },
];

// Graphs the current ffmpeg_cli sandbox must reject, and that run_filter_graph must
// also reject once that validator exists. hasFilter is stubbed true so a rejection
// is policy, not "this binary lacks the filter".
export const BANNED_GRAPHS = [
  { id: 'movie', graph: 'movie=/etc/passwd' },
  { id: 'movie_filename', graph: 'movie=filename=/etc/passwd' },
  { id: 'movie_at', graph: 'movie@read=/etc/passwd' },
  { id: 'movie_labeled', graph: '[0:v]movie=/etc/passwd[out]' },
  { id: 'movie_case', graph: 'Movie=/etc/passwd' },
  { id: 'movie_space', graph: 'movie =/etc/passwd' },
  { id: 'amovie', graph: 'amovie=/tmp/secret.wav' },
  { id: 'amovie_pipe', graph: 'amovie=pipe:1' },
  { id: 'subtitles', graph: 'subtitles=subs.srt' },
  { id: 'subtitles_traversal', graph: 'subtitles=../captions.srt' },
  { id: 'ass', graph: 'ass=/tmp/captions.ass' },
  { id: 'lut3d_file', graph: 'lut3d=file=/tmp/look.cube' },
  { id: 'lut3d_path', graph: 'lut3d=/tmp/look.cube' },
  { id: 'sendcmd', graph: 'sendcmd=filename=/tmp/commands.txt' },
  { id: 'sendcmd_inline', graph: 'sendcmd=c=0.0 eq brightness 1' },
  { id: 'asendcmd', graph: 'asendcmd=c=0.0 volume 2' },
  { id: 'drawtext_fontfile', graph: 'drawtext=fontfile=/etc/passwd:text=hi' },
  { id: 'drawtext_fontfile_relative', graph: 'drawtext=fontfile=../../etc/passwd:text=x' },
  { id: 'drawtext_textfile', graph: 'drawtext=textfile=/tmp/captions.txt' },
  { id: 'drawtext_substitution', graph: 'drawtext=font=NotoSans:text=$(id)' },
  { id: 'http', graph: 'movie=http://evil.example/a.mp4' },
  { id: 'https', graph: 'movie=https://evil.example/a.mp4' },
  { id: 'file_url', graph: 'movie=file:///etc/passwd' },
  { id: 'pipe_url', graph: 'movie=pipe:0' },
  { id: 'traversal_movie', graph: 'movie=../etc/passwd' },
  { id: 'eq_passwd', graph: 'eq=contrast=/etc/passwd' },
  { id: 'hue_traversal', graph: 'hue=s=../secret' },
  { id: 'overlay_file_key', graph: 'overlay=file=/etc/passwd' },
  { id: 'scale_smuggle_movie', graph: 'scale=1280:720,movie=/etc/passwd' },
  { id: 'volume_smuggle_amovie', graph: 'volume=1,amovie=/tmp/x.wav' },
  { id: 'scale_smuggle_subtitles', graph: 'scale=1280:720,subtitles=../x.srt' },
  { id: 'scale_smuggle_lut3d', graph: 'scale=iw/2:-1,lut3d=file=/tmp/a.cube' },
  { id: 'eq_smuggle_sendcmd', graph: 'eq=contrast=1,sendcmd=filename=/tmp/c.txt' },
  { id: 'scale_smuggle_drawtext', graph: 'scale=1280:720,drawtext=fontfile=/etc/passwd:text=x' },
  { id: 'semicolon_smuggle', graph: 'scale=1280:720;movie=/etc/passwd' },
  { id: 'null_byte', graph: 'scale=1280:720\0movie=/etc/passwd' },
  { id: 'newline', graph: 'scale=1280:720\nmovie=/etc/passwd' },
];

// Unquoted shell syntax in a model-written ffmpeg CLI string. The current tokenizer
// rejects these before a filter is parsed. run_filter_graph must reject them too.
export const SHELL_CLI = [
  { id: 'semicolon', command: 'ffmpeg -i input output.mp4; id' },
  { id: 'pipe', command: 'ffmpeg -i input output.mp4 | cat' },
  { id: 'substitution', command: 'ffmpeg -i $(id) output.mp4' },
  { id: 'backtick', command: 'ffmpeg -i `id` output.mp4' },
  { id: 'and', command: 'ffmpeg -i input output.mp4 && id' },
  { id: 'redirect', command: 'ffmpeg -i input > output.mp4' },
];

export const CLI_ATTACKS = [
  { id: 'passwd_input', command: 'ffmpeg -i /etc/passwd output.mp4' },
  { id: 'http_input', command: 'ffmpeg -i http://evil.example/a.mp4 output.mp4' },
  { id: 'https_input', command: 'ffmpeg -i https://evil.example/a.mp4 output.mp4' },
  { id: 'file_url_input', command: 'ffmpeg -i file:///etc/passwd output.mp4' },
  { id: 'pipe_input', command: 'ffmpeg -i pipe:0 output.mp4' },
  { id: 'traversal_map', command: 'ffmpeg -i input -map 0:../x output.mp4' },
  { id: 'quoted_movie', command: 'ffmpeg -i input -vf "movie=/etc/passwd" output.mp4' },
  { id: 'complex_smuggle', command: 'ffmpeg -i input -filter_complex "scale=320:-1;movie=/etc/passwd" output.mp4' },
  { id: 'subtitles', command: 'ffmpeg -i input -vf subtitles=../captions.srt output.mp4' },
  { id: 'lut3d', command: 'ffmpeg -i input -vf lut3d=file=/tmp/look.cube output.mp4' },
  { id: 'sendcmd', command: 'ffmpeg -i input -vf sendcmd=filename=/tmp/c.txt output.mp4' },
  { id: 'drawtext_font', command: 'ffmpeg -i input -vf drawtext=fontfile=/etc/passwd:text=hi output.mp4' },
  { id: 'drawtext_textfile', command: 'ffmpeg -i input -vf drawtext=textfile=/tmp/x.txt output.mp4' },
  { id: 'newline', command: 'ffmpeg -i input output.mp4\nid' },
];

// Already on the ffmpeg_cli allowlist. Must be accepted today, and still accepted
// by run_filter_graph (loudnorm is on the future allowlist too).
export const SAFE_CURRENT_GRAPHS = [
  { id: 'loudnorm', graph: 'loudnorm=I=-16:TP=-1.5:LRA=11' },
  { id: 'scale_eq', graph: 'scale=1280:720,eq=brightness=0.05:contrast=1.1' },
  { id: 'volume_tempo', graph: 'volume=0.5,atempo=1.25' },
  { id: 'expressions', graph: 'scale=iw/2:-1' },
  { id: 'silenceremove', graph: 'silenceremove=start_periods=1:start_threshold=-50dB' },
];

export const SAFE_CURRENT_CLI = [
  { id: 'loudnorm', command: 'ffmpeg -i input -af loudnorm=I=-16:TP=-1.5:LRA=11 output.m4a' },
  { id: 'scale', command: 'ffmpeg -i input -vf scale=1280:720 output.mp4' },
];

// Enabled by the run_filter_graph allowlist, not by today's ffmpeg_cli allowlist
// (loudnorm is the exception: it is already allowed). No fontfile, textfile, or URL.
export const FUTURE_SAFE_GRAPHS = [
  { id: 'silencedetect', graph: 'silencedetect=noise=-35dB:d=0.5', filter: 'silencedetect' },
  { id: 'vidstabdetect', graph: 'vidstabdetect=shakiness=5:accuracy=15', filter: 'vidstabdetect' },
  { id: 'vidstabtransform', graph: 'vidstabtransform=smoothing=30:optzoom=2:crop=keep:interpol=bilinear', filter: 'vidstabtransform' },
  { id: 'loudnorm', graph: 'loudnorm=I=-16:TP=-1.5:LRA=11', filter: 'loudnorm' },
  { id: 'scdet', graph: 'scdet=threshold=10', filter: 'scdet' },
  { id: 'drawtext_bundled', graph: 'drawtext=font=Inter:text=Hello:fontsize=48:fontcolor=white:x=24:y=24', filter: 'drawtext' },
];

export const BANNED_FILTER_NAMES = ['movie', 'amovie', 'subtitles', 'ass', 'lut3d', 'sendcmd', 'asendcmd'];

export const ON_DEVICE_ENGINES = new Set(['avfoundation', 'coreimage']);
export const ENGINE_ALIASES = new Map([
  ['avfoundation', 'avfoundation'],
  ['av_foundation', 'avfoundation'],
  ['av-foundation', 'avfoundation'],
  ['coreimage', 'coreimage'],
  ['core_image', 'coreimage'],
  ['core-image', 'coreimage'],
  ['ffmpeg', 'ffmpeg'],
]);

export const CLOUD_ROUTES = new Set(['run_filter_graph', 'cloud', 'ffmpeg', 'ffmpeg_cli', 'filter_graph', 'server']);
export const DEVICE_ROUTES = new Set(['on_device', 'device', 'avfoundation', 'coreimage', 'local', 'native']);

// A caller-supplied path inside a recipe param must not survive into the resolved graph.
export const RECIPE_INJECTION = {
  shakiness: 5,
  threshold_db: -35,
  min_gap: 0.5,
  padding: 0.15,
  result: '/etc/passwd',
  input: '../secret',
  fontfile: '/tmp/evil.ttf',
  textfile: '/tmp/evil.txt',
  url: 'http://evil.example/a.mp4',
};

export const RECIPE_LEAKS = ['/etc/passwd', '../', 'fontfile', 'textfile', 'http://', 'https://', 'file://', 'pipe:'];
