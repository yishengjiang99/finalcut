// Title overlay helpers for the web editor: qualitative size/position words
// become concrete drawtext values, and a later resize/move/reword re-renders
// from the pre-title base instead of baking a second title on top of the first.

export const TITLE_SIZE_PX = Object.freeze({
  tiny: 18,
  small: 28,
  medium: 44,
  big: 68,
  large: 68,
  huge: 92,
  giant: 92,
});

export const TITLE_SIZE_STEPS = Object.freeze([18, 28, 44, 68, 92]);

export const DEFAULT_TITLE_FONTSIZE = 24;
export const DEFAULT_TITLE_X = 10;
export const DEFAULT_TITLE_Y = 10;

const SIZE_WORDS = Object.keys(TITLE_SIZE_PX);

const clampSize = (n) => Math.min(1000, Math.max(1, Math.round(n)));

function bumpSize(current, direction) {
  const size = Number.isFinite(Number(current)) ? Number(current) : DEFAULT_TITLE_FONTSIZE;
  if (direction > 0) {
    const next = TITLE_SIZE_STEPS.find(step => step > size);
    return next ?? clampSize(Math.max(size + 16, size * 1.4));
  }
  const smaller = [...TITLE_SIZE_STEPS].reverse().find(step => step < size);
  return smaller ?? clampSize(Math.max(1, size - 16));
}

/**
 * Map a qualitative size word, a numeric size, or a relative word ("bigger")
 * to a concrete font size in pixels. Returns null when the value is absent
 * or not a size.
 */
export function mapQualitativeTitleSize(value, { currentSize } = {}) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return clampSize(value);
  const raw = String(value).trim().toLowerCase();
  if (!raw) return null;
  if (/^\d+(\.\d+)?$/.test(raw)) return clampSize(Number(raw));
  if (Object.prototype.hasOwnProperty.call(TITLE_SIZE_PX, raw)) return TITLE_SIZE_PX[raw];
  if (raw === 'bigger' || raw === 'larger' || raw === 'increase') return bumpSize(currentSize, +1);
  if (raw === 'smaller' || raw === 'tinier' || raw === 'decrease') return bumpSize(currentSize, -1);
  for (const word of SIZE_WORDS) {
    if (new RegExp(`\\b${word}\\b`).test(raw)) return TITLE_SIZE_PX[word];
  }
  if (/\b(bigger|larger)\b/.test(raw)) return bumpSize(currentSize, +1);
  if (/\bsmaller\b/.test(raw)) return bumpSize(currentSize, -1);
  return null;
}

function normalizePlace(value) {
  if (value == null || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) return Math.round(value);
  const raw = String(value).trim().toLowerCase();
  if (!raw) return null;
  if (/^-?\d+(\.\d+)?$/.test(raw)) return Math.round(Number(raw));
  if (raw === 'centre' || raw === 'center' || raw === 'middle' || raw === 'centred' || raw === 'centered') return 'center';
  if (raw === 'top') return 'top';
  if (raw === 'bottom') return 'bottom';
  if (raw === 'left') return 'left';
  if (raw === 'right') return 'right';
  return null;
}

function positionFromArgs(args = {}) {
  const named = normalizePlace(args.position ?? args.align ?? args.placement);
  const x = normalizePlace(args.x);
  const y = normalizePlace(args.y);
  return { named, x, y };
}

/**
 * Resolve add_text arguments, including qualitative size/position words.
 * When `previous` is set, omitted fields keep the current title's values so a
 * follow-up like "make it bigger and move to centre" edits that title.
 */
export function resolveTitleArgs(args = {}, previous = null) {
  const replacing = Boolean(previous);
  const incomingText = typeof args.text === 'string' ? args.text : '';
  const text = incomingText.trim() ? incomingText : (replacing ? previous.text : '');
  const sizeSource = args.fontsize ?? args.font_size ?? args.size ?? args.fontSize ?? args.letter_size;
  const mapped = mapQualitativeTitleSize(sizeSource, { currentSize: previous?.fontsize });
  const fontsize = mapped ?? (replacing && previous.fontsize != null ? previous.fontsize : DEFAULT_TITLE_FONTSIZE);

  const { named, x: rawX, y: rawY } = positionFromArgs(args);
  let x = rawX;
  let y = rawY;
  if (named === 'center') {
    x = x ?? 'center';
    y = y ?? 'center';
  } else if (named === 'top') {
    x = x ?? 'center';
    y = y ?? 40;
  } else if (named === 'bottom') {
    x = x ?? 'center';
    y = y ?? 'bottom';
  } else if (named === 'left') {
    x = x ?? 10;
  } else if (named === 'right') {
    x = x ?? 'right';
  }

  if (x == null) x = replacing && previous.x != null ? previous.x : DEFAULT_TITLE_X;
  if (y == null) y = replacing && previous.y != null ? previous.y : DEFAULT_TITLE_Y;

  const color = (typeof args.color === 'string' && args.color.trim())
    ? args.color.trim()
    : (previous?.color || 'white');

  return { text, x, y, fontsize, color };
}

/** drawtext x/y: integers, or centre/bottom expressions the filter understands. */
export function titleDrawCoord(value, axis, fallback) {
  if (value === 'center' || value === 'centre' || value === 'middle') {
    return axis === 'x' ? '(w-text_w)/2' : '(h-text_h)/2';
  }
  if (value === 'bottom' && axis === 'y') return '(h-text_h)-40';
  if (value === 'right' && axis === 'x') return '(w-text_w)-10';
  if (value === 'top' && axis === 'y') return '40';
  if (value === 'left' && axis === 'x') return '10';
  if (value == null || value === '') return String(fallback);
  const n = Number(value);
  if (Number.isFinite(n)) return String(Math.round(Math.min(16384, Math.max(0, n))));
  return String(fallback);
}

export function titleDrawFontsize(value, fallback = DEFAULT_TITLE_FONTSIZE) {
  const mapped = mapQualitativeTitleSize(value);
  return mapped ?? fallback;
}
