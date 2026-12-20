// HTTP discovery and invocation for Phase H editing skills.
//
//   GET  /api/skills/manifest           public WebMCP-style manifest
//   POST /api/skills/:skillId/invoke    authenticated skill execution
//
// The manifest carries no secrets and no user data. Invoke reuses
// requireAuthenticatedUser plus requireInferenceAccess — the same gate as
// the sibling inference routes (#233) — and passes the caller's userId
// into the skill context so per-user stores stay isolated. Another user's
// job or branch is a 404.

import { createHash } from 'crypto';
import express from 'express';
import { apiLimiter, isValidSampleModeRequest, requireAuthenticatedUser, requireInferenceAccess } from './middleware.js';
import { getWebMcpManifest, invokeEditingSkill } from './editingSkills.js';

const router = express.Router();

export function requestUserId(req) {
  if (req.user?.id != null && String(req.user.id).trim()) return String(req.user.id);
  if (isValidSampleModeRequest(req)) {
    const token = String(req.headers['sample-access-token'] || '');
    return `sample_${createHash('sha256').update(token).digest('hex').slice(0, 24)}`;
  }
  return null;
}

function statusFor(code) {
  if (code === 'unknown_skill' || code === 'not_found') return 404;
  if (code === 'invalid_input' || code === 'validation_failed') return 400;
  return 400;
}

router.get('/api/skills/manifest', apiLimiter, (req, res) => {
  res.set('Cache-Control', 'public, max-age=60');
  res.json(getWebMcpManifest());
});

router.post('/api/skills/:skillId/invoke', apiLimiter, requireAuthenticatedUser, requireInferenceAccess, async (req, res) => {
  const userId = requestUserId(req);
  if (!userId) {
    return res.status(401).json({ ok: false, error: 'Authentication required' });
  }
  const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
  const input = body.input !== undefined ? body.input : body;
  try {
    const invoked = await invokeEditingSkill(req.params.skillId, input, { userId });
    if (!invoked.ok) {
      return res.status(statusFor(invoked.code)).json(invoked);
    }
    return res.json(invoked);
  } catch (error) {
    console.error('Error in /api/skills/:skillId/invoke:', error?.message || error);
    return res.status(500).json({ ok: false, error: 'Skill invocation failed' });
  }
});

export { router as editingSkillsRouter };
