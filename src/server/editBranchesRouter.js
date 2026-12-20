// Authenticated HTTP surface for Phase F edit branches.
//
//   POST   /api/edit-branches              create
//   POST   /api/edit-branches/:id/fork     fork
//   POST   /api/edit-branches/:id/rename   rename { name }
//   GET    /api/edit-branches              list (?baseFingerprint=)
//   GET    /api/edit-branches/:id          get
//   POST   /api/edit-branches/diff         diff { leftId, rightId }
//   DELETE /api/edit-branches/:id          delete
//
// Ownership is strict: another user's branch is indistinguishable from a
// missing one (404). Sample-mode callers are isolated by a hash of their
// sample token so they never share a store directory with signed-in users.

import { createHash } from 'crypto';
import express from 'express';
import { apiLimiter, isValidSampleModeRequest, requireAuthenticatedUser } from './middleware.js';
import { getEditBranchStore } from './editBranches.js';

const router = express.Router();

export function requestUserId(req) {
  if (req.user?.id != null && String(req.user.id).trim()) return String(req.user.id);
  if (isValidSampleModeRequest(req)) {
    const token = String(req.headers['sample-access-token'] || '');
    return `sample_${createHash('sha256').update(token).digest('hex').slice(0, 24)}`;
  }
  return null;
}

function statusFor(error) {
  if (error?.code === 'not_found') return 404;
  if (error?.code === 'fingerprint_mismatch') return 409;
  if (error?.code === 'invalid_user') return 401;
  return 400;
}

function sendError(res, error) {
  const status = statusFor(error);
  const body = { error: error?.message || 'edit branch request failed' };
  if (error?.code) body.code = error.code;
  return res.status(status).json(body);
}

function requireUser(req, res) {
  const userId = requestUserId(req);
  if (!userId) {
    res.status(401).json({ error: 'Authentication required' });
    return null;
  }
  return userId;
}

router.post('/api/edit-branches', apiLimiter, requireAuthenticatedUser, async (req, res) => {
  const userId = requireUser(req, res);
  if (!userId) return;
  try {
    const branch = await getEditBranchStore().createBranch({
      userId,
      name: req.body?.name,
      baseFingerprint: req.body?.baseFingerprint,
      parentBranchId: req.body?.parentBranchId ?? null,
      plan: req.body?.plan ?? req.body?.steps,
      citedEvidenceIds: req.body?.citedEvidenceIds,
      summary: req.body?.summary,
    });
    res.status(201).json({ ok: true, branch });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/api/edit-branches/diff', apiLimiter, requireAuthenticatedUser, async (req, res) => {
  const userId = requireUser(req, res);
  if (!userId) return;
  try {
    const diff = await getEditBranchStore().diffBranches({
      userId,
      leftId: req.body?.leftId,
      rightId: req.body?.rightId,
    });
    res.json({ ok: true, diff });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/api/edit-branches', apiLimiter, requireAuthenticatedUser, async (req, res) => {
  const userId = requireUser(req, res);
  if (!userId) return;
  try {
    const branches = await getEditBranchStore().listBranches({
      userId,
      baseFingerprint: typeof req.query?.baseFingerprint === 'string' ? req.query.baseFingerprint : undefined,
    });
    res.json({ ok: true, branches });
  } catch (error) {
    sendError(res, error);
  }
});

router.get('/api/edit-branches/:id', apiLimiter, requireAuthenticatedUser, async (req, res) => {
  const userId = requireUser(req, res);
  if (!userId) return;
  try {
    const branch = await getEditBranchStore().getBranch({ userId, id: req.params.id });
    if (!branch) return res.status(404).json({ error: 'Edit branch not found', code: 'not_found' });
    res.json({ ok: true, branch });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/api/edit-branches/:id/rename', apiLimiter, requireAuthenticatedUser, async (req, res) => {
  const userId = requireUser(req, res);
  if (!userId) return;
  try {
    const branch = await getEditBranchStore().renameBranch({
      userId,
      id: req.params.id,
      name: req.body?.name,
    });
    if (!branch) return res.status(404).json({ error: 'Edit branch not found', code: 'not_found' });
    res.json({ ok: true, branch });
  } catch (error) {
    sendError(res, error);
  }
});

router.post('/api/edit-branches/:id/fork', apiLimiter, requireAuthenticatedUser, async (req, res) => {
  const userId = requireUser(req, res);
  if (!userId) return;
  try {
    const branch = await getEditBranchStore().forkBranch({
      userId,
      branchId: req.params.id,
      name: req.body?.name,
      plan: req.body?.plan ?? req.body?.steps,
      citedEvidenceIds: req.body?.citedEvidenceIds,
      summary: req.body?.summary,
    });
    res.status(201).json({ ok: true, branch });
  } catch (error) {
    sendError(res, error);
  }
});

router.delete('/api/edit-branches/:id', apiLimiter, requireAuthenticatedUser, async (req, res) => {
  const userId = requireUser(req, res);
  if (!userId) return;
  try {
    const deleted = await getEditBranchStore().deleteBranch({ userId, id: req.params.id });
    if (!deleted) return res.status(404).json({ error: 'Edit branch not found', code: 'not_found' });
    res.json({ ok: true, deleted: true });
  } catch (error) {
    sendError(res, error);
  }
});

export { router as editBranchesRouter };
