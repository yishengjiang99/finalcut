#!/usr/bin/env node
// Artifact-graded tasks. Grades the file, the project, and the tool trace.
// Needs XAI_API_KEY or XAI_API_TOKEN. Skips with exit 0 when neither is set.
// The key is never printed.
import dotenv from 'dotenv';
import { xaiToken } from '../src/server/xaiToken.js';

dotenv.config();

if (!xaiToken()) {
  const line = 'eval:tasks skipped: XAI_API_KEY is not set (XAI_API_TOKEN is also accepted).';
  console.log(line);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const { appendFile } = await import('node:fs/promises');
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `### eval:tasks\n\nSkipped: XAI_API_KEY is not set.\n`);
  }
  process.exit(0);
}

if (!process.env.SESSION_SECRET) process.env.SESSION_SECRET = 'eval-tasks-not-a-credential';

const { main } = await import('./task-runner.mjs');
const code = await main();
process.exit(code);
