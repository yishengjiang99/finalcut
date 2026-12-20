// @vitest-environment node
// Phase F: creative branching over run_edit_plan. Store, disk persistence,
// per-user isolation, fingerprint match/mismatch, and the HTTP surface.
// These tests never shell out to ffmpeg.
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import express from 'express';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  createEditBranchStore,
  createBranch,
  forkBranch,
  listBranches,
  getBranch,
  diffBranches,
  deleteBranch,
  renameBranch,
  matchBranchFingerprint,
  sanitizeUserId,
  setEditBranchStoreForTests,
  EDIT_BRANCH_SCHEMA_VERSION,
} from '../server/editBranches.js';
import { editBranchesRouter } from '../server/editBranchesRouter.js';
import { webToolsFor } from '../server/v2.js';
import { offeredToolsFor, mediaTypesForTool } from '../server/toolsSchema.js';
import { EDIT_BRANCH_TOOL_NAMES } from '../server/editBranchTools.js';
import {
  createEditBranchesClient,
  matchBranchFingerprint as matchClientFingerprint,
  noteEditPlanApplied,
  resetEditBranchSession,
} from '../editBranchesClient.js';
import { fingerprintBytes } from '../mediaAnalysisClient.js';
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

const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);

function plan(steps) {
  return {
    steps: steps || [
      { id: 's1', tool: 'trim_video', arguments: { start: 0, end: 8 } },
      { id: 's2', tool: 'adjust_brightness', arguments: { brightness: 0.1 } },
    ],
  };
}

function altPlan() {
  return {
    steps: [
      { id: 's1', tool: 'trim_video', arguments: { start: 1, end: 9 } },
      { id: 's2', tool: 'adjust_brightness', arguments: { brightness: 0.1 } },
      { id: 's3', tool: 'apply_color_filter', arguments: { filter: 'sepia' } },
    ],
  };
}

describe('editBranches store', () => {
  let dir;
  let store;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-branches-'));
    store = createEditBranchStore({ dir });
    setEditBranchStoreForTests(store);
  });

  it('creates, lists by fingerprint, forks, diffs, and deletes', async () => {
    const created = await createBranch({
      userId: 1,
      name: 'tighter cut',
      baseFingerprint: FP_A,
      plan: plan(),
      citedEvidenceIds: ['ev_0123456789abcdef'],
      summary: 'Trim to 8s and lift brightness.',
    });
    expect(created.schemaVersion).toBe(EDIT_BRANCH_SCHEMA_VERSION);
    expect(created.id).toMatch(/^br_[a-f0-9]{16}$/);
    expect(created.userId).toBe('1');
    expect(created.plan.steps).toHaveLength(2);
    expect(created.citedEvidenceIds).toEqual(['ev_0123456789abcdef']);

    const otherClip = await createBranch({
      userId: 1,
      name: 'other clip',
      baseFingerprint: FP_B,
      plan: plan(),
    });

    const listed = await listBranches({ userId: 1, baseFingerprint: FP_A });
    expect(listed.map((row) => row.id)).toEqual([created.id]);
    expect(listed.map((row) => row.id)).not.toContain(otherClip.id);

    const forked = await forkBranch({
      userId: 1,
      branchId: created.id,
      name: 'warmer cut',
      plan: altPlan(),
      summary: 'Same trim window, sepia look.',
    });
    expect(forked.parentBranchId).toBe(created.id);
    expect(forked.baseFingerprint).toBe(FP_A);
    expect(forked.plan.steps).toHaveLength(3);

    const diff = await diffBranches({ userId: 1, leftId: created.id, rightId: forked.id });
    expect(diff.baseFingerprint).toBe(FP_A);
    expect(diff.same).toBe(false);
    expect(diff.steps.find((row) => row.id === 's1').status).toBe('changed');
    expect(diff.steps.find((row) => row.id === 's2').status).toBe('same');
    expect(diff.steps.find((row) => row.id === 's3').status).toBe('right_only');

    expect(await deleteBranch({ userId: 1, id: forked.id })).toBe(true);
    expect(await getBranch({ userId: 1, id: forked.id })).toBeNull();
    expect(await getBranch({ userId: 1, id: created.id })).toMatchObject({ name: 'tighter cut' });
  });

  it('survives a fresh store instance (simulated restart)', async () => {
    const created = await store.createBranch({
      userId: 1,
      name: 'keep me',
      baseFingerprint: FP_A,
      plan: plan(),
    });
    const restarted = createEditBranchStore({ dir });
    const loaded = await restarted.getBranch({ userId: 1, id: created.id });
    expect(loaded).toMatchObject({
      id: created.id,
      name: 'keep me',
      baseFingerprint: FP_A,
      plan: created.plan,
    });
    const listed = await restarted.listBranches({ userId: 1, baseFingerprint: FP_A });
    expect(listed).toHaveLength(1);
  });

  it('keeps branches valid when the same clip is re-analyzed (same fingerprint)', async () => {
    const created = await store.createBranch({
      userId: 1,
      name: 'after analysis',
      baseFingerprint: FP_A,
      plan: plan(),
      citedEvidenceIds: ['ev_0123456789abcdef'],
    });
    // Re-analysis of unchanged media mints the same content fingerprint.
    const listed = await store.listBranches({ userId: 1, baseFingerprint: FP_A });
    expect(listed[0].id).toBe(created.id);
    expect(matchBranchFingerprint(listed[0], FP_A)).toEqual({ ok: true });
  });

  it('rejects replay when the clip fingerprint does not match', async () => {
    const created = await store.createBranch({
      userId: 1,
      name: 'base A',
      baseFingerprint: FP_A,
      plan: plan(),
    });
    const mismatch = matchBranchFingerprint(created, FP_B);
    expect(mismatch.ok).toBe(false);
    expect(mismatch.code).toBe('fingerprint_mismatch');
    expect(mismatch.error).toMatch(/different clip/);
    expect(mismatch.error).toMatch(/Nothing was changed/);
    expect(matchClientFingerprint(created, FP_B).ok).toBe(false);
  });

  it('isolates users: another user cannot read or delete a branch', async () => {
    const created = await store.createBranch({
      userId: 1,
      name: 'private',
      baseFingerprint: FP_A,
      plan: plan(),
    });
    expect(await store.getBranch({ userId: 2, id: created.id })).toBeNull();
    expect(await store.listBranches({ userId: 2, baseFingerprint: FP_A })).toEqual([]);
    expect(await store.deleteBranch({ userId: 2, id: created.id })).toBe(false);
    expect(await store.getBranch({ userId: 1, id: created.id })).toBeTruthy();
    await expect(store.diffBranches({ userId: 2, leftId: created.id, rightId: created.id }))
      .rejects.toMatchObject({ code: 'not_found' });
  });

  it('sanitizes userId so path traversal cannot escape the store directory', async () => {
    const traversal = '../etc/passwd';
    const safe = sanitizeUserId(traversal);
    expect(safe).toMatch(/^u_[a-f0-9]{32}$/);
    expect(safe).not.toContain('..');
    expect(safe).not.toContain('/');

    const created = await store.createBranch({
      userId: traversal,
      name: 'escaped',
      baseFingerprint: FP_A,
      plan: plan(),
    });
    const userFolder = path.join(dir, safe);
    expect(fs.existsSync(path.join(userFolder, `${created.id}.json`))).toBe(true);
    expect(fs.existsSync(path.join(dir, '..', 'etc'))).toBe(false);
    const resolved = path.resolve(userFolder);
    expect(resolved.startsWith(path.resolve(dir) + path.sep)).toBe(true);

    await expect(store.createBranch({
      userId: '',
      name: 'nope',
      baseFingerprint: FP_A,
      plan: plan(),
    })).rejects.toMatchObject({ code: 'invalid_user' });
  });

  it('drops expired records so retention stays bounded', async () => {
    let now = 1_000_000;
    const bounded = createEditBranchStore({ dir, maxRecords: 2, maxAgeMs: 1000, now: () => now });
    const first = await bounded.createBranch({ userId: 1, name: 'one', baseFingerprint: FP_A, plan: plan() });
    now += 10;
    await bounded.createBranch({ userId: 1, name: 'two', baseFingerprint: FP_A, plan: plan() });
    now += 10;
    const third = await bounded.createBranch({ userId: 1, name: 'three', baseFingerprint: FP_A, plan: plan() });
    expect(await bounded.getBranch({ userId: 1, id: first.id })).toBeNull();
    expect(await bounded.getBranch({ userId: 1, id: third.id })).toBeTruthy();
    now += 5000;
    await bounded.cleanupUser(1);
    expect(await bounded.getBranch({ userId: 1, id: third.id })).toBeNull();
  });
});

describe('edit branch HTTP API', () => {
  let server;
  let base;
  let dir;
  const realFetch = globalThis.fetch;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-branches-http-'));
    setEditBranchStoreForTests(createEditBranchStore({ dir }));
    const app = express();
    app.use(express.json());
    app.use(editBranchesRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    base = `http://127.0.0.1:${server.address().port}`;
  });

  afterAll(async () => {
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
        Authorization: `Bearer ${token}`,
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  }

  it('creates, lists, forks, diffs, and deletes for the owner', async () => {
    const createdRes = await as('tok-a', '/api/edit-branches', {
      method: 'POST',
      body: { name: 'cut A', baseFingerprint: FP_A, plan: plan(), summary: 'first' },
    });
    expect(createdRes.status).toBe(201);
    const created = (await createdRes.json()).branch;

    const listedRes = await as('tok-a', `/api/edit-branches?baseFingerprint=${FP_A}`);
    expect(listedRes.status).toBe(200);
    expect((await listedRes.json()).branches.map((row) => row.id)).toContain(created.id);

    const forkRes = await as('tok-a', `/api/edit-branches/${created.id}/fork`, {
      method: 'POST',
      body: { name: 'cut B', plan: altPlan() },
    });
    expect(forkRes.status).toBe(201);
    const forked = (await forkRes.json()).branch;

    const diffRes = await as('tok-a', '/api/edit-branches/diff', {
      method: 'POST',
      body: { leftId: created.id, rightId: forked.id },
    });
    expect(diffRes.status).toBe(200);
    const diff = (await diffRes.json()).diff;
    expect(diff.steps.some((row) => row.status === 'changed')).toBe(true);

    const renameRes = await as('tok-a', `/api/edit-branches/${created.id}/rename`, {
      method: 'POST',
      body: { name: 'tighter cut' },
    });
    expect(renameRes.status).toBe(200);
    expect((await renameRes.json()).branch.name).toBe('tighter cut');
    expect((await renameBranch({ userId: 1, id: created.id, name: 'tighter cut' })).name).toBe('tighter cut');

    const delRes = await as('tok-a', `/api/edit-branches/${forked.id}`, { method: 'DELETE' });
    expect(delRes.status).toBe(200);
    const gone = await as('tok-a', `/api/edit-branches/${forked.id}`);
    expect(gone.status).toBe(404);
  });

  it('returns 404 when another user asks for a branch', async () => {
    const createdRes = await as('tok-a', '/api/edit-branches', {
      method: 'POST',
      body: { name: 'secret', baseFingerprint: FP_A, plan: plan() },
    });
    const created = (await createdRes.json()).branch;

    const stolen = await as('tok-b', `/api/edit-branches/${created.id}`);
    expect(stolen.status).toBe(404);
    expect(await stolen.json()).toMatchObject({ code: 'not_found' });

    const listed = await as('tok-b', `/api/edit-branches?baseFingerprint=${FP_A}`);
    expect((await listed.json()).branches).toEqual([]);

    const del = await as('tok-b', `/api/edit-branches/${created.id}`, { method: 'DELETE' });
    expect(del.status).toBe(404);

    const still = await as('tok-a', `/api/edit-branches/${created.id}`);
    expect(still.status).toBe(200);
  });

  it('requires authentication', async () => {
    const res = await realFetch(`${base}/api/edit-branches`);
    expect(res.status).toBe(401);
  });
});

describe('edit branch offering and web executor', () => {
  beforeEach(() => {
    resetEditBranchSession();
  });

  it('ships the four branch tools to web video chats and not to photos or iOS', () => {
    const web = webToolsFor({ mediaType: 'video' }).map((tool) => tool.function.name);
    for (const name of EDIT_BRANCH_TOOL_NAMES) {
      expect(web).toContain(name);
      expect(mediaTypesForTool(name)).toEqual(['video', 'audio']);
    }
    expect(webToolsFor({ mediaType: 'image' }).map((tool) => tool.function.name)).not.toContain('save_edit_branch');
    const ios = offeredToolsFor({ userAgent: 'FinalCap-iOS/74', mediaType: 'video' }).map((tool) => tool.function.name);
    for (const name of EDIT_BRANCH_TOOL_NAMES) expect(ios).not.toContain(name);
  });

  it('saves against the clip fingerprint and refuses to switch onto a different clip', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-branches-client-'));
    const store = createEditBranchStore({ dir });
    setEditBranchStoreForTests(store);

    const clipA = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const clipB = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]);
    const fpA = await fingerprintBytes(clipA);
    const fpB = await fingerprintBytes(clipB);
    expect(fpA).not.toBe(fpB);

    const fetchImpl = async (url, init = {}) => {
      const parsed = new URL(url, 'http://local.test');
      if (parsed.pathname === '/api/edit-branches' && (init.method || 'GET') === 'POST') {
        const body = JSON.parse(init.body);
        const branch = await store.createBranch({ userId: 1, ...body });
        return { ok: true, status: 201, json: async () => ({ ok: true, branch }) };
      }
      if (parsed.pathname === '/api/edit-branches' && (init.method || 'GET') === 'GET') {
        const branches = await store.listBranches({
          userId: 1,
          baseFingerprint: parsed.searchParams.get('baseFingerprint') || undefined,
        });
        return { ok: true, status: 200, json: async () => ({ ok: true, branches }) };
      }
      const getMatch = /^\/api\/edit-branches\/([^/]+)$/.exec(parsed.pathname);
      if (getMatch && (init.method || 'GET') === 'GET') {
        const branch = await store.getBranch({ userId: 1, id: decodeURIComponent(getMatch[1]) });
        if (!branch) return { ok: false, status: 404, json: async () => ({ error: 'Edit branch not found', code: 'not_found' }) };
        return { ok: true, status: 200, json: async () => ({ ok: true, branch }) };
      }
      throw new Error(`unexpected ${init.method || 'GET'} ${parsed.pathname}`);
    };

    const client = createEditBranchesClient({ fetch: fetchImpl, fingerprint: fingerprintBytes });
    noteEditPlanApplied(plan().steps, fpA);
    const saved = await client.saveBranch({ bytes: clipA, name: 'from clip A' });
    expect(saved.baseFingerprint).toBe(fpA);

    const listed = await client.listBranches({ bytes: clipA });
    expect(listed.branches.map((row) => row.id)).toContain(saved.id);

    await expect(client.loadBranchForSwitch({ bytes: clipB, branchId: saved.id }))
      .rejects.toMatchObject({ code: 'fingerprint_mismatch' });

    const loaded = await client.loadBranchForSwitch({ bytes: clipA, branchId: saved.id });
    expect(loaded.branch.id).toBe(saved.id);
    expect(loaded.fingerprint).toBe(fpA);

    setEditBranchStoreForTests(null);
  });
});

describe('#228 branch plan allowlist and evidence resolution', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-branches-228-'));
  });

  it('rejects invented and meta tools in a stored plan, accepts real edit tools', async () => {
    const store = createEditBranchStore({ dir });
    await expect(store.createBranch({
      userId: 1, name: 'bogus', baseFingerprint: FP_A,
      plan: { steps: [{ id: 's1', tool: 'delete_branch_everything', arguments: {} }] },
    })).rejects.toThrow(/not available on this build/);
    await expect(store.createBranch({
      userId: 1, name: 'nested', baseFingerprint: FP_A,
      plan: { steps: [{ id: 's1', tool: 'commit_director_edit', arguments: {} }] },
    })).rejects.toThrow(/cannot be nested/);
    const ok = await store.createBranch({
      userId: 1, name: 'real', baseFingerprint: FP_A,
      plan: { steps: [
        { id: 's1', tool: 'trim_video', arguments: { start: 0, end: 8 } },
        { id: 's2', tool: 'adjust_brightness', arguments: { brightness: 0.1 } },
        { id: 's3', tool: 'remove_range', arguments: { start: 1, end: 2 } },
      ] },
    });
    expect(ok.plan.steps).toHaveLength(3);
  });

  it('refuses cited evidence ids that do not resolve, accepts ones that do', async () => {
    const known = new Set(['ev_0123456789abcdef']);
    const store = createEditBranchStore({
      dir,
      resolveEvidenceIds: async () => known,
    });
    await expect(store.createBranch({
      userId: 1, name: 'fabricated', baseFingerprint: FP_A, plan: plan(),
      citedEvidenceIds: ['ev_aaaaaaaaaaaaaaaa'],
    })).rejects.toThrow(/do not resolve/);
    const created = await store.createBranch({
      userId: 1, name: 'grounded', baseFingerprint: FP_A, plan: plan(),
      citedEvidenceIds: ['ev_0123456789abcdef'],
    });
    expect(created.citedEvidenceIds).toEqual(['ev_0123456789abcdef']);
    // A fork inheriting the parent's citations is not re-checked (the index
    // may have expired since); a fork supplying new citations is.
    known.clear();
    const fork = await store.forkBranch({ userId: 1, branchId: created.id, name: 'fork' });
    expect(fork.citedEvidenceIds).toEqual(['ev_0123456789abcdef']);
    await expect(store.forkBranch({
      userId: 1, branchId: created.id, name: 'fork2',
      citedEvidenceIds: ['ev_bbbbbbbbbbbbbbbb'],
    })).rejects.toThrow(/do not resolve/);
  });

  it('rejects malformed evidence ids even without a resolver', async () => {
    const store = createEditBranchStore({ dir });
    await expect(store.createBranch({
      userId: 1, name: 'bad id', baseFingerprint: FP_A, plan: plan(),
      citedEvidenceIds: ['ev_NOT-HEX-AT-ALL!!'],
    })).rejects.toThrow(/ev_ evidence IDs/);
  });
});

describe('#228 client save binding', () => {
  beforeEach(() => {
    resetEditBranchSession();
  });

  function stubClient(store, calls) {
    const fetchImpl = async (url, init = {}) => {
      calls.push({ url, init });
      const body = JSON.parse(init.body);
      const branch = await store.createBranch({ userId: 1, ...body });
      return { ok: true, status: 201, json: async () => ({ ok: true, branch }) };
    };
    return createEditBranchesClient({ fetch: fetchImpl, fingerprint: fingerprintBytes });
  }

  it('refuses to save the last plan when its clip is no longer in the session', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-branches-228-client-'));
    const store = createEditBranchStore({ dir });
    const calls = [];
    const client = stubClient(store, calls);
    const clipA = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const clipB = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]);
    const fpA = await fingerprintBytes(clipA);
    // Plan ran on clip A; only clip B is open now. Before the fix this saved
    // clip A's steps bound to clip B's fingerprint.
    noteEditPlanApplied(plan().steps, fpA);
    await expect(client.saveBranch({ bytes: clipB, name: 'wrong clip' }))
      .rejects.toThrow(/no longer open/);
    expect(calls).toHaveLength(0);
    expect(await store.listBranches({ userId: 1 })).toHaveLength(0);
  });

  it('binds the last plan to its own clip when that clip is still in the project', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'edit-branches-228-client2-'));
    const store = createEditBranchStore({ dir });
    const calls = [];
    const client = stubClient(store, calls);
    const clipA = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]);
    const clipB = new Uint8Array([9, 9, 9, 9, 9, 9, 9, 9]);
    const fpA = await fingerprintBytes(clipA);
    const project = {
      listClips: () => [{ id: 'clip-a' }],
      loadClips: async () => [{ bytes: clipA }],
    };
    noteEditPlanApplied(plan().steps, fpA);
    const saved = await client.saveBranch({ bytes: clipB, project, name: 'right clip' });
    expect(saved.baseFingerprint).toBe(fpA);
  });
});
