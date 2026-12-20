// GET /api/jobs/:id/transcript — editor UI listing of MediaIndex transcript
// evidence. Kept out of transcriptEditTools.js so tool-schema imports do not
// pull in the jobs router (circular middleware init).

import express from 'express';
import { mediaAnalysisEnabled } from './mediaAnalysis.js';
import {
  apiLimiter,
  requireAuthenticatedUser,
  requireActiveSubscription,
  isValidSampleModeRequest,
} from './middleware.js';
import { jobFromPersistedIndex, jobNotFoundBody, _jobsForTests as jobs } from './jobs.js';
import { getMediaIndexStore } from './mediaIndexStore.js';
import { transcriptForJob } from './transcriptEditTools.js';

async function loadAnalyzeJob(id) {
  const live = jobs.get(id);
  if (live) return live;
  const record = await getMediaIndexStore().getByJobId(id);
  return jobFromPersistedIndex(record);
}

const router = express.Router();

/**
 * List transcript evidence for an analyze-media job.
 * Ownership matches the search route: another user's job is a 404.
 * This is the editor's transcript view, not a model-context dump.
 */
router.get(
  '/api/jobs/:id/transcript',
  apiLimiter,
  requireAuthenticatedUser,
  requireActiveSubscription,
  async (req, res) => {
    if (!mediaAnalysisEnabled()) return res.status(404).json({ error: 'Not found' });
    const job = await loadAnalyzeJob(req.params.id);
    if (!job) {
      return res.status(404).json(jobNotFoundBody(req.params.id));
    }
    const sample = isValidSampleModeRequest(req);
    if (!sample && job.userId != null && req.user?.id != null && job.userId !== req.user.id) {
      return res.status(404).json({ error: 'Media index not found', code: 'media_index_not_found' });
    }
    const { status, body } = transcriptForJob(job);
    return res.status(status).json(body);
  },
);

export { router as transcriptEditRouter };
