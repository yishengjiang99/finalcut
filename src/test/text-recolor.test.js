// recolor_text: recolouring text that is already baked into a photo.
// Covers the shared core (src/textRecolor.js — colour parsing, region
// sanitising, the maskedmerge filtergraph), the vision detection tool
// (server/tools/text-detection-tool.js, fetch mocked — no network), the op's
// presence in both engines' photo op lists, and the web profile wiring
// (tool offered for images only, guidance routes the request to it).
import { describe, it, expect, vi } from 'vitest';
import {
  NAMED_COLORS,
  parseHexColor,
  resolveTargetColor,
  sanitizeRelativeRegions,
  regionsToPixels,
  normalizeRecolorArgs,
  buildTextRecolorFilter,
  refineInkColor,
} from '../textRecolor.js';
import { buildVisualFilter as buildWasmVisualFilter, PHOTO_SUPPORTED_OPS as WASM_PHOTO_OPS } from '../wasm/ops/process.js';
import { buildVisualFilter as buildServerVisualFilter, PHOTO_SUPPORTED_OPS as SERVER_PHOTO_OPS } from '../server/ffmpegOps.js';
import { detectTextRegions, parseDetectionReply, TextDetectionError } from '../../server/tools/text-detection-tool.js';
import { webToolsFor, WEB_PROFILE, RECOLOR_TEXT_TOOL_NAME } from '../server/v2.js';

const REGION = { text: 'HELLO', x: 96, y: 296, w: 888, h: 92, color: { r: 212, g: 58, b: 42 } };
const ARGS = { regions: [REGION], color: 'yellow', width: 1280, height: 720 };

describe('colour parsing', () => {
  it('maps named colours to hex', () => {
    expect(resolveTargetColor('yellow')).toMatchObject({ r: 255, g: 255, b: 0, hex: '#ffff00' });
    expect(resolveTargetColor('Yellow')).toMatchObject({ hex: '#ffff00' });
    expect(resolveTargetColor('sky blue')).toMatchObject({ hex: NAMED_COLORS.skyblue });
    expect(resolveTargetColor('red')).toMatchObject({ hex: '#ff0000' });
  });

  it('parses hex forms', () => {
    expect(parseHexColor('#ffcc00')).toEqual({ r: 255, g: 204, b: 0 });
    expect(parseHexColor('#fc0')).toEqual({ r: 255, g: 204, b: 0 });
    expect(parseHexColor('ffcc00')).toEqual({ r: 255, g: 204, b: 0 });
    expect(resolveTargetColor('#00FF00')).toMatchObject({ hex: '#00ff00' });
  });

  it('parses rgb() and rejects non-colours', () => {
    expect(resolveTargetColor('rgb(10, 20, 30)')).toMatchObject({ r: 10, g: 20, b: 30 });
    expect(resolveTargetColor('banana')).toBeNull();
    expect(resolveTargetColor('')).toBeNull();
    expect(resolveTargetColor('#12345')).toBeNull();
    expect(resolveTargetColor(null)).toBeNull();
    expect(parseHexColor('red')).toBeNull();
  });
});

describe('region sanitising', () => {
  it('keeps valid regions and clamps them into the frame', () => {
    const out = sanitizeRelativeRegions([
      { text: 'HELLO WORLD', x: 0.07, y: 0.41, w: 0.69, h: 0.13, color: '#d43a2a' },
      { text: 'OVERFLOW', x: 0.9, y: 0.9, w: 0.4, h: 0.4, color: 'red' },
    ]);
    expect(out).toHaveLength(2);
    expect(out[0]).toMatchObject({ text: 'HELLO WORLD', color: { hex: '#d43a2a' } });
    expect(out[1].x + out[1].w).toBeLessThanOrEqual(1);
    expect(out[1].y + out[1].h).toBeLessThanOrEqual(1);
  });

  it('drops regions with no usable box or colour', () => {
    const out = sanitizeRelativeRegions([
      { text: 'X', x: 0.1, y: 0.1, w: 0.2, h: 0.2, color: 'not-a-colour' },
      { text: 'Y', x: 'a', y: 0.1, w: 0.2, h: 0.2, color: '#ffffff' },
      { text: 'Z', x: 0.1, y: 0.1, w: 0.001, h: 0.2, color: '#ffffff' },
      null,
      'junk',
    ]);
    expect(out).toEqual([]);
    expect(sanitizeRelativeRegions(undefined)).toEqual([]);
    expect(sanitizeRelativeRegions('nope')).toEqual([]);
  });

  it('converts relative regions to pixels', () => {
    const [px] = regionsToPixels(
      [{ text: 'A', x: 0.075, y: 0.411, w: 0.694, h: 0.128, color: { r: 1, g: 2, b: 3, hex: '#010203' } }],
      1280,
      720,
    );
    expect(px).toMatchObject({ x: 96, y: 296, w: 888, h: 92 });
  });
});

describe('ink refinement', () => {
  it('snaps an approximate vision colour to the pixels\' real ink colour', () => {
    // 10x10: dark blue background, a 4x3 block of #d43a2a glyphs
    const width = 10;
    const height = 10;
    const rgb = new Uint8Array(width * height * 3);
    for (let p = 0; p < width * height; p += 1) {
      rgb[p * 3] = 0x2b;
      rgb[p * 3 + 1] = 0x4a;
      rgb[p * 3 + 2] = 0x73;
    }
    for (let y = 3; y < 6; y += 1) {
      for (let x = 2; x < 6; x += 1) {
        const i = (y * width + x) * 3;
        rgb[i] = 0xd4;
        rgb[i + 1] = 0x3a;
        rgb[i + 2] = 0x2a;
      }
    }
    const region = { x: 0, y: 0, w: 10, h: 10 };
    // the vision estimate from the first live run: #e53935
    const refined = refineInkColor(rgb, width, height, region, { r: 0xe5, g: 0x39, b: 0x35 });
    expect(refined).toEqual({ r: 0xd4, g: 0x3a, b: 0x2a });
  });

  it('returns null when the region is all background', () => {
    const rgb = new Uint8Array(4 * 4 * 3).fill(120);
    expect(refineInkColor(rgb, 4, 4, { x: 0, y: 0, w: 4, h: 4 }, null)).toBeNull();
  });
});

describe('filtergraph construction', () => {
  it('builds a split + crop/geq + maskedmerge graph per region', () => {
    const graph = buildTextRecolorFilter(ARGS);
    expect(graph).toContain('split=3[tbase0][trecsrc0][tmsksrc0]');
    expect(graph).toContain('[tbase0]format=rgb24[base]');
    expect(graph).toContain('crop=888:92:96:296');
    expect(graph).toContain('geq=');
    expect(graph).toContain('pad=w=1280:h=720:x=96:y=296:color=black');
    expect(graph).toContain('[base][trec0][tmsk0]maskedmerge');
    // overlay must NOT composite the result (its colour conversion drifts the whole frame)
    expect(graph).not.toContain('overlay');
  });

  it('targets the requested colour at the ink shade', () => {
    const graph = buildTextRecolorFilter(ARGS);
    // yellow target: r and g planes scale to 255 * shade, b to 0
    expect(graph).toContain("r='clip(255*clip(");
    expect(graph).toContain("b='clip(0*clip(");
    // mask falls off with colour distance from the ink (212,58,42)
    expect(graph).toContain('(r(X,Y)-212)');
    expect(graph).toContain('(g(X,Y)-58)');
    expect(graph).toContain('(b(X,Y)-42)');
  });

  it('chains multiple regions through successive maskedmerges', () => {
    const graph = buildTextRecolorFilter({
      regions: [REGION, { ...REGION, y: 500 }],
      color: '#00ff00',
      width: 1280,
      height: 720,
    });
    expect(graph).toContain('split=5');
    expect(graph).toContain('[base][trec0][tmsk0]maskedmerge[tbase0]');
    expect(graph).toContain('[tbase0][trec1][tmsk1]maskedmerge');
  });

  it('rejects missing regions, colour or frame size', () => {
    expect(() => buildTextRecolorFilter({ regions: [], color: 'yellow', width: 100, height: 100 })).toThrow(/target colour|at least one text region/);
    expect(() => buildTextRecolorFilter({ regions: [REGION], color: 'yellow' })).toThrow(/width and height/);
    expect(() => normalizeRecolorArgs({ regions: [REGION], color: 'banana', width: 100, height: 100 })).toThrow(/target colour/);
  });

  it('both engines build the identical graph for photos', () => {
    const wasm = buildWasmVisualFilter('recolor_text', ARGS, { isPhoto: true });
    const server = buildServerVisualFilter('recolor_text', ARGS, 'image');
    expect(wasm).toBe(buildTextRecolorFilter(ARGS));
    expect(server).toBe(wasm);
    expect(WASM_PHOTO_OPS).toContain('recolor_text');
    expect(SERVER_PHOTO_OPS).toContain('recolor_text');
  });
});

describe('detection tool', () => {
  const okResponse = (content) => ({
    ok: true,
    status: 200,
    json: async () => ({ choices: [{ message: { content } }] }),
  });

  it('returns sanitised regions from a clean JSON reply', async () => {
    const fetchImpl = vi.fn(async () => okResponse('{"regions":[{"text":"HELLO WORLD","x":0.07,"y":0.41,"w":0.69,"h":0.13,"color":"#d43a2a"}]}'));
    const regions = await detectTextRegions(Buffer.from('png-bytes'), { apiKey: 'test-key', fetchImpl });
    expect(regions).toHaveLength(1);
    expect(regions[0]).toMatchObject({ text: 'HELLO WORLD', color: { hex: '#d43a2a' } });
    const [, init] = fetchImpl.mock.calls[0];
    const body = JSON.parse(init.body);
    expect(body.messages[0].content[1].image_url.url).toMatch(/^data:image\/png;base64,/);
    expect(init.headers.Authorization).toBe('Bearer test-key');
  });

  it('tolerates a fenced reply', async () => {
    const fetchImpl = vi.fn(async () => okResponse('```json\n{"regions":[]}\n```'));
    await expect(detectTextRegions(Buffer.from('x'), { apiKey: 'k', fetchImpl })).resolves.toEqual([]);
  });

  it('an empty regions array is the honest no-text answer, not an error', async () => {
    const fetchImpl = vi.fn(async () => okResponse('{"regions":[]}'));
    await expect(detectTextRegions(Buffer.from('x'), { apiKey: 'k', fetchImpl })).resolves.toEqual([]);
  });

  it('maps HTTP failure to text_detection_failed and a missing key to text_detection_unavailable', async () => {
    const fetchImpl = vi.fn(async () => ({ ok: false, status: 500, json: async () => ({}) }));
    await expect(detectTextRegions(Buffer.from('x'), { apiKey: 'k', fetchImpl }))
      .rejects.toMatchObject({ code: 'text_detection_failed', status: 502 });
    await expect(detectTextRegions(Buffer.from('x'), { apiKey: '', fetchImpl }))
      .rejects.toMatchObject({ code: 'text_detection_unavailable', status: 503 });
    await expect(detectTextRegions(Buffer.from('x'), { apiKey: 'k', fetchImpl: async () => okResponse('not json') }))
      .rejects.toBeInstanceOf(TextDetectionError);
  });

  it('parseDetectionReply extracts the object from prose', () => {
    expect(parseDetectionReply('Here you go: {"regions":[]} done')).toEqual({ regions: [] });
    expect(parseDetectionReply('no json here')).toBeNull();
    expect(parseDetectionReply(null)).toBeNull();
  });
});

describe('web profile wiring', () => {
  it('offers recolor_text for images only', () => {
    const imageNames = webToolsFor({ mediaType: 'image' }).map(t => t.function.name);
    const videoNames = webToolsFor({ mediaType: 'video' }).map(t => t.function.name);
    expect(imageNames).toContain(RECOLOR_TEXT_TOOL_NAME);
    expect(videoNames).not.toContain(RECOLOR_TEXT_TOOL_NAME);
  });

  it('guidance routes existing-text colour requests to the tool', () => {
    const guidance = WEB_PROFILE.guidance.join('\n');
    expect(guidance).toContain(RECOLOR_TEXT_TOOL_NAME);
    expect(guidance).toMatch(/never answer that baked-in text cannot be edited/);
  });
});
