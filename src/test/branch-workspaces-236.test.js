// #236 — branch workspaces are per-clip: opening a different clip must not
// destroy the previous clip's local-only branches, and the capture path
// goes through the same fingerprint-match check as ensureMain.
import { describe, it, expect, vi } from 'vitest';
import {
  createBranchClient,
  MAIN_BRANCH_ID,
  BRANCH_LOCAL_STORAGE_KEY,
} from '../branchClient.js';

const FP_A = 'a'.repeat(64);
const FP_B = 'b'.repeat(64);
const CLIP_A = new Uint8Array([1, 2, 3, 4]);
const CLIP_B = new Uint8Array([9, 9, 9, 9]);

function memoryStorage() {
  return {
    data: {},
    getItem(key) { return this.data[key] ?? null; },
    setItem(key, value) { this.data[key] = String(value); },
    removeItem(key) { delete this.data[key]; },
  };
}

async function fingerprint(bytes) {
  if (!bytes) return null;
  return bytes[0] === 9 ? FP_B : FP_A;
}

// 401 on everything: all forks stay local-only — exactly the branches the
// old single-workspace reset used to destroy.
const authFetch = vi.fn(async () => ({
  ok: false,
  status: 401,
  json: async () => ({ error: 'Authentication required' }),
}));

describe('#236 per-clip branch workspaces', () => {
  it('keeps clip A local branches when clip B opens, and restores them when A returns', async () => {
    const storage = memoryStorage();
    const client = createBranchClient({ fetch: authFetch, fingerprint, storage });

    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    const forked = await client.forkBranch({ name: 'A alt cut', bytes: CLIP_A, mediaId: 1 });
    expect(forked.branch.localOnly).toBe(true);
    expect(client.snapshot().branches.map((b) => b.name)).toEqual(['Main', 'A alt cut']);

    // Open a different clip: the visible workspace switches, nothing is lost.
    await client.listBranches({ bytes: CLIP_B, mediaId: 9 });
    const snapB = client.snapshot();
    expect(snapB.baseFingerprint).toBe(FP_B);
    expect(snapB.branches.map((b) => b.name)).toEqual(['Main']);

    // The stored map still holds clip A's workspace with its local branch.
    const stored = JSON.parse(storage.getItem(BRANCH_LOCAL_STORAGE_KEY));
    expect(stored.version).toBe(2);
    expect(stored.workspaces[FP_A].branches.map((b) => b.name)).toEqual(['Main', 'A alt cut']);
    expect(stored.workspaces[FP_B].branches.map((b) => b.name)).toEqual(['Main']);

    // Reopening clip A brings its branches back, active branch included.
    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    const snapA = client.snapshot();
    expect(snapA.baseFingerprint).toBe(FP_A);
    expect(snapA.branches.map((b) => b.name)).toEqual(['Main', 'A alt cut']);
    expect(snapA.activeBranch.name).toBe('A alt cut');
  });

  it('captureActiveFromClip cannot re-stamp the active branch with a foreign original', async () => {
    const storage = memoryStorage();
    const client = createBranchClient({ fetch: authFetch, fingerprint, storage });
    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    await client.forkBranch({ name: 'A alt cut', bytes: CLIP_A, mediaId: 1 });

    // A foreign original upload arrives through the capture path only.
    await client.captureActiveFromClip({ bytes: CLIP_B, mediaId: 9, lastEdit: null, kind: 'original' });

    const stored = JSON.parse(storage.getItem(BRANCH_LOCAL_STORAGE_KEY));
    const aBranches = stored.workspaces[FP_A].branches;
    // Clip A's branches keep clip A's fingerprint — none was re-stamped to FP_B.
    expect(aBranches.map((b) => b.name)).toEqual(['Main', 'A alt cut']);
    expect(aBranches.every((b) => !b.clipFingerprint || b.clipFingerprint === FP_A)).toBe(true);
    // And the client now sits in clip B's workspace, not on A's active branch.
    expect(client.snapshot().baseFingerprint).toBe(FP_B);
  });

  it('captureActiveFromClip still re-stamps the active branch for its own edit results', async () => {
    const storage = memoryStorage();
    const client = createBranchClient({ fetch: authFetch, fingerprint, storage });
    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    await client.forkBranch({ name: 'A alt cut', bytes: CLIP_A, mediaId: 1 });

    // An edit result produced from the active branch's clip: lineage capture.
    await client.captureActiveFromClip({ bytes: CLIP_B, mediaId: 2, lastEdit: { tool: 'trim_video' }, kind: 'result' });

    const snap = client.snapshot();
    expect(snap.baseFingerprint).toBe(FP_A);
    expect(snap.activeBranch.name).toBe('A alt cut');
    expect(snap.activeBranch.clipFingerprint).toBe(FP_B);
    expect(snap.activeBranch.mediaId).toBe(2);
  });

  it('migrates a v1 single-workspace record into the keyed map', async () => {
    const storage = memoryStorage();
    storage.setItem(BRANCH_LOCAL_STORAGE_KEY, JSON.stringify({
      baseFingerprint: FP_A,
      activeBranchId: MAIN_BRANCH_ID,
      branches: [{
        id: MAIN_BRANCH_ID,
        name: 'Main',
        baseFingerprint: FP_A,
        mediaId: 1,
        clipFingerprint: FP_A,
        localOnly: true,
        plan: { steps: [{ id: 's1', tool: 'adjust_brightness', arguments: { brightness: 0 } }] },
      }],
    }));
    const client = createBranchClient({ fetch: authFetch, fingerprint, storage });
    expect(client.snapshot().baseFingerprint).toBe(FP_A);
    await client.listBranches({ bytes: CLIP_B, mediaId: 9 });
    const stored = JSON.parse(storage.getItem(BRANCH_LOCAL_STORAGE_KEY));
    expect(stored.version).toBe(2);
    expect(stored.workspaces[FP_A].branches).toHaveLength(1);
    expect(stored.workspaces[FP_B].branches.map((b) => b.name)).toEqual(['Main']);
  });

  it('explicit reset still clears every workspace', async () => {
    const storage = memoryStorage();
    const client = createBranchClient({ fetch: authFetch, fingerprint, storage });
    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    await client.listBranches({ bytes: CLIP_B, mediaId: 9 });
    client.reset();
    expect(storage.getItem(BRANCH_LOCAL_STORAGE_KEY)).toBeNull();
    expect(client.snapshot().branches).toEqual([]);
  });
});
