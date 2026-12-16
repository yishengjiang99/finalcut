// Task files are the whole catalog. A new task is a JSON file in evals/tasks/
// that does not start with "_". The runner does not mention task ids.
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { CHECK_TYPES } from './checks.mjs';

const TASKS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'tasks');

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

/** `live` tasks stay out of the default run. `--only` selects one id. */
export function selectTasks(tasks, { live = false, only = '' } = {}) {
  const skipped = [];
  const selected = [];
  for (const task of tasks) {
    if (only && task.id !== only) continue;
    if (task.live && !live) {
      skipped.push({ id: task.id, reason: 'live:true (pass --live to run)' });
      continue;
    }
    selected.push(task);
  }
  return {
    selected,
    skipped,
    missing: Boolean(only) && !tasks.some(task => task.id === only),
  };
}
