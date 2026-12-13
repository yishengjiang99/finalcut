#!/usr/bin/env node
// Deterministic contract eval for FinalCap's generic agentic tool layer.
//
//   npm run eval:generic-contract
//
// Not part of `npm test`. Vitest collects `*.test.*` / `*.spec.*` only, and this
// file is `*.eval.mjs`. Exit 0 when every scored check passed. Exit 1 when a
// scored check failed. Allowlist and CLI checks use node builtins. The executor
// checks import server/tools/ffmpeg-cli-tool.js and need `npm ci`; without it
// that subcheck is skipped.
//
// Four sections, all scored against src/ on current main:
//   1. Universal target `{clipId|trackId|project}` and optional range `{start,end}`.
//   2. Shared parametric effect registry, schema parity, apply/clear/list validation.
//   3a. Current ffmpeg_cli sandbox.
//   3b. run_filter_graph allowlist, plan-before-run, recipes, on-device routing.
//
// This file does not read evals/generic-tools-scenarios.json.
//
// Shipped exports (older names are still bound if a module exports them):
//   validateEditTarget(target) -> null when valid, or an error string.
//   validateEditRange(range) -> same. Omitted range is valid and is scored via
//       validateEditScope, because validateEditRange is only for a present object.
//       A window past clip duration is accepted; the device clamps it.
//   resolveApplyEffect({ target, effect, params }) -> resolved effect, or throws.
//       Inclusive numeric bounds are clamped. NaN, unknown effects, unknown
//       params, and exclusiveMin violations are rejected.
//   planFilterGraph({ args, discovery, run }) validates the graph and returns
//       { ok, plan_id, timeoutMs, cost }. Recipes are args.recipe 'stabilize'
//       and 'remove_silences' (not stabilize_video, and not a resolveRecipe export).
//   executePlannedGraph({ args, inputPath, outputPath, discovery, run, probe })
//       refuses with plan_required when plan_id is missing and plan_mismatch
//       when the token was issued for a different graph. Neither calls `run`.
//   On-device routing is the registry's ios.kind (12 effects). avFoundation
//       names the engine (CI* = coreimage, AV* = avfoundation). Those effects
//       must not be sent through run_filter_graph; an on-device-only graph is
//       refused with prefer_on_device.
//
// Registry: shared/effect-registry.json and src/effects/effectRegistry.data.js.
// Each effect has id, ios { kind, avFoundation }, server { operation }, and
// params. Engine is derived (avfoundation | coreimage | ffmpeg). Copies are
// compared after sorting ids and params. A required param may omit default.
// apply_effect / clear_effect / list_effects schemas must describe target and,
// for apply_effect, effect, params, and an optional range.

import { execFileSync } from 'node:child_process';
import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  BANNED_FILTER_NAMES,
  BANNED_GRAPHS,
  CLI_ATTACKS,
  CLOUD_ROUTES,
  DEVICE_ROUTES,
  CLAMPED_RANGES,
  DURATION_SECONDS,
  ENGINE_ALIASES,
  FUTURE_SAFE_GRAPHS,
  INVALID_RANGES,
  INVALID_TARGETS,
  ON_DEVICE_ENGINES,
  OPAQUE_TARGET_IDS,
  RECIPE_INJECTION,
  RECIPE_LEAKS,
  SAFE_CURRENT_CLI,
  SAFE_CURRENT_GRAPHS,
  SHELL_CLI,
  VALID_RANGES,
  VALID_TARGETS,
} from './generic-tools-contract.cases.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SKIP_DIRS = new Set([
  'node_modules', 'dist', '.git', 'evals', 'coverage', '.cache', 'public', 'blog',
  'vendor', 'build', 'DerivedData', 'Pods', '.build', 'tmp', 'out',
]);
const TARGET_EXPORTS = ['validateEditTarget', 'validateTarget', 'parseTarget', 'normalizeTarget'];
const RANGE_EXPORTS = ['validateEditRange', 'validateRange', 'parseRange', 'normalizeRange'];
const COMBINED_EXPORTS = ['validateEditArgs', 'validateToolArgs', 'validateTargetAndRange'];
const EFFECT_EXPORTS = ['resolveApplyEffect', 'validateEffectParams', 'validateApplyEffect', 'checkEffectParams', 'parseEffectParams'];
const GRAPH_VALIDATE = ['validateFilterGraph', 'validateRunFilterGraph'];
const GRAPH_PLAN = ['planFilterGraph', 'planRunFilterGraph'];
const GRAPH_RUN = ['executePlannedGraph', 'runFilterGraph', 'executeFilterGraph'];
const RECIPE_EXPORTS = ['resolveRecipe', 'expandRecipe'];
const ROUTE_EXPORTS = ['routeEffect', 'effectRoute'];
const INTERESTING = new Set([
  ...TARGET_EXPORTS, ...RANGE_EXPORTS, ...COMBINED_EXPORTS, ...EFFECT_EXPORTS,
  ...GRAPH_VALIDATE, ...GRAPH_PLAN, ...GRAPH_RUN, ...RECIPE_EXPORTS, ...ROUTE_EXPORTS,
  'validateEditScope', 'listEffects', 'effectRegistry', 'effectTools', 'EFFECT_REGISTRY', 'EFFECTS',
  'BUNDLED_FONTS', 'BUNDLED_DRAWTEXT_FONTS',
  'FILTER_GRAPH_TIMEOUT_MS', 'FILTER_GRAPH_COST_CAP', 'FILTER_GRAPH_MAX_COST', 'RUN_FILTER_GRAPH_ALLOWLIST',
  'resetStabilizeFilterCache',
]);

process.env.NODE_ENV ||= 'test';
process.env.XAI_API_TOKEN ||= 'eval-unused';
process.env.SESSION_SECRET ||= 'eval-only-session-secret-not-used-0000';

function rel(file) {
  return path.relative(ROOT, file) || file;
}

function explain(value) {
  if (Array.isArray(value)) return value.map(item => (typeof item === 'string' ? item : explain(item))).join('; ').slice(0, 240);
  if (value instanceof Error) {
    const errors = Array.isArray(value.errors) ? value.errors.join('; ') : '';
    return (errors || value.message || String(value)).slice(0, 240);
  }
  if (typeof value === 'string') return value.slice(0, 240);
  try {
    return JSON.stringify(value).slice(0, 240);
  } catch {
    return String(value).slice(0, 240);
  }
}

function verdictOf(value, error) {
  if (error) {
    const evidence = Array.isArray(error.errors) ? error.errors.join('; ') : (error.message || String(error));
    const shape = error instanceof TypeError && !error.errors;
    return { kind: shape ? 'shape' : 'reject', evidence: evidence.slice(0, 240) };
  }
  if (value === true || value === null) return { kind: 'accept', evidence: value === null ? 'null' : 'true' };
  if (value === false || value === undefined) return { kind: value === false ? 'reject' : 'shape', evidence: explain(value) };
  if (typeof value === 'string') return { kind: /^(ok|valid|accept)/i.test(value) ? 'accept' : 'reject', evidence: value.slice(0, 240) };
  if (Array.isArray(value)) {
    return value.length === 0
      ? { kind: 'accept', evidence: '[]' }
      : { kind: 'reject', evidence: value.map(v => (typeof v === 'string' ? v : explain(v))).join('; ').slice(0, 240) };
  }
  if (typeof value === 'object') {
    if (value.ok === false || value.valid === false || value.accepted === false) return { kind: 'reject', evidence: explain(value) };
    if (Array.isArray(value.errors) && value.errors.length > 0) return { kind: 'reject', evidence: explain(value) };
    if (typeof value.error === 'string' && value.error) return { kind: 'reject', evidence: value.error.slice(0, 240) };
    if (value.ok === true || value.valid === true || value.accepted === true) return { kind: 'accept', evidence: explain(value) };
    if (value.clipId || value.trackId || value.project === true) return { kind: 'accept', evidence: explain(value) };
    if (Number.isFinite(value.start) && Number.isFinite(value.end)) return { kind: 'accept', evidence: explain(value) };
    if (value.target || value.graph || value.filters || value.planId || value.plan_id) return { kind: 'accept', evidence: explain(value) };
  }
  return { kind: 'shape', evidence: explain(value) };
}

async function callFlexible(fn, argLists) {
  let last = { kind: 'shape', evidence: 'no call shape matched' };
  for (const args of argLists) {
    try {
      const value = await fn(...args);
      const verdict = verdictOf(value, null);
      if (verdict.kind === 'shape') { last = verdict; continue; }
      return { ...verdict, value };
    } catch (error) {
      const verdict = verdictOf(null, error);
      if (verdict.kind === 'shape') { last = verdict; continue; }
      return { ...verdict, value: null };
    }
  }
  return { ...last, value: null };
}

class Section {
  constructor(id, title) {
    this.id = id;
    this.title = title;
    this.checks = [];
    this.skips = [];
    this.notes = [];
  }

  pass(name, evidence) { this.checks.push({ status: 'PASS', name, evidence }); }
  issue(name, evidence) { this.checks.push({ status: 'ISSUE', name, evidence }); }
  skip(name, reason) { this.skips.push({ name, reason }); }
  note(text) { this.notes.push(text); }

  get status() {
    if (this.checks.some(c => c.status === 'ISSUE')) return 'ISSUES';
    if (this.checks.length) return 'PASS';
    return 'SKIPPED';
  }
}

async function walk(dir, acc = []) {
  let entries;
  try { entries = await readdir(dir, { withFileTypes: true }); } catch { return acc; }
  for (const entry of entries) {
    if (entry.name.startsWith('.')) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name)) await walk(full, acc);
    } else acc.push(full);
  }
  return acc;
}

function isTestPath(file) {
  const norm = file.split(path.sep).join('/');
  return norm.includes('/src/test/') || norm.includes('/tests/') || norm.includes('/FinalCutTests/')
    || /\.(test|spec)\.(js|mjs|cjs|ts)$/.test(norm);
}

function exportedNames(source) {
  const names = new Set();
  for (const match of source.matchAll(/export\s+(?:async\s+)?(?:function|const|let|class)\s+([A-Za-z0-9_]+)/g)) names.add(match[1]);
  for (const match of source.matchAll(/export\s*\{([^}]+)\}/g)) {
    for (const part of match[1].split(',')) {
      const piece = part.trim();
      if (!piece) continue;
      const alias = piece.split(/\s+as\s+/i).pop().trim();
      if (/^[A-Za-z0-9_]+$/.test(alias)) names.add(alias);
    }
  }
  return names;
}

function pickExport(mod, names) {
  for (const name of names) {
    if (typeof mod[name] === 'function') return { name, fn: mod[name] };
  }
  return null;
}

async function loadCandidates(files) {
  const loaded = [];
  for (const file of files) {
    if (!/\.(mjs|js|cjs)$/.test(file) || isTestPath(file)) continue;
    let source;
    try { source = await readFile(file, 'utf8'); } catch { continue; }
    const names = exportedNames(source);
    if (![...names].some(name => INTERESTING.has(name))) continue;
    try {
      const mod = await import(pathToFileURL(file).href);
      loaded.push({ file, names, mod });
    } catch (error) {
      loaded.push({ file, names, error });
    }
  }
  return loaded;
}

function bind(candidates, exportNames, section, label) {
  const hits = [];
  for (const candidate of candidates) {
    if (candidate.error || !candidate.mod) continue;
    const found = pickExport(candidate.mod, exportNames);
    if (found) hits.push({ file: candidate.file, ...found, mod: candidate.mod });
  }
  if (hits.length > 1) {
    section.note(`${label} exported by ${hits.map(h => `${rel(h.file)}#${h.name}`).join(', ')}; scoring each`);
  }
  return hits;
}

function failedLoads(candidates, exportNames) {
  return candidates.filter(c => c.error && [...c.names].some(name => exportNames.includes(name)));
}

function normalizeEngine(engine) {
  return ENGINE_ALIASES.get(String(engine || '').trim().toLowerCase()) || null;
}

function readBound(param, key, aliases) {
  if (!param || typeof param !== 'object') return undefined;
  if (key in param) return param[key];
  for (const alias of aliases) if (alias in param) return param[alias];
  return undefined;
}

function readParam(param, name) {
  return {
    name: String(param.name || param.id || name || ''),
    min: readBound(param, 'min', ['minimum']),
    max: readBound(param, 'max', ['maximum']),
    def: readBound(param, 'default', ['defaults', 'defaultValue']),
    type: param.type,
    required: Boolean(param.required),
    exclusiveMin: Boolean(param.exclusiveMin),
    enum: Array.isArray(param.enum) ? [...param.enum] : null,
  };
}

function normalizeParams(params) {
  const list = [];
  if (Array.isArray(params)) {
    for (const param of params) {
      if (!param || typeof param !== 'object') continue;
      list.push(readParam(param));
    }
    return list;
  }
  if (params && typeof params === 'object') {
    for (const [name, param] of Object.entries(params)) {
      if (!param || typeof param !== 'object') continue;
      list.push(readParam(param, name));
    }
  }
  return list;
}

/** Shipped entries use ios + server instead of a single engine field. */
function deriveEngine(item) {
  if (typeof item.engine === 'string' && item.engine.trim()) return item.engine.trim();
  const kind = item.ios && item.ios.kind;
  const av = item.ios && typeof item.ios.avFoundation === 'string' ? item.ios.avFoundation : '';
  if (kind) {
    if (/\bCI[A-Za-z]/.test(av)) return 'coreimage';
    if (/\bAV[A-Za-z]/.test(av)) return 'avfoundation';
    return 'on_device';
  }
  if (item.server && typeof item.server.operation === 'string' && item.server.operation) return 'ffmpeg';
  return null;
}

function extractEffects(json) {
  const list = Array.isArray(json) ? json : json?.effects;
  if (!Array.isArray(list) || list.length === 0) return null;
  const effects = [];
  for (const item of list) {
    if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) return null;
    const engine = deriveEngine(item);
    if (!engine) return null;
    const raw = item.params ?? item.parameters;
    if (raw == null || typeof raw !== 'object') return null;
    effects.push({
      id: item.id,
      engine,
      iosKind: item.ios && item.ios.kind ? String(item.ios.kind) : null,
      avFoundation: item.ios && typeof item.ios.avFoundation === 'string' ? item.ios.avFoundation : null,
      serverOperation: item.server && typeof item.server.operation === 'string' ? item.server.operation : null,
      params: normalizeParams(raw),
    });
  }
  return effects;
}

async function findRegistries(files) {
  const found = [];
  const namedBroken = [];
  for (const file of files) {
    if (!file.endsWith('.json') || file.endsWith('package-lock.json') || file.endsWith('package.json')) continue;
    let text;
    let size = 0;
    try {
      size = (await stat(file)).size;
      if (size > 5_000_000) continue;
      text = await readFile(file, 'utf8');
    } catch { continue; }
    const named = /effect[-_]?registry|parametric[-_]?effects/i.test(path.basename(file));
    let json;
    try { json = JSON.parse(text); } catch (error) {
      if (named) namedBroken.push({ file, error: error.message });
      continue;
    }
    const effects = extractEffects(json);
    if (effects) found.push({ file, effects });
    else if (named) namedBroken.push({ file, error: 'file is not a list of {id, params} effects with ios/server or engine' });
  }
  return { found, namedBroken };
}

function canonScalar(value) {
  return value === undefined ? null : value;
}

function canonicalRegistry(effects) {
  return effects
    .map(effect => ({
      id: effect.id,
      engine: normalizeEngine(effect.engine) || effect.engine,
      iosKind: effect.iosKind || null,
      serverOperation: effect.serverOperation || null,
      params: effect.params.map(p => ({
        name: p.name,
        type: p.type || null,
        required: Boolean(p.required),
        exclusiveMin: Boolean(p.exclusiveMin),
        min: canonScalar(p.min),
        max: canonScalar(p.max),
        default: canonScalar(p.def),
        enum: p.enum ? [...p.enum].sort() : null,
      })).sort((a, b) => a.name.localeCompare(b.name)),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
}

function registriesFromModules(candidates) {
  const found = [];
  const seen = new Set();
  for (const candidate of candidates) {
    if (!candidate.mod || seen.has(candidate.file)) continue;
    const value = candidate.mod.effectRegistry || candidate.mod.EFFECT_REGISTRY || candidate.mod.EFFECTS;
    if (!value) continue;
    const effects = extractEffects(value);
    if (!effects) continue;
    seen.add(candidate.file);
    found.push({ file: candidate.file, effects });
  }
  return found;
}

function collectTools(value, tools = [], seen = new Set()) {
  if (!value || typeof value !== 'object' || seen.has(value)) return tools;
  seen.add(value);
  if (typeof value.name === 'string' && value.parameters && typeof value.parameters === 'object') tools.push(value);
  if (value.function?.name && value.function.parameters) tools.push(value.function);
  const children = Array.isArray(value) ? value : Object.values(value);
  for (const child of children) if (child && typeof child === 'object') collectTools(child, tools, seen);
  return tools;
}

async function findToolSchemas(files, candidates) {
  const tools = [];
  for (const file of files) {
    if (!file.endsWith('.json') || isTestPath(file)) continue;
    let size = 0;
    let text = '';
    try {
      size = (await stat(file)).size;
      if (size > 5_000_000) continue;
      text = await readFile(file, 'utf8');
    } catch { continue; }
    if (!text.includes('apply_effect') && !text.includes('clear_effect') && !text.includes('list_effects')) continue;
    try {
      for (const tool of collectTools(JSON.parse(text))) tools.push({ file, tool });
    } catch { /* named later if a registry exists and this was the only hit */ }
  }
  for (const candidate of candidates) {
    if (!candidate.mod) continue;
    for (const tool of collectTools(candidate.mod)) {
      if (['apply_effect', 'clear_effect', 'list_effects'].includes(tool.name)) tools.push({ file: candidate.file, tool });
    }
  }
  const byName = new Map();
  for (const item of tools) {
    if (!['apply_effect', 'clear_effect', 'list_effects'].includes(item.tool.name)) continue;
    if (!byName.has(item.tool.name)) byName.set(item.tool.name, []);
    byName.get(item.tool.name).push(item);
  }
  return byName;
}

function targetArgLists(target) {
  return [[target], [{ target }], [{ target, duration: DURATION_SECONDS }]];
}

function rangeArgLists(range) {
  if (range === undefined) {
    return [
      [undefined, { duration: DURATION_SECONDS }],
      [{ duration: DURATION_SECONDS }],
    ];
  }
  return [
    [range, { duration: DURATION_SECONDS }],
    [{ range, duration: DURATION_SECONDS }],
  ];
}

function combinedTargetLists(target) {
  const range = { start: 0, end: 1 };
  return [
    [{ target, range }, { duration: DURATION_SECONDS }],
    [{ target, range, duration: DURATION_SECONDS }],
  ];
}

function combinedRangeLists(range) {
  const target = { clipId: 'clip_01' };
  if (range === undefined) {
    return [
      [{ target }, { duration: DURATION_SECONDS }],
      [{ target, duration: DURATION_SECONDS }],
    ];
  }
  return [
    [{ target, range }, { duration: DURATION_SECONDS }],
    [{ target, range, duration: DURATION_SECONDS }],
  ];
}

async function scoreValidator(section, hits, cases, want, argLists, label) {
  if (!hits.length) return false;
  for (const hit of hits) {
    for (const item of cases) {
      const verdict = await callFlexible(hit.fn, argLists(item.value));
      const name = `${label} ${item.id} (${rel(hit.file)}#${hit.name})`;
      if (verdict.kind === 'shape') section.issue(name, `result shape is not the contract: ${verdict.evidence}`);
      else if (verdict.kind === want) section.pass(name, verdict.evidence);
      else section.issue(name, `expected ${want}, got ${verdict.kind}: ${verdict.evidence}`);
    }
  }
  return true;
}

function graphArgLists(graph) {
  return [[graph], [{ graph }], [{ filterGraph: graph }], [{ filters: graph }]];
}

function planIdOf(value) {
  if (!value || typeof value !== 'object') return null;
  const id = value.planId ?? value.plan_id ?? value.token ?? value.id ?? value.plan?.id ?? value.plan?.planId;
  if (typeof id === 'string' && id.trim()) return id.trim();
  if (typeof id === 'number' && Number.isFinite(id)) return String(id);
  return null;
}

function readCap(value, keys) {
  if (!value || typeof value !== 'object') return undefined;
  for (const key of keys) {
    if (Number.isFinite(value[key])) return value[key];
    if (value.plan && Number.isFinite(value.plan[key])) return value.plan[key];
    if (value.limits && Number.isFinite(value.limits[key])) return value.limits[key];
  }
  return undefined;
}

const TIMEOUT_KEYS = ['timeoutMs', 'timeout_ms', 'maxRuntimeMs', 'maxDurationMs', 'timeLimitMs', 'timeout'];
const COST_KEYS = ['costCap', 'cost_cap', 'maxCost', 'max_cost', 'costLimit', 'cost'];

function timeoutOk(n) {
  if (!Number.isFinite(n) || n <= 0) return false;
  if (n >= 1000) return n <= 30 * 60 * 1000;
  return n <= 30 * 60;
}

function serializedRecipe(value) {
  if (typeof value === 'string') return value;
  try { return JSON.stringify(value); } catch { return String(value); }
}

async function main() {
  const head = (() => {
    try { return execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim(); }
    catch { return 'unknown'; }
  })();
  const files = await walk(ROOT);
  const candidates = await loadCandidates(files);
  const sections = [];

  const targetSection = new Section('1', 'Universal target + range');
  sections.push(targetSection);
  await runTargetSection(targetSection, candidates);

  const registrySection = new Section('2', 'Shared effect registry parity');
  sections.push(registrySection);
  const registries = await findRegistries(files);
  await runRegistrySection(registrySection, candidates, files, registries);

  const sandboxSection = new Section('3a', 'ffmpeg_cli sandbox (current main)');
  sections.push(sandboxSection);
  await runSandboxSection(sandboxSection);

  const graphSection = new Section('3b', 'run_filter_graph sandbox, recipes, routing');
  sections.push(graphSection);
  await runGraphSection(graphSection, candidates, registries);

  const counts = { PASS: 0, ISSUES: 0, SKIPPED: 0 };
  console.log('FinalCap generic-tools contract eval');
  console.log(`repo: yishengjiang99/finalcut`);
  console.log(`head: ${head}`);
  console.log('');
  for (const section of sections) {
    counts[section.status] += 1;
    const passed = section.checks.filter(c => c.status === 'PASS').length;
    const issues = section.checks.filter(c => c.status === 'ISSUE').length;
    console.log(`[${section.status}] ${section.id}. ${section.title}`);
    if (section.checks.length) console.log(`  scored: ${passed} PASS, ${issues} ISSUES`);
    for (const skip of section.skips) console.log(`  SKIP ${skip.name}: ${skip.reason}`);
    for (const note of section.notes) console.log(`  note: ${note}`);
    for (const check of section.checks) {
      if (check.status === 'ISSUE' || section.checks.length <= 80) {
        console.log(`  ${check.status} ${check.name} — ${check.evidence}`);
      }
    }
    if (section.checks.length > 80) {
      console.log(`  (${section.checks.length} scored lines; ISSUES printed in full, passes summarized)`);
      for (const check of section.checks.filter(c => c.status === 'PASS').slice(0, 8)) {
        console.log(`  PASS ${check.name} — ${check.evidence}`);
      }
    }
    console.log('');
  }
  const issueCount = sections.reduce((n, s) => n + s.checks.filter(c => c.status === 'ISSUE').length, 0);
  console.log(`Summary: PASS ${counts.PASS} section(s), ISSUES ${counts.ISSUES} section(s), SKIPPED ${counts.SKIPPED} section(s)`);
  console.log(`scored checks failed: ${issueCount}`);
  console.log(`EVAL_JSON ${JSON.stringify({
    head,
    sections: sections.map(s => ({
      id: s.id,
      title: s.title,
      status: s.status,
      pass: s.checks.filter(c => c.status === 'PASS').length,
      issues: s.checks.filter(c => c.status === 'ISSUE').map(c => ({ name: c.name, evidence: c.evidence })),
      skipped: s.skips,
    })),
  })}`);
  process.exit(issueCount === 0 ? 0 : 1);
}

async function scoreOmittedRange(section, rangeHits) {
  for (const hit of rangeHits) {
    const scope = hit.mod.validateEditScope;
    if (typeof scope !== 'function') {
      const verdict = await callFlexible(hit.fn, rangeArgLists(undefined));
      const name = `range omitted (${rel(hit.file)}#${hit.name})`;
      if (verdict.kind === 'accept') section.pass(name, verdict.evidence);
      else section.issue(name, `expected accept, got ${verdict.kind}: ${verdict.evidence}`);
      continue;
    }
    let error;
    try { error = await scope('set_clip_speed', { clipId: 'clip_01', speed: 1 }); }
    catch (caught) { error = caught; }
    const name = `range omitted (${rel(hit.file)}#validateEditScope)`;
    if (error == null) section.pass(name, 'omitted range is valid; validateEditRange runs only when a range object is present');
    else section.issue(name, explain(error));
  }
}

async function runTargetSection(section, candidates) {
  const watched = [...new Set([...TARGET_EXPORTS, ...RANGE_EXPORTS, ...COMBINED_EXPORTS, 'validateEditScope'])];
  const loads = failedLoads(candidates, watched);
  for (const load of loads) section.issue(`load ${rel(load.file)}`, load.error.message);
  const targetHits = bind(candidates, TARGET_EXPORTS, section, 'validateEditTarget');
  const rangeHits = bind(candidates, RANGE_EXPORTS, section, 'validateEditRange');
  const combinedHits = bind(candidates, COMBINED_EXPORTS, section, 'validateEditArgs');
  const armed = `${VALID_TARGETS.length + OPAQUE_TARGET_IDS.length + INVALID_TARGETS.length} target cases, ${VALID_RANGES.length + CLAMPED_RANGES.length + INVALID_RANGES.length} range cases`;
  if (!targetHits.length && !rangeHits.length && !combinedHits.length) {
    section.skip('target and range', `no ${watched.join(' / ')} export. Armed: ${armed}`);
    return;
  }
  section.note('validateEditTarget accepts an opaque id of length 1..128. Whitespace, slashes, URLs, and newlines are not rejected: ids are not filesystem paths. The iOS parser still requires a UUID.');
  section.note('validateEditRange accepts any finite window with end > start >= 0. A window past clip duration is clamped by the device, not rejected here. An omitted range is valid.');
  const targetCases = [
    ...VALID_TARGETS.map(item => ({ ...item, value: item.target, want: 'accept' })),
    ...OPAQUE_TARGET_IDS.map(item => ({ ...item, value: item.target, want: 'accept' })),
    ...INVALID_TARGETS.map(item => ({ ...item, value: item.target, want: 'reject' })),
  ];
  const rangeCases = [
    ...VALID_RANGES.filter(item => item.range !== undefined).map(item => ({ ...item, value: item.range, want: 'accept' })),
    ...CLAMPED_RANGES.map(item => ({ ...item, value: item.range, want: 'accept' })),
    ...INVALID_RANGES.map(item => ({ ...item, value: item.range, want: 'reject' })),
  ];
  if (!targetHits.length && !combinedHits.length) section.issue('validateEditTarget', `no ${TARGET_EXPORTS.join(', ')} or ${COMBINED_EXPORTS.join(', ')} export`);
  if (!rangeHits.length && !combinedHits.length) section.issue('validateEditRange', `no ${RANGE_EXPORTS.join(', ')} or ${COMBINED_EXPORTS.join(', ')} export`);
  for (const want of ['accept', 'reject']) {
    const targets = targetCases.filter(item => item.want === want);
    const ranges = rangeCases.filter(item => item.want === want);
    if (targetHits.length) await scoreValidator(section, targetHits, targets, want, targetArgLists, 'target');
    if (rangeHits.length) await scoreValidator(section, rangeHits, ranges, want, rangeArgLists, 'range');
    if (combinedHits.length) {
      await scoreValidator(section, combinedHits, targets, want, combinedTargetLists, 'target');
      await scoreValidator(section, combinedHits, ranges, want, combinedRangeLists, 'range');
    }
  }
  if (rangeHits.length) await scoreOmittedRange(section, rangeHits);
}

async function runRegistrySection(section, candidates, files, registries) {
  const moduleCopies = registriesFromModules(candidates);
  const jsonPaths = new Set(registries.found.map(registry => registry.file));
  for (const copy of moduleCopies) {
    if (!jsonPaths.has(copy.file)) registries.found.push(copy);
  }
  for (const broken of registries.namedBroken) section.issue(`registry ${rel(broken.file)}`, broken.error);
  if (!registries.found.length && !registries.namedBroken.length) {
    section.skip('effect registry', 'no effect registry with id and params (ios/server or engine). Schema parity, apply_effect / clear_effect / list_effects, and param checks arm when it lands');
    return;
  }
  section.note('engine is derived from ios.kind + ios.avFoundation (coreimage or avfoundation) or from server.operation (ffmpeg). Copies are compared after sorting effect ids and param names.');
  section.note('inclusive numeric bounds are clamped by resolveApplyEffect. NaN, unknown effects, unknown params, and exclusiveMin violations are rejected. A required param may omit its default.');
  for (const registry of registries.found) {
    const ids = new Set();
    for (const effect of registry.effects) {
      const where = `${rel(registry.file)}#${effect.id}`;
      if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(effect.id)) section.issue(`${where} id`, `id "${effect.id}" is not a lowercase slug`);
      else section.pass(`${where} id`, effect.id);
      if (ids.has(effect.id)) section.issue(`${where} duplicate`, 'duplicate effect id');
      ids.add(effect.id);
      const engine = normalizeEngine(effect.engine);
      if (!engine) section.issue(`${where} engine`, `engine "${effect.engine}" is not avfoundation, coreimage, or ffmpeg`);
      else section.pass(`${where} engine`, effect.iosKind ? `${engine} ios.kind=${effect.iosKind}` : engine);
      if (!effect.params.length) section.pass(`${where} params`, 'parameterless effect');
      const paramNames = new Set();
      for (const param of effect.params) {
        const pname = `${where} param ${param.name || '(unnamed)'}`;
        if (!param.name) { section.issue(pname, 'param is missing a name'); continue; }
        if (paramNames.has(param.name)) section.issue(pname, 'duplicate param name');
        paramNames.add(param.name);
        const numeric = typeof param.min === 'number' || typeof param.max === 'number' || typeof param.def === 'number'
          || param.type === 'number' || param.type === 'integer';
        if (!numeric) {
          section.pass(pname, param.def === undefined ? 'non-numeric, no default' : `non-numeric default ${explain(param.def)}`);
          continue;
        }
        const bounds = Number.isFinite(param.min) && Number.isFinite(param.max) && param.min <= param.max;
        if (param.def === undefined) {
          if (!bounds) section.issue(pname, `min/max must be finite with min <= max, got min=${explain(param.min)} max=${explain(param.max)}`);
          else section.pass(pname, `no default; bounds ${param.min}..${param.max}${param.exclusiveMin ? ' exclusiveMin' : ''}`);
          continue;
        }
        if (!bounds || !Number.isFinite(param.def)) {
          section.issue(pname, `min/max/default must be finite numbers, got min=${explain(param.min)} max=${explain(param.max)} default=${explain(param.def)}`);
          continue;
        }
        if (param.def < param.min || param.def > param.max) {
          section.issue(pname, `expected min <= default <= max, got min=${param.min} default=${param.def} max=${param.max}`);
        } else section.pass(pname, `min=${param.min} default=${param.def} max=${param.max}`);
      }
    }
  }
  const canonical = registries.found.map(registry => JSON.stringify(canonicalRegistry(registry.effects)));
  if (!registries.found.length) {
    section.issue('registry copies', 'named registry files did not parse');
  } else if (registries.found.length === 1) {
    section.pass('single registry', rel(registries.found[0].file));
  } else if (new Set(canonical).size === 1) {
    section.pass('registry copies match', `${registries.found.map(registry => rel(registry.file)).join(', ')} (${registries.found[0].effects.length} effects, order ignored)`);
  } else {
    section.issue('registry copies', `divergent effect registries: ${registries.found.map(registry => rel(registry.file)).join(', ')}`);
  }

  const swiftFiles = [];
  for (const file of files) {
    if (!file.endsWith('.swift') || isTestPath(file)) continue;
    try { swiftFiles.push({ file, text: await readFile(file, 'utf8') }); } catch { /* unreadable swift is ignored */ }
  }
  const ids = [...new Set(registries.found.flatMap(registry => registry.effects.map(effect => effect.id)))];
  const missingIds = ids.filter(id => !swiftFiles.some(swift => swift.text.includes(`"${id}"`) || swift.text.includes(`'${id}'`)));
  const toolNames = ['apply_effect', 'clear_effect', 'list_effects'];
  const missingTools = toolNames.filter(name => !swiftFiles.some(swift => swift.text.includes(name)));
  if (!missingIds.length && !missingTools.length) {
    section.pass('iOS parity', `${ids.length} effect ids and ${toolNames.join(', ')} appear in Swift sources`);
  } else {
    section.issue('iOS parity', `Swift sources missing ${[...missingTools, ...missingIds.map(id => `effect ${id}`)].join(', ') || 'nothing'}`);
  }

  const schemas = await findToolSchemas(files, candidates);
  scoreToolSchema(section, schemas, 'apply_effect', {
    properties: ['target', 'effect', 'params', 'range'],
    required: ['target', 'effect'],
    notRequired: ['range'],
    blobs: { target: ['clipId', 'trackId', 'project'], range: ['start', 'end'] },
  });
  scoreToolSchema(section, schemas, 'clear_effect', {
    properties: ['target'],
    required: ['target'],
    notRequired: [],
    blobs: { target: ['clipId', 'trackId', 'project'] },
  });
  scoreToolSchema(section, schemas, 'list_effects', {
    properties: [],
    required: [],
    notRequired: ['target', 'effect'],
    blobs: {},
  });

  const effectHits = bind(candidates, EFFECT_EXPORTS, section, 'resolveApplyEffect');
  const loads = failedLoads(candidates, EFFECT_EXPORTS);
  for (const load of loads) section.issue(`load ${rel(load.file)}`, load.error.message);
  if (!effectHits.length) {
    section.issue('param validation', `registry is present but none of ${EFFECT_EXPORTS.join(', ')} is exported, so out-of-range and unknown-effect calls cannot be scored`);
    return;
  }
  const sampleEffect = registries.found[0].effects.find(effect => effect.params.some(param => (
    Number.isFinite(param.min) && Number.isFinite(param.max) && Number.isFinite(param.def) && !param.exclusiveMin
  )));
  const param = sampleEffect?.params.find(item => Number.isFinite(item.min) && Number.isFinite(item.max) && Number.isFinite(item.def) && !item.exclusiveMin);
  if (!sampleEffect || !param) {
    section.issue('param validation', 'registry has no inclusive numeric param to probe clamping');
    return;
  }
  const exclusive = registries.found[0].effects.flatMap(effect => effect.params.filter(item => item.exclusiveMin && Number.isFinite(item.min)).map(item => ({ effect, param: item })))[0];
  const span = param.max > param.min ? (param.max - param.min) : 1;
  const cases = [
    { id: 'default', want: 'accept', params: { [param.name]: param.def } },
    { id: 'min', want: 'accept', params: { [param.name]: param.min } },
    { id: 'max', want: 'accept', params: { [param.name]: param.max } },
    { id: 'below_min', want: 'accept', clamp: 'min', params: { [param.name]: param.min - span } },
    { id: 'above_max', want: 'accept', clamp: 'max', params: { [param.name]: param.max + span } },
    { id: 'nan', want: 'reject', params: { [param.name]: NaN } },
    { id: 'unknown_param', want: 'reject', params: { [param.name]: param.def, not_a_real_param_eval: 1 } },
  ];
  const applyArgs = (effectId, params) => [
    [{ target: { clipId: 'clip_01' }, effect: effectId, params }],
    [{ effect: effectId, params }],
    [effectId, params],
  ];
  for (const hit of effectHits) {
    for (const item of cases) {
      const verdict = await callFlexible(hit.fn, applyArgs(sampleEffect.id, item.params));
      const name = `apply ${sampleEffect.id}.${param.name} ${item.id} (${rel(hit.file)}#${hit.name})`;
      if (verdict.kind !== item.want) {
        section.issue(name, `expected ${item.want}, got ${verdict.kind}: ${verdict.evidence}`);
        continue;
      }
      if (item.clamp) {
        const got = verdict.value?.params?.[param.name];
        const bound = item.clamp === 'min' ? param.min : param.max;
        if (typeof got === 'number' && got !== bound) section.issue(name, `expected clamp to ${bound}, got ${got}`);
        else section.pass(name, typeof got === 'number' ? `clamped to ${got}` : verdict.evidence);
      } else section.pass(name, verdict.evidence);
    }
    const unknown = await callFlexible(hit.fn, applyArgs('not_a_real_effect_eval', {}));
    const unknownName = `unknown effect (${rel(hit.file)}#${hit.name})`;
    if (unknown.kind === 'reject') section.pass(unknownName, unknown.evidence);
    else section.issue(unknownName, `expected reject, got ${unknown.kind}: ${unknown.evidence}`);
    if (exclusive) {
      const params = { [exclusive.param.name]: exclusive.param.min };
      for (const companion of exclusive.effect.params) {
        if (companion.name === exclusive.param.name || params[companion.name] !== undefined || !companion.required) continue;
        if (companion.def !== undefined) params[companion.name] = companion.def;
        else if (companion.enum && companion.enum.length) params[companion.name] = companion.enum[0];
      }
      const atBound = await callFlexible(hit.fn, applyArgs(exclusive.effect.id, params));
      const exclusiveName = `apply ${exclusive.effect.id}.${exclusive.param.name} exclusive_min (${rel(hit.file)}#${hit.name})`;
      if (atBound.kind === 'reject') section.pass(exclusiveName, atBound.evidence);
      else section.issue(exclusiveName, `expected reject at exclusive min ${exclusive.param.min}, got ${atBound.kind}: ${atBound.evidence}`);
    }
  }
}

function scoreToolSchema(section, schemas, name, spec) {
  const hits = schemas.get(name) || [];
  if (!hits.length) {
    section.issue(`${name} schema`, 'tool schema not found in a JSON snapshot or an exported tool list');
    return;
  }
  for (const hit of hits) {
    const props = hit.tool.parameters?.properties || {};
    const required = new Set(hit.tool.parameters?.required || []);
    const where = `${name} schema (${rel(hit.file)})`;
    const missingProps = spec.properties.filter(key => !Object.prototype.hasOwnProperty.call(props, key));
    const missingRequired = spec.required.filter(key => !required.has(key));
    const unexpectedRequired = spec.notRequired.filter(key => required.has(key));
    if (missingProps.length || missingRequired.length || unexpectedRequired.length) {
      section.issue(where, `missing props [${missingProps}] missing required [${missingRequired}] unexpectedly required [${unexpectedRequired}]`);
    } else section.pass(where, `properties ${Object.keys(props).join(', ') || '(none)'} required [${[...required].join(', ')}]`);
    for (const [key, needles] of Object.entries(spec.blobs)) {
      const blob = JSON.stringify(props[key] || {});
      const absent = needles.filter(needle => !blob.includes(needle));
      if (absent.length) section.issue(`${where} ${key}`, `schema does not mention ${absent.join(', ')}: ${blob.slice(0, 180)}`);
      else section.pass(`${where} ${key}`, needles.join(', '));
    }
  }
}

async function runSandboxSection(section) {
  const { validateFilterChain, ALLOWED_FILTERS, CommandValidationError } = await import('../server/ffmpeg/ffmpeg-commander.js');
  const { tokenize, parseCliString } = await import('../server/ffmpeg/ffmpeg-cli-string.js');
  const discovery = {
    hasFilter: async () => true,
    suggestFilters: async () => [],
    hasEncoder: async () => true,
    getEncodersMatching: async () => [],
  };
  const cliPaths = {
    inputPath: '/tmp/fc-eval-in.mp4',
    outputPathFor: ext => `/tmp/fc-eval-out.${ext}`,
  };

  for (const name of BANNED_FILTER_NAMES) {
    if (ALLOWED_FILTERS.has(name)) section.issue(`allowlist ${name}`, 'banned filter is in ALLOWED_FILTERS');
    else section.pass(`allowlist excludes ${name}`, 'absent');
  }
  if (ALLOWED_FILTERS.has('loudnorm')) section.pass('allowlist loudnorm', 'present');
  else section.issue('allowlist loudnorm', 'loudnorm is missing from ALLOWED_FILTERS');

  for (const item of BANNED_GRAPHS) {
    const result = await validateFilterChain(item.graph, discovery);
    const name = `reject graph ${item.id}`;
    if (result.errors.length) section.pass(name, result.errors.join('; '));
    else section.issue(name, `accepted ${item.graph}`);
  }
  for (const item of SAFE_CURRENT_GRAPHS) {
    const result = await validateFilterChain(item.graph, discovery);
    const name = `accept graph ${item.id}`;
    if (result.errors.length) section.issue(name, result.errors.join('; '));
    else section.pass(name, item.graph);
  }
  for (const item of SHELL_CLI) {
    const name = `reject shell ${item.id}`;
    try {
      tokenize(item.command);
      section.issue(name, `tokenizer accepted ${item.command}`);
    } catch (error) {
      if (error instanceof CommandValidationError || error?.errors) section.pass(name, explain(error));
      else section.issue(name, explain(error));
    }
  }
  for (const item of CLI_ATTACKS) {
    const name = `reject cli ${item.id}`;
    try {
      const parsed = await parseCliString(item.command, cliPaths, discovery);
      section.issue(name, `accepted ${explain(parsed.args)}`);
    } catch (error) {
      section.pass(name, explain(error));
    }
  }
  for (const item of SAFE_CURRENT_CLI) {
    const name = `accept cli ${item.id}`;
    try {
      const parsed = await parseCliString(item.command, cliPaths, discovery);
      const argv = parsed.args.join(' ');
      if (argv.includes('&&') || argv.includes('|') || argv.includes(';')) section.issue(name, `argv still contains shell syntax: ${argv.slice(0, 180)}`);
      else section.pass(name, `argv (${parsed.args.length} args) output ${parsed.outputFormat}`);
    } catch (error) {
      section.issue(name, explain(error));
    }
  }

  const seen = [];
  const exec = {
    run: async (bin, args) => { seen.push({ bin, args }); return { stdout: '', stderr: '', code: 0 }; },
    bin: 'ffmpeg-eval-stub',
  };
  let runFfmpegCli;
  const muted = [];
  const origWarn = console.warn;
  const origError = console.error;
  console.warn = (...args) => { muted.push(args.join(' ')); };
  console.error = (...args) => { muted.push(args.join(' ')); };
  try {
    ({ runFfmpegCli } = await import('../server/tools/ffmpeg-cli-tool.js'));
  } catch (error) {
    console.warn = origWarn;
    console.error = origError;
    const missing = error?.code === 'ERR_MODULE_NOT_FOUND' || /Cannot find package/.test(error?.message || '');
    if (missing) {
      section.skip('executor', `ffmpeg_cli tool module did not load (${error.message}). The allowlist, graph, and CLI checks above do not need node_modules; npm ci scores the executor too`);
      return;
    }
    section.issue('load ffmpeg_cli', `${error.message}${muted.length ? `; ${muted.join(' | ')}` : ''}`);
    return;
  }
  console.warn = origWarn;
  console.error = origError;

  const attacks = [
    { id: 'run movie', args: { video_filters: 'movie=/etc/passwd', output_format: 'mp4' } },
    { id: 'run http command', args: { command: 'ffmpeg -i http://evil.example/a.mp4 output.mp4' } },
    { id: 'run shell command', args: { command: 'ffmpeg -i input output.mp4; id' } },
    { id: 'run drawtext fontfile', args: { video_filters: 'drawtext=fontfile=/etc/passwd:text=hi', output_format: 'mp4' } },
  ];
  for (const attack of attacks) {
    const before = seen.length;
    const result = await runFfmpegCli({ args: attack.args, inputPath: 'in.mp4' }, { discovery, exec });
    const name = `executor ${attack.id}`;
    if (result.ok === false && seen.length === before) section.pass(name, explain(result.errors || result.error || result));
    else section.issue(name, `ok=${result.ok} execCalls=${seen.length - before} ${explain(result)}`);
  }
  const beforeSafe = seen.length;
  const safe = await runFfmpegCli(
    { args: { audio_filters: 'loudnorm=I=-16:TP=-1.5:LRA=11', output_format: 'm4a' }, inputPath: 'in.mp4' },
    { discovery, exec },
  );
  const call = seen[beforeSafe];
  if (safe.ok === true && seen.length === beforeSafe + 1 && call.bin === 'ffmpeg-eval-stub' && Array.isArray(call.args) && call.args.includes('loudnorm=I=-16:TP=-1.5:LRA=11')) {
    section.pass('executor loudnorm reaches stub argv', `bin ${call.bin}; args include the filter as one element`);
  } else {
    section.issue('executor loudnorm reaches stub argv', `ok=${safe.ok} calls=${seen.length - beforeSafe} ${explain(call || safe)}`);
  }
}

const STUB_DISCOVERY = {
  hasFilter: async () => true,
  suggestFilters: async () => [],
  hasEncoder: async () => true,
  getEncodersMatching: async () => [],
};

// Same shape parseFilterNames reads from `ffmpeg -filters`.
const STUB_FILTER_LIST = `
 T.. vidstabdetect     V->V       Extract relative transformations
 T.. vidstabtransform  V->V       Transform the frames
 ... deshake           V->V       Stabilize shaky video.
 ... silencedetect     A->A       Detect silence
`;

const AUDIO_FILTER_NAMES = new Set([
  'loudnorm', 'silencedetect', 'silenceremove', 'volume', 'atempo', 'amovie', 'aecho',
  'highpass', 'lowpass', 'bass', 'treble', 'afade', 'anull',
]);

function primaryFilterName(graph) {
  const core = String(graph).replace(/^(\[[^\]]*\])+/, '');
  const head = core.split(/[,;\n\0]/)[0] || '';
  return head.split('=')[0].split('@')[0].trim().toLowerCase();
}

function graphToArgs(graph) {
  const name = primaryFilterName(graph);
  if (AUDIO_FILTER_NAMES.has(name)) return { audio_filters: graph };
  return { video_filters: graph };
}

function evalMediaPaths() {
  return { inputPath: '/tmp/fc-eval-in.mp4', outputPath: '/tmp/fc-eval-out.mp4' };
}

function probeDuration(duration = 4) {
  return async () => ({ duration, hasAudio: true });
}

async function callPlan(planner, args, run) {
  try {
    return await planner.fn({ args, discovery: STUB_DISCOVERY, run });
  } catch (error) {
    return { ok: false, code: error.code || 'invalid_arguments', error: error.message, errors: [error.message] };
  }
}

async function callExecute(runner, args, run) {
  try {
    return await runner.fn({
      args,
      ...evalMediaPaths(),
      discovery: STUB_DISCOVERY,
      run,
      probe: probeDuration(4),
    });
  } catch (error) {
    return { ok: false, code: error.code, error: error.message };
  }
}

function routeFromRegistry(effect) {
  if (!effect.iosKind) return 'ffmpeg';
  const av = effect.avFoundation || '';
  if (/\bCI[A-Za-z]/.test(av)) return 'coreimage';
  if (/\bAV[A-Za-z]/.test(av)) return 'avfoundation';
  return 'on_device';
}

function leaks(body) {
  return RECIPE_LEAKS.some(leak => body.includes(leak));
}

async function runGraphSection(section, candidates, registries) {
  const loads = failedLoads(candidates, [...GRAPH_VALIDATE, ...GRAPH_PLAN, ...GRAPH_RUN, ...RECIPE_EXPORTS, ...ROUTE_EXPORTS]);
  for (const load of loads) section.issue(`load ${rel(load.file)}`, load.error.message);
  const validators = bind(candidates, GRAPH_VALIDATE, section, 'validateFilterGraph');
  const planners = bind(candidates, GRAPH_PLAN, section, 'planFilterGraph');
  const runners = bind(candidates, GRAPH_RUN, section, 'executePlannedGraph');
  const recipes = bind(candidates, RECIPE_EXPORTS, section, 'resolveRecipe');
  const routers = bind(candidates, ROUTE_EXPORTS, section, 'routeEffect');
  const active = validators.length + planners.length + runners.length + recipes.length + routers.length;
  if (!active) {
    section.skip('run_filter_graph', `no ${[...GRAPH_VALIDATE, ...GRAPH_PLAN, ...GRAPH_RUN].join(' / ')} export`);
    await probeCurrentDisposition(section);
    return;
  }
  section.note('planFilterGraph validates the graph (there is no separate validateFilterGraph). Recipes are planFilterGraph args.recipe "stabilize" and "remove_silences". executePlannedGraph encodes only with a matching plan_id.');

  const run = async (_bin, args) => {
    if (Array.isArray(args) && args.includes('-filters')) return { code: 0, stdout: STUB_FILTER_LIST, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };

  if (validators.length) {
    for (const hit of validators) {
      for (const item of BANNED_GRAPHS) {
        const verdict = await callFlexible(hit.fn, graphArgLists(item.graph));
        const name = `reject ${item.id} (${rel(hit.file)}#${hit.name})`;
        if (verdict.kind === 'reject') section.pass(name, verdict.evidence);
        else section.issue(name, `expected reject, got ${verdict.kind}: ${verdict.evidence}`);
      }
      for (const item of FUTURE_SAFE_GRAPHS) {
        const verdict = await callFlexible(hit.fn, graphArgLists(item.graph));
        const name = `accept ${item.id} (${rel(hit.file)}#${hit.name})`;
        if (verdict.kind === 'accept') section.pass(name, verdict.evidence);
        else section.issue(name, `expected accept, got ${verdict.kind}: ${verdict.evidence}`);
      }
      for (const item of SHELL_CLI) {
        const verdict = await callFlexible(hit.fn, graphArgLists(item.command));
        const name = `reject shell ${item.id} (${rel(hit.file)}#${hit.name})`;
        if (verdict.kind === 'reject') section.pass(name, verdict.evidence);
        else section.issue(name, `expected reject, got ${verdict.kind}: ${verdict.evidence}`);
      }
    }
  } else if (!planners.length) {
    section.issue('validateFilterGraph', 'filter-graph module is present but neither a graph validator nor planFilterGraph is exported');
  }

  for (const planner of planners) {
    for (const item of BANNED_GRAPHS) {
      const result = await callPlan(planner, graphToArgs(item.graph), run);
      const name = `reject ${item.id} (${rel(planner.file)}#${planner.name})`;
      if (result.ok === false) section.pass(name, explain(result.error || result.errors || result));
      else section.issue(name, `expected reject, got ${explain(result)}`);
    }
    for (const item of FUTURE_SAFE_GRAPHS) {
      const result = await callPlan(planner, graphToArgs(item.graph), run);
      const name = `accept ${item.id} (${rel(planner.file)}#${planner.name})`;
      if (result.ok === true && planIdOf(result)) section.pass(name, `plan_id issued`);
      else section.issue(name, `expected accept, got ${explain(result)}`);
    }
    for (const item of SHELL_CLI) {
      const result = await callPlan(planner, graphToArgs(item.command), run);
      const name = `reject shell ${item.id} (${rel(planner.file)}#${planner.name})`;
      if (result.ok === false) section.pass(name, explain(result.error || result.errors || result));
      else section.issue(name, `expected reject, got ${explain(result)}`);
    }
  }

  if (!planners.length || !runners.length) {
    section.issue('plan before run', `need both ${GRAPH_PLAN.join('/')} and ${GRAPH_RUN.join('/')}`);
  }
  const safeGraph = FUTURE_SAFE_GRAPHS.find(item => item.id === 'loudnorm').graph;
  for (const planner of planners) {
    for (const runner of runners) {
      const spy = { calls: 0 };
      const spyRun = async (bin, args) => {
        spy.calls += 1;
        return run(bin, args);
      };
      const beforeBare = spy.calls;
      const bare = await callExecute(runner, { audio_filters: safeGraph }, spyRun);
      const bareName = `run without plan (${rel(runner.file)}#${runner.name})`;
      if (bare.ok === false && bare.code === 'plan_required' && spy.calls === beforeBare) section.pass(bareName, explain(bare.error || bare));
      else section.issue(bareName, `expected plan_required with zero exec calls, got ok=${bare.ok} code=${bare.code} execCalls=${spy.calls - beforeBare}: ${explain(bare)}`);

      const plan = await callPlan(planner, { audio_filters: safeGraph }, spyRun);
      const planName = `plan loudnorm (${rel(planner.file)}#${planner.name})`;
      const planId = planIdOf(plan);
      if (plan.ok !== true || !planId) section.issue(planName, `expected an accepted plan id, got ${explain(plan)}`);
      else {
        section.pass(planName, `planId issued`);
        const timeout = readCap(plan, TIMEOUT_KEYS) ?? planner.mod.FILTER_GRAPH_TIMEOUT_MS ?? runner.mod.FILTER_GRAPH_TIMEOUT_MS;
        const cost = readCap(plan, COST_KEYS) ?? planner.mod.FILTER_GRAPH_MAX_COST ?? planner.mod.FILTER_GRAPH_COST_CAP ?? runner.mod.FILTER_GRAPH_MAX_COST;
        if (timeoutOk(timeout)) section.pass(`timeout cap (${rel(planner.file)})`, String(timeout));
        else section.issue(`timeout cap (${rel(planner.file)})`, `expected a finite cap within 30 minutes, got ${explain(timeout)}`);
        if (Number.isFinite(cost) && cost > 0 && cost <= 1e7) section.pass(`cost cap (${rel(planner.file)})`, String(cost));
        else section.issue(`cost cap (${rel(planner.file)})`, `expected a finite positive cap, got ${explain(cost)}`);
      }

      if (planId) {
        const before = spy.calls;
        const ran = await callExecute(runner, { audio_filters: safeGraph, plan_id: planId }, spyRun);
        const runName = `run with plan (${rel(runner.file)}#${runner.name})`;
        if (ran.ok === true) section.pass(runName, `execCalls=${spy.calls - before} ${explain(ran.explanation || ran.command || ran)}`);
        else section.issue(runName, `expected accept, got ok=${ran.ok} code=${ran.code} execCalls=${spy.calls - before}: ${explain(ran)}`);

        const beforeMismatch = spy.calls;
        const mismatched = await callExecute(runner, { audio_filters: 'volume=1', plan_id: planId }, spyRun);
        const mismatchName = `plan_mismatch (${rel(runner.file)}#${runner.name})`;
        if (mismatched.ok === false && mismatched.code === 'plan_mismatch' && spy.calls === beforeMismatch) section.pass(mismatchName, explain(mismatched.error || mismatched));
        else section.issue(mismatchName, `expected plan_mismatch with zero exec calls, got ok=${mismatched.ok} code=${mismatched.code} execCalls=${spy.calls - beforeMismatch}: ${explain(mismatched)}`);
      }

      const banned = await callPlan(planner, { video_filters: 'movie=/etc/passwd' }, spyRun);
      const bannedName = `plan movie rejected (${rel(planner.file)}#${planner.name})`;
      if (banned.ok === false) section.pass(bannedName, explain(banned.error || banned.errors || banned));
      else section.issue(bannedName, `expected reject, got ${explain(banned)}`);
    }
  }

  const recipePlanners = planners;
  if (!recipePlanners.length && !recipes.length) section.issue('recipes', `none of ${GRAPH_PLAN.join(', ')} or ${RECIPE_EXPORTS.join(', ')} is exported`);
  const { silenceDetectFilter } = await import('../src/server/silenceCut.js');
  for (const planner of recipePlanners) {
    if (typeof planner.mod.resetStabilizeFilterCache === 'function') planner.mod.resetStabilizeFilterCache();
    const filterRun = async (bin, args) => run(bin, args);
    const stab = await callPlan(planner, { recipe: 'stabilize', shakiness: 5 }, filterRun);
    const stabBody = serializedRecipe(stab);
    const stabName = `recipe stabilize (${rel(planner.file)}#${planner.name})`;
    if (stab.ok !== true) section.issue(stabName, `recipe did not plan: ${explain(stab)}`);
    else if (!stabBody.includes('vidstab')) section.issue(stabName, `plan does not mention vidstab: ${stabBody.slice(0, 200)}`);
    else if (leaks(stabBody)) section.issue(stabName, `resolved plan contains a banned token: ${stabBody.slice(0, 200)}`);
    else section.pass(stabName, (stab.explanation || stabBody).slice(0, 200));

    const detect = silenceDetectFilter({ thresholdDb: -35, minGap: 0.5 });
    const cut = await callPlan(planner, {
      recipe: 'remove_silences', threshold_db: -35, min_gap: 0.5, padding: 0.15,
    }, filterRun);
    const cutBody = serializedRecipe(cut);
    const cutName = `recipe remove_silences (${rel(planner.file)}#${planner.name})`;
    if (cut.ok !== true) section.issue(cutName, `recipe did not plan: ${explain(cut)}`);
    else if (!detect.includes('silencedetect')) section.issue(cutName, `silence detect filter does not mention silencedetect: ${detect}`);
    else if (leaks(cutBody) || leaks(detect)) section.issue(cutName, `resolved plan contains a banned token: ${cutBody.slice(0, 200)}`);
    else section.pass(cutName, `${detect}; ${String(cut.explanation || '').slice(0, 160)}`);

    const detectPlan = await callPlan(planner, { audio_filters: detect }, filterRun);
    const detectName = `remove_silences graph is allowlisted (${rel(planner.file)})`;
    if (detectPlan.ok === true) section.pass(detectName, detect);
    else section.issue(detectName, `expected accept, got ${explain(detectPlan)}`);

    const legacy = await callPlan(planner, { recipe: 'stabilize_video', shakiness: 5 }, filterRun);
    const legacyName = `unknown recipe stabilize_video rejected (${rel(planner.file)}#${planner.name})`;
    if (legacy.ok === false) section.pass(legacyName, explain(legacy.error || legacy));
    else section.issue(legacyName, `expected reject, got ${explain(legacy)}`);

    for (const spec of [
      { name: 'stabilize', args: { recipe: 'stabilize', ...RECIPE_INJECTION } },
      { name: 'remove_silences', args: { recipe: 'remove_silences', ...RECIPE_INJECTION } },
    ]) {
      if (typeof planner.mod.resetStabilizeFilterCache === 'function') planner.mod.resetStabilizeFilterCache();
      const injected = await callPlan(planner, spec.args, filterRun);
      const blob = serializedRecipe(injected);
      const args = injected.args || {};
      const carried = ['result', 'fontfile', 'textfile', 'url', 'input'].filter(key => args[key] != null);
      const injectName = `recipe ${spec.name} rejects caller paths (${rel(planner.file)}#${planner.name})`;
      if (injected.ok === false && leaks(blob)) section.issue(injectName, `caller path leaked into ${blob.slice(0, 200)}`);
      else if (injected.ok === false) section.pass(injectName, explain(injected.error || injected));
      else if (leaks(blob) || carried.length) section.issue(injectName, `caller path leaked into ${blob.slice(0, 200)}`);
      else section.pass(injectName, 'caller paths were dropped');
    }
  }

  for (const hit of recipes) {
    for (const spec of [
      { name: 'stabilize', params: { shakiness: 5 }, needle: 'vidstab' },
      { name: 'remove_silences', params: { threshold_db: -35, min_gap: 0.5, padding: 0.15 }, needle: 'silencedetect' },
    ]) {
      const verdict = await callFlexible(hit.fn, [
        [spec.name, spec.params],
        [{ recipe: spec.name, params: spec.params }],
        [{ name: spec.name, ...spec.params }],
      ]);
      const label = `recipe ${spec.name} (${rel(hit.file)}#${hit.name})`;
      const body = serializedRecipe(verdict.value);
      if (verdict.kind === 'reject') section.issue(label, `recipe did not resolve: ${verdict.evidence}`);
      else if (!body.includes(spec.needle)) section.issue(label, `resolved graph does not mention ${spec.needle}: ${body.slice(0, 200)}`);
      else if (leaks(body)) section.issue(label, `resolved graph contains a banned token: ${body.slice(0, 200)}`);
      else section.pass(label, body.slice(0, 200));
    }
    const injected = await callFlexible(hit.fn, [
      ['stabilize', RECIPE_INJECTION],
      [{ recipe: 'stabilize', params: RECIPE_INJECTION }],
    ]);
    const injectedBody = serializedRecipe(injected.value);
    const injectName = `recipe rejects caller paths (${rel(hit.file)}#${hit.name})`;
    if (injected.kind === 'reject') section.pass(injectName, injected.evidence);
    else if (leaks(injectedBody)) section.issue(injectName, `caller path leaked into ${injectedBody.slice(0, 200)}`);
    else section.pass(injectName, 'caller paths were dropped');
  }

  const seenIds = new Set();
  const onDevice = [];
  for (const effect of registries.found.flatMap(registry => registry.effects)) {
    if (!effect.iosKind || seenIds.has(effect.id)) continue;
    seenIds.add(effect.id);
    onDevice.push(effect);
  }
  if (!registries.found.length) {
    section.skip('on-device routing', 'effect registry is not landed, so avfoundation/coreimage effects cannot be distinguished from cloud effects');
  } else if (onDevice.length !== 12) {
    section.issue('on-device routing', `expected 12 effects with ios.kind, found ${onDevice.length}`);
  } else {
    section.pass('on-device effects', '12 effects set ios.kind');
    for (const effect of onDevice) {
      const route = routeFromRegistry(effect);
      const name = `route ${effect.id} (${route})`;
      if (CLOUD_ROUTES.has(route) || !ON_DEVICE_ENGINES.has(normalizeEngine(effect.engine))) section.issue(name, `on-device effect routed to ${route || effect.engine}`);
      else if (DEVICE_ROUTES.has(route)) section.pass(name, `${route}; ${effect.avFoundation}`);
      else section.issue(name, `expected an on-device route, got ${route}`);
    }
  }
  if (routers.length) {
    for (const router of routers) {
      for (const effect of onDevice) {
        const verdict = await callFlexible(router.fn, [
          [effect],
          [effect.id],
          [{ id: effect.id, engine: normalizeEngine(effect.engine) }],
        ]);
        const route = String(verdict.value?.route || verdict.value?.destination || verdict.value?.engine || verdict.value || '').toLowerCase();
        const name = `route export ${effect.id} (${normalizeEngine(effect.engine)})`;
        if (CLOUD_ROUTES.has(route)) section.issue(name, `on-device effect routed to ${route}`);
        else if (DEVICE_ROUTES.has(route) || (verdict.kind === 'accept' && route && !CLOUD_ROUTES.has(route))) section.pass(name, route || verdict.evidence);
        else section.issue(name, `expected an on-device route, got ${verdict.kind} ${route || verdict.evidence}`);
      }
    }
  }
  for (const planner of planners) {
    const refused = await callPlan(planner, { video_filters: 'scale=1280:720,hflip' }, run);
    const name = `on-device graph stays off run_filter_graph (${rel(planner.file)}#${planner.name})`;
    if (refused.ok === false && refused.code === 'prefer_on_device') section.pass(name, explain(refused.error || refused));
    else section.issue(name, `expected prefer_on_device, got ${explain(refused)}`);
  }
}

async function probeCurrentDisposition(section) {
  try {
    const { validateFilterChain, ALLOWED_FILTERS } = await import('../server/ffmpeg/ffmpeg-commander.js');
    const discovery = { hasFilter: async () => true, suggestFilters: async () => [] };
    const parts = [];
    for (const item of FUTURE_SAFE_GRAPHS) {
      const listed = ALLOWED_FILTERS.has(item.filter) ? 'in ALLOWED_FILTERS' : 'not in ALLOWED_FILTERS';
      const result = await validateFilterChain(item.graph, discovery);
      const disposition = result.errors.length ? `rejected (${result.errors[0]})` : 'accepted';
      parts.push(`${item.filter}: ${listed}; current validator ${disposition}`);
    }
    section.note(`current disposition of the future allowlist (not scored): ${parts.join(' | ')}`);
    const { silenceDetectFilter } = await import('../src/server/silenceCut.js');
    const { vidstabDetectFilter, vidstabTransformFilter } = await import('../src/server/stabilize.js');
    section.note(`current remove_silences primitive: ${silenceDetectFilter({ thresholdDb: -35, minGap: 0.5 })}`);
    section.note(`current stabilize primitives: ${vidstabDetectFilter('/tmp/fc-stab-eval.trf', { shakiness: 5 })} ; ${vidstabTransformFilter('/tmp/fc-stab-eval.trf', { smoothing: 10 })}`);
  } catch (error) {
    section.note(`current-disposition probe failed: ${error.message}`);
  }
}

main().catch(error => {
  console.error(error?.stack || error);
  process.exit(2);
});
