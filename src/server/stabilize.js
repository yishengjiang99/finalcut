// Pick a stabilization filter for the FFmpeg binary that will run the job.
//
// Production (grepawk.com, GET /api/health on 2026-12-09) is
// ffmpeg 4.4.2-0ubuntu0.22.04.1. Ubuntu 22.04 builds that package with
// --enable-libvidstab in the standard CONFIG (debian/rules), so
// vidstabdetect + vidstabtransform are available and are the method we use.
// deshake is the built-in libavfilter fallback for a build that was configured
// without libvidstab.

export const STABILIZE_DEFAULTS = Object.freeze({
  shakiness: 5,
  smoothing: 30,
});

function readShakiness(value) {
  if (value === undefined || value === null || value === '') return STABILIZE_DEFAULTS.shakiness;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || n < 1 || n > 10) {
    const error = new Error('shakiness must be a number between 1 and 10');
    error.code = 'invalid_arguments';
    throw error;
  }
  return Math.round(n);
}

export function stabilizeOptions(args = {}) {
  const source = args && typeof args === 'object' ? args : {};
  return { shakiness: readShakiness(source.shakiness) };
}

/** Names from `ffmpeg -filters`. Lines look like ` ... vidstabdetect  V->V  ...`. */
export function parseFilterNames(text) {
  const names = [];
  for (const line of String(text || '').split('\n')) {
    const match = /^\s*\S{3}\s+(\S+)/.exec(line);
    if (match && /^[A-Za-z0-9_]+$/.test(match[1])) names.push(match[1]);
  }
  return names;
}

/**
 * `vidstab` when both two-pass filters are installed, else `deshake`.
 * Throws when neither is available.
 */
export function chooseStabilizeMethod(filterNames) {
  const names = new Set(filterNames || []);
  if (names.has('vidstabdetect') && names.has('vidstabtransform')) {
    return {
      method: 'vidstab',
      reason: 'libvidstab two-pass (vidstabdetect, then vidstabtransform). Ubuntu 22.04 FFmpeg 4.4.2 is built with --enable-libvidstab, which is what production runs.',
    };
  }
  if (names.has('deshake')) {
    return {
      method: 'deshake',
      reason: 'deshake fallback: this FFmpeg build has no vidstabdetect/vidstabtransform (libvidstab was not compiled in).',
    };
  }
  const error = new Error('This FFmpeg build has neither vidstab nor deshake');
  error.code = 'stabilize_unavailable';
  throw error;
}

/** Pass-1 video filter. `trfPath` is a server temp path, not user input. */
export function vidstabDetectFilter(trfPath, { shakiness } = STABILIZE_DEFAULTS) {
  return `vidstabdetect=shakiness=${shakiness}:accuracy=15:result=${trfPath}`;
}

/** Pass-2 video filter. optzoom=2 zooms just enough to hide the black border. */
export function vidstabTransformFilter(trfPath, { smoothing } = STABILIZE_DEFAULTS) {
  return `vidstabtransform=input=${trfPath}:smoothing=${smoothing}:optzoom=2:crop=keep:interpol=bilinear`;
}

/** Single-pass fallback. edge=3 mirrors the frame so the borders are not black. */
export function deshakeFilter({ shakiness } = STABILIZE_DEFAULTS) {
  const reach = 16 + (shakiness - 1) * 4;
  return `deshake=rx=${reach}:ry=${reach}:edge=3`;
}
