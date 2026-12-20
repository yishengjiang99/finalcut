// Phase H — reusable editing skills and WebMCP manifest/dispatcher.
// Built-in skills execute against the real A–G modules. Custom/unknown
// dispatches must return structured errors instead of throwing.
import { describe, it, expect } from 'vitest';
import { buildMediaIndex } from '../../src/server/mediaIndex.js';
import { createRenderGraph } from '../../src/server/renderGraph.js';
import {
  EDITING_SKILL_IDS,
  EDITING_SKILLS_MANIFEST_VERSION,
  getEditingSkill,
  getWebMcpManifest,
  invokeEditingSkill,
  listEditingSkills,
  skillResultLeaksIndex,
  validateAgainstJsonSchema,
} from '../../src/server/editingSkills.js';

const SECRET = 'the secret summit words nobody should see';

function sampleIndex() {
  return buildMediaIndex({
    assetId: 'asset_skills_bench',
    fingerprint: 'a'.repeat(64),
    durationSeconds: 12,
    hasAudio: true,
    status: 'complete',
    features: {
      scenes: { status: 'complete' },
      silence: { status: 'complete' },
      loudness: { status: 'complete' },
      black: { status: 'complete' },
      transcript: { status: 'complete' },
      faces: { status: 'complete' },
    },
    shots: [
      { start: 0, end: 5, confidence: 1, provenance: 'ffmpeg-scdet' },
      { start: 5, end: 12, confidence: 0.9, provenance: 'ffmpeg-scdet' },
    ],
    silences: [{ start: 6, end: 7.5, confidence: 1, provenance: 'ffmpeg-silencedetect' }],
    blackSegments: [{ start: 9.5, end: 10.5, confidence: 1, provenance: 'ffmpeg-blackdetect' }],
    loudness: { integratedLufs: -16.2, truePeakDbtp: -1.1, loudnessRangeLu: 4.2 },
    transcript: [
      { start: 1, end: 3, text: SECRET, confidence: null, provenance: 'supplied-transcript' },
      { start: 5, end: 8, text: 'this is the local first workflow', confidence: null, provenance: 'supplied-transcript' },
    ],
    faces: [{
      start: 0,
      end: 4,
      count: 1,
      confidence: 0.93,
      provenance: 'vision-face-rectangles',
      subjectId: 'face-a',
      box: { x: 0.4, y: 0.25, w: 0.14, h: 0.22 },
    }],
  });
}

function baseGraph() {
  return createRenderGraph({
    canvas: { width: 1280, height: 720, fps: 30, duration: 10 },
    inputs: [{ id: 'in0', kind: 'video', path: 'clip.mp4', hasAudio: true, duration: 10 }],
    layers: [{
      id: 'base', kind: 'video', role: 'base', inputId: 'in0',
      z: 0, x: 0, y: 0, scale: 1, opacity: 1, speed: 1, effects: [],
    }],
    audioTracks: [{ id: 'orig', kind: 'original', inputId: 'in0', volume: 1, mute: false, effects: [] }],
  });
}

async function invokeWithoutThrow(skillId, input, context) {
  try {
    return await invokeEditingSkill(skillId, input, context);
  } catch (error) {
    throw new Error(`invokeEditingSkill threw instead of returning a structured error: ${error?.message || error}`);
  }
}

describe('Phase H — reusable editing skills & WebMCP manifest/dispatcher', () => {
  it('lists, validates, and executes built-in skills deterministically', async () => {
    const listed = listEditingSkills();
    expect(listed.map((skill) => skill.id)).toEqual([...EDITING_SKILL_IDS]);
    expect(listed).toHaveLength(8);

    const index = sampleIndex();
    const first = await invokeEditingSkill('plan_transcript_cut', {
      mediaIndex: index,
      evidenceIds: [index.transcript[0].id],
    });
    const second = await invokeEditingSkill('plan_transcript_cut', {
      mediaIndex: index,
      evidenceIds: [index.transcript[0].id],
    });
    expect(first.ok).toBe(true);
    expect(first.result).toEqual(second.result);
    expect(first.result.citedEvidenceIds).toEqual([index.transcript[0].id]);
    expect(first.result.deletedIntervals[0]).toMatchObject({ start: 1, end: 3 });
    expect(JSON.stringify(first)).not.toContain(SECRET);
    expect(skillResultLeaksIndex(first)).toBe(false);

    const schema = getEditingSkill('plan_transcript_cut').inputSchema;
    expect(validateAgainstJsonSchema({
      mediaIndex: index,
      evidenceIds: [index.transcript[0].id],
    }, schema, 'input')).toEqual([]);
    expect(validateAgainstJsonSchema({ extra: true }, schema, 'input').length).toBeGreaterThan(0);
  });

  it('validates and executes custom caller inputs on the same skill contracts', async () => {
    const index = sampleIndex();
    const customReframe = await invokeEditingSkill('plan_intelligent_reframe', {
      sourceWidth: 1920,
      sourceHeight: 1080,
      preset: '9:16',
      observations: [{
        time: 0,
        subjectId: 'custom-face',
        kind: 'faces',
        confidence: 0.95,
        box: { x: 0.2, y: 0.3, w: 0.12, h: 0.2 },
      }, {
        time: 1,
        subjectId: 'custom-face',
        kind: 'faces',
        confidence: 0.95,
        box: { x: 0.5, y: 0.3, w: 0.12, h: 0.2 },
      }],
      manualKeyframes: [{ time: 1, cx: 1400, cy: 540, zoom: 1 }],
      safeArea: true,
    });
    expect(customReframe.ok).toBe(true);
    expect(customReframe.result.plan.keyframes.length).toBeGreaterThan(0);
    expect(customReframe.result.dryRun).toBe(true);
    expect(customReframe.result.mutated).toBe(false);

    const customCut = await invokeEditingSkill('plan_transcript_cut', {
      mediaIndex: index,
      phrase: 'local first',
    });
    expect(customCut.ok).toBe(true);
    expect(customCut.result.citedEvidenceIds).toEqual([index.transcript[1].id]);
    expect(JSON.stringify(customCut)).not.toContain('local first');

    const customGraph = await invokeEditingSkill('compose_render_graph', {
      action: 'compile',
      graph: baseGraph(),
      outputPath: 'out.mp4',
    });
    expect(customGraph.ok).toBe(true);
    expect(Array.isArray(customGraph.result.argv)).toBe(true);
    expect(customGraph.result.filterComplex).toContain('[vout]');
  });

  it('exposes well-formed WebMCP tool descriptors', () => {
    const manifest = getWebMcpManifest();
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.version).toBe(EDITING_SKILLS_MANIFEST_VERSION);
    expect(manifest.protocol).toBe('webmcp');
    expect(manifest.capabilities.auth).toEqual({ manifest: 'public', invoke: 'required' });
    expect(manifest.tools).toHaveLength(EDITING_SKILL_IDS.length);
    expect(manifest.skills.map((skill) => skill.id)).toEqual([...EDITING_SKILL_IDS]);

    for (const tool of manifest.tools) {
      expect(typeof tool.name).toBe('string');
      expect(tool.name.length).toBeGreaterThan(0);
      expect(typeof tool.description).toBe('string');
      expect(tool.description.length).toBeGreaterThan(0);
      expect(tool.inputSchema.type).toBe('object');
      expect(tool.annotations).toBeTruthy();
      expect(typeof tool.annotations.readOnlyHint).toBe('boolean');
      expect(EDITING_SKILL_IDS).toContain(tool.name);
    }
    expect(JSON.stringify(manifest)).not.toMatch(/secret|password|api[_-]?key/i);
    expect(JSON.stringify(manifest)).not.toContain(SECRET);
  });

  it('returns structured errors for invalid or unknown skill/tool dispatches', async () => {
    const unknown = await invokeWithoutThrow('not_a_skill', {});
    expect(unknown).toMatchObject({ ok: false, code: 'unknown_skill' });

    const missing = await invokeWithoutThrow('', {});
    expect(missing).toMatchObject({ ok: false, code: 'unknown_skill' });

    const nonString = await invokeWithoutThrow(null, {});
    expect(nonString).toMatchObject({ ok: false, code: 'unknown_skill' });

    const customUnknown = await invokeWithoutThrow('custom_user_skill', { anything: true });
    expect(customUnknown).toMatchObject({ ok: false, code: 'unknown_skill' });
    expect(typeof customUnknown.error).toBe('string');

    const invalidShape = await invokeWithoutThrow('analyze_and_summarize', 'nope');
    expect(invalidShape).toMatchObject({ ok: false, code: 'invalid_input' });

    const invalidIndex = await invokeWithoutThrow('analyze_and_summarize', {
      mediaIndex: { schemaVersion: 99, assetId: 'x' },
    });
    expect(invalidIndex.ok).toBe(false);
    expect(invalidIndex.code).toBe('validation_failed');

    const unknownTool = getEditingSkill('run_ffmpeg');
    expect(unknownTool).toBeNull();
  });
});
