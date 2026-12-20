// Task files are the whole catalog. A new task is a JSON file in evals/tasks/
// that does not start with "_". The runner does not mention task ids.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECK_TYPES } from './checks.mjs';

const TASKS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tasks');
const SMOKE_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'smoke-tasks.json');

export async function loadTaskFiles(dir = TASKS_DIR) {
  const names = (await readdir(dir))
    .filter(name => name.endsWith('.json') && !path.basename(name).startsWith('_'))
    .sort();
  const tasks = [];
  for (const name of names) {
    const raw = JSON.parse(await readFile(path.join(dir, name), 'utf8'));
    tasks.push({ ...raw, _file: name });
  }
  tasks.sort((a, b) => (a.order ?? 100) - (b.order ?? 100) || String(a.id).localeCompare(String(b.id)));
  return tasks;
}

export function validateTask(task) {
  const problems = [];
  if (!task || typeof task.id !== 'string' || !task.id.trim()) problems.push('id is required');
  if (typeof task?.prompt !== 'string' || !task.prompt.trim()) problems.push('prompt is required');
  if (typeof task?.fixture !== 'string' || !task.fixture.trim()) problems.push('fixture is required');
  if (!Array.isArray(task?.checks) || task.checks.length === 0) problems.push('checks must be a non-empty array');
  for (const check of task?.checks || []) {
    if (!check || typeof check.id !== 'string' || typeof check.type !== 'string') {
      problems.push('each check needs id and type');
      continue;
    }
    if (!CHECK_TYPES.includes(check.type)) problems.push(`unknown check type ${check.type}`);
  }
  return problems;
}

/**
 * The push-run smoke subset lives in evals/smoke-tasks.json as data, not code:
 * a list of { id, why } entries (bare id strings are also accepted). Returns
 * just the ids, in file order.
 */
export async function loadSmokeTaskIds(file = SMOKE_FILE) {
  const raw = JSON.parse(await readFile(file, 'utf8'));
  const entries = Array.isArray(raw) ? raw : raw.tasks;
  if (!Array.isArray(entries)) throw new Error('smoke-tasks.json: expected a "tasks" array');
  return entries.map(entry => (typeof entry === 'string' ? entry : entry?.id)).filter(Boolean);
}

/**
 * `live` tasks stay out of the default run. `--only` selects one id and wins
 * over the smoke subset. `smoke` (a list of ids) restricts the run to the
 * curated subset: every other task is counted in `smokeExcluded` instead of
 * the skipped list, so the summary stays readable. Ids in the smoke list that
 * are not in the catalog come back in `smokeMissing` so the runner can fail
 * loudly instead of silently running a smaller subset.
 */
export function selectTasks(tasks, { live = false, only = '', smoke = null } = {}) {
  const smokeSet = smoke && !only ? new Set(smoke) : null;
  const skipped = [];
  const selected = [];
  let smokeExcluded = 0;
  for (const task of tasks) {
    if (only && task.id !== only) continue;
    if (smokeSet && !smokeSet.has(task.id)) {
      smokeExcluded += 1;
      continue;
    }
    if (task.live && !live) {
      skipped.push({ id: task.id, reason: 'live:true (pass --live to run)' });
      continue;
    }
    selected.push(task);
  }
  return {
    selected,
    skipped,
    smokeExcluded,
    smokeMissing: smokeSet ? [...smokeSet].filter(id => !tasks.some(task => task.id === id)) : [],
    missing: Boolean(only) && !tasks.some(task => task.id === only),
  };
}
