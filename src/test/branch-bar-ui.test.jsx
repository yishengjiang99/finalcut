// Phase F creative branching in the web editor. Pure / mocked — this file
// never shells out to ffmpeg via child_process.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import BranchBar from '../BranchBar.jsx';
import {
  createBranchClient,
  MAIN_BRANCH_ID,
  BRANCH_LOCAL_STORAGE_KEY,
  defaultForkName,
} from '../branchClient.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (name) => readFileSync(path.join(ROOT, '..', name), 'utf8');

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

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

function createFakeApi() {
  const records = new Map();
  let n = 0;
  const mint = () => {
    n += 1;
    return `br_${String(n).padStart(16, '0')}`;
  };
  const fetchImpl = vi.fn(async (url, init = {}) => {
    const parsed = new URL(String(url), 'http://local.test');
    const method = (init.method || 'GET').toUpperCase();
    const headers = init.headers || {};
    if (headers['sample-mode-pending']) {
      return jsonResponse(401, { error: 'Authentication required' });
    }
    if (parsed.pathname === '/api/edit-branches' && method === 'GET') {
      const fp = parsed.searchParams.get('baseFingerprint');
      const branches = [...records.values()].filter((row) => !fp || row.baseFingerprint === fp);
      return jsonResponse(200, { ok: true, branches });
    }
    if (parsed.pathname === '/api/edit-branches' && method === 'POST') {
      const body = JSON.parse(init.body);
      const branch = {
        id: mint(),
        name: body.name,
        baseFingerprint: body.baseFingerprint,
        parentBranchId: body.parentBranchId || null,
        plan: body.plan,
        summary: body.summary || '',
        citedEvidenceIds: [],
      };
      records.set(branch.id, branch);
      return jsonResponse(201, { ok: true, branch });
    }
    if (parsed.pathname === '/api/edit-branches/diff' && method === 'POST') {
      const body = JSON.parse(init.body);
      const left = records.get(body.leftId);
      const right = records.get(body.rightId);
      if (!left || !right) return jsonResponse(404, { error: 'Edit branch not found', code: 'not_found' });
      return jsonResponse(200, {
        ok: true,
        diff: {
          left: { id: left.id, name: left.name },
          right: { id: right.id, name: right.name },
          same: JSON.stringify(left.plan) === JSON.stringify(right.plan),
          steps: [],
        },
      });
    }
    const rename = /^\/api\/edit-branches\/([^/]+)\/rename$/.exec(parsed.pathname);
    if (rename && method === 'POST') {
      const branch = records.get(decodeURIComponent(rename[1]));
      if (!branch) return jsonResponse(404, { error: 'Edit branch not found', code: 'not_found' });
      branch.name = JSON.parse(init.body).name;
      return jsonResponse(200, { ok: true, branch });
    }
    const one = /^\/api\/edit-branches\/([^/]+)$/.exec(parsed.pathname);
    if (one && method === 'GET') {
      const branch = records.get(decodeURIComponent(one[1]));
      if (!branch) return jsonResponse(404, { error: 'Edit branch not found', code: 'not_found' });
      return jsonResponse(200, { ok: true, branch });
    }
    if (one && method === 'DELETE') {
      const id = decodeURIComponent(one[1]);
      if (!records.has(id)) return jsonResponse(404, { error: 'Edit branch not found', code: 'not_found' });
      records.delete(id);
      return jsonResponse(200, { ok: true, deleted: true });
    }
    return jsonResponse(404, { error: `unexpected ${method} ${parsed.pathname}` });
  });
  return { fetchImpl, records };
}

function harness(overrides = {}) {
  const media = new Map([[1, CLIP_A], [2, CLIP_B]]);
  const state = {
    bytes: CLIP_A,
    mediaId: 1,
    lastEdit: { resultId: 1, parentId: null },
  };
  const restoreClipState = vi.fn(async ({ mediaId, lastEdit }) => {
    const bytes = media.get(mediaId);
    if (!bytes) return false;
    state.mediaId = mediaId;
    state.bytes = bytes;
    state.lastEdit = lastEdit ?? null;
    return true;
  });
  return {
    media,
    state,
    restoreClipState,
    props: {
      clipLoaded: true,
      resetKey: 0,
      storage: memoryStorage(),
      fingerprint,
      getClipState: () => ({ ...state }),
      getBytesForMedia: (id) => media.get(id) || null,
      restoreClipState,
      headers: () => ({}),
      ...overrides,
    },
  };
}

describe('branchClient workspace', () => {
  let storage;

  beforeEach(() => {
    storage = memoryStorage();
  });

  it('lists Main, forks, switches, renames, and deletes without losing the other branch clip', async () => {
    const api = createFakeApi();
    const client = createBranchClient({ fetch: api.fetchImpl, fingerprint, storage });
    const media = new Map([[1, CLIP_A], [2, CLIP_B]]);
    const session = { mediaId: 1, bytes: CLIP_A, lastEdit: { resultId: 1, parentId: null } };
    const restore = vi.fn(async ({ mediaId, lastEdit }) => {
      session.mediaId = mediaId;
      session.bytes = media.get(mediaId);
      session.lastEdit = lastEdit ?? null;
      return Boolean(session.bytes);
    });

    await client.listBranches({ bytes: CLIP_A, mediaId: 1, lastEdit: session.lastEdit });
    expect(client.snapshot().activeBranch.name).toBe('Main');
    expect(client.snapshot().branches).toHaveLength(1);

    const forked = await client.forkBranch({
      name: 'Alt cut 2',
      bytes: CLIP_A,
      mediaId: 1,
      lastEdit: session.lastEdit,
    });
    expect(forked.ok).toBe(true);
    expect(forked.branch.name).toBe('Alt cut 2');
    expect(client.snapshot().branches).toHaveLength(2);
    expect(api.fetchImpl).toHaveBeenCalled();

    media.set(2, CLIP_B);
    session.mediaId = 2;
    session.bytes = CLIP_B;
    session.lastEdit = { resultId: 2, parentId: 1 };
    await client.captureActiveFromClip({ bytes: CLIP_B, mediaId: 2, lastEdit: session.lastEdit });

    const back = await client.switchBranch({
      branchId: MAIN_BRANCH_ID,
      bytes: CLIP_B,
      mediaId: 2,
      lastEdit: session.lastEdit,
      getBytesForMedia: (id) => media.get(id),
      restoreClipState: restore,
    });
    expect(back.ok).toBe(true);
    expect(session.mediaId).toBe(1);
    expect(session.bytes).toBe(CLIP_A);
    expect(client.snapshot().activeBranch.id).toBe(MAIN_BRANCH_ID);

    const renamed = await client.renameBranch({ branchId: forked.branch.id, name: 'Night cut' });
    expect(renamed.branch.name).toBe('Night cut');

    const compared = await client.compareBranches({ leftId: MAIN_BRANCH_ID, rightId: forked.branch.id });
    expect(compared.ok).toBe(true);
    expect(compared.diff.left.name).toBe('Main');

    const deleted = await client.deleteBranch({ branchId: forked.branch.id });
    expect(deleted.ok).toBe(true);
    expect(client.snapshot().branches.map((row) => row.id)).toEqual([MAIN_BRANCH_ID]);
  });

  it('falls back to local branches when the network is offline', async () => {
    const fetchImpl = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    const client = createBranchClient({ fetch: fetchImpl, fingerprint, storage });
    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    const forked = await client.forkBranch({ name: 'Alt cut 2', bytes: CLIP_A, mediaId: 1 });
    expect(forked.ok).toBe(true);
    expect(forked.offline).toBe(true);
    expect(forked.branch.localOnly).toBe(true);
    expect(client.snapshot().offline).toBe(true);
    expect(client.snapshot().branches).toHaveLength(2);
  });

  it('falls back locally in sample mode when the token is not ready and never calls the API unauthenticated', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(200, { ok: true, branches: [] }));
    const client = createBranchClient({
      fetch: fetchImpl,
      fingerprint,
      storage,
      headers: () => ({ 'sample-mode-pending': '1' }),
    });
    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    const forked = await client.forkBranch({ bytes: CLIP_A, mediaId: 1 });
    expect(forked.branch.name).toBe(defaultForkName(1));
    expect(forked.branch.localOnly).toBe(true);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rolls back a switch when the restored clip fingerprint does not match', async () => {
    const api = createFakeApi();
    const client = createBranchClient({ fetch: api.fetchImpl, fingerprint, storage });
    const media = new Map([[1, CLIP_A], [2, CLIP_B]]);
    const session = { mediaId: 1, bytes: CLIP_A, lastEdit: null };
    const restore = vi.fn(async ({ mediaId, lastEdit }) => {
      session.mediaId = mediaId;
      session.bytes = media.get(mediaId);
      session.lastEdit = lastEdit ?? null;
      return Boolean(session.bytes);
    });

    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    const forked = await client.forkBranch({ name: 'Alt cut 2', bytes: CLIP_A, mediaId: 1 });
    media.set(2, CLIP_B);
    session.mediaId = 2;
    session.bytes = CLIP_B;
    await client.captureActiveFromClip({ bytes: CLIP_B, mediaId: 2 });

    await client.switchBranch({
      branchId: MAIN_BRANCH_ID,
      bytes: CLIP_B,
      mediaId: 2,
      getBytesForMedia: (id) => media.get(id),
      restoreClipState: restore,
    });
    expect(session.mediaId).toBe(1);

    media.set(2, CLIP_A); // fork snapshot no longer matches
    const refused = await client.switchBranch({
      branchId: forked.branch.id,
      bytes: CLIP_A,
      mediaId: 1,
      lastEdit: session.lastEdit,
      getBytesForMedia: (id) => media.get(id),
      restoreClipState: restore,
    });
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe('fingerprint_mismatch');
    expect(refused.rolledBack).toBe(true);
    expect(session.mediaId).toBe(1);
    expect(session.bytes).toBe(CLIP_A);
    expect(client.snapshot().activeBranch.id).toBe(MAIN_BRANCH_ID);
  });

  it('does not treat an auth failure as a successful server write', async () => {
    const fetchImpl = vi.fn(async () => jsonResponse(401, { error: 'Authentication required' }));
    const client = createBranchClient({ fetch: fetchImpl, fingerprint, storage });
    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    const forked = await client.forkBranch({ name: 'Alt cut 2', bytes: CLIP_A, mediaId: 1 });
    expect(forked.ok).toBe(true);
    expect(forked.branch.localOnly).toBe(true);
    expect(client.snapshot().authBlocked).toBe(true);
    expect(fetchImpl.mock.calls.every(([, init]) => init?.credentials === 'include')).toBe(true);
  });

  it('resets a stored workspace when the open clip fingerprint does not match', async () => {
    storage.setItem(BRANCH_LOCAL_STORAGE_KEY, JSON.stringify({
      baseFingerprint: FP_A,
      activeBranchId: MAIN_BRANCH_ID,
      branches: [
        {
          id: MAIN_BRANCH_ID,
          name: 'Main',
          baseFingerprint: FP_A,
          mediaId: 1,
          clipFingerprint: FP_A,
          plan: { steps: [{ id: 's1', tool: 'adjust_brightness', arguments: { brightness: 0 } }] },
        },
        {
          id: 'br_stale_from_clip_a',
          name: 'Stale alt',
          baseFingerprint: FP_A,
          mediaId: 2,
          clipFingerprint: FP_A,
          plan: { steps: [{ id: 's1', tool: 'adjust_brightness', arguments: { brightness: 1 } }] },
        },
      ],
    }));
    const api = createFakeApi();
    const client = createBranchClient({ fetch: api.fetchImpl, fingerprint, storage });
    expect(client.snapshot().branches.map((row) => row.name)).toEqual(['Main', 'Stale alt']);

    await client.listBranches({ bytes: CLIP_B, mediaId: 9 });
    const snap = client.snapshot();
    expect(snap.baseFingerprint).toBe(FP_B);
    expect(snap.branches.map((row) => row.name)).toEqual(['Main']);
    expect(snap.branches.some((row) => row.name === 'Stale alt')).toBe(false);
    expect(snap.activeBranch.id).toBe(MAIN_BRANCH_ID);
    expect(snap.activeBranch.mediaId).toBe(9);
  });

  it('keeps a stored workspace when the open clip matches a saved branch fingerprint', async () => {
    storage.setItem(BRANCH_LOCAL_STORAGE_KEY, JSON.stringify({
      baseFingerprint: FP_A,
      activeBranchId: 'br_result_clip',
      branches: [
        {
          id: MAIN_BRANCH_ID,
          name: 'Main',
          baseFingerprint: FP_A,
          mediaId: 1,
          clipFingerprint: FP_A,
          plan: { steps: [{ id: 's1', tool: 'adjust_brightness', arguments: { brightness: 0 } }] },
        },
        {
          id: 'br_result_clip',
          name: 'Result cut',
          baseFingerprint: FP_A,
          mediaId: 2,
          clipFingerprint: FP_B,
          plan: { steps: [{ id: 's1', tool: 'adjust_brightness', arguments: { brightness: 1 } }] },
        },
      ],
    }));
    const api = createFakeApi();
    const client = createBranchClient({ fetch: api.fetchImpl, fingerprint, storage });
    await client.listBranches({ bytes: CLIP_B, mediaId: 2 });
    expect(client.snapshot().baseFingerprint).toBe(FP_A);
    expect(client.snapshot().branches.map((row) => row.name)).toEqual(['Main', 'Result cut']);
    expect(client.snapshot().activeBranch.id).toBe('br_result_clip');
  });

  it('does not assign the open clip mediaId to unseen server branches', async () => {
    const api = createFakeApi();
    api.records.set('br_unseen_server', {
      id: 'br_unseen_server',
      name: 'Server alt',
      baseFingerprint: FP_A,
      parentBranchId: null,
      plan: { steps: [{ id: 's1', tool: 'adjust_brightness', arguments: { brightness: 2 } }] },
      summary: 'from another session',
    });
    const client = createBranchClient({ fetch: api.fetchImpl, fingerprint, storage });
    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    const unseen = client.snapshot().branches.find((row) => row.id === 'br_unseen_server');
    expect(unseen).toBeTruthy();
    expect(unseen.mediaId).toBeNull();
    expect(unseen.clipFingerprint).toBeNull();
    expect(client.snapshot().branches.find((row) => row.id === MAIN_BRANCH_ID).mediaId).toBe(1);
  });

  it('refuses to switch to an unseen server branch when the open clip fingerprint does not match', async () => {
    const api = createFakeApi();
    api.records.set('br_unseen_server', {
      id: 'br_unseen_server',
      name: 'Server alt',
      baseFingerprint: FP_A,
      parentBranchId: null,
      plan: { steps: [{ id: 's1', tool: 'adjust_brightness', arguments: { brightness: 2 } }] },
      summary: 'from another session',
    });
    const client = createBranchClient({ fetch: api.fetchImpl, fingerprint, storage });
    const media = new Map([[1, CLIP_A], [2, CLIP_B]]);
    const session = { mediaId: 1, bytes: CLIP_A, lastEdit: null };
    const restore = vi.fn(async ({ mediaId, lastEdit }) => {
      session.mediaId = mediaId;
      session.bytes = media.get(mediaId);
      session.lastEdit = lastEdit ?? null;
      return Boolean(session.bytes);
    });

    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    session.mediaId = 2;
    session.bytes = CLIP_B;
    await client.captureActiveFromClip({ bytes: CLIP_B, mediaId: 2 });

    const refused = await client.switchBranch({
      branchId: 'br_unseen_server',
      bytes: CLIP_B,
      mediaId: 2,
      getBytesForMedia: (id) => media.get(id),
      restoreClipState: restore,
    });
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe('fingerprint_mismatch');
    expect(refused.rolledBack).toBe(true);
    expect(session.mediaId).toBe(2);
    expect(session.bytes).toBe(CLIP_B);
    expect(client.snapshot().activeBranch.id).toBe(MAIN_BRANCH_ID);
    expect(restore).toHaveBeenCalledTimes(1);
    expect(restore).toHaveBeenCalledWith({ mediaId: 2, lastEdit: null });
  });

  it('keeps a known local mediaId when listing the same server branch again', async () => {
    const api = createFakeApi();
    const client = createBranchClient({ fetch: api.fetchImpl, fingerprint, storage });
    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    const forked = await client.forkBranch({ name: 'Alt cut 2', bytes: CLIP_A, mediaId: 1 });
    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    const listed = client.snapshot().branches.find((row) => row.id === forked.branch.id);
    expect(listed.mediaId).toBe(1);
    expect(listed.clipFingerprint).toBe(FP_A);
  });
});

describe('branchClient rename and delete server errors', () => {
  let storage;

  beforeEach(() => {
    storage = memoryStorage();
  });

  async function seededRemoteClient(fetchOverride) {
    const api = createFakeApi();
    const fetchImpl = vi.fn(async (url, init = {}) => {
      if (typeof fetchOverride === 'function') {
        const overridden = await fetchOverride(url, init, api);
        if (overridden) return overridden;
      }
      return api.fetchImpl(url, init);
    });
    const client = createBranchClient({ fetch: fetchImpl, fingerprint, storage });
    await client.listBranches({ bytes: CLIP_A, mediaId: 1 });
    const forked = await client.forkBranch({ name: 'Alt cut 2', bytes: CLIP_A, mediaId: 1 });
    await client.switchBranch({
      branchId: MAIN_BRANCH_ID,
      bytes: CLIP_A,
      mediaId: 1,
    });
    return { api, client, forked, fetchImpl };
  }

  it.each([
    [500, /server could not rename|Nothing was changed/i],
    [429, /too many branch requests|Nothing was changed/i],
    [400, /name is invalid|Nothing was changed/i],
  ])('surfaces HTTP %s on rename and leaves the local name unchanged', async (status, message) => {
    const { client, forked } = await seededRemoteClient(async (url) => {
      if (String(url).includes('/rename')) {
        return jsonResponse(status, { error: status === 400 ? 'name is invalid' : 'upstream failed' });
      }
      return null;
    });
    const before = client.snapshot().branches.find((row) => row.id === forked.branch.id).name;
    const renamed = await client.renameBranch({ branchId: forked.branch.id, name: 'Night cut' });
    expect(renamed.ok).toBe(false);
    expect(renamed.error).toMatch(message);
    expect(client.snapshot().branches.find((row) => row.id === forked.branch.id).name).toBe(before);
  });

  it.each([500, 429, 400])('surfaces HTTP %s on delete and keeps the branch', async (status) => {
    const { client, forked, fetchImpl, api } = await seededRemoteClient();
    fetchImpl.mockImplementation(async (url, init = {}) => {
      if ((init.method || 'GET').toUpperCase() === 'DELETE') {
        return jsonResponse(status, { error: 'upstream failed' });
      }
      return api.fetchImpl(url, init);
    });
    const deleted = await client.deleteBranch({ branchId: forked.branch.id });
    expect(deleted.ok).toBe(false);
    expect(deleted.error).toMatch(/Nothing was changed/i);
    expect(client.snapshot().branches.some((row) => row.id === forked.branch.id)).toBe(true);
  });

  it('falls back locally when rename or delete cannot reach the network', async () => {
    const { client, forked, fetchImpl } = await seededRemoteClient();
    fetchImpl.mockImplementation(async () => { throw new TypeError('Failed to fetch'); });

    const renamed = await client.renameBranch({ branchId: forked.branch.id, name: 'Offline name' });
    expect(renamed.ok).toBe(true);
    expect(renamed.branch.name).toBe('Offline name');
    expect(client.snapshot().offline).toBe(true);

    const deleted = await client.deleteBranch({ branchId: forked.branch.id });
    expect(deleted.ok).toBe(true);
    expect(client.snapshot().branches.some((row) => row.id === forked.branch.id)).toBe(false);
  });

  it('falls back locally when rename or delete is auth-unavailable', async () => {
    const { client, forked, fetchImpl } = await seededRemoteClient();
    fetchImpl.mockImplementation(async () => jsonResponse(401, { error: 'Authentication required' }));

    const renamed = await client.renameBranch({ branchId: forked.branch.id, name: 'Local rename' });
    expect(renamed.ok).toBe(true);
    expect(renamed.branch.name).toBe('Local rename');
    expect(client.snapshot().authBlocked).toBe(true);

    const deleted = await client.deleteBranch({ branchId: forked.branch.id });
    expect(deleted.ok).toBe(true);
    expect(client.snapshot().branches.some((row) => row.id === forked.branch.id)).toBe(false);
  });
});

describe('BranchBar UI', () => {
  it('stays hidden until a clip is loaded', () => {
    const { props } = harness({ clipLoaded: false });
    const { container } = render(<BranchBar {...props} fetch={createFakeApi().fetchImpl} />);
    expect(container.querySelector('[data-testid="branch-bar"]')).toBeNull();
  });

  it('shows Main, forks a named branch, switches, and deletes the inactive fork', async () => {
    const api = createFakeApi();
    const { props, state, restoreClipState, media } = harness();
    render(<BranchBar {...props} fetch={api.fetchImpl} />);

    expect(await screen.findByTestId('branch-bar')).toBeInTheDocument();
    expect(screen.getByTestId('branch-active-name')).toHaveTextContent('Main');
    expect(screen.getByTestId('branch-count')).toHaveTextContent('1 branch');

    fireEvent.click(screen.getByRole('button', { name: 'Fork' }));
    fireEvent.change(screen.getByLabelText('New branch name'), { target: { value: 'Alt cut 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save fork' }));

    await waitFor(() => expect(screen.getByTestId('branch-active-name')).toHaveTextContent('Alt cut 2'));
    expect(screen.getByTestId('branch-count')).toHaveTextContent('2 branches');

    media.set(2, CLIP_B);
    state.mediaId = 2;
    state.bytes = CLIP_B;
    state.lastEdit = { resultId: 2, parentId: 1 };

    fireEvent.click(screen.getByRole('button', { name: 'Main' }));
    await waitFor(() => expect(screen.getByTestId('branch-active-name')).toHaveTextContent('Main'));
    expect(restoreClipState).toHaveBeenCalled();
    expect(state.mediaId).toBe(1);

    fireEvent.click(screen.getByRole('button', { name: 'Delete Alt cut 2' }));
    await waitFor(() => expect(screen.getByTestId('branch-count')).toHaveTextContent('1 branch'));
    expect(screen.queryByRole('button', { name: 'Alt cut 2' })).toBeNull();
  });

  it('renames the active branch and compares against the other cut', async () => {
    const api = createFakeApi();
    const { props } = harness();
    render(<BranchBar {...props} fetch={api.fetchImpl} />);
    await screen.findByTestId('branch-bar');

    fireEvent.click(screen.getByRole('button', { name: 'Fork' }));
    fireEvent.click(screen.getByRole('button', { name: 'Save fork' }));
    await waitFor(() => expect(screen.getByTestId('branch-count')).toHaveTextContent('2 branches'));

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('Branch name'), { target: { value: 'Night cut' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(screen.getByTestId('branch-active-name')).toHaveTextContent('Night cut'));

    fireEvent.click(screen.getByRole('button', { name: 'Compare' }));
    await waitFor(() => expect(screen.getByTestId('branch-compare')).toHaveTextContent(/Night cut/));

    fireEvent.click(screen.getByRole('button', { name: 'Main' }));
    await waitFor(() => expect(screen.getByTestId('branch-active-name')).toHaveTextContent('Main'));
    expect(screen.queryByTestId('branch-compare')).toBeNull();
  });

  it('shows a rename server error and keeps the previous branch name', async () => {
    const api = createFakeApi();
    const inner = api.fetchImpl;
    const fetchImpl = vi.fn(async (url, init = {}) => {
      if (String(url).includes('/rename')) {
        return jsonResponse(500, { error: 'upstream failed' });
      }
      return inner(url, init);
    });
    const { props } = harness();
    render(<BranchBar {...props} fetch={fetchImpl} />);
    await screen.findByTestId('branch-bar');

    fireEvent.click(screen.getByRole('button', { name: 'Fork' }));
    fireEvent.change(screen.getByLabelText('New branch name'), { target: { value: 'Alt cut 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save fork' }));
    await waitFor(() => expect(screen.getByTestId('branch-active-name')).toHaveTextContent('Alt cut 2'));

    fireEvent.click(screen.getByRole('button', { name: 'Rename' }));
    fireEvent.change(screen.getByLabelText('Branch name'), { target: { value: 'Night cut' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save name' }));
    await waitFor(() => expect(screen.getByTestId('branch-error')).toHaveTextContent(/server could not rename|Nothing was changed/i));
    expect(screen.getByTestId('branch-active-name')).toHaveTextContent('Alt cut 2');
    expect(screen.queryByTestId('branch-active-name')).not.toHaveTextContent('Night cut');
  });

  it('keeps working offline and in sample fallback without crashing', async () => {
    const { props } = harness({
      headers: () => ({ 'sample-mode-pending': '1' }),
    });
    const fetchImpl = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    render(<BranchBar {...props} fetch={fetchImpl} />);
    await screen.findByTestId('branch-bar');

    fireEvent.click(screen.getByRole('button', { name: 'Fork' }));
    fireEvent.change(screen.getByLabelText('New branch name'), { target: { value: 'Alt cut 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save fork' }));
    await waitFor(() => expect(screen.getByTestId('branch-active-name')).toHaveTextContent('Alt cut 2'));
    expect(screen.getByTestId('branch-offline')).toHaveTextContent('Local');
  });

  it('shows a fingerprint mismatch and leaves the active branch unchanged', async () => {
    const api = createFakeApi();
    const { props, state, media } = harness();
    render(<BranchBar {...props} fetch={api.fetchImpl} />);
    await screen.findByTestId('branch-bar');

    fireEvent.click(screen.getByRole('button', { name: 'Fork' }));
    fireEvent.change(screen.getByLabelText('New branch name'), { target: { value: 'Alt cut 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'Save fork' }));
    await waitFor(() => expect(screen.getByTestId('branch-active-name')).toHaveTextContent('Alt cut 2'));

    media.set(2, CLIP_B);
    state.mediaId = 2;
    state.bytes = CLIP_B;
    fireEvent.click(screen.getByRole('button', { name: 'Main' }));
    await waitFor(() => expect(screen.getByTestId('branch-active-name')).toHaveTextContent('Main'));

    media.set(2, CLIP_A);
    fireEvent.click(screen.getByRole('button', { name: 'Alt cut 2' }));
    await waitFor(() => expect(screen.getByTestId('branch-error')).toHaveTextContent(/different clip|Nothing was changed|fingerprint/i));
    expect(screen.getByTestId('branch-active-name')).toHaveTextContent('Main');
    expect(state.mediaId).toBe(1);
  });
});

describe('editor wiring stays modular', () => {
  it('mounts BranchBar from App.jsx and resets it on a new project or project import', () => {
    const src = readSrc('App.jsx');
    expect(src).toMatch(/import BranchBar from '\.\/BranchBar\.jsx'/);
    expect(src).toMatch(/<BranchBar/);
    expect(src).toMatch(/setBranchResetKey/);
    const handleNew = src.slice(src.indexOf('const handleNewProject'), src.indexOf('const handleExportProjectFile'));
    expect(handleNew).toMatch(/setBranchResetKey/);
    const handleImport = src.slice(src.indexOf('const handleImportProjectFile'), src.indexOf('const openFilePicker'));
    expect(handleImport).toMatch(/setBranchResetKey/);
    expect(src).not.toMatch(/featureFlag|rollout|cohort/i);
  });

  it('does not import child_process', () => {
    for (const name of ['branchClient.js', 'BranchBar.jsx', '../test/branch-bar-ui.test.jsx']) {
      const src = name.startsWith('../')
        ? readFileSync(path.join(ROOT, 'branch-bar-ui.test.jsx'), 'utf8')
        : readSrc(name);
      expect(src).not.toMatch(/from ['"]child_process['"]/);
      expect(src).not.toMatch(/require\(['"]child_process['"]\)/);
      expect(src).not.toMatch(/\b(execSync|spawnSync)\s*\(/);
    }
  });
});
