// @vitest-environment node
// Phase G: RenderGraph v1 validation, non-destructive mutations, ffmpeg 4.4.2
// compile, and single-chain parity. These tests never shell out to ffmpeg.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RENDER_GRAPH_VERSION,
  createRenderGraph,
  validateRenderGraph,
  addLayer,
  updateLayer,
  removeLayer,
  reorderLayers,
  setLayerEffects,
  titleLayers,
  cloneRenderGraph,
} from '../server/renderGraph.js';
import {
  compileRenderGraph,
  migrateSingleChainToRenderGraph,
  filterTokens,
  compiledDrawtextCount,
  currentAddTextFilter,
  atempoChain,
} from '../server/renderGraphCompiler.js';
import { applyEffectFilters, buildVisualFilter, escapeDrawtext } from '../server/ffmpegOps.js';
import { buildAddAudioTrackArgs } from '../wasm/ops/multi.js';

const here = path.dirname(fileURLToPath(import.meta.url));

function baseGraph(overrides = {}) {
  return createRenderGraph({
    canvas: { width: 1280, height: 720, fps: 30, duration: 10 },
    inputs: [
      { id: 'in0', kind: 'video', path: 'clip.mp4', hasAudio: true, duration: 10 },
      { id: 'pip0', kind: 'video', path: 'pip.mp4', hasAudio: false, duration: 4 },
      { id: 'music0', kind: 'audio', path: 'music.mp3', hasAudio: true, duration: 30 },
    ],
    layers: [
      {
        id: 'base', kind: 'video', role: 'base', inputId: 'in0',
        z: 0, x: 0, y: 0, scale: 1, opacity: 1, speed: 1, effects: [],
      },
    ],
    audioTracks: [
      { id: 'orig', kind: 'original', inputId: 'in0', volume: 1, mute: false, effects: [] },
    ],
    ...overrides,
  });
}

function multiLayerGraph() {
  const graph = baseGraph();
  graph.layers.push(
    {
      id: 'pip', kind: 'overlay', role: 'pip', inputId: 'pip0',
      z: 1, x: 960, y: 520, scale: 0.25, opacity: 0.85,
      start: 1, end: 5, effects: [],
    },
    {
      id: 'title1', kind: 'title', text: 'SUMMER VIBES',
      x: 10, y: 10, fontsize: 24, color: 'white',
      z: 10, opacity: 1, effects: [],
    },
    {
      id: 'captions', kind: 'caption', z: 20, opacity: 1, effects: [],
      lines: [
        { start: 0.5, end: 2.0, text: 'Hello there' },
        { start: 2.5, end: 4.0, text: 'Second line' },
      ],
      style: { fontsize: 36, color: 'white' },
    },
  );
  graph.audioTracks.push({
    id: 'music', kind: 'soundtrack', inputId: 'music0',
    volume: 0.8, mute: false, start: 0,
    ducking: { amount: 0.25, windows: [{ start: 1, end: 3 }, { start: 6, end: 8 }] },
    effects: [],
  });
  return graph;
}

function freezeDeep(value) {
  if (!value || typeof value !== 'object') return value;
  Object.freeze(value);
  for (const child of Object.values(value)) freezeDeep(child);
  return value;
}

describe('validateRenderGraph', () => {
  it('accepts a valid multi-layer graph', () => {
    const result = validateRenderGraph(multiLayerGraph());
    expect(result).toEqual({ ok: true, errors: [] });
    expect(multiLayerGraph().schemaVersion).toBe(RENDER_GRAPH_VERSION);
  });

  it('rejects cycles in layer inputs', () => {
    const graph = baseGraph();
    graph.layers.push(
      { id: 'loopA', kind: 'overlay', inputId: 'pip0', inputs: ['loopB'], z: 1, opacity: 1, effects: [] },
      { id: 'loopB', kind: 'overlay', inputId: 'pip0', inputs: ['loopA'], z: 2, opacity: 1, effects: [] },
    );
    const result = validateRenderGraph(graph);
    expect(result.ok).toBe(false);
    expect(result.errors.some(error => /cycle/i.test(error))).toBe(true);
  });

  it('rejects dangling inputs', () => {
    const graph = baseGraph();
    graph.layers[0].inputId = 'missing';
    const result = validateRenderGraph(graph);
    expect(result.ok).toBe(false);
    expect(result.errors.some(error => /dangling input "missing"|must name a source input/.test(error))).toBe(true);
  });

  it('rejects layer-id inputs so validation matches the compiler', () => {
    const graph = baseGraph();
    graph.layers.push({
      id: 'pip', kind: 'overlay', inputId: 'base', z: 1, opacity: 1, effects: [],
    });
    const result = validateRenderGraph(graph);
    expect(result.ok).toBe(false);
    expect(result.errors.some(error => /must name a source input/.test(error))).toBe(true);
    const compiled = compileRenderGraph(graph, { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(false);
    expect(compiled.errors.join(' ')).not.toMatch(/dangling input "base"/);
  });

  it('rejects a caption whose style.color injects filtergraph syntax', () => {
    const graph = multiLayerGraph();
    const captions = graph.layers.find(layer => layer.id === 'captions');
    captions.style = { fontsize: 36, color: 'white,drawbox=x=0:y=0:w=iw:h=ih:color=red:t=fill' };
    const result = validateRenderGraph(graph);
    expect(result.ok).toBe(false);
    expect(result.errors.some(error => /style\.color/.test(error))).toBe(true);
    const compiled = compileRenderGraph(graph, { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(false);
    expect(compiled.filterComplex).toBeUndefined();
  });

  it('rejects out-of-range timings', () => {
    const graph = baseGraph();
    graph.layers[0].start = 4;
    graph.layers[0].end = 3;
    const result = validateRenderGraph(graph);
    expect(result.ok).toBe(false);
    expect(result.errors.some(error => /end must be greater than start/.test(error))).toBe(true);
  });

  it('rejects out-of-range opacity', () => {
    const graph = baseGraph();
    graph.layers[0].opacity = 1.5;
    const high = validateRenderGraph(graph);
    expect(high.ok).toBe(false);
    expect(high.errors.some(error => /opacity/.test(error))).toBe(true);

    graph.layers[0].opacity = -0.1;
    const low = validateRenderGraph(graph);
    expect(low.ok).toBe(false);
    expect(low.errors.some(error => /opacity/.test(error))).toBe(true);
  });

  it('rejects unknown effect names', () => {
    const graph = baseGraph();
    graph.layers[0].effects = [{ name: 'not_a_real_effect', params: {} }];
    const result = validateRenderGraph(graph);
    expect(result.ok).toBe(false);
    expect(result.errors.some(error => /unknown effect "not_a_real_effect"/.test(error))).toBe(true);
  });

  it('rejects invalid layer order (duplicate z)', () => {
    const graph = multiLayerGraph();
    graph.layers[1].z = 0;
    const result = validateRenderGraph(graph);
    expect(result.ok).toBe(false);
    expect(result.errors.some(error => /invalid layer order/.test(error))).toBe(true);
  });
});

describe('non-destructive mutations and title editing', () => {
  it('does not mutate the input graph', () => {
    const graph = freezeDeep(multiLayerGraph());
    const snapshot = JSON.stringify(graph);
    const added = addLayer(graph, {
      id: 'title2', kind: 'title', text: 'SECOND', x: 20, y: 40, fontsize: 32, color: 'yellow', z: 11,
    });
    const updated = updateLayer(graph, 'title1', { fontsize: 64, x: 100, y: 200 });
    const removed = removeLayer(graph, 'title1');
    const reordered = reorderLayers(graph, ['captions', 'title1', 'pip', 'base']);
    const effected = setLayerEffects(graph, 'base', [{ name: 'brightness', params: { brightness: 0.1 } }]);
    expect(JSON.stringify(graph)).toBe(snapshot);
    expect(added).not.toBe(graph);
    expect(updated.layers.find(layer => layer.id === 'title1').fontsize).toBe(64);
    expect(titleLayers(removed)).toEqual([]);
    expect(reordered.layers.map(layer => layer.id)).toEqual(['captions', 'title1', 'pip', 'base']);
    expect(effected.layers.find(layer => layer.id === 'base').effects).toHaveLength(1);
  });

  it('updating a title size/position leaves exactly one updated title, never two layered titles', () => {
    const graph = addLayer(baseGraph(), {
      id: 'title1', kind: 'title', text: 'SUMMER VIBES',
      x: 10, y: 10, fontsize: 24, color: 'white', z: 10,
    });
    const edited = updateLayer(graph, 'title1', { fontsize: 72, x: 400, y: 320 });
    expect(titleLayers(edited)).toHaveLength(1);
    expect(titleLayers(edited)[0]).toMatchObject({
      id: 'title1', text: 'SUMMER VIBES', fontsize: 72, x: 400, y: 320,
    });
    const compiled = compileRenderGraph(edited, { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(true);
    expect(compiledDrawtextCount(compiled.filterComplex)).toBe(1);
    expect(compiled.filterComplex).toContain('fontsize=72');
    expect(compiled.filterComplex).toContain('x=400');
    expect(compiled.filterComplex).toContain('y=320');
    expect(compiled.filterComplex).not.toContain('fontsize=24');
    expect(titleLayers(graph)).toHaveLength(1);
    expect(titleLayers(graph)[0].fontsize).toBe(24);
  });

  it('deleting a title leaves zero titles and zero drawtext nodes', () => {
    const graph = addLayer(baseGraph(), {
      id: 'title1', kind: 'title', text: 'SUMMER VIBES',
      x: 10, y: 10, fontsize: 24, color: 'white', z: 10,
    });
    const cleared = removeLayer(graph, 'title1');
    expect(titleLayers(cleared)).toEqual([]);
    const compiled = compileRenderGraph(cleared, { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(true);
    expect(compiledDrawtextCount(compiled.filterComplex)).toBe(0);
    expect(titleLayers(graph)).toHaveLength(1);
  });
});

describe('compileRenderGraph multi-layer compositing', () => {
  it('chains overlay in z-order and gates overlays with enable=between(t,...)', () => {
    const compiled = compileRenderGraph(multiLayerGraph(), { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(true);
    expect(compiled.maps).toEqual({ video: '[vout]', audio: '[aout]' });
    expect(compiled.argv).toContain('-filter_complex');
    expect(compiled.argv).toContain('[vout]');
    expect(compiled.argv).toContain('[aout]');
    expect(compiled.filterComplex).toMatch(/overlay=x=960:y=520:eof_action=pass:enable='between\(t,1,5\)'/);
    expect(compiled.filterComplex).toContain('scale=trunc(iw*0.25/2)*2:trunc(ih*0.25/2)*2');
    expect(compiled.filterComplex).toContain('colorchannelmixer=aa=0.85');
    const overlayAt = compiled.filterComplex.indexOf('overlay=');
    const titleAt = compiled.filterComplex.indexOf('drawtext=expansion=none:text=SUMMER');
    expect(overlayAt).toBeGreaterThan(-1);
    expect(titleAt).toBeGreaterThan(overlayAt);
  });

  it('composites title and overlay layers in interleaved z-order', () => {
    const graph = baseGraph();
    graph.layers.push(
      { id: 'titleLow', kind: 'title', text: 'UNDER', x: 10, y: 10, fontsize: 24, color: 'white', z: 1, opacity: 1, effects: [] },
      { id: 'pip', kind: 'overlay', inputId: 'pip0', z: 2, x: 40, y: 40, scale: 0.25, opacity: 1, effects: [] },
      { id: 'titleHigh', kind: 'title', text: 'OVER', x: 20, y: 20, fontsize: 28, color: 'white', z: 3, opacity: 1, effects: [] },
    );
    expect(validateRenderGraph(graph).ok).toBe(true);
    const compiled = compileRenderGraph(graph, { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(true);
    const underAt = compiled.filterComplex.indexOf('drawtext=expansion=none:text=UNDER');
    const overlayAt = compiled.filterComplex.indexOf('overlay=');
    const overAt = compiled.filterComplex.indexOf('drawtext=expansion=none:text=OVER');
    expect(underAt).toBeGreaterThan(-1);
    expect(overlayAt).toBeGreaterThan(underAt);
    expect(overAt).toBeGreaterThan(overlayAt);
  });

  it('mixes audio tracks with deterministic amix and applies ducking windows', () => {
    const compiled = compileRenderGraph(multiLayerGraph(), { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(true);
    expect(compiled.filterComplex).toContain('volume=0.8');
    expect(compiled.filterComplex).toContain("volume=0.25:enable='between(t,1,3)'");
    expect(compiled.filterComplex).toContain("volume=0.25:enable='between(t,6,8)'");
    expect(compiled.filterComplex).toContain('amix=inputs=2:duration=first:dropout_transition=2[aout]');
  });

  it('cuts an audio track at audioTrack.end with a 4.4.2 volume enable window', () => {
    const graph = multiLayerGraph();
    const music = graph.audioTracks.find(track => track.id === 'music');
    music.start = 1;
    music.end = 5;
    expect(validateRenderGraph(graph).ok).toBe(true);
    const compiled = compileRenderGraph(graph, { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(true);
    expect(compiled.filterComplex).toContain('adelay=1000|1000');
    expect(compiled.filterComplex).toContain("volume=0:enable='gte(t,5)'");
  });

  it('escapes drawtext parameters and never interpolates a shell string', () => {
    const graph = addLayer(baseGraph(), {
      id: 'title1', kind: 'title', text: "It's [hot]: 100%",
      x: 12, y: 18, fontsize: 28, color: 'white', z: 10,
    });
    const compiled = compileRenderGraph(graph, { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(true);
    expect(Array.isArray(compiled.argv)).toBe(true);
    expect(compiled.argv.every(part => typeof part === 'string')).toBe(true);
    expect(compiled.filterComplex).toContain(`text=${escapeDrawtext("It's [hot]: 100%")}`);
    expect(compiled.filterComplex).toContain('expansion=none');
    expect(compiled.argv.join(' ')).not.toMatch(/\$\(/);
  });

  it('refuses to compile an invalid graph', () => {
    const graph = baseGraph();
    graph.layers[0].opacity = 9;
    const compiled = compileRenderGraph(graph);
    expect(compiled.ok).toBe(false);
    expect(compiled.errors.length).toBeGreaterThan(0);
  });

  it('compiles every graph that passes validateRenderGraph', () => {
    const graphs = [
      multiLayerGraph(),
      migrateSingleChainToRenderGraph({
        input: { id: 'in0', path: 'clip.mp4', duration: 10, hasAudio: true, width: 1280, height: 720 },
        plan: {
          steps: [
            { id: 's1', tool: 'trim_video', arguments: { start: 1, end: 7 } },
            { id: 's2', tool: 'add_text', arguments: { text: 'SUMMER VIBES', x: 10, y: 10 } },
          ],
        },
      }),
    ];
    for (const graph of graphs) {
      expect(validateRenderGraph(graph)).toEqual({ ok: true, errors: [] });
      const compiled = compileRenderGraph(graph, { outputPath: 'out.mp4' });
      expect(compiled.ok).toBe(true);
      expect(compiled.errors).toEqual([]);
      expect(compiled.filterComplex).not.toMatch(/dangling input/);
    }
  });
});

describe('single-chain parity', () => {
  const input = {
    id: 'in0', path: 'clip.mp4', duration: 10, hasAudio: true, width: 1280, height: 720,
  };

  it('matches trim + speed + effect ordering from the current single-chain executor', () => {
    const plan = {
      steps: [
        { id: 's1', tool: 'trim_video', arguments: { start: 1, end: 7 } },
        { id: 's2', tool: 'speed_video', arguments: { speed: 2 } },
        { id: 's3', tool: 'apply_effect', arguments: { target: { project: true }, effect: 'brightness', params: { brightness: 0.1 } } },
        { id: 's4', tool: 'apply_effect', arguments: { target: { project: true }, effect: 'color_filter', params: { filter: 'sepia' } } },
      ],
    };
    const graph = migrateSingleChainToRenderGraph({ input, plan });
    expect(validateRenderGraph(graph).ok).toBe(true);
    expect(graph.layers.find(layer => layer.id === 'base')).toMatchObject({
      sourceStart: 1, sourceEnd: 7, speed: 2,
    });

    const compiled = compileRenderGraph(graph, { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(true);
    expect(compiled.maps.video).toBe('[vout]');
    expect(compiled.maps.audio).toBe('[aout]');

    const brightness = applyEffectFilters(plan.steps[2].arguments, { mediaType: 'video' }).filter;
    const sepia = applyEffectFilters(plan.steps[3].arguments, { mediaType: 'video' }).filter;
    const tokens = filterTokens(compiled.filterComplex);
    const trimAt = tokens.findIndex(token => token.startsWith('trim=start=1:end=7'));
    const speedAt = tokens.findIndex(token => token === 'setpts=PTS/2');
    const brightAt = tokens.findIndex(token => token === brightness);
    const sepiaAt = tokens.findIndex(token => token === sepia);
    expect(trimAt).toBeGreaterThan(-1);
    expect(speedAt).toBeGreaterThan(trimAt);
    expect(brightAt).toBeGreaterThan(speedAt);
    expect(sepiaAt).toBeGreaterThan(brightAt);
    expect(tokens).toContain('atempo=2');
    expect(compiled.argv).toContain('[vout]');
    expect(compiled.argv).toContain('[aout]');
  });

  it('matches add_text escaping and filter shape from the current visual builder', () => {
    const title = { text: 'SUMMER VIBES', x: 10, y: 10, fontsize: 24, color: 'white' };
    const graph = migrateSingleChainToRenderGraph({
      input,
      plan: { steps: [{ id: 's1', tool: 'add_text', arguments: title }] },
    });
    const compiled = compileRenderGraph(graph, { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(true);
    const current = currentAddTextFilter(title);
    expect(current).toBe(buildVisualFilter('add_text', title, 'video'));
    expect(compiled.filterComplex).toContain(current);
    expect(compiledDrawtextCount(compiled.filterComplex)).toBe(1);
  });

  it('matches soundtrack mix volumes and amix parameters from the current mixer', () => {
    const current = buildAddAudioTrackArgs(
      { mode: 'mix', volume: 0.8, originalVolume: 0.25 },
      { video: 'clip.mp4', audio: 'music.mp3', output: 'out.mp4', sourceHasAudio: true },
    );
    const currentGraph = current[current.indexOf('-filter_complex') + 1];
    expect(currentGraph).toContain('volume=0.8');
    expect(currentGraph).toContain('volume=0.25');
    expect(currentGraph).toContain('amix=inputs=2:duration=first:dropout_transition=2');

    const graph = migrateSingleChainToRenderGraph({
      input,
      audio: {
        originalVolume: 0.25,
        soundtrack: { path: 'music.mp3', volume: 0.8, mode: 'mix' },
      },
    });
    const compiled = compileRenderGraph(graph, { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(true);
    expect(compiled.filterComplex).toContain('volume=0.8');
    expect(compiled.filterComplex).toContain('volume=0.25');
    expect(compiled.filterComplex).toContain('amix=inputs=2:duration=first:dropout_transition=2');
    expect(compiled.maps).toEqual({ video: '[vout]', audio: '[aout]' });
  });

  it('migrates an effect list plus title without baking a second title on edit', () => {
    const graph = migrateSingleChainToRenderGraph({
      input,
      effects: [{ effect: 'brightness', params: { brightness: -0.05 } }],
      title: { text: 'HELLO', x: 8, y: 8, fontsize: 20 },
    });
    const edited = updateLayer(graph, 'title1', { fontsize: 48, x: 200, y: 180 });
    const compiled = compileRenderGraph(edited, { outputPath: 'out.mp4' });
    expect(compiledDrawtextCount(compiled.filterComplex)).toBe(1);
    expect(compiled.filterComplex).toContain('fontsize=48');
    expect(compiled.filterComplex).toContain(applyEffectFilters({
      target: { project: true }, effect: 'brightness', params: { brightness: -0.05 },
    }, { mediaType: 'video' }).filter);
  });

  it('chains atempo for speeds outside 0.5–2.0 the same way the current executor does', () => {
    expect(atempoChain(4)).toEqual(['atempo=2.0', 'atempo=2']);
    expect(atempoChain(0.25)).toEqual(['atempo=0.5', 'atempo=0.5']);
    const graph = migrateSingleChainToRenderGraph({
      input,
      plan: { steps: [{ id: 's1', tool: 'speed_video', arguments: { speed: 4 } }] },
    });
    const compiled = compileRenderGraph(graph, { outputPath: 'out.mp4' });
    expect(compiled.filterComplex).toContain('setpts=PTS/4');
    expect(compiled.filterComplex).toContain('atempo=2.0,atempo=2');
  });
});

describe('render graph contract docs', () => {
  it('documents the v1 schema, validator, mutations, and compiler', () => {
    const doc = readFileSync(path.join(here, '../../docs/api/RENDER_GRAPH.md'), 'utf8');
    expect(doc).toMatch(/RenderGraph v1/);
    expect(doc).toMatch(/validateRenderGraph/);
    expect(doc).toMatch(/migrateSingleChainToRenderGraph/);
    expect(doc).toMatch(/\[vout\]/);
    expect(doc).toMatch(/\[aout\]/);
    expect(doc).toMatch(/ffmpeg 4\.4\.2/);
  });
});

describe('cloneRenderGraph', () => {
  it('returns a detached copy', () => {
    const graph = multiLayerGraph();
    const copy = cloneRenderGraph(graph);
    copy.layers[0].opacity = 0.1;
    expect(graph.layers[0].opacity).toBe(1);
  });
});
