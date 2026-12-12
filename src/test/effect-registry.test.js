// @vitest-environment node
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { tools, systemPrompt } from '../tools.js';
import { buildSystemMessage } from '../server/chat.js';
import { offeredToolsFor } from '../server/toolsSchema.js';
import { EFFECT_REGISTRY_MIN_BUILD } from '../server/iosToolAllowlist.js';
import { applyOperation } from '../server/ffmpegOps.js';
import {
  EFFECT_DATA_PATH,
  EFFECT_SNAPSHOT_PATH,
  EFFECT_SWIFT_PATH,
  effectIndexLine,
  loadEffectRegistry,
  renderDataModule,
  renderSnapshot,
  renderSwift,
} from '../../scripts/generate-effect-catalog.js';
import { effectTools } from '../effects/effectTools.js';
import {
  collapsedToolNames,
  effectIndexPrompt,
  listEffects,
  resolveApplyEffect,
  resolveClearEffect,
  validateRegistry,
  EffectArgError,
} from '../effects/effectModel.js';
import { applyEffect, clearEffect, createEffectProject, redoEffects, undoEffects } from '../effects/effectProject.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const read = (file) => readFileSync(file, 'utf8');

describe('effect registry', () => {
  const registry = loadEffectRegistry();

  it('validates the shared JSON', () => {
    expect(validateRegistry(registry)).toEqual([]);
    expect(new Set(registry.effects.map(effect => effect.id)).size).toBe(registry.effects.length);
    expect(registry.effects.length).toBeGreaterThan(25);
  });

  it('has no drift between the JSON, generated Swift, data module, and schema snapshot', () => {
    expect(read(EFFECT_DATA_PATH)).toBe(renderDataModule(registry));
    expect(read(EFFECT_SWIFT_PATH)).toBe(renderSwift(registry));
    expect(read(EFFECT_SNAPSHOT_PATH)).toBe(renderSnapshot(registry, effectTools));
    expect(effectIndexPrompt(registry)).toBe(effectIndexLine(registry));
    const snapshot = JSON.parse(read(EFFECT_SNAPSHOT_PATH));
    expect(snapshot.effectIds).toEqual([...registry.effects.map(effect => effect.id)].sort());
    expect(snapshot.tools.map(tool => tool.function.name)).toEqual(['apply_effect', 'clear_effect', 'list_effects']);
    expect(read(EFFECT_SWIFT_PATH)).toContain('static let indexPrompt');
    for (const id of snapshot.effectIds) expect(read(EFFECT_SWIFT_PATH)).toContain(`id: "${id}"`);
  });

  it('puts a stable effect index in both system prompts', () => {
    const index = effectIndexPrompt();
    expect(systemPrompt).toContain(index);
    expect(buildSystemMessage({ mediaType: 'video' }).content).toContain(index);
    expect(buildSystemMessage({ mediaType: 'image' }).content).toContain(index);
    expect(index).toContain('audio: bass, chorus,');
    expect(index).toContain('color: brightness, color_controls, color_filter, contrast, hue, saturation');
    expect(index).toContain('visual: crop, flip_horizontal, flip_vertical, rotate');
  });

  it('offers the three tools and not the collapsed single-purpose tools', () => {
    const names = tools.map(tool => tool.function.name);
    expect(names).toEqual(expect.arrayContaining(['apply_effect', 'clear_effect', 'list_effects']));
    for (const legacy of collapsedToolNames()) expect(names).not.toContain(legacy);
    expect(names).not.toContain('set_clip_effect');
  });

  it('keeps builds through 64 on the legacy tools and switches at build 65', () => {
    expect(EFFECT_REGISTRY_MIN_BUILD).toBe(65);
    const legacy = ['apply_color_filter', 'adjust_audio_volume', 'audio_fade', 'set_clip_effect'];
    const unified = ['apply_effect', 'clear_effect', 'list_effects'];
    const namesFor = (build) => offeredToolsFor({ userAgent: `FinalCap-iOS/${build}`, mediaType: 'video' }).map(tool => tool.function.name);
    for (const build of [62, 63]) {
      const names = namesFor(build);
      for (const tool of legacy) expect(names, `build ${build}`).toContain(tool);
      for (const tool of unified) expect(names, `build ${build}`).not.toContain(tool);
      expect(names, `build ${build}`).toContain('ffmpeg_cli');
      expect(names, `build ${build}`).toContain('stabilize_video');
      expect(names, `build ${build}`).not.toContain('run_filter_graph');
      expect(names).toContain('color_adjust');
      expect(names).toContain('set_clip_speed');
    }
    const at64 = namesFor(64);
    for (const tool of legacy) expect(at64).toContain(tool);
    for (const tool of unified) expect(at64).not.toContain(tool);
    expect(at64).toContain('run_filter_graph');
    expect(at64).not.toContain('ffmpeg_cli');
    expect(at64).not.toContain('stabilize_video');
    expect(at64).toContain('color_adjust');
    for (const build of [65, 66]) {
      const names = namesFor(build);
      for (const tool of unified) expect(names, `build ${build}`).toContain(tool);
      for (const tool of legacy) expect(names, `build ${build}`).not.toContain(tool);
      expect(names, `build ${build}`).toContain('run_filter_graph');
      expect(names, `build ${build}`).not.toContain('ffmpeg_cli');
      expect(names).toContain('color_adjust');
    }
    expect(namesFor(10)).toContain('adjust_brightness');
    expect(namesFor(10)).not.toContain('apply_effect');
    expect(namesFor(10)).not.toContain('run_filter_graph');
  });
});

describe('list_effects', () => {
  it('lists one category and rejects an unknown one', () => {
    const audio = listEffects({ category: 'audio' });
    expect(audio.every(effect => effect.category === 'audio')).toBe(true);
    expect(audio.map(effect => effect.id)).toContain('volume');
    expect(audio.find(effect => effect.id === 'volume').params[0]).toMatchObject({ name: 'volume', min: 0, max: 4 });
    expect(() => listEffects({ category: 'geometry' })).toThrow(EffectArgError);
  });
});

describe('apply_effect and clear_effect', () => {
  const projectTarget = { project: true };

  it('accepts valid params and clamps inclusive bounds', () => {
    const applied = resolveApplyEffect({
      target: projectTarget,
      effect: 'brightness',
      params: { brightness: 4 },
    });
    expect(applied.params.brightness).toBe(1);
    expect(applied.clamped.brightness).toEqual({ from: 4, to: 1 });
    expect(applied.operation).toBe('adjust_brightness');
    expect(applied.target).toEqual({ scope: 'project' });
  });

  it('rejects unknown params, bad enums, and an exclusive bound', () => {
    expect(() => resolveApplyEffect({ target: projectTarget, effect: 'volume', params: { volume: 1, extra: 1 } }))
      .toThrow(/unknown params/);
    expect(() => resolveApplyEffect({ target: projectTarget, effect: 'color_filter', params: { filter: 'noir' } }))
      .toThrow(/must be one of/);
    expect(() => resolveApplyEffect({ target: projectTarget, effect: 'fade', params: { type: 'in', duration: 0 } }))
      .toThrow(/greater than 0/);
  });

  it('requires exactly one target and a forward range', () => {
    expect(() => resolveApplyEffect({ target: { clipId: 'c', project: true }, effect: 'volume', params: { volume: 1 } }))
      .toThrow(/exactly one/);
    expect(() => resolveApplyEffect({ effect: 'volume', params: { volume: 1 } })).toThrow(/target/);
    const ranged = resolveApplyEffect({
      target: { clipId: 'clip-1' },
      effect: 'brightness',
      params: { brightness: 0.2 },
      range: { start: 1, end: 3 },
    });
    expect(ranged.target).toEqual({ scope: 'clip', clipId: 'clip-1' });
    expect(ranged.range).toEqual({ start: 1, end: 3 });
    expect(() => resolveApplyEffect({
      target: projectTarget, effect: 'volume', params: { volume: 1 }, range: { start: 4, end: 4 },
    })).toThrow(/greater than/);
  });

  it('places a ranged fade on that window and enables a ranged volume filter', () => {
    const fade = resolveApplyEffect({
      target: projectTarget,
      effect: 'fade',
      params: { type: 'out', duration: 9 },
      range: { start: 2, end: 3.5 },
    });
    expect(fade.params).toMatchObject({ type: 'out', start: 2, duration: 1.5 });
    const calls = [];
    const command = {
      audioFilters(value) { calls.push(value); return command; },
      videoCodec() { return command; },
      videoFilters() { return command; },
    };
    applyOperation(command, 'apply_effect', {
      target: projectTarget,
      effect: 'volume',
      params: { volume: 2 },
      range: { start: 1, end: 3 },
    });
    expect(calls).toEqual(["volume=2:enable='between(t,1,3)'"]);
  });

  it('apply, clear, undo, and redo on the effect project', () => {
    const project = createEffectProject({ clips: [{ id: 'a' }, { id: 'b' }], tracks: [{ id: 'music' }] });
    applyEffect(project, { target: { clipId: 'a' }, effect: 'brightness', params: { brightness: 0.4 }, range: { start: 1, end: 2 } });
    applyEffect(project, { target: { trackId: 'music' }, effect: 'volume', params: { volume: 0.25 } });
    expect(project.clips[0].effects).toEqual([
      { effect: 'brightness', params: { brightness: 0.4 }, range: { start: 1, end: 2 } },
    ]);
    expect(project.tracks[0].gain).toBe(0.25);
    clearEffect(project, { target: { clipId: 'a' }, effect: 'brightness', range: { start: 1, end: 2 } });
    expect(project.clips[0].effects).toEqual([]);
    expect(undoEffects(project)).toBe(true);
    expect(project.clips[0].effects).toHaveLength(1);
    expect(redoEffects(project)).toBe(true);
    expect(project.clips[0].effects).toEqual([]);
    expect(undoEffects(project)).toBe(true);
    clearEffect(project, { target: { project: true } });
    expect(project.clips.every(clip => clip.effects.length === 0)).toBe(true);
    expect(project.tracks[0].gain).toBe(1);
    expect(resolveClearEffect({ target: { project: true }, effect: 'hue' }).effect).toBe('hue');
  });
});
