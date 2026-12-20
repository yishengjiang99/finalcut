// Web executor for Phase F edit-branch tools. Fingerprints stay in the
// browser (same content fingerprint as analyze_media). The server stores
// the named plan; switch_edit_branch refuses to replay when the clip
// fingerprint does not match.

import { fingerprintBytes } from './mediaAnalysisClient.js';

/** Same rule as the server: replay only when the clip fingerprint matches. */
export function matchBranchFingerprint(branch, clipFingerprint) {
  if (!branch) {
    return { ok: false, code: 'not_found', error: 'Edit branch not found.' };
  }
  if (typeof clipFingerprint !== 'string' || !clipFingerprint) {
    return {
      ok: false,
      code: 'fingerprint_mismatch',
      error: 'The open clip has no content fingerprint, so this branch cannot be replayed. Nothing was changed.',
    };
  }
  if (branch.baseFingerprint !== clipFingerprint) {
    return {
      ok: false,
      code: 'fingerprint_mismatch',
      error: `This branch was saved for a different clip (branch ${String(branch.baseFingerprint).slice(0, 12)}…, open clip ${String(clipFingerprint).slice(0, 12)}…). Open the matching base clip and try again. Nothing was changed.`,
    };
  }
  return { ok: true };
}

let lastPlanSteps = null;
let lastBaseFingerprint = null;

export function noteEditPlanApplied(steps, baseFingerprint = null) {
  if (Array.isArray(steps) && steps.length) lastPlanSteps = steps.map((step) => ({
    id: step.id,
    tool: step.tool,
    arguments: step.arguments && typeof step.arguments === 'object' ? step.arguments : {},
  }));
  if (typeof baseFingerprint === 'string' && baseFingerprint) lastBaseFingerprint = baseFingerprint;
}

export function lastAppliedPlanSteps() {
  return lastPlanSteps ? lastPlanSteps.map((step) => ({ ...step, arguments: { ...step.arguments } })) : null;
}

export function lastPlanBaseFingerprint() {
  return lastBaseFingerprint;
}

export function resetEditBranchSession() {
  lastPlanSteps = null;
  lastBaseFingerprint = null;
}

async function readJson(response) {
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `edit branch request failed (${response.status})`);
    error.code = body.code || (response.status === 404 ? 'not_found' : 'request_failed');
    error.status = response.status;
    throw error;
  }
  return body;
}

export function createEditBranchesClient({
  fetch: fetchImpl = (...args) => fetch(...args),
  headers = () => ({}),
  fingerprint = fingerprintBytes,
} = {}) {
  async function api(path, { method = 'GET', body } = {}) {
    const response = await fetchImpl(path, {
      method,
      headers: {
        ...(body ? { 'Content-Type': 'application/json' } : {}),
        ...headers(),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    return readJson(response);
  }

  async function fingerprintClip(bytes) {
    if (!bytes) throw new Error('No clip is open.');
    return fingerprint(bytes);
  }

  async function sessionFingerprints({ bytes, project }) {
    const found = [];
    const current = bytes ? await fingerprintClip(bytes) : null;
    if (current) found.push({ bytes, fingerprint: current, source: 'open' });
    const clips = typeof project?.listClips === 'function' ? project.listClips() : [];
    if (typeof project?.loadClips === 'function') {
      for (const clip of clips) {
        const [loaded] = await project.loadClips([clip.id]);
        if (!loaded?.bytes) continue;
        const fp = await fingerprintClip(loaded.bytes);
        if (!found.some((row) => row.fingerprint === fp)) {
          found.push({ bytes: loaded.bytes, fingerprint: fp, source: 'project', clipId: clip.id });
        }
      }
    }
    return found;
  }

  async function findMatchingClip({ bytes, project, fingerprint: want }) {
    const found = await sessionFingerprints({ bytes, project });
    return found.find((row) => row.fingerprint === want) || found[0] || { bytes, fingerprint: null, source: 'open' };
  }

  async function resolveSaveFingerprint({ bytes, project }) {
    const found = await sessionFingerprints({ bytes, project });
    if (lastBaseFingerprint && found.some((row) => row.fingerprint === lastBaseFingerprint)) {
      return lastBaseFingerprint;
    }
    return found[0]?.fingerprint || await fingerprintClip(bytes);
  }

  /**
   * Fingerprint for steps taken from the last applied plan (#228): those
   * steps belong to the clip the plan ran on, never to whatever clip happens
   * to be open now. If that clip is no longer in the session, refuse the
   * save instead of manufacturing a match against the open clip.
   */
  async function resolvePlanSaveFingerprint({ bytes, project }) {
    const found = await sessionFingerprints({ bytes, project });
    if (lastBaseFingerprint) {
      if (found.some((row) => row.fingerprint === lastBaseFingerprint)) {
        return lastBaseFingerprint;
      }
      throw new Error(
        'The last edit plan ran on a clip that is no longer open, so its steps cannot be saved as a branch of the open clip. Re-run the plan on this clip first. Nothing was saved.',
      );
    }
    return found[0]?.fingerprint || await fingerprintClip(bytes);
  }

  return {
    fingerprintClip,
    findMatchingClip,

    async saveBranch({ bytes, project, name, steps, citedEvidenceIds, summary, parentBranchId }) {
      const hasExplicitSteps = Array.isArray(steps) && steps.length > 0;
      const planSteps = hasExplicitSteps ? steps : lastAppliedPlanSteps();
      if (!planSteps?.length) {
        throw new Error('save_edit_branch needs plan steps, or a run_edit_plan that already ran in this session.');
      }
      // Implicit steps (the last applied plan) bind to the plan's own clip;
      // explicit steps are the caller's, bound to the open clip (#228).
      const baseFingerprint = hasExplicitSteps
        ? await resolveSaveFingerprint({ bytes, project })
        : await resolvePlanSaveFingerprint({ bytes, project });
      const body = await api('/api/edit-branches', {
        method: 'POST',
        body: {
          name,
          baseFingerprint,
          plan: { steps: planSteps },
          citedEvidenceIds,
          summary,
          parentBranchId,
        },
      });
      return body.branch;
    },

    async listBranches({ bytes, project }) {
      const found = await sessionFingerprints({ bytes, project });
      const fingerprints = [...new Set(found.map((row) => row.fingerprint).filter(Boolean))];
      const branches = [];
      const seen = new Set();
      for (const baseFingerprint of fingerprints) {
        const query = new URLSearchParams({ baseFingerprint });
        const body = await api(`/api/edit-branches?${query}`);
        for (const branch of body.branches || []) {
          if (seen.has(branch.id)) continue;
          seen.add(branch.id);
          branches.push(branch);
        }
      }
      return { baseFingerprint: fingerprints[0] || null, branches };
    },

    async compareBranches({ leftId, rightId }) {
      const body = await api('/api/edit-branches/diff', {
        method: 'POST',
        body: { leftId, rightId },
      });
      return body.diff;
    },

    async loadBranchForSwitch({ bytes, project, branchId }) {
      const body = await api(`/api/edit-branches/${encodeURIComponent(branchId)}`);
      const branch = body.branch;
      const matchClip = await findMatchingClip({ bytes, project, fingerprint: branch.baseFingerprint });
      const matched = matchBranchFingerprint(branch, matchClip.fingerprint);
      if (!matched.ok) {
        const error = new Error(matched.error);
        error.code = matched.code;
        throw error;
      }
      return { branch, baseBytes: matchClip.bytes, fingerprint: matchClip.fingerprint };
    },
  };
}

export function formatBranchList(branches, fingerprint) {
  if (!branches.length) {
    const tag = fingerprint ? ` (${String(fingerprint).slice(0, 12)}…)` : '';
    return `No saved edit branches for this clip${tag}.`;
  }
  const lines = branches.map((branch) => {
    const parent = branch.parentBranchId ? `, fork of ${branch.parentBranchId}` : '';
    const summary = branch.summary ? ` — ${branch.summary}` : '';
    return `${branch.id} "${branch.name}" (${branch.plan.steps.length} step${branch.plan.steps.length === 1 ? '' : 's'}${parent})${summary}`;
  });
  return `Saved edit branches: ${lines.join('; ')}.`;
}

export function formatBranchDiff(diff) {
  const changed = diff.steps.filter((step) => step.status !== 'same');
  if (diff.same) {
    return `Branches "${diff.left.name}" and "${diff.right.name}" have the same ${diff.steps.length} step${diff.steps.length === 1 ? '' : 's'}.`;
  }
  const parts = changed.map((step) => {
    if (step.status === 'changed') return `${step.id} changed (${step.left.tool} → ${step.right.tool})`;
    if (step.status === 'left_only') return `${step.id} only in "${diff.left.name}" (${step.left.tool})`;
    return `${step.id} only in "${diff.right.name}" (${step.right.tool})`;
  });
  return `Diff "${diff.left.name}" vs "${diff.right.name}": ${parts.join('; ')}.`;
}
