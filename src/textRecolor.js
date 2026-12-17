// Recolouring text that is already baked into a photo: locate the lettering
// (a vision call, server/tools/text-detection-tool.js), build a soft mask of
// the glyphs from their colour distance to the sampled ink colour, and shift
// only those pixels to the target colour, scaled by each pixel's luminance
// relative to the ink's — so the glyphs, anti-aliasing and shading survive
// and only the hue changes. This module is the shared core: the browser wasm
// op (src/wasm/ops/process.js), the server process-video op
// (src/server/ffmpegOps.js) and the eval harness all build the same graph.

/** CSS colour names the chat model (or the user) may pass, mapped to hex. */
export const NAMED_COLORS = Object.freeze({
  black: '#000000', silver: '#c0c0c0', gray: '#808080', grey: '#808080',
  white: '#ffffff', maroon: '#800000', red: '#ff0000', purple: '#800080',
  fuchsia: '#ff00ff', magenta: '#ff00ff', green: '#008000', lime: '#00ff00',
  olive: '#808000', yellow: '#ffff00', navy: '#000080', blue: '#0000ff',
  teal: '#008080', aqua: '#00ffff', cyan: '#00ffff', orange: '#ffa500',
  pink: '#ffc0cb', hotpink: '#ff69b4', brown: '#a52a2a', gold: '#ffd700',
  beige: '#f5f5dc', ivory: '#fffff0', coral: '#ff7f50', salmon: '#fa8072',
  khaki: '#f0e68c', lavender: '#e6e6fa', indigo: '#4b0082', violet: '#ee82ee',
  skyblue: '#87ceeb', sky: '#87ceeb', turquoise: '#40e0d0', crimson: '#dc143c',
  darkred: '#8b0000', darkgreen: '#006400', darkblue: '#00008b',
  lightblue: '#add8e6', lightgreen: '#90ee90', lightgray: '#d3d3d3', lightgrey: '#d3d3d3',
  darkgray: '#a9a9a9', darkgrey: '#a9a9a9', limegreen: '#32cd32',
  royalblue: '#4169e1', steelblue: '#4682b4', seagreen: '#2e8b57',
  forestgreen: '#228b22', firebrick: '#b22222', tomato: '#ff6347',
  orchid: '#da70d6', plum: '#dda0dd', tan: '#d2b48c', chocolate: '#d2691e',
  peru: '#cd853f', sienna: '#a0522d', slateblue: '#6a5acd',
  mediumblue: '#0000cd', springgreen: '#00ff7f', mint: '#98ff98',
  burgundy: '#800020', mustard: '#ffdb58', peach: '#ffcba4', cream: '#fffdd0',
});

/** '#rgb' / '#rrggbb' (with or without '#') → { r, g, b } or null. */
export function parseHexColor(input) {
  if (typeof input !== 'string') return null;
  const m = input.trim().match(/^#?([0-9a-f]{3}|[0-9a-f]{6})$/i);
  if (!m) return null;
  let hex = m[1];
  if (hex.length === 3) hex = hex.split('').map(c => c + c).join('');
  return {
    r: parseInt(hex.slice(0, 2), 16),
    g: parseInt(hex.slice(2, 4), 16),
    b: parseInt(hex.slice(4, 6), 16),
  };
}

export function rgbToHex({ r, g, b }) {
  const part = (n) => Math.max(0, Math.min(255, Math.round(n))).toString(16).padStart(2, '0');
  return `#${part(r)}${part(g)}${part(b)}`;
}

/**
 * A colour the user/model named ('yellow', 'sky blue', '#ffcc00', 'rgb(1,2,3)')
 * → { r, g, b, hex, name } or null when it is not a colour we can name.
 */
export function resolveTargetColor(input) {
  if (typeof input !== 'string') return null;
  const raw = input.trim().toLowerCase();
  if (!raw) return null;
  const rgbMatch = raw.match(/^rgb\(\s*(\d{1,3})\s*,\s*(\d{1,3})\s*,\s*(\d{1,3})\s*\)$/);
  if (rgbMatch) {
    const rgb = { r: Number(rgbMatch[1]), g: Number(rgbMatch[2]), b: Number(rgbMatch[3]) };
    if (rgb.r > 255 || rgb.g > 255 || rgb.b > 255) return null;
    return { ...rgb, hex: rgbToHex(rgb), name: null };
  }
  const named = NAMED_COLORS[raw.replace(/\s+/g, '')] || NAMED_COLORS[raw];
  const rgb = parseHexColor(named || raw);
  if (!rgb) return null;
  return { ...rgb, hex: rgbToHex(rgb), name: named ? raw : null };
}

export function luminance({ r, g, b }) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

const clamp01 = (n) => Math.min(1, Math.max(0, n));

/**
 * Validate the vision model's raw regions (relative 0..1 coordinates, colour
 * as a name or hex). Returns clean regions:
 * [{ text, x, y, w, h, color: { r, g, b, hex } }] with relative coords.
 * Regions with no usable box or colour are dropped — a region we cannot
 * recolour must not be reported as found.
 */
export function sanitizeRelativeRegions(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const region of raw) {
    if (!region || typeof region !== 'object') continue;
    const x = Number(region.x);
    const y = Number(region.y);
    const w = Number(region.w);
    const h = Number(region.h);
    if (![x, y, w, h].every(Number.isFinite)) continue;
    const color = resolveTargetColor(typeof region.color === 'string' ? region.color : '')
      || parseHexColor(region.colorHex || region.hex || '');
    if (!color) continue;
    const x0 = clamp01(Math.min(x, x + w));
    const y0 = clamp01(Math.min(y, y + h));
    const x1 = clamp01(Math.max(x, x + w));
    const y1 = clamp01(Math.max(y, y + h));
    if (x1 - x0 < 0.004 || y1 - y0 < 0.004) continue;
    out.push({
      text: typeof region.text === 'string' ? region.text.slice(0, 200) : '',
      x: x0,
      y: y0,
      w: x1 - x0,
      h: y1 - y0,
      color: { r: color.r, g: color.g, b: color.b, hex: color.hex || rgbToHex(color) },
    });
    if (out.length >= 12) break;
  }
  return out;
}

/** Relative regions → pixel regions for an image of width × height. */
export function regionsToPixels(regions, width, height) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 1 || height < 1) {
    throw new Error('image dimensions are required to place text regions');
  }
  const out = [];
  for (const region of regions || []) {
    const x = Math.max(0, Math.min(width - 1, Math.round(region.x * width)));
    const y = Math.max(0, Math.min(height - 1, Math.round(region.y * height)));
    const w = Math.max(1, Math.min(width - x, Math.round(region.w * width)));
    const h = Math.max(1, Math.min(height - y, Math.round(region.h * height)));
    out.push({ text: region.text || '', x, y, w, h, color: region.color });
  }
  return out;
}

/**
 * Validate op args for the recolor op: pixel regions + a target colour +
 * the frame size (the maskedmerge composite needs it to pad each region's
 * crop back to a full frame). Returns { regions, target, width, height }
 * with plain { r, g, b } colours. Throws Error with a user-readable message
 * on bad input.
 */
export function normalizeRecolorArgs(args = {}) {
  const width = Math.round(Number(args.width));
  const height = Math.round(Number(args.height));
  if (!Number.isFinite(width) || !Number.isFinite(height) || width < 8 || height < 8) {
    throw new Error('recolor_text needs the image width and height');
  }
  const target = resolveTargetColor(typeof args.color === 'string' ? args.color : '')
    || (args.color && typeof args.color === 'object'
      ? resolveTargetColor(rgbToHex({
        r: Number(args.color.r) || 0, g: Number(args.color.g) || 0, b: Number(args.color.b) || 0,
      }))
      : null);
  if (!target) throw new Error('recolor_text needs a target colour (a name like "yellow" or a hex value)');
  const regions = [];
  for (const region of Array.isArray(args.regions) ? args.regions : []) {
    if (!region || typeof region !== 'object') continue;
    const x = Math.round(Number(region.x));
    const y = Math.round(Number(region.y));
    const w = Math.round(Number(region.w));
    const h = Math.round(Number(region.h));
    const ink = region.color && typeof region.color === 'object'
      ? { r: Number(region.color.r), g: Number(region.color.g), b: Number(region.color.b) }
      : resolveTargetColor(typeof region.color === 'string' ? region.color : '');
    if (![x, y, w, h].every(Number.isFinite) || w < 1 || h < 1 || x < 0 || y < 0) continue;
    if (!ink || ![ink.r, ink.g, ink.b].every(Number.isFinite)) continue;
    if (x >= width || y >= height) continue;
    regions.push({
      text: region.text || '',
      x,
      y,
      w: Math.min(w, width - x),
      h: Math.min(h, height - y),
      color: ink,
    });
    if (regions.length >= 12) break;
  }
  if (!regions.length) throw new Error('recolor_text needs at least one text region');
  return { regions, target: { r: target.r, g: target.g, b: target.b }, width, height };
}

// How far (in RGB distance, max ≈441) a pixel may sit from the ink colour and
// still count fully as text; the mask falls off linearly to 0 at the edge, so
// anti-aliased glyph edges feather instead of ringing.
export const MASK_DISTANCE = 120;

const colorDistance = (a, b) => Math.hypot(a.r - b.r, a.g - b.g, a.b - b.b);

function median(values) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Refine a region's ink colour from the actual pixels: the vision model's
 * colour estimate is approximate (measured: it called #d43a2a "#e53935",
 * ~20 RGB units off, which weakens the mask), so snap it to the region's
 * real dominant ink — the median colour of the pixels that are far from the
 * region's background (its per-channel median) and, when a hint is given,
 * near the hint. `rgb` is a packed RGB buffer of the whole image.
 * Returns { r, g, b } or null when the region holds no ink-like pixels.
 */
export function refineInkColor(rgb, width, height, region, hint = null) {
  if (!rgb || !region) return null;
  const x0 = Math.max(0, Math.min(width - 1, Math.floor(region.x)));
  const y0 = Math.max(0, Math.min(height - 1, Math.floor(region.y)));
  const x1 = Math.max(x0 + 1, Math.min(width, Math.ceil(region.x + region.w)));
  const y1 = Math.max(y0 + 1, Math.min(height, Math.ceil(region.y + region.h)));
  const rs = [];
  const gs = [];
  const bs = [];
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const i = (y * width + x) * 3;
      rs.push(rgb[i]);
      gs.push(rgb[i + 1]);
      bs.push(rgb[i + 2]);
    }
  }
  if (!rs.length) return null;
  const background = { r: median(rs), g: median(gs), b: median(bs) };
  const inkRs = [];
  const inkGs = [];
  const inkBs = [];
  for (let k = 0; k < rs.length; k += 1) {
    const px = { r: rs[k], g: gs[k], b: bs[k] };
    if (colorDistance(px, background) < 80) continue;
    if (hint && colorDistance(px, hint) > 90) continue;
    inkRs.push(px.r);
    inkGs.push(px.g);
    inkBs.push(px.b);
  }
  if (!inkRs.length) return null;
  return { r: Math.round(median(inkRs)), g: Math.round(median(inkGs)), b: Math.round(median(inkBs)) };
}

const f1 = (n) => Math.round(n * 10) / 10;

/** Colour distance of the current pixel from the region's ink colour. */
function distExpr(ink) {
  return `sqrt((r(X,Y)-${ink.r})*(r(X,Y)-${ink.r})+(g(X,Y)-${ink.g})*(g(X,Y)-${ink.g})+(b(X,Y)-${ink.b})*(b(X,Y)-${ink.b}))`;
}

/** Soft text mask for a pixel: 1 on the ink colour, feathering to 0. */
function maskExpr(ink) {
  return `clip(1-${distExpr(ink)}/${MASK_DISTANCE},0,1)`;
}

/** The pixel's luminance relative to the ink's (the glyph shading, kept). */
function shadeExpr(ink) {
  const inkLum = Math.max(luminance(ink), 24);
  const lum = `(0.299*r(X,Y)+0.587*g(X,Y)+0.114*b(X,Y))`;
  return `clip(${lum}/${f1(inkLum)},0,1)`;
}

/**
 * The full -vf filtergraph for the recolor. Per region: one split branch
 * geq-recolours the region's crop (target colour at the pixel's own shade),
 * a second branch computes the soft ink mask for the same crop; both crops
 * are padded back to frame size and composited with
 * maskedmerge — NOT overlay, whose internal colour conversion shifts every
 * pixel in the frame (measured: ~2/255 mean drift on an untouched round
 * trip). maskedmerge is pure arithmetic, so pixels outside the text stay
 * bit-exact. The glyphs themselves are never redrawn — only their colour
 * changes.
 */
export function buildTextRecolorFilter(args = {}) {
  const { regions, target, width, height } = normalizeRecolorArgs(args);
  const chains = [];
  const splitOuts = ['[tbase0]'];
  regions.forEach((_, i) => splitOuts.push(`[trecsrc${i}]`, `[tmsksrc${i}]`));
  chains.push(`split=${1 + regions.length * 2}${splitOuts.join('')}`);
  // Pin the base to rgb24 so a YUV-decoded photo (JPEG) is converted once,
  // explicitly — leaving the choice to maskedmerge's format negotiation
  // measured a ~13/255 mean drift across the whole frame.
  chains.push('[tbase0]format=rgb24[base]');
  regions.forEach((region, i) => {
    const crop = `crop=${region.w}:${region.h}:${region.x}:${region.y}`;
    const pad = `pad=w=${width}:h=${height}:x=${region.x}:y=${region.y}:color=black`;
    const shade = shadeExpr(region.color);
    const recolor = ['r', 'g', 'b']
      .map(channel => `${channel}='clip(${target[channel]}*${shade},0,255)'`)
      .join(':');
    chains.push(`[trecsrc${i}]${crop},format=rgb24,geq=${recolor},${pad}[trec${i}]`);
    const mask = maskExpr(region.color);
    const maskGeq = ['r', 'g', 'b'].map(channel => `${channel}='${mask}*255'`).join(':');
    chains.push(`[tmsksrc${i}]${crop},format=rgb24,geq=${maskGeq},format=gray,${pad}[tmsk${i}]`);
  });
  let current = '[base]';
  regions.forEach((_, i) => {
    const last = i === regions.length - 1;
    const out = last ? '' : `[tbase${i}]`;
    chains.push(`${current}[trec${i}][tmsk${i}]maskedmerge${out}`);
    current = `[tbase${i}]`;
  });
  return chains.join(';');
}
