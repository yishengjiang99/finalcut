// Drives each frozen task through handleClientExecution (the real client-execution
// loop) and grades the artifact, the project, and the tool trace.
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { handleClientExecution } from '../src/server/chat.js';
import { WEB_PROFILE } from '../src/server/v2.js';
import { gradeTask } from './checks.mjs';
import { ensureFixtures } from './fixtures/generate-fixtures.mjs';
import {
  clipViews,
  createSession,
  executeTool,
  mediaSummary,
  modelToolContent,
  openClip,
  projectSnapshot,
} from './executor.mjs';
import { loadSmokeTaskIds, loadTaskFiles, selectTasks, validateTask } from './load-tasks.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RESULTS_DIR = path.join(HERE, 'results');

function flag(argv, name) {
  const inline = argv.find(arg => arg.startsWith(`--${name}=`));
  if (inline) return inline.slice(name.length + 3);
  const index = argv.indexOf(`--${name}`);
  if (index >= 0) return argv[index + 1] || '';
  return '';
}

function mockRes() {
  return {
    statusCode: 200,
    headersSent: false,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
    setHeader() {},
    on() {},
  };
}

async function callModel(session, messages, task) {
  const media = await mediaSummary(session);
  const project = task.surface === 'ios' ? projectSnapshot(session) : undefined;
  const req = {
    body: {
      execution: 'client',
      messages,
      media,
      clips: session.clips.map(clip => ({ id: clip.id, label: clip.label })),
      ...(project ? { project } : {}),
    },
    user: { id: 'eval-tasks' },
    authMethod: 'eval',
    headers: {},
    get(name) {
      if (String(name).toLowerCase() !== 'user-agent') return undefined;
      return task.surface === 'ios' ? `FinalCap-iOS/${task.iosBuild || 67}` : 'eval-tasks';
    },
  };
  const res = mockRes();
  const profile = task.surface === 'ios' ? null : WEB_PROFILE;
  await handleClientExecution(req, res, 'eval-tasks', profile);
  return res;
}

function absorbTrace(trace, messages) {
  for (const message of messages || []) {
    if (message?.role !== 'assistant' || !Array.isArray(message.tool_calls)) continue;
    for (const call of message.tool_calls) {
      if (!call?.id || trace.some(entry => entry.id === call.id)) continue;
      let args = {};
      try { args = JSON.parse(call.function?.arguments || '{}'); } catch { args = {}; }
      const resultMessage = messages.find(item => item?.role === 'tool' && item.tool_call_id === call.id);
      let result = null;
      if (resultMessage) {
        try { result = JSON.parse(resultMessage.content); } catch { result = { raw: String(resultMessage.content).slice(0, 400) }; }
      }
      trace.push({ id: call.id, name: call.function?.name, args, result, round: null });
    }
  }
}

function countToolRounds(messages) {
  return (messages || []).filter(message => message?.role === 'assistant' && message.tool_calls?.length).length;
}

function shrink(value) {
  const text = JSON.stringify(value);
  if (text && text.length > 4000) return { truncated: true, preview: text.slice(0, 1500) };
  return value ?? null;
}

async function runTask(task, manifest) {
  const problems = validateTask(task);
  if (problems.length) {
    return { id: task.id, pass: false, checks: [{ id: 'task', pass: false, evidence: problems.join('; ') }], reply: '', trace: [], toolRounds: 0 };
  }
  const dir = path.join(RESULTS_DIR, 'work', `${task.id}-${Date.now()}`);
  const session = await createSession({ manifest, fixture: task.fixture, task, dir });
  for (const step of task.setup || []) {
    const result = await executeTool(session, { name: step.tool, args: step.arguments || {} });
    if (result.ok === false) throw new Error('setup ' + step.tool + ' failed: ' + result.message);
  }
  if (task.setup?.length) {
    for (const clip of session.clips) {
      clip.beforePath = clip.renderedPath;
      clip.beforeState = clipViews(session)[clip.id].afterState;
    }
  }
  const beforeProject = JSON.parse(JSON.stringify(projectSnapshot(session)));
  let messages = [...(task.history || []).map(m => ({ ...m })), { role: 'user', content: task.prompt }];
  const trace = [];
  let reply = '';
  for (let guard = 0; guard < 16; guard += 1) {
    const res = await callModel(session, messages, task);
    if (res.statusCode !== 200 || !res.body) {
      reply = res.body?.error || `http ${res.statusCode}`;
      break;
    }
    absorbTrace(trace, res.body.messages);
    if (res.body.status === 'final') {
      reply = res.body.message || '';
      messages = res.body.messages || messages;
      break;
    }
    if (res.body.status !== 'tool_calls' || !res.body.toolCalls?.length) {
      reply = res.body.error || res.body.message || 'no final answer';
      messages = res.body.messages || messages;
      break;
    }
    let next = res.body.messages;
    for (const call of res.body.toolCalls) {
      const args = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
      const result = call.argumentsError
        ? { ok: false, error: call.argumentsError, executedOn: 'browser', message: 'Failed: invalid arguments' }
        : await executeTool(session, { name: call.name, args });
      const entry = trace.find(item => item.id === call.id) || { id: call.id, name: call.name, args, result: null, round: null };
      entry.name = call.name;
      entry.args = args;
      entry.result = result;
      if (!trace.includes(entry)) trace.push(entry);
      next = [...next, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(modelToolContent(result)) }];
    }
    messages = next;
  }
  // Follow-up turns: each later user message continues the same conversation.
  const replies = [reply];
  for (const turn of task.followUps || []) {
    messages = [...messages, { role: 'user', content: turn }];
    reply = '';
    for (let guard = 0; guard < 16; guard += 1) {
      const res = await callModel(session, messages, task);
      if (res.statusCode !== 200 || !res.body) { reply = res.body?.error || 'http ' + res.statusCode; break; }
      absorbTrace(trace, res.body.messages);
      if (res.body.status === 'final') { reply = res.body.message || ''; messages = res.body.messages || messages; break; }
      if (res.body.status !== 'tool_calls' || !res.body.toolCalls?.length) { reply = res.body.error || res.body.message || 'no final answer'; messages = res.body.messages || messages; break; }
      let next = res.body.messages;
      for (const call of res.body.toolCalls) {
        const args = call.arguments && typeof call.arguments === 'object' ? call.arguments : {};
        const result = call.argumentsError
          ? { ok: false, error: call.argumentsError, executedOn: 'browser', message: 'Failed: invalid arguments' }
          : await executeTool(session, { name: call.name, args });
        const entry = trace.find(item => item.id === call.id) || { id: call.id, name: call.name, args, result: null, round: null };
        entry.name = call.name;
        entry.args = args;
        entry.result = result;
        if (!trace.includes(entry)) trace.push(entry);
        next = [...next, { role: 'tool', tool_call_id: call.id, content: JSON.stringify(modelToolContent(result)) }];
      }
      messages = next;
    }
    replies.push(reply);
  }
  const rounds = countToolRounds(messages) || (trace.some(entry => entry.result) ? 1 : 0);
  const open = openClip(session);
  const fixture = task.fixture === 'titled'
    ? { bbox: manifest.titled.bbox }
    : task.fixture === 'textphoto'
      ? { bbox: manifest.textphoto.text.bbox }
      : {};
  const graded = await gradeTask(task, {
    reply,
    trace,
    toolRounds: rounds,
    artifactPath: open.renderedPath,
    beforeArtifactPath: open.beforePath,
    sourcePath: open.originalPath,
    clips: clipViews(session),
    fixture,
    selectedClipId: session.selectedClipId,
    beforeProject,
    afterProject: projectSnapshot(session),
  });
  return {
    ...graded,
    reply: String(reply).slice(0, 2000),
    ...(replies.length > 1 ? { replies: replies.map(r => String(r).slice(0, 1000)) } : {}),
    toolRounds: rounds,
    trace: trace.map(entry => ({ name: entry.name, args: shrink(entry.args), result: shrink(entry.result) })),
  };
}

function table(results, skipped, scopeLine) {
  const lines = [scopeLine, 'task                      result'];
  for (const result of results) {
    lines.push(`${result.id.padEnd(25)} ${result.pass ? 'PASS' : 'FAIL'}`);
    for (const check of result.checks) {
      lines.push(`  ${check.id.padEnd(23)} ${check.pass ? 'PASS' : 'FAIL'}  ${check.evidence}`);
    }
  }
  for (const item of skipped) lines.push(`${item.id.padEnd(25)} SKIP  ${item.reason}`);
  const passed = results.filter(result => result.pass).length;
  lines.push(`${results.length} tasks: ${passed} passed, ${results.length - passed} failed, ${skipped.length} skipped`);
  return lines.join('\n');
}

function summaryMarkdown(results, skipped, diffLine, scopeLine) {
  const rows = results.map(result => {
    const failed = result.checks.filter(check => !check.pass).map(check => check.id);
    const detail = result.pass ? 'all checks passed' : failed.join(', ');
    return `| ${result.id} | ${result.pass ? 'PASS' : 'FAIL'} | ${detail} |`;
  });
  for (const item of skipped) rows.push(`| ${item.id} | SKIP | ${item.reason} |`);
  const passed = results.filter(result => result.pass).length;
  return [
    '### eval:tasks',
    '',
    scopeLine,
    '',
    '| task | result | detail |',
    '| --- | --- | --- |',
    ...rows,
    '',
    `${results.length} tasks: ${passed} passed, ${results.length - passed} failed, ${skipped.length} skipped`,
    '',
    diffLine,
    '',
  ].filter(line => line !== undefined).join('\n');
}

async function previousTotals() {
  let names = [];
  try { names = (await readdir(RESULTS_DIR)).filter(name => /^\d{4}-.*\.json$/.test(name)).sort(); } catch { return null; }
  if (!names.length) return null;
  try {
    const parsed = JSON.parse(await readFile(path.join(RESULTS_DIR, names[names.length - 1]), 'utf8'));
    return { file: names[names.length - 1], passed: parsed.passed, total: parsed.total, scope: parsed.scope || 'full' };
  } catch {
    return null;
  }
}

export async function main(argv = process.argv.slice(2)) {
  const only = flag(argv, 'only') || process.env.EVAL_TASK_ID || '';
  const live = argv.includes('--live') || process.env.EVAL_TASKS_LIVE === '1';
  const smoke = !only && (argv.includes('--smoke') || process.env.EVAL_TASKS_SMOKE === '1');
  const manifest = await ensureFixtures();
  const tasks = await loadTaskFiles();
  const smokeIds = smoke ? await loadSmokeTaskIds() : null;
  const { selected, skipped, missing, smokeExcluded, smokeMissing } = selectTasks(tasks, { live, only, smoke: smokeIds });
  if (missing) {
    console.error(`eval:tasks: no task with id ${JSON.stringify(only)}`);
    return 1;
  }
  if (smokeMissing.length) {
    console.error(`eval:tasks: smoke-tasks.json lists unknown task id(s): ${smokeMissing.join(', ')}`);
    return 1;
  }
  const scope = only ? 'only' : smoke ? 'smoke' : 'full';
  const context = process.env.EVAL_RUN_CONTEXT || '';
  const scopeLabel = context ? `${scope} (${context})` : scope;
  const scopeLine = scope === 'smoke'
    ? `scope: smoke — ${selected.length} of ${tasks.length} catalog tasks selected (${smokeExcluded} not in evals/smoke-tasks.json, ${skipped.length} live skipped)`
    : scope === 'only'
      ? `scope: only — single task ${JSON.stringify(only)}`
      : `scope: full${context ? ` (${context})` : ''} — ${selected.length} of ${tasks.length} catalog tasks selected (${skipped.length} live skipped)`;
  const previous = await previousTotals();
  const results = [];
  for (const task of selected) {
    try {
      results.push(await runTask(task, manifest));
    } catch (error) {
      results.push({
        id: task.id,
        pass: false,
        checks: [{ id: 'run', pass: false, evidence: `error=${error?.message || 'task failed'}` }],
        reply: '',
        trace: [],
        toolRounds: 0,
      });
    }
  }
  const passed = results.filter(result => result.pass).length;
  const payload = {
    ranAt: new Date().toISOString(),
    scope: scopeLabel,
    passed,
    failed: results.length - passed,
    skipped: skipped.length,
    total: results.length,
    tasks: results,
    skippedTasks: skipped,
  };
  await mkdir(RESULTS_DIR, { recursive: true });
  const stamp = payload.ranAt.replace(/[:.]/g, '-');
  const resultPath = path.join(RESULTS_DIR, `${stamp}.json`);
  await writeFile(resultPath, JSON.stringify(payload, null, 2));
  const diffLine = !previous
    ? 'diff: no previous results file'
    : previous.scope !== scopeLabel
      ? `diff: previous run ${previous.file} was scope ${previous.scope}, not comparable`
      : `diff vs ${previous.file}: ${previous.passed}/${previous.total} -> ${passed}/${results.length}`;
  console.log(table(results, skipped, scopeLine));
  console.log(diffLine);
  console.log(`wrote ${resultPath}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    await appendFile(process.env.GITHUB_STEP_SUMMARY, `${summaryMarkdown(results, skipped, diffLine, scopeLine)}\n`);
  }
  return results.every(result => result.pass) ? 0 : 1;
}
