// Browser client for Phase F creative edit branches.
// Wraps /api/edit-branches (list, create, fork, rename, diff, delete) and keeps
// a local workspace so the editor can fork/switch/restore clip selection.
// Offline and sample-without-token fall back to memory/localStorage.
// Auth failures never retry without credentials.

import { fingerprintBytes } from './mediaAnalysisClient.js';
import { lastAppliedPlanSteps, matchBranchFingerprint } from './editBranchesClient.js';

export const MAIN_BRANCH_ID = 'main';
export const MAIN_BRANCH_NAME = 'Main';
export const BRANCH_LOCAL_STORAGE_KEY = 'finalcap.editBranches.workspace';

const SNAPSHOT_PLAN = Object.freeze({
  steps: [{ id: 's1', tool: 'adjust_brightness', arguments: { brightness: 0 } }],
});

function cloneJson(value) {
  return value == null ? value : JSON.parse(JSON.stringify(value));
}

function nowIso() {
  return new Date().toISOString();
}

function mintLocalId() {
  const rand = Math.random().toString(16).slice(2, 10);
  return `local_${Date.now().toString(16)}${rand}`.slice(0, 32);
}

export function defaultForkName(existingCount) {
  const n = Math.max(2, Number(existingCount) + 1 || 2);
  return `Alt cut ${n}`;
}

export function snapshotPlan(steps) {
  const source = Array.isArray(steps) && steps.length ? steps : lastAppliedPlanSteps();
  if (Array.isArray(source) && source.length) {
    return {
      steps: source.map((step, index) => ({
        id: typeof step.id === 'string' && step.id.trim() ? step.id.trim() : `s${index + 1}`,
        tool: String(step.tool || 'adjust_brightness'),
        arguments: step.arguments && typeof step.arguments === 'object' ? cloneJson(step.arguments) : {},
      })),
    };
  }
  return cloneJson(SNAPSHOT_PLAN);
}

export function localDiffBranches(left, right) {
  const leftSteps = left?.plan?.steps || [];
  const rightSteps = right?.plan?.steps || [];
  const rightById = new Map(rightSteps.map((step, index) => [step.id || `idx:${index}`, { step, index }]));
  const seen = new Set();
  const steps = [];
  leftSteps.forEach((leftStep, leftIndex) => {
    const key = leftStep.id || `idx:${leftIndex}`;
    const match = rightById.get(key);
    if (!match) {
      steps.push({ id: key, status: 'left_only', left: leftStep, right: null });
      return;
    }
    seen.add(key);
    const same = JSON.stringify(leftStep) === JSON.stringify(match.step);
    steps.push({ id: key, status: same ? 'same' : 'changed', left: leftStep, right: match.step });
  });
  rightSteps.forEach((rightStep, rightIndex) => {
    const key = rightStep.id || `idx:${rightIndex}`;
    if (seen.has(key)) return;
    steps.push({ id: key, status: 'right_only', left: null, right: rightStep });
  });
  return {
    baseFingerprint: left?.baseFingerprint || right?.baseFingerprint || null,
    left: { id: left?.id, name: left?.name },
    right: { id: right?.id, name: right?.name },
    same: steps.every((row) => row.status === 'same') && leftSteps.length === rightSteps.length,
    steps,
  };
}

function emptyWorkspace() {
  return {
    baseFingerprint: null,
    activeBranchId: MAIN_BRANCH_ID,
    branches: [],
    offline: false,
    authBlocked: false,
  };
}

function publicBranch(branch) {
  return {
    id: branch.id,
    name: branch.name,
    baseFingerprint: branch.baseFingerprint,
    parentBranchId: branch.parentBranchId || null,
    plan: cloneJson(branch.plan || SNAPSHOT_PLAN),
    summary: branch.summary || '',
    mediaId: branch.mediaId ?? null,
    clipFingerprint: branch.clipFingerprint || null,
    lastEdit: branch.lastEdit ? cloneJson(branch.lastEdit) : null,
    localOnly: Boolean(branch.localOnly),
    createdAt: branch.createdAt || nowIso(),
    updatedAt: branch.updatedAt || nowIso(),
  };
}

function readStorage(storage) {
  if (!storage) return null;
  try {
    const raw = storage.getItem(BRANCH_LOCAL_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return null;
    return parsed;
  } catch {
    return null;
  }
}

const UNKEYED_WORKSPACE = '';

// Local branches live in per-clip workspaces keyed by base fingerprint
// (#236): opening a different clip must not destroy the previous clip's
// local-only branches — they are stashed under their own key and come back
// when that clip is reopened. Storage v2: { version, currentKey, workspaces }.
// The v1 shape (a single workspace) migrates to the keyed map on first read.
function readWorkspaceMap(storage) {
  const parsed = readStorage(storage);
  if (!parsed) return { map: {}, currentKey: UNKEYED_WORKSPACE };
  if (parsed.version === 2 && parsed.workspaces && typeof parsed.workspaces === 'object') {
    const map = {};
    for (const [key, ws] of Object.entries(parsed.workspaces)) {
      if (!ws || !Array.isArray(ws.branches)) continue;
      map[key] = {
        baseFingerprint: ws.baseFingerprint || null,
        activeBranchId: ws.activeBranchId || MAIN_BRANCH_ID,
        branches: ws.branches.map(publicBranch),
      };
    }
    return { map, currentKey: typeof parsed.currentKey === 'string' ? parsed.currentKey : UNKEYED_WORKSPACE };
  }
  if (Array.isArray(parsed.branches)) {
    const key = parsed.baseFingerprint || UNKEYED_WORKSPACE;
    return {
      map: {
        [key]: {
          baseFingerprint: parsed.baseFingerprint || null,
          activeBranchId: parsed.activeBranchId || MAIN_BRANCH_ID,
          branches: parsed.branches.map(publicBranch),
        },
      },
      currentKey: key,
    };
  }
  return { map: {}, currentKey: UNKEYED_WORKSPACE };
}

function writeWorkspaceMap(storage, map, currentKey) {
  if (!storage) return;
  try {
    const workspaces = {};
    for (const [key, ws] of Object.entries(map)) {
      workspaces[key] = {
        baseFingerprint: ws.baseFingerprint,
        activeBranchId: ws.activeBranchId,
        branches: ws.branches.map(publicBranch),
      };
    }
    storage.setItem(BRANCH_LOCAL_STORAGE_KEY, JSON.stringify({ version: 2, currentKey, workspaces }));
  } catch {
    // Quota or private mode: memory still holds the workspaces.
  }
}

function isAuthFailure(status) {
  return status === 401 || status === 403;
}

function isNetworkFailure(error) {
  if (!error) return true;
  if (error.name === 'TypeError') return true;
  const message = String(error.message || error);
  return /network|failed to fetch|offline|load failed/i.test(message);
}

function canFallbackLocally(error) {
  if (!error) return true;
  if (error.code === 'offline' || error.code === 'auth') return true;
  if (isAuthFailure(error.status)) return true;
  if (error.status != null) return false;
  return isNetworkFailure(error);
}

function plainBranchError(error, action) {
  const status = Number(error?.status);
  if (status === 429) {
    return 'Too many branch requests right now. Wait a moment and try again. Nothing was changed.';
  }
  if (status >= 500) {
    return `The server could not ${action} that branch. Try again in a moment. Nothing was changed.`;
  }
  if (status === 404 || error?.code === 'not_found') {
    return 'That branch is no longer on the server. Nothing was changed.';
  }
  const raw = String(error?.message || '').trim();
  if (raw && !/^edit branch request failed/i.test(raw)) {
    return /nothing was changed/i.test(raw) ? raw : `${raw.replace(/\.*$/, '')}. Nothing was changed.`;
  }
  return `Could not ${action} that branch. Nothing was changed.`;
}

/**
 * @param {{
 *   fetch?: typeof fetch,
 *   headers?: () => Record<string, string>,
 *   fingerprint?: typeof fingerprintBytes,
 *   storage?: Storage | null,
 *   credentials?: RequestCredentials,
 * }} [opts]
 */
export function createBranchClient({
  fetch: fetchImpl = (...args) => fetch(...args),
  headers = () => ({}),
  fingerprint = fingerprintBytes,
  storage = typeof localStorage !== 'undefined' ? localStorage : null,
  credentials = 'include',
} = {}) {
  const loadedMap = readWorkspaceMap(storage);
  let workspaceMap = loadedMap.map;
  let currentKey = loadedMap.currentKey;
  let workspace = emptyWorkspace();
  if (workspaceMap[currentKey]) {
    workspace = {
      ...emptyWorkspace(),
      baseFingerprint: workspaceMap[currentKey].baseFingerprint || null,
      activeBranchId: workspaceMap[currentKey].activeBranchId || MAIN_BRANCH_ID,
      branches: workspaceMap[currentKey].branches,
    };
  }

  function persist() {
    // A workspace is keyed by its base fingerprint once it has one.
    const key = workspace.baseFingerprint || currentKey;
    if (key !== currentKey) {
      delete workspaceMap[currentKey];
      currentKey = key;
    }
    workspaceMap[currentKey] = {
      baseFingerprint: workspace.baseFingerprint,
      activeBranchId: workspace.activeBranchId,
      branches: workspace.branches,
    };
    writeWorkspaceMap(storage, workspaceMap, currentKey);
  }

  // Stash the current workspace under its own key and load (or start) the
  // workspace for another clip. Nothing is discarded (#236).
  function switchWorkspaceTo(clipFingerprint) {
    persist();
    currentKey = clipFingerprint || UNKEYED_WORKSPACE;
    const existing = workspaceMap[currentKey];
    workspace = existing
      ? {
        ...emptyWorkspace(),
        baseFingerprint: existing.baseFingerprint || clipFingerprint || null,
        activeBranchId: existing.activeBranchId || MAIN_BRANCH_ID,
        branches: existing.branches,
      }
      : { ...emptyWorkspace(), baseFingerprint: clipFingerprint || null };
    persist();
  }

  function snapshot() {
    return {
      baseFingerprint: workspace.baseFingerprint,
      activeBranchId: workspace.activeBranchId,
      offline: workspace.offline,
      authBlocked: workspace.authBlocked,
      branches: workspace.branches.map(publicBranch),
      activeBranch: (() => {
        const current = activeBranch() || mainBranch();
        return current ? publicBranch(current) : {
          id: MAIN_BRANCH_ID,
          name: MAIN_BRANCH_NAME,
          baseFingerprint: workspace.baseFingerprint,
          parentBranchId: null,
          plan: cloneJson(SNAPSHOT_PLAN),
          summary: '',
          mediaId: null,
          clipFingerprint: null,
          lastEdit: null,
          localOnly: true,
        };
      })(),
    };
  }

  function mainBranch() {
    return workspace.branches.find((row) => row.id === MAIN_BRANCH_ID) || workspace.branches[0] || null;
  }

  function activeBranch() {
    return workspace.branches.find((row) => row.id === workspace.activeBranchId) || mainBranch();
  }

  function findBranch(id) {
    return workspace.branches.find((row) => row.id === id) || null;
  }

  function upsert(branch) {
    const next = publicBranch(branch);
    const index = workspace.branches.findIndex((row) => row.id === next.id);
    if (index >= 0) workspace.branches[index] = { ...workspace.branches[index], ...next };
    else workspace.branches.push(next);
    persist();
    return findBranch(next.id);
  }

  async function fingerprintClip(bytes) {
    if (!bytes) return null;
    return fingerprint(bytes);
  }

  function requestHeaders(body) {
    const extra = typeof headers === 'function' ? headers() : (headers || {});
    return {
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...extra,
    };
  }

  function hasAuthMaterial(headerMap) {
    if (headerMap?.['sample-access-token']) return true;
    if (headerMap?.Authorization || headerMap?.authorization) return true;
    // Session cookies ride on credentials: 'include'. Sample mode without a
    // token must not call the API unauthenticated.
    return credentials === 'include' && !headerMap?.['sample-mode-pending'];
  }

  async function api(path, { method = 'GET', body } = {}) {
    const headerMap = requestHeaders(body);
    if (headerMap['sample-mode-pending']) {
      const error = new Error('Sample access token is not ready');
      error.code = 'offline';
      throw error;
    }
    let response;
    try {
      response = await fetchImpl(path, {
        method,
        credentials,
        headers: headerMap,
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
    } catch (error) {
      workspace.offline = true;
      persist();
      const wrapped = new Error(error?.message || 'Network request failed');
      wrapped.code = 'offline';
      wrapped.cause = error;
      throw wrapped;
    }
    if (!response) {
      workspace.offline = true;
      const error = new Error('Network request failed');
      error.code = 'offline';
      throw error;
    }
    const payload = await response.json().catch(() => ({}));
    if (!response.ok) {
      const error = new Error(payload.error || `edit branch request failed (${response.status || 'offline'})`);
      error.code = payload.code || (response.status === 404 ? 'not_found' : (isAuthFailure(response.status) ? 'auth' : 'request_failed'));
      error.status = response.status;
      if (isAuthFailure(response.status)) workspace.authBlocked = true;
      throw error;
    }
    workspace.offline = false;
    workspace.authBlocked = false;
    return payload;
  }

  async function tryApi(path, options) {
    try {
      return { ok: true, body: await api(path, options) };
    } catch (error) {
      if (error?.code === 'offline' || isNetworkFailure(error) || error?.code === 'auth' || error?.code === 'request_failed') {
        if (error?.code === 'auth') workspace.authBlocked = true;
        if (error?.code === 'offline' || isNetworkFailure(error)) workspace.offline = true;
        persist();
        return { ok: false, error };
      }
      throw error;
    }
  }

  function workspaceMatchesOpenClip(clipFingerprint) {
    if (!clipFingerprint) return true;
    if (!workspace.baseFingerprint && workspace.branches.length === 0) return true;
    if (workspace.baseFingerprint && workspace.baseFingerprint === clipFingerprint) return true;
    return workspace.branches.some((row) => row.clipFingerprint && row.clipFingerprint === clipFingerprint);
  }

  function listedMediaId(previous, { mediaId, clipFingerprint, remoteClipFingerprint } = {}) {
    if (previous?.mediaId != null) return previous.mediaId;
    const verified = Boolean(clipFingerprint) && (
      (previous?.clipFingerprint && previous.clipFingerprint === clipFingerprint)
      || (remoteClipFingerprint && remoteClipFingerprint === clipFingerprint)
    );
    return verified ? (mediaId ?? null) : null;
  }

  async function ensureMain({ bytes, mediaId = null, lastEdit = null } = {}) {
    const clipFingerprint = await fingerprintClip(bytes);
    if (clipFingerprint && !workspaceMatchesOpenClip(clipFingerprint)) {
      // A different clip is open: stash this workspace under its own key
      // and load that clip's workspace — never destroy local branches (#236).
      switchWorkspaceTo(clipFingerprint);
    }
    if (!workspace.baseFingerprint && clipFingerprint) workspace.baseFingerprint = clipFingerprint;
    let main = findBranch(MAIN_BRANCH_ID);
    if (!main) {
      main = upsert({
        id: MAIN_BRANCH_ID,
        name: MAIN_BRANCH_NAME,
        baseFingerprint: workspace.baseFingerprint,
        parentBranchId: null,
        plan: snapshotPlan(),
        summary: 'Original working cut',
        mediaId,
        clipFingerprint,
        lastEdit,
        localOnly: true,
      });
    } else if (workspace.activeBranchId === MAIN_BRANCH_ID) {
      upsert({
        ...main,
        mediaId: mediaId ?? main.mediaId,
        clipFingerprint: clipFingerprint || main.clipFingerprint,
        lastEdit: lastEdit ?? main.lastEdit,
      });
    }
    if (!workspace.activeBranchId) workspace.activeBranchId = MAIN_BRANCH_ID;
    persist();
    return snapshot();
  }

  async function listBranches({ bytes, mediaId = null, lastEdit = null } = {}) {
    await ensureMain({ bytes, mediaId, lastEdit });
    const query = workspace.baseFingerprint
      ? `?${new URLSearchParams({ baseFingerprint: workspace.baseFingerprint })}`
      : '';
    const clipFingerprint = await fingerprintClip(bytes);
    const result = await tryApi(`/api/edit-branches${query}`);
    if (result.ok) {
      const remote = Array.isArray(result.body?.branches) ? result.body.branches : [];
      const localById = new Map(workspace.branches.map((row) => [row.id, row]));
      for (const row of remote) {
        const previous = localById.get(row.id);
        upsert({
          ...row,
          mediaId: listedMediaId(previous, {
            mediaId,
            clipFingerprint,
            remoteClipFingerprint: row.clipFingerprint || null,
          }),
          clipFingerprint: previous?.clipFingerprint || row.clipFingerprint || null,
          lastEdit: previous?.lastEdit || null,
          localOnly: false,
        });
      }
    }
    persist();
    return snapshot();
  }

  function captureActive({ mediaId = null, bytesFingerprint = null, lastEdit = null, plan = null } = {}) {
    const current = activeBranch();
    if (!current) return snapshot();
    upsert({
      ...current,
      mediaId: mediaId ?? current.mediaId,
      clipFingerprint: bytesFingerprint || current.clipFingerprint,
      lastEdit: lastEdit === undefined ? current.lastEdit : lastEdit,
      plan: plan ? snapshotPlan(plan.steps || plan) : current.plan,
      updatedAt: nowIso(),
    });
    return snapshot();
  }

  async function captureActiveFromClip({ bytes, mediaId, lastEdit, kind = null } = {}) {
    const clipFingerprint = await fingerprintClip(bytes);
    // Route captures through the same match check as ensureMain (#236): a
    // foreign ORIGINAL clip (a new upload that matches no branch here) must
    // not be stamped onto the active branch — that pre-empted the workspace
    // guard and stranded sibling branches as fingerprint mismatches. It
    // gets its own per-clip workspace instead. Edit results (kind 'result',
    // or captures without kind info) are the active branch's own lineage
    // and still re-stamp it, as before.
    if (clipFingerprint && kind === 'original' && !workspaceMatchesOpenClip(clipFingerprint)) {
      switchWorkspaceTo(clipFingerprint);
    }
    return captureActive({ mediaId, bytesFingerprint: clipFingerprint, lastEdit });
  }

  async function createRemoteBranch({ name, plan, summary, parentBranchId }) {
    const body = {
      name,
      baseFingerprint: workspace.baseFingerprint,
      plan,
      summary,
    };
    if (parentBranchId && parentBranchId !== MAIN_BRANCH_ID && !String(parentBranchId).startsWith('local_')) {
      body.parentBranchId = parentBranchId;
    }
    return tryApi('/api/edit-branches', { method: 'POST', body });
  }

  async function forkBranch({
    name,
    bytes,
    mediaId = null,
    lastEdit = null,
    plan = null,
    summary = '',
  } = {}) {
    await ensureMain({ bytes, mediaId, lastEdit });
    await captureActiveFromClip({ bytes, mediaId, lastEdit });
    const forkName = (typeof name === 'string' && name.trim())
      ? name.trim().slice(0, 80)
      : defaultForkName(workspace.branches.length);
    const forkPlan = snapshotPlan(plan?.steps || plan);
    const parent = activeBranch();
    const clipFingerprint = await fingerprintClip(bytes);
    const remote = await createRemoteBranch({
      name: forkName,
      plan: forkPlan,
      summary: summary || `Fork of ${parent?.name || MAIN_BRANCH_NAME}`,
      parentBranchId: parent?.id,
    });
    const created = remote.ok ? remote.body.branch : {
      id: mintLocalId(),
      name: forkName,
      baseFingerprint: workspace.baseFingerprint,
      parentBranchId: parent?.id || MAIN_BRANCH_ID,
      plan: forkPlan,
      summary: summary || `Fork of ${parent?.name || MAIN_BRANCH_NAME}`,
      localOnly: true,
    };
    const branch = upsert({
      ...created,
      mediaId,
      clipFingerprint,
      lastEdit,
      localOnly: !remote.ok,
    });
    workspace.activeBranchId = branch.id;
    persist();
    return { ok: true, branch: publicBranch(branch), switched: true, offline: !remote.ok, workspace: snapshot() };
  }

  async function switchBranch({
    branchId,
    bytes,
    mediaId = null,
    lastEdit = null,
    getBytesForMedia = null,
    restoreClipState = null,
  } = {}) {
    const previous = {
      activeBranchId: workspace.activeBranchId,
      mediaId,
      lastEdit,
      bytes,
      clipFingerprint: await fingerprintClip(bytes),
    };
    await captureActiveFromClip({ bytes, mediaId, lastEdit });

    const rollback = async (error, code) => {
      workspace.activeBranchId = previous.activeBranchId;
      persist();
      if (typeof restoreClipState === 'function') {
        try {
          await restoreClipState({ mediaId: previous.mediaId, lastEdit: previous.lastEdit });
        } catch {
          // Keep the mismatch result even if restore itself throws.
        }
      }
      return {
        ok: false,
        code: code || error?.code || 'switch_failed',
        error: error?.message || String(error || 'Could not switch branch'),
        rolledBack: true,
        workspace: snapshot(),
      };
    };

    const target = findBranch(branchId);
    if (!target) {
      return rollback(new Error('Edit branch not found.'), 'not_found');
    }
    if (target.id === previous.activeBranchId) {
      return { ok: true, branch: publicBranch(target), workspace: snapshot() };
    }

    let targetBytes = bytes;
    if (target.mediaId != null && typeof getBytesForMedia === 'function') {
      try {
        const loaded = await getBytesForMedia(target.mediaId);
        if (loaded) targetBytes = loaded;
      } catch (error) {
        return rollback(error, 'restore_failed');
      }
    }

    const targetFingerprint = await fingerprintClip(targetBytes);
    if (target.clipFingerprint) {
      if (!targetFingerprint || targetFingerprint !== target.clipFingerprint) {
        const mismatch = matchBranchFingerprint(
          { baseFingerprint: target.clipFingerprint },
          targetFingerprint,
        );
        return rollback(
          new Error(mismatch.error || 'This branch was saved for a different clip. Nothing was changed.'),
          'fingerprint_mismatch',
        );
      }
    } else if (target.baseFingerprint) {
      const openFingerprint = previous.clipFingerprint;
      const matched = matchBranchFingerprint(target, openFingerprint);
      if (!matched.ok) {
        // A result clip will not match the base fingerprint. Allow the switch
        // when we can restore the branch media; otherwise refuse.
        if (target.mediaId == null) return rollback(new Error(matched.error), matched.code);
      }
    }

    if (typeof restoreClipState === 'function' && target.mediaId != null && target.mediaId !== mediaId) {
      try {
        const restored = await restoreClipState({ mediaId: target.mediaId, lastEdit: target.lastEdit });
        if (!restored) {
          return rollback(new Error('Could not restore that branch\'s clip. Nothing was changed.'), 'restore_failed');
        }
      } catch (error) {
        return rollback(error, 'restore_failed');
      }
    } else if (typeof restoreClipState === 'function' && target.mediaId != null) {
      try {
        await restoreClipState({ mediaId: target.mediaId, lastEdit: target.lastEdit });
      } catch (error) {
        return rollback(error, 'restore_failed');
      }
    }

    workspace.activeBranchId = target.id;
    persist();
    return { ok: true, branch: publicBranch(findBranch(target.id)), workspace: snapshot() };
  }

  async function renameBranch({ branchId, name } = {}) {
    const target = findBranch(branchId);
    if (!target) {
      const error = new Error('Edit branch not found.');
      error.code = 'not_found';
      throw error;
    }
    const nextName = String(name || '').trim().slice(0, 80);
    if (!nextName) {
      const error = new Error('name is required');
      error.code = 'invalid_arguments';
      throw error;
    }
    if (!target.localOnly && target.id !== MAIN_BRANCH_ID) {
      try {
        const body = await api(`/api/edit-branches/${encodeURIComponent(target.id)}/rename`, {
          method: 'POST',
          body: { name: nextName },
        });
        if (body?.branch) {
          upsert({ ...target, ...body.branch, name: nextName });
          return { ok: true, branch: publicBranch(findBranch(target.id)), workspace: snapshot() };
        }
      } catch (error) {
        if (!canFallbackLocally(error)) {
          return {
            ok: false,
            code: error?.code || 'request_failed',
            error: plainBranchError(error, 'rename'),
            workspace: snapshot(),
          };
        }
        if (error?.code === 'auth' || isAuthFailure(error?.status)) workspace.authBlocked = true;
        if (error?.code === 'offline' || isNetworkFailure(error)) workspace.offline = true;
        persist();
      }
    }
    upsert({ ...target, name: nextName, updatedAt: nowIso() });
    return { ok: true, branch: publicBranch(findBranch(target.id)), offline: workspace.offline, workspace: snapshot() };
  }

  async function deleteBranch({ branchId } = {}) {
    const target = findBranch(branchId);
    if (!target) {
      return { ok: false, code: 'not_found', error: 'Edit branch not found.', workspace: snapshot() };
    }
    if (target.id === workspace.activeBranchId) {
      return { ok: false, code: 'active_branch', error: 'Switch to another branch before deleting this one.', workspace: snapshot() };
    }
    if (target.id === MAIN_BRANCH_ID) {
      return { ok: false, code: 'main_branch', error: 'The Main branch stays with the project.', workspace: snapshot() };
    }
    if (!target.localOnly) {
      try {
        await api(`/api/edit-branches/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
      } catch (error) {
        if (error?.code === 'not_found' || error?.status === 404) {
          // Already gone on the server; still drop it locally.
        } else if (!canFallbackLocally(error)) {
          return {
            ok: false,
            code: error?.code || 'request_failed',
            error: plainBranchError(error, 'delete'),
            workspace: snapshot(),
          };
        } else {
          if (error?.code === 'auth' || isAuthFailure(error?.status)) workspace.authBlocked = true;
          if (error?.code === 'offline' || isNetworkFailure(error)) workspace.offline = true;
          persist();
        }
      }
    }
    workspace.branches = workspace.branches.filter((row) => row.id !== target.id);
    persist();
    return { ok: true, deleted: true, workspace: snapshot() };
  }

  async function compareBranches({ leftId, rightId } = {}) {
    const left = findBranch(leftId);
    const right = findBranch(rightId);
    if (!left || !right) {
      const error = new Error('Edit branch not found.');
      error.code = 'not_found';
      throw error;
    }
    if (!left.localOnly && !right.localOnly && left.id !== MAIN_BRANCH_ID && right.id !== MAIN_BRANCH_ID) {
      const remote = await tryApi('/api/edit-branches/diff', {
        method: 'POST',
        body: { leftId: left.id, rightId: right.id },
      });
      if (remote.ok) return { ok: true, diff: remote.body.diff, workspace: snapshot() };
    }
    return { ok: true, diff: localDiffBranches(left, right), offline: true, workspace: snapshot() };
  }

  function reset() {
    // Explicit reset (new project): clears every per-clip workspace.
    workspace = emptyWorkspace();
    workspaceMap = {};
    currentKey = UNKEYED_WORKSPACE;
    try {
      storage?.removeItem(BRANCH_LOCAL_STORAGE_KEY);
    } catch {
      // ignore
    }
    return snapshot();
  }

  return {
    snapshot,
    reset,
    ensureMain,
    listBranches,
    captureActive,
    captureActiveFromClip,
    forkBranch,
    switchBranch,
    renameBranch,
    deleteBranch,
    compareBranches,
    fingerprintClip,
    hasAuthMaterial,
  };
}
