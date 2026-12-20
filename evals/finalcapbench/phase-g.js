// Phase G — non-destructive multi-layer RenderGraph.
// Validates and compiles graphs without spawning ffmpeg.
import { describe, it, expect } from 'vitest';
import {
  COLOR_RE,
  createRenderGraph,
  isSafeRenderColor,
  validateRenderGraph,
} from '../../src/server/renderGraph.js';
import { compileRenderGraph } from '../../src/server/renderGraphCompiler.js';

function multiLayerGraph() {
  return createRenderGraph({
    canvas: { width: 1280, height: 720, fps: 30, duration: 10 },
    inputs: [
      { id: 'in0', kind: 'video', path: 'clip.mp4', hasAudio: true, duration: 10 },
      { id: 'img0', kind: 'image', path: 'logo.png', hasAudio: false, duration: 10 },
      { id: 'music0', kind: 'audio', path: 'music.mp3', hasAudio: true, duration: 30 },
    ],
    layers: [
      {
        id: 'base', kind: 'video', role: 'base', inputId: 'in0',
        z: 0, x: 0, y: 0, scale: 1, opacity: 1, speed: 1, effects: [],
      },
      {
        id: 'logo', kind: 'overlay', role: 'overlay', inputId: 'img0',
        z: 5, x: 40, y: 40, scale: 0.2, opacity: 0.9,
        start: 0, end: 10, effects: [],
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
    ],
    audioTracks: [
      { id: 'orig', kind: 'original', inputId: 'in0', volume: 1, mute: false, effects: [] },
      {
        id: 'music', kind: 'soundtrack', inputId: 'music0',
        volume: 0.8, mute: false, start: 1, end: 5, effects: [],
      },
    ],
  });
}

describe('Phase G — non-destructive multi-layer RenderGraph', () => {
  it('validates a video + image/title overlay + audio + captions graph cleanly', () => {
    const graph = multiLayerGraph();
    expect(validateRenderGraph(graph)).toEqual({ ok: true, errors: [] });
    expect(graph.schemaVersion).toBe(1);
    expect(graph.inputs.map((input) => input.kind)).toEqual(['video', 'image', 'audio']);
    expect(graph.layers.map((layer) => layer.kind)).toEqual(['video', 'overlay', 'title', 'caption']);
    expect(graph.audioTracks).toHaveLength(2);
  });

  it('compiles unified z-order and audioTrack.end cutoffs deterministically', () => {
    const graph = multiLayerGraph();
    const first = compileRenderGraph(graph, { outputPath: 'out.mp4' });
    const second = compileRenderGraph(graph, { outputPath: 'out.mp4' });
    expect(first.ok).toBe(true);
    expect(first.filterComplex).toBe(second.filterComplex);
    expect(first.argv).toEqual(second.argv);
    expect(first.maps).toEqual({ video: '[vout]', audio: '[aout]' });

    const overlayAt = first.filterComplex.indexOf('overlay=');
    const titleAt = first.filterComplex.indexOf('drawtext=expansion=none:text=SUMMER');
    const captionAt = first.filterComplex.indexOf('drawtext=expansion=none:text=Hello');
    expect(overlayAt).toBeGreaterThan(-1);
    expect(titleAt).toBeGreaterThan(overlayAt);
    expect(captionAt).toBeGreaterThan(titleAt);

    expect(first.filterComplex).toContain('adelay=1000|1000');
    expect(first.filterComplex).toContain("volume=0:enable='gte(t,5)'");
    expect(first.filterComplex).toContain('amix=inputs=2:duration=first:dropout_transition=2[aout]');
    expect(Array.isArray(first.argv)).toBe(true);
    expect(first.argv.join(' ')).not.toMatch(/\$\(/);
  });

  it('rejects malformed caption colors via COLOR_RE', () => {
    expect(COLOR_RE.test('white')).toBe(true);
    expect(COLOR_RE.test('#ff00aa')).toBe(true);
    expect(isSafeRenderColor('white,drawbox=x=0')).toBe(false);

    const graph = multiLayerGraph();
    const captions = graph.layers.find((layer) => layer.id === 'captions');
    captions.style = { fontsize: 36, color: 'white,drawbox=x=0:y=0:w=iw:h=ih:color=red:t=fill' };
    const checked = validateRenderGraph(graph);
    expect(checked.ok).toBe(false);
    expect(checked.errors.some((error) => /style\.color/.test(error))).toBe(true);

    const compiled = compileRenderGraph(graph, { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(false);
    expect(compiled.filterComplex).toBeUndefined();
  });

  it('catches validator/compiler inputId mismatches', () => {
    const dangling = multiLayerGraph();
    dangling.layers[0].inputId = 'missing';
    const danglingCheck = validateRenderGraph(dangling);
    expect(danglingCheck.ok).toBe(false);
    expect(danglingCheck.errors.some((error) => /must name a source input|dangling input "missing"/.test(error))).toBe(true);
    const danglingCompile = compileRenderGraph(dangling, { outputPath: 'out.mp4' });
    expect(danglingCompile.ok).toBe(false);

    const layerAsInput = multiLayerGraph();
    layerAsInput.layers[1].inputId = 'base';
    const mismatch = validateRenderGraph(layerAsInput);
    expect(mismatch.ok).toBe(false);
    expect(mismatch.errors.some((error) => /must name a source input/.test(error))).toBe(true);
    const compiled = compileRenderGraph(layerAsInput, { outputPath: 'out.mp4' });
    expect(compiled.ok).toBe(false);
    expect(compiled.errors.join(' ')).not.toMatch(/dangling input "base"/);

    const audioMismatch = multiLayerGraph();
    audioMismatch.audioTracks[1].inputId = 'logo';
    const audioCheck = validateRenderGraph(audioMismatch);
    expect(audioCheck.ok).toBe(false);
    expect(audioCheck.errors.some((error) => /dangling input "logo"/.test(error))).toBe(true);
    expect(compileRenderGraph(audioMismatch, { outputPath: 'out.mp4' }).ok).toBe(false);
  });
});
