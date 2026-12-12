// Plan step for the run_filter_graph cloud job. Execution is the process-video job.
import express from 'express';
import { videoProcessLimiter, requireAuthenticatedUser, requireInferenceAccess } from '../../src/server/middleware.js';
import { discoverCapabilities } from './ffmpeg-cli-tool.js';
import { planFilterGraph } from '../../src/server/filterGraphJob.js';

export const runFilterGraphRouter = express.Router();

runFilterGraphRouter.post('/api/filter-graph', express.json({ limit: '50kb' }), videoProcessLimiter, requireAuthenticatedUser, requireInferenceAccess, async (req, res) => {
  const body = req.body || {};
  try {
    if (body.action === 'discover') {
      return res.json(await discoverCapabilities(body));
    }
    if (body.action === 'plan') {
      const plan = await planFilterGraph({ args: body });
      if (plan.ok) {
        const pub = { ...plan };
        delete pub.args;
        return res.json(pub);
      }
      return res.json(plan);
    }
    return res.status(400).json({ error: 'action must be "discover" or "plan" (run is POST /api/jobs/process-video operation "run_filter_graph")' });
  } catch (error) {
    console.error('filter-graph error:', error);
    return res.status(500).json({ error: 'Filter graph planning failed' });
  }
});
