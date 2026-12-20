// @vitest-environment node
// Phase H: reusable editing skills, WebMCP-style manifest, dispatcher, and
// HTTP discovery/invoke. Pure/mocked — this file never shells out to ffmpeg
// via child_process.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { buildMediaIndex } from '../server/mediaIndex.js';
import { createMediaIndexStore, setMediaIndexStoreForTests } from '../server/mediaIndexStore.js';
import { createEditBranchStore, setEditBranchStoreForTests } from '../server/editBranches.js';
import { createRenderGraph } from '../server/renderGraph.js';
import { mockBeatGrid } from '../server/adaptiveScoringMock.js';
import { DIRECTOR_SCHEMA_VERSION } from '../server/directorMode.js';
import {
  EDITING_SKILL_IDS,
  EDITING_SKILLS_MANIFEST_VERSION,
  getEditingSkill,
  getWebMcpManifest,
  invokeEditingSkill,
  listEditingSkills,
  skillResultLeaksIndex,
  validateAgainstJsonSchema,
} from '../server/editingSkills.js';
import { editingSkillsRouter } from '../server/editingSkillsRouter.js';
import { apiLimiter } from '../server/middleware.js';

vi.mock('../db.js', () => ({
  enqueueChatInteraction: vi.fn(async () => {}),
  findUserByApiToken: vi.fn(async (token) => {
    if (token === 'tok-a') return { id: 1, email: 'a@test', has_subscription: true };
    if (token === 'tok-b') return { id: 2, email: 'b@test', has_subscription: true };
    return null;
  }),
  consumeDailyInference: vi.fn(async () => ({ allowed: true })),
  recordDailyInference: vi.fn(async () => {}),
}));

const SECRET_WORDS = 'the secret summit words nobody should see';
const FINGERPRINT = 'a'.repeat(64);
const MUSIC_FINGERPRINT = 'b'.repeat(64);
const here = path.dirname(fileURLToPath(import.meta.url));

function sampleIndex(overrides = {}) {
  return buildMediaIndex({
    assetId: 'asset_abc',
    fingerprint: FINGERPRINT,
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
      { start: 1, end: 3, text: SECRET_WORDS, confidence: null, provenance: 'supplied-transcript' },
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
    ...overrides,
  });
}

function directorProposal(index) {
  const silence = index.silences[0];
  return {
    schemaVersion: DIRECTOR_SCHEMA_VERSION,
    brief: { schemaVersion: DIRECTOR_SCHEMA_VERSION, intent: 'Cut the silent gap' },
    storyboard: {
      schemaVersion: DIRECTOR_SCHEMA_VERSION,
      beats: [{
        id: 'b1',
        start: silence.start,
        end: silence.end,
        action: 'remove',
        evidenceIds: [silence.id],
      }],
    },
  };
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

function assertHygienic(payload) {
  const text = JSON.stringify(payload);
  expect(text).not.toContain(SECRET_WORDS);
  expect(skillResultLeaksIndex(payload)).toBe(false);
  expect(text).not.toMatch(/"transcript"\s*:\s*\[/);
}

describe('editing skills manifest', () => {
  it('lists every A–G skill with schemas and mutation annotations', () => {
    const manifest = getWebMcpManifest();
    expect(manifest.schemaVersion).toBe(1);
    expect(manifest.version).toBe(EDITING_SKILLS_MANIFEST_VERSION);
    expect(manifest.protocol).toBe('webmcp');
    expect(manifest.capabilities.auth).toEqual({ manifest: 'public', invoke: 'required' });
    expect(manifest.skills.map((skill) => skill.id)).toEqual([...EDITING_SKILL_IDS]);
    expect(manifest.tools).toHaveLength(EDITING_SKILL_IDS.length);

    const mutations = {
      analyze_and_summarize: 'read_only',
      director_plan_and_critic: 'dry_run',
      adaptive_score_brief: 'read_only',
      align_music_to_video: 'dry_run',
      plan_intelligent_reframe: 'dry_run',
      plan_transcript_cut: 'dry_run',
      manage_edit_branches: 'mutating',
      compose_render_graph: 'dry_run',
    };

    for (const skill of manifest.skills) {
      expect(skill.inputSchema.type).toBe('object');
      expect(skill.outputSchema.type).toBe('object');
      expect(skill.mutation).toBe(mutations[skill.id]);
      expect(skill.annotations.mutation).toBe(skill.mutation);
      expect(skill.annotations.readOnlyHint).toBe(skill.mutation !== 'mutating');
      expect(Array.isArray(skill.preconditions)).toBe(true);
      expect(skill.preconditions.length).toBeGreaterThan(0);
      expect(skill.evidence).toBeTruthy();
      const tool = manifest.tools.find((row) => row.name === skill.id);
      expect(tool.inputSchema).toEqual(skill.inputSchema);
      expect(tool.annotations.readOnlyHint).toBe(skill.annotations.readOnlyHint);
    }

    expect(getEditingSkill('director_plan_and_critic').evidence.required).toBe(true);
    expect(getEditingSkill('plan_transcript_cut').evidence.required).toBe(true);
    expect(listEditingSkills()).toHaveLength(8);
    expect(JSON.stringify(manifest)).not.toMatch(/secret|password|api[_-]?key/i);
  });

  it('rejects values that do not match a skill input schema', () => {
    const schema = getEditingSkill('manage_edit_branches').inputSchema;
    expect(validateAgainstJsonSchema({ action: 'explode' }, schema, 'input').length).toBeGreaterThan(0);
    expect(validateAgainstJsonSchema({ action: 'list' }, schema, 'input')).toEqual([]);
  });
});

describe('invokeEditingSkill round-trips', () => {
  it('summarizes a MediaIndex without leaking transcript text', async () => {
    const index = sampleIndex();
    const invoked = await invokeEditingSkill('analyze_and_summarize', { mediaIndex: index });
    expect(invoked.ok).toBe(true);
    expect(invoked.mutation).toBe('read_only');
    expect(invoked.result.summary.counts.transcriptSegments).toBe(2);
    expect(invoked.result.summary.counts.shots).toBe(2);
    expect(invoked.result.summary.status).toBe('complete');
    assertHygienic(invoked);
  });

  it('runs the Director critic and returns a dry-run preview', async () => {
    const index = sampleIndex();
    const invoked = await invokeEditingSkill('director_plan_and_critic', {
      mediaIndex: index,
      proposal: directorProposal(index),
    });
    expect(invoked.ok).toBe(true);
    expect(invoked.mutation).toBe('dry_run');
    expect(invoked.result.critic.ok).toBe(true);
    expect(invoked.result.preview.dryRun).toBe(true);
    expect(invoked.result.preview.mutated).toBe(false);
    expect(invoked.result.plan.steps.length).toBeGreaterThan(0);
    expect(invoked.result.proposalId).toMatch(/^dir_/);
    assertHygienic(invoked);
  });

  it('builds an adaptive score brief and optional mock score', async () => {
    const invoked = await invokeEditingSkill('adaptive_score_brief', {
      mediaIndex: sampleIndex(),
      includeScore: true,
      seed: 'eval-1',
    });
    expect(invoked.ok).toBe(true);
    expect(invoked.result.brief.citedEvidenceIds.length).toBeGreaterThan(0);
    expect(invoked.result.brief.duckingWindows[0].evidenceIds[0]).toMatch(/^ev_/);
    expect(invoked.result.score.direction).toBe('video_to_music');
    expect(invoked.result.score.mock).toBe(true);
    assertHygienic(invoked);
  });

  it('aligns music beats to video shot cues', async () => {
    const grid = mockBeatGrid({
      fingerprint: MUSIC_FINGERPRINT,
      durationSeconds: 12,
      tempoBpm: 120,
    });
    const invoked = await invokeEditingSkill('align_music_to_video', {
      mediaIndex: sampleIndex(),
      music: {
        assetId: 'asset_track',
        fingerprint: MUSIC_FINGERPRINT,
        durationSeconds: 12,
        beats: grid.beats,
      },
      seed: 'eval-1',
    });
    expect(invoked.ok).toBe(true);
    expect(invoked.result.plan.direction).toBe('music_to_video');
    expect(invoked.result.plan.cues.length).toBeGreaterThan(0);
    expect(invoked.result.plan.citedEvidenceIds.every((id) => id.startsWith('ev_'))).toBe(true);
    assertHygienic(invoked);
  });

  it('plans intelligent reframe keyframes from MediaIndex faces', async () => {
    const index = sampleIndex();
    const invoked = await invokeEditingSkill('plan_intelligent_reframe', {
      mediaIndex: index,
      sourceWidth: 1920,
      sourceHeight: 1080,
      preset: '9:16',
    });
    expect(invoked.ok).toBe(true);
    expect(invoked.result.plan.mode).toBe('tracked');
    expect(invoked.result.plan.keyframes.length).toBeGreaterThan(0);
    expect(invoked.result.citedEvidenceIds).toContain(index.faces[0].id);
    expect(invoked.result.plan.mediaIndex).toBeUndefined();
    assertHygienic(invoked);
  });

  it('compiles a transcript cut plan that cites evidence IDs only', async () => {
    const index = sampleIndex();
    const invoked = await invokeEditingSkill('plan_transcript_cut', {
      mediaIndex: index,
      evidenceIds: [index.transcript[0].id],
    });
    expect(invoked.ok).toBe(true);
    expect(invoked.result.citedEvidenceIds).toEqual([index.transcript[0].id]);
    expect(invoked.result.deletedIntervals[0]).toMatchObject({ start: 1, end: 3 });
    expect(invoked.result.plan.steps[0].tool).toBe('remove_range');
    expect(invoked.result.summary).toContain(index.transcript[0].id);
    assertHygienic(invoked);
  });

  it('creates, diffs, and isolates edit branches per user', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'editing-skills-branches-'));
    setEditBranchStoreForTests(createEditBranchStore({ dir }));
    try {
      const created = await invokeEditingSkill('manage_edit_branches', {
        action: 'create',
        name: 'cut A',
        baseFingerprint: FINGERPRINT,
        plan: { steps: [{ id: 's1', tool: 'trim_video', arguments: { start: 0, end: 8 } }] },
        summary: 'first',
      }, { userId: '1' });
      expect(created.ok).toBe(true);
      expect(created.mutation).toBe('mutating');
      expect(created.result.branch.id).toMatch(/^br_/);
      expect(created.result.branch.userId).toBeUndefined();

      const forked = await invokeEditingSkill('manage_edit_branches', {
        action: 'fork',
        branchId: created.result.branch.id,
        name: 'cut B',
        plan: { steps: [{ id: 's1', tool: 'trim_video', arguments: { start: 1, end: 9 } }] },
      }, { userId: '1' });
      expect(forked.ok).toBe(true);

      const diffed = await invokeEditingSkill('manage_edit_branches', {
        action: 'diff',
        leftId: created.result.branch.id,
        rightId: forked.result.branch.id,
      }, { userId: '1' });
      expect(diffed.ok).toBe(true);
      expect(diffed.mutation).toBe('read_only');
      expect(diffed.result.diff.steps.some((row) => row.status === 'changed')).toBe(true);

      const stolen = await invokeEditingSkill('manage_edit_branches', {
        action: 'get',
        branchId: created.result.branch.id,
      }, { userId: '2' });
      expect(stolen.ok).toBe(false);
      expect(stolen.code).toBe('not_found');
    } finally {
      setEditBranchStoreForTests(null);
    }
  });

  it('validates and compiles a RenderGraph without running ffmpeg', async () => {
    const graph = baseGraph();
    const validated = await invokeEditingSkill('compose_render_graph', { action: 'validate', graph });
    expect(validated.ok).toBe(true);
    expect(validated.result.valid).toBe(true);

    const compiled = await invokeEditingSkill('compose_render_graph', { action: 'compile', graph });
    expect(compiled.ok).toBe(true);
    expect(compiled.mutation).toBe('dry_run');
    expect(Array.isArray(compiled.result.argv)).toBe(true);
    expect(compiled.result.filterComplex).toContain('[vout]');
    expect(compiled.result.maps.video).toBe('[vout]');

    const migrated = await invokeEditingSkill('compose_render_graph', {
      action: 'migrate',
      spec: {
        input: { id: 'in0', path: 'clip.mp4', duration: 10, width: 1280, height: 720 },
        plan: { steps: [{ id: 's1', tool: 'trim_video', arguments: { start: 0, end: 8 } }] },
        title: { text: 'SUMMER VIBES' },
      },
    });
    expect(migrated.ok).toBe(true);
    expect(migrated.result.graph.schemaVersion).toBe(1);
    expect(migrated.result.argv.length).toBeGreaterThan(0);
  });
});

describe('invokeEditingSkill rejections', () => {
  it('rejects an unknown skill id', async () => {
    const invoked = await invokeEditingSkill('not_a_skill', {});
    expect(invoked).toMatchObject({ ok: false, code: 'unknown_skill' });
  });

  it('rejects invalid input shapes and missing required fields', async () => {
    expect(await invokeEditingSkill('analyze_and_summarize', 'nope')).toMatchObject({
      ok: false,
      code: 'invalid_input',
    });
    expect(await invokeEditingSkill('align_music_to_video', { mediaIndex: sampleIndex() })).toMatchObject({
      ok: false,
      code: 'invalid_input',
    });
    expect(await invokeEditingSkill('manage_edit_branches', { action: 'list', extra: true }, { userId: '1' })).toMatchObject({
      ok: false,
      code: 'invalid_input',
    });
  });

  it('returns validation_failed for a structurally invalid MediaIndex', async () => {
    const invoked = await invokeEditingSkill('analyze_and_summarize', {
      mediaIndex: { schemaVersion: 99, assetId: 'x' },
    });
    expect(invoked.ok).toBe(false);
    expect(invoked.code).toBe('validation_failed');
  });

  it('returns validation_failed when the Director critic rejects fabricated evidence', async () => {
    const index = sampleIndex();
    const proposal = directorProposal(index);
    proposal.storyboard.beats[0].evidenceIds = ['ev_ffffffffffffffff'];
    const invoked = await invokeEditingSkill('director_plan_and_critic', {
      mediaIndex: index,
      proposal,
    });
    expect(invoked.ok).toBe(true);
    expect(invoked.result.critic.ok).toBe(false);
    expect(invoked.result.critic.violations.some((row) => row.code === 'fabricated_evidence_id')).toBe(true);
    assertHygienic(invoked);
  });
});

describe('editing skills HTTP surface', () => {
  let server;
  let base;
  let indexDir;
  let branchDir;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    indexDir = fs.mkdtempSync(path.join(os.tmpdir(), 'editing-skills-index-'));
    branchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'editing-skills-http-branches-'));
    setMediaIndexStoreForTests(createMediaIndexStore({ dir: indexDir }));
    setEditBranchStoreForTests(createEditBranchStore({ dir: branchDir }));
    const app = express();
    app.use(express.json());
    app.use(editingSkillsRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
    setMediaIndexStoreForTests(null);
    setEditBranchStoreForTests(null);
    if (server) await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(async () => {
    for (const key of ['127.0.0.1', '::ffff:127.0.0.1']) await apiLimiter.resetKey(key);
  });

  async function as(token, pathname, { method = 'GET', body } = {}) {
    return realFetch(`${base}${pathname}`, {
      method,
      headers: {
        ...(token ? { Authorization: `Bearer ${token}` } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  it('serves a public manifest with no user data', async () => {
    const res = await realFetch(`${base}/api/skills/manifest`);
    expect(res.status).toBe(200);
    const manifest = await res.json();
    expect(manifest.skills.map((skill) => skill.id)).toEqual([...EDITING_SKILL_IDS]);
    expect(JSON.stringify(manifest)).not.toContain(SECRET_WORDS);
  });

  it('requires authentication to invoke a skill', async () => {
    const res = await realFetch(`${base}/api/skills/analyze_and_summarize/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ input: { mediaIndex: sampleIndex() } }),
    });
    expect(res.status).toBe(401);
  });

  it('invokes a skill for the authenticated user and keeps results hygienic', async () => {
    const res = await as('tok-a', '/api/skills/plan_transcript_cut/invoke', {
      method: 'POST',
      body: { input: { mediaIndex: sampleIndex(), evidenceIds: [sampleIndex().transcript[0].id] } },
    });
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.ok).toBe(true);
    expect(body.result.citedEvidenceIds[0]).toMatch(/^ev_/);
    assertHygienic(body);
  });

  it('returns 404 for an unknown skill and 400 for invalid input', async () => {
    const unknown = await as('tok-a', '/api/skills/not_a_skill/invoke', {
      method: 'POST',
      body: { input: {} },
    });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toMatchObject({ ok: false, code: 'unknown_skill' });

    const invalid = await as('tok-a', '/api/skills/align_music_to_video/invoke', {
      method: 'POST',
      body: { input: { mediaIndex: sampleIndex() } },
    });
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({ ok: false, code: 'invalid_input' });
  });

  it('returns 404 when another user loads a stored index by jobId', async () => {
    const { getMediaIndexStore } = await import('../server/mediaIndexStore.js');
    const index = sampleIndex();
    await getMediaIndexStore().save({
      jobId: 'job_owner_a',
      userId: 1,
      mediaIndex: index,
    });

    const owner = await as('tok-a', '/api/skills/analyze_and_summarize/invoke', {
      method: 'POST',
      body: { input: { jobId: 'job_owner_a' } },
    });
    expect(owner.status).toBe(200);
    const ownerBody = await owner.json();
    expect(ownerBody.result.summary.counts.transcriptSegments).toBe(2);
    assertHygienic(ownerBody);

    const stolen = await as('tok-b', '/api/skills/analyze_and_summarize/invoke', {
      method: 'POST',
      body: { input: { jobId: 'job_owner_a' } },
    });
    expect(stolen.status).toBe(404);
    expect(await stolen.json()).toMatchObject({ ok: false, code: 'not_found' });
  });
});

describe('v2 wiring and source constraints', () => {
  it('wires the skills router from v2.js', () => {
    const v2 = readFileSync(path.join(here, '..', 'server', 'v2.js'), 'utf8');
    expect(v2).toMatch(/editingSkillsRouter/);
    expect(v2).toMatch(/router\.use\(editingSkillsRouter\)/);
  });

  it('does not shell out to ffmpeg from the skills modules', () => {
    const skills = readFileSync(path.join(here, '..', 'server', 'editingSkills.js'), 'utf8');
    const router = readFileSync(path.join(here, '..', 'server', 'editingSkillsRouter.js'), 'utf8');
    for (const source of [skills, router]) {
      expect(source).not.toMatch(/child_process/);
      expect(source).not.toMatch(/execSync|spawnSync|execFile/);
    }
  });
});
