#!/usr/bin/env node
// Real Before/After Change Verification runner.
// Builds (unless --skip-build), measures dist/, runs smoke + bench, boots the
// production API, serves the real dist/, and drives headless Chromium journeys.

import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import {
  createReadStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { gzipSync } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';
import {
  compareSnapshots,
  emptyMetrics,
  normalizeSnapshot,
} from './verify-change-core.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST = path.join(ROOT, 'dist');
const DEFAULT_BASELINE = path.join(ROOT, 'evals', 'change-verify-baseline.json');
const DEFAULT_SCREENSHOTS = path.join(ROOT, 'artifacts', 'verify-change');
const PROJECT_SAVED_FLAG = 'finalcap.project.saved';

const DESKTOP = { name: 'desktop', width: 1440, height: 900 };
const MOBILE = { name: 'mobile', width: 390, height: 844 };

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.wasm': 'application/wasm',
  '.txt': 'text/plain; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function parseArgs(argv) {
  const opts = {
    skipBuild: false,
    updateBaseline: false,
    baseline: DEFAULT_BASELINE,
    jsonOut: null,
    mdOut: null,
    screenshotsDir: DEFAULT_SCREENSHOTS,
    bundleOptInNote: process.env.VERIFY_CHANGE_BUNDLE_OPT_IN || '',
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--skip-build') opts.skipBuild = true;
    else if (arg === '--update-baseline') opts.updateBaseline = true;
    else if (arg === '--baseline') opts.baseline = path.resolve(argv[++i]);
    else if (arg === '--json-out') opts.jsonOut = path.resolve(argv[++i]);
    else if (arg === '--md-out') opts.mdOut = path.resolve(argv[++i]);
    else if (arg === '--screenshots-dir') opts.screenshotsDir = path.resolve(argv[++i]);
    else if (arg === '--bundle-opt-in') opts.bundleOptInNote = String(argv[++i] || '');
    else if (arg === '--help' || arg === '-h') opts.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function usage() {
  return `Usage: node scripts/verify-change.mjs [options]
  --skip-build              Reuse existing dist/
  --update-baseline         Write evals/change-verify-baseline.json from this run
  --baseline <path>         Baseline snapshot (default: evals/change-verify-baseline.json)
  --json-out <path>         Write the current snapshot + verdict JSON
  --md-out <path>           Write the Markdown scorecard
  --screenshots-dir <dir>   Desktop/Mobile screenshots (default: artifacts/verify-change)
  --bundle-opt-in <note>    Allow JS/CSS gzip growth beyond the 15% + 50 KB gate
`;
}

function runCommand(command, args, { cwd = ROOT, env = process.env, timeoutMs = 15 * 60 * 1000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`${command} ${args.join(' ')} timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      process.stdout.write(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      process.stderr.write(chunk);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

function parseVitestCounts(output, jsonPath) {
  if (jsonPath && existsSync(jsonPath)) {
    try {
      const report = JSON.parse(readFileSync(jsonPath, 'utf8'));
      const passed = Number(report.numPassedTests);
      const failed = Number(report.numFailedTests);
      const total = Number(report.numTotalTests);
      if (Number.isFinite(passed)) {
        return { passed, failed: Number.isFinite(failed) ? failed : 0, total: Number.isFinite(total) ? total : passed };
      }
    } catch {
      // Fall through to text parsing.
    }
  }
  const text = String(output || '');
  const match = text.match(/Tests\s+(?:(\d+)\s+failed\s+\|\s+)?(\d+)\s+passed(?:\s+\|\s+(\d+)\s+skipped)?/i)
    || text.match(/(\d+)\s+passed/);
  if (!match) return { passed: 0, failed: 1, total: 0 };
  if (match[2] != null && match[0].includes('Tests')) {
    const failed = Number(match[1] || 0);
    const passed = Number(match[2] || 0);
    return { passed, failed, total: passed + failed };
  }
  return { passed: Number(match[1] || 0), failed: 0, total: Number(match[1] || 0) };
}

async function runNpmScript(script, jsonName) {
  const jsonPath = path.join(ROOT, 'artifacts', 'verify-change', jsonName);
  mkdirSync(path.dirname(jsonPath), { recursive: true });
  const result = await runCommand('npm', ['run', script, '--', '--reporter=default', '--reporter=json', `--outputFile=${jsonPath}`], {
    timeoutMs: 10 * 60 * 1000,
  });
  const counts = parseVitestCounts(`${result.stdout}\n${result.stderr}`, jsonPath);
  if (result.code !== 0 && counts.failed === 0) counts.failed = 1;
  return { ...counts, code: result.code };
}

function walkFiles(dir, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) walkFiles(full, acc);
    else acc.push(full);
  }
  return acc;
}

function measureBundles() {
  const files = walkFiles(DIST);
  let jsRaw = 0;
  let cssRaw = 0;
  let jsGzip = 0;
  let cssGzip = 0;
  for (const file of files) {
    const ext = path.extname(file);
    if (ext !== '.js' && ext !== '.css' && ext !== '.mjs') continue;
    if (file.includes(`${path.sep}v2${path.sep}ffmpeg-core${path.sep}`)) continue;
    const buf = readFileSync(file);
    const gz = gzipSync(buf).length;
    if (ext === '.css') {
      cssRaw += buf.length;
      cssGzip += gz;
    } else {
      jsRaw += buf.length;
      jsGzip += gz;
    }
  }
  return { jsRaw, cssRaw, jsGzip, cssGzip };
}

function mimeFor(file) {
  return MIME[path.extname(file)] || 'application/octet-stream';
}

function resolveUnder(dir, rel) {
  const resolved = path.normalize(path.join(dir, rel));
  return resolved.startsWith(dir + path.sep) || resolved === dir ? resolved : null;
}

function listen(server, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, host, () => resolve(server.address().port));
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    if (!server) return resolve();
    server.close(() => resolve());
  });
}

async function waitForHttp(url, { timeoutMs = 30_000, ok = (res) => res.ok } = {}) {
  const start = Date.now();
  let lastError = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (ok(res)) return res;
      lastError = new Error(`${url} -> ${res.status}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}: ${lastError?.message || lastError}`);
}

function startApiServer(port) {
  const env = {
    ...process.env,
    PORT: String(port),
    NODE_ENV: process.env.NODE_ENV || 'production',
    XAI_API_TOKEN: process.env.XAI_API_TOKEN || 'verify-change-local-dummy',
    SESSION_SECRET: process.env.SESSION_SECRET || 'verify-change-local-session',
  };
  const child = spawn(process.execPath, ['server.js'], {
    cwd: ROOT,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', (chunk) => process.stdout.write(`[api] ${chunk}`));
  child.stderr.on('data', (chunk) => process.stderr.write(`[api] ${chunk}`));
  return child;
}

function startStaticProxy(apiPort) {
  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname.startsWith('/api') || url.pathname.startsWith('/auth')) {
      try {
        const target = `http://127.0.0.1:${apiPort}${url.pathname}${url.search}`;
        const headers = { ...req.headers, host: `127.0.0.1:${apiPort}` };
        delete headers['accept-encoding'];
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const upstream = await fetch(target, {
          method: req.method,
          headers,
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : Buffer.concat(chunks),
          redirect: 'manual',
        });
        const outHeaders = {};
        upstream.headers.forEach((value, key) => {
          if (key === 'transfer-encoding') return;
          outHeaders[key] = value;
        });
        const buf = Buffer.from(await upstream.arrayBuffer());
        res.writeHead(upstream.status, outHeaders);
        res.end(buf);
      } catch (error) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end(`proxy error: ${error.message}`);
      }
      return;
    }

    let rel = decodeURIComponent(url.pathname);
    if (rel === '/') rel = '/index.html';
    let file = resolveUnder(DIST, rel.replace(/^\//, ''));
    if (file && existsSync(file) && statSync(file).isDirectory()) file = path.join(file, 'index.html');
    if (!file || !existsSync(file) || !statSync(file).isFile()) {
      if (!path.extname(url.pathname)) file = path.join(DIST, 'index.html');
    }
    if (!file || !existsSync(file) || !statSync(file).isFile()) {
      res.writeHead(404, {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cross-Origin-Opener-Policy': 'same-origin',
        'Cross-Origin-Embedder-Policy': 'credentialless',
      });
      res.end('not found');
      return;
    }
    const st = statSync(file);
    res.writeHead(200, {
      'Content-Type': mimeFor(file),
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Embedder-Policy': 'credentialless',
    });
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  });
  return server;
}

function isThirdPartyUrl(url, origin) {
  if (!url || url.startsWith('blob:') || url.startsWith('data:')) return false;
  try {
    return new URL(url).origin !== origin;
  } catch {
    return false;
  }
}

function isThirdPartyNoise(text, locationUrl, origin) {
  if (isThirdPartyUrl(locationUrl, origin)) return true;
  return /static\.ads-twitter\.com|analytics\.twitter\.com|ads-twitter\.com|uwt\.js|t\.co\/(?:i\/)?adsct/i.test(String(text || ''));
}

function attachPageMonitors(page, origin) {
  const state = {
    consoleErrors: [],
    pageErrors: [],
    failedRequests: [],
  };
  page.on('console', (msg) => {
    if (msg.type() !== 'error') return;
    const text = msg.text();
    const locationUrl = msg.location()?.url || '';
    // Offline/local CI may not reach ad pixels. Third-party origins are not
    // part of the first-party app health gate.
    if (isThirdPartyNoise(text, locationUrl, origin)) return;
    state.consoleErrors.push(text);
  });
  page.on('pageerror', (error) => {
    state.pageErrors.push(String(error?.message || error));
  });
  page.on('response', (response) => {
    const status = response.status();
    if (status < 400) return;
    const reqUrl = response.url();
    if (reqUrl.startsWith('blob:') || reqUrl.startsWith('data:')) return;
    try {
      const parsed = new URL(reqUrl);
      if (parsed.origin !== origin) return;
    } catch {
      return;
    }
    state.failedRequests.push(`${status} ${reqUrl}`);
  });
  return state;
}

async function measureOverflow(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    const scrollWidth = Math.max(doc.scrollWidth, body ? body.scrollWidth : 0);
    const clientWidth = doc.clientWidth;
    return Math.max(0, scrollWidth - clientWidth);
  });
}

async function isVisibleInViewport(locator) {
  const handle = await locator.elementHandle();
  if (!handle) return false;
  return handle.evaluate((el) => {
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    return rect.bottom > 0 && rect.right > 0 && rect.top < vh && rect.left < vw;
  });
}

async function videoHealth(page) {
  const video = page.locator('.preview-stage video').first();
  await video.waitFor({ state: 'visible', timeout: 30_000 });
  const box = await video.boundingBox();
  if (!box || box.width < 80 || box.height < 40) {
    throw new Error(`video preview bounding box too small: ${JSON.stringify(box)}`);
  }
  const viewport = page.viewportSize();
  const centerX = box.x + box.width / 2;
  const viewportCenter = viewport.width / 2;
  if (Math.abs(centerX - viewportCenter) > viewport.width * 0.35) {
    throw new Error(`video preview is not reasonably centered (centerX=${Math.round(centerX)}, viewport=${viewport.width})`);
  }
  return box;
}

async function openSampleEditor(page) {
  const sample = page.getByRole('button', { name: /try (the sample video|with a sample video)/i }).first();
  await sample.waitFor({ state: 'visible', timeout: 20_000 });
  const started = Date.now();
  await sample.click();
  await page.locator('.preview-stage video').first().waitFor({ state: 'visible', timeout: 45_000 });
  await page.getByRole('button', { name: 'Export', exact: true }).waitFor({ state: 'visible', timeout: 20_000 });
  return Date.now() - started;
}

async function runJourney(journeys, spec, fn) {
  const started = Date.now();
  try {
    const detail = await fn();
    journeys.push({
      id: spec.id,
      title: spec.title,
      viewport: spec.viewport,
      ok: true,
      detail: detail || `${Date.now() - started}ms`,
    });
    return true;
  } catch (error) {
    journeys.push({
      id: spec.id,
      title: spec.title,
      viewport: spec.viewport,
      ok: false,
      detail: String(error?.message || error),
    });
    return false;
  }
}

async function landingAndAuth(page, origin, viewport) {
  const started = Date.now();
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  await page.getByText('FinalCap').first().waitFor({ state: 'visible', timeout: 20_000 });
  const bodyText = (await page.locator('body').innerText()).trim();
  if (bodyText.length < 20) throw new Error('landing render was empty');
  const landingLoadMs = Date.now() - started;

  await page.evaluate((flag) => {
    localStorage.setItem(flag, '1');
  }, PROJECT_SAVED_FLAG);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await page.getByRole('button', { name: /try (the sample video|with a sample video)/i }).first()
    .waitFor({ state: 'visible', timeout: 20_000 });
  const editorExport = page.getByRole('button', { name: 'Export', exact: true });
  if (await editorExport.count()) {
    const visible = await editorExport.first().isVisible().catch(() => false);
    if (visible) throw new Error('saved-project flag bypassed the subscription/auth gate');
  }
  const landingStill = await page.getByRole('button', { name: /start editing free|get started free/i }).count();
  if (!landingStill) throw new Error('auth gate reload did not keep the landing page');
  return { landingLoadMs, overflow: await measureOverflow(page), viewport: viewport.name };
}

async function editorBootAndLayout(page, origin) {
  await page.goto(`${origin}/`, { waitUntil: 'domcontentloaded', timeout: 30_000 });
  const editorBootMs = await openSampleEditor(page);
  await videoHealth(page);
  const overflow = await measureOverflow(page);
  if (overflow > 1) throw new Error(`horizontal overflow ${overflow}px`);
  const exportBtn = page.getByRole('button', { name: 'Export', exact: true });
  if (!(await isVisibleInViewport(exportBtn))) {
    throw new Error('Export control is not visible in the viewport');
  }
  return { editorBootMs, overflow };
}

async function creativeBranches(page) {
  await page.locator('nav.nav').getByRole('button', { name: 'Editor', exact: true }).click();
  const fork = page.getByRole('button', { name: 'Fork', exact: true });
  await fork.waitFor({ state: 'visible', timeout: 20_000 });
  await fork.click();
  const save = page.getByRole('button', { name: 'Save fork' });
  await save.waitFor({ state: 'visible', timeout: 10_000 });
  await save.click();
  await page.getByTestId('branch-count').filter({ hasText: /2/ }).waitFor({ state: 'visible', timeout: 20_000 });
  const countText = await page.getByTestId('branch-count').innerText();
  if (!/2/.test(countText)) throw new Error(`expected a second branch, got "${countText}"`);

  const chips = page.locator('.branch-chip-switch');
  const chipCount = await chips.count();
  if (chipCount < 2) throw new Error('forked branch chip did not appear');
  await chips.nth(0).click();
  await chips.nth(1).click();
  await chips.nth(0).click();

  const del = page.locator('.branch-chip-delete').first();
  await del.waitFor({ state: 'visible', timeout: 10_000 });
  await del.click();
  await page.waitForTimeout(400);
  const after = await page.getByTestId('branch-count').innerText();
  if (/2/.test(after) && (await page.locator('.branch-chip-delete').count()) > 0) {
    throw new Error(`inactive branch was not deleted (${after})`);
  }
  return 'fork, switch, delete inactive branch';
}

async function skillsAndDirector(page) {
  await page.locator('nav.nav').getByRole('button', { name: 'Skills', exact: true }).click();
  await page.getByRole('heading', { name: /Skills & Director/i }).waitFor({ state: 'visible', timeout: 20_000 });
  await page.locator('.ds-skill').first().waitFor({ state: 'visible', timeout: 20_000 });
  const skills = page.locator('.ds-skill');
  const count = await skills.count();
  if (count < 1) throw new Error('no skills rendered');

  const blocked = [];
  for (let i = 0; i < count; i += 1) {
    const row = skills.nth(i);
    const title = (await row.locator('.ds-skill-title').innerText()).trim();
    const need = row.locator('.ds-skill-need');
    const run = row.getByRole('button', { name: /Run Skill|Running/ });
    if (await need.count()) {
      if (!(await run.isDisabled())) {
        throw new Error(`missing-input skill "${title}" is enabled`);
      }
      blocked.push(title);
    }
  }
  if (!blocked.length) {
    throw new Error('expected at least one missing-input skill to be disabled');
  }
  return `${count} skills rendered; disabled: ${blocked.join(', ')}`;
}

async function captionsTranscriptLibrary(page) {
  for (const tab of ['Captions', 'Transcript', 'Library']) {
    await page.locator('nav.nav').getByRole('button', { name: tab, exact: true }).click();
    await page.getByRole('heading', { name: tab }).waitFor({ state: 'visible', timeout: 15_000 });
  }
  await page.locator('nav.nav').getByRole('button', { name: 'Editor', exact: true }).click();
  const remove = page.getByRole('button', { name: /Remove .+ from edit/i }).first();
  await remove.waitFor({ state: 'visible', timeout: 15_000 });
  await remove.click();
  await page.getByText(/No media yet/i).waitFor({ state: 'visible', timeout: 15_000 });
  return 'tabs navigated and clip removed';
}

async function optionalControls(page) {
  const notes = [];
  await page.locator('nav.nav').getByRole('button', { name: 'Editor', exact: true }).click();
  const reframeTab = page.getByRole('button', { name: /^Reframe$/i });
  const applyReframe = page.getByRole('button', { name: /Apply Reframe/i });
  const reframePanel = page.getByTestId('reframe-controls');
  if (await reframeTab.count()) {
    await reframeTab.first().click();
    notes.push('Reframe tab opened');
  } else if (await applyReframe.count() || await reframePanel.count()) {
    await applyReframe.first().waitFor({ state: 'visible', timeout: 10_000 });
    notes.push('Reframe controls visible');
  } else {
    notes.push('Reframe controls not present');
  }
  const soundtrackTab = page.getByRole('button', { name: /^Soundtrack$/i });
  const soundtrackBtn = page.getByRole('button', { name: /Add soundtrack|Soundtrack/i });
  if (await soundtrackTab.count()) {
    await soundtrackTab.first().click();
    notes.push('Soundtrack tab opened');
  } else if (await soundtrackBtn.count()) {
    await page.locator('nav.nav').getByRole('button', { name: 'Editor', exact: true }).click();
    if (!(await soundtrackBtn.first().isVisible())) {
      throw new Error('Soundtrack control is present but not visible');
    }
    notes.push('Soundtrack control visible');
  } else {
    notes.push('Soundtrack controls not present');
  }
  return notes.join('; ');
}

async function runBrowserJourneys({ origin, screenshotsDir }) {
  mkdirSync(screenshotsDir, { recursive: true });
  const browser = await chromium.launch({
    headless: true,
    args: ['--no-sandbox', '--disable-dev-shm-usage'],
  });
  const journeys = [];
  const totals = {
    consoleErrors: 0,
    pageErrors: 0,
    failedRequests: 0,
    desktopOverflowPx: 0,
    mobileOverflowPx: 0,
    landingLoadMs: 0,
    editorBootMs: 0,
  };

  try {
    for (const viewport of [DESKTOP, MOBILE]) {
      const context = await browser.newContext({
        viewport: { width: viewport.width, height: viewport.height },
        deviceScaleFactor: 1,
      });
      const page = await context.newPage();
      const monitors = attachPageMonitors(page, origin);

      await runJourney(journeys, {
        id: `landing-auth-${viewport.name}`,
        title: 'Landing & Auth Gate Security',
        viewport: viewport.name,
      }, async () => {
        const result = await landingAndAuth(page, origin, viewport);
        if (viewport.name === 'desktop') totals.landingLoadMs = result.landingLoadMs;
        if (viewport.name === 'desktop') totals.desktopOverflowPx = Math.max(totals.desktopOverflowPx, result.overflow);
        else totals.mobileOverflowPx = Math.max(totals.mobileOverflowPx, result.overflow);
        await page.screenshot({
          path: path.join(screenshotsDir, `${viewport.name}-landing.png`),
          fullPage: true,
        });
        return `landing ${result.landingLoadMs}ms, overflow ${result.overflow}px`;
      });

      await runJourney(journeys, {
        id: `editor-boot-${viewport.name}`,
        title: 'Sample Editor Boot & Layout Health',
        viewport: viewport.name,
      }, async () => {
        const result = await editorBootAndLayout(page, origin);
        if (viewport.name === 'desktop') totals.editorBootMs = result.editorBootMs;
        if (viewport.name === 'desktop') totals.desktopOverflowPx = Math.max(totals.desktopOverflowPx, result.overflow);
        else totals.mobileOverflowPx = Math.max(totals.mobileOverflowPx, result.overflow);
        await page.screenshot({
          path: path.join(screenshotsDir, `${viewport.name}-editor.png`),
          fullPage: true,
        });
        return `boot ${result.editorBootMs}ms, overflow ${result.overflow}px`;
      });

      if (viewport.name === 'desktop') {
        // Reload sample editor after layout screenshot path; editor is already open.
        await runJourney(journeys, {
          id: 'branches-desktop',
          title: 'Creative Branches',
          viewport: 'desktop',
        }, () => creativeBranches(page));

        await runJourney(journeys, {
          id: 'skills-desktop',
          title: 'Skills & Director panel',
          viewport: 'desktop',
        }, () => skillsAndDirector(page));

        await runJourney(journeys, {
          id: 'optional-controls-desktop',
          title: 'Optional Reframe / Soundtrack controls',
          viewport: 'desktop',
        }, () => optionalControls(page));

        await runJourney(journeys, {
          id: 'captions-library-desktop',
          title: 'Captions / Transcript / Library',
          viewport: 'desktop',
        }, () => captionsTranscriptLibrary(page));
      } else {
        await runJourney(journeys, {
          id: 'mobile-export-visible',
          title: 'Mobile Export reachability',
          viewport: 'mobile',
        }, async () => {
          const exportBtn = page.getByRole('button', { name: 'Export', exact: true });
          if (!(await isVisibleInViewport(exportBtn))) {
            throw new Error('Export control is not visible on mobile');
          }
          const overflow = await measureOverflow(page);
          totals.mobileOverflowPx = Math.max(totals.mobileOverflowPx, overflow);
          if (overflow > 1) throw new Error(`mobile horizontal overflow ${overflow}px`);
          return `overflow ${overflow}px`;
        });
      }

      totals.consoleErrors += monitors.consoleErrors.length;
      totals.pageErrors += monitors.pageErrors.length;
      totals.failedRequests += monitors.failedRequests.length;
      if (monitors.consoleErrors.length || monitors.pageErrors.length || monitors.failedRequests.length) {
        journeys.push({
          id: `runtime-health-${viewport.name}`,
          title: 'Runtime health (console, page errors, failed requests)',
          viewport: viewport.name,
          ok: false,
          detail: [
            ...monitors.consoleErrors.map((text) => `console.error: ${text}`),
            ...monitors.pageErrors.map((text) => `pageerror: ${text}`),
            ...monitors.failedRequests.map((text) => `request: ${text}`),
          ].slice(0, 12).join(' | '),
        });
      } else {
        journeys.push({
          id: `runtime-health-${viewport.name}`,
          title: 'Runtime health (console, page errors, failed requests)',
          viewport: viewport.name,
          ok: true,
          detail: 'zero console.error, pageerror, and failed asset requests',
        });
      }

      await context.close();
    }
  } finally {
    await browser.close();
  }

  const browserChecksTotal = journeys.length;
  const browserChecksPassed = journeys.filter((journey) => journey.ok).length;
  return { journeys, totals, browserChecksTotal, browserChecksPassed };
}

function readBaseline(baselinePath) {
  if (!baselinePath || !existsSync(baselinePath)) return null;
  return JSON.parse(readFileSync(baselinePath, 'utf8'));
}

function gitCommit() {
  try {
    const head = readFileSync(path.join(ROOT, '.git', 'HEAD'), 'utf8').trim();
    if (head.startsWith('ref:')) {
      const ref = head.slice(4).trim();
      return readFileSync(path.join(ROOT, '.git', ref), 'utf8').trim();
    }
    return head;
  } catch {
    return process.env.GITHUB_SHA || null;
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    process.stdout.write(usage());
    return 0;
  }

  mkdirSync(opts.screenshotsDir, { recursive: true });
  mkdirSync(path.join(ROOT, 'artifacts', 'verify-change'), { recursive: true });

  if (!opts.skipBuild) {
    const build = await runCommand('npm', ['run', 'build'], { timeoutMs: 15 * 60 * 1000 });
    if (build.code !== 0) throw new Error('npm run build failed');
  }
  if (!existsSync(path.join(DIST, 'index.html'))) {
    throw new Error('dist/index.html is missing; run npm run build or omit --skip-build');
  }

  const bundles = measureBundles();
  const smoke = await runNpmScript('test:smoke', 'smoke.json');
  const bench = await runNpmScript('test:bench', 'bench.json');

  const apiServer = createServer();
  const apiPort = await listen(apiServer);
  await closeServer(apiServer);

  const api = startApiServer(apiPort);
  let staticServer;
  try {
    await waitForHttp(`http://127.0.0.1:${apiPort}/api/health`, {
      ok: (res) => res.status === 200,
    }).catch(async (error) => {
      let detail = '';
      try {
        const res = await fetch(`http://127.0.0.1:${apiPort}/api/health`);
        detail = ` status=${res.status} body=${await res.text()}`;
      } catch {
        // Keep the original timeout message.
      }
      throw new Error(`${error.message}${detail}`);
    });

    staticServer = startStaticProxy(apiPort);
    const webPort = await listen(staticServer);
    const origin = `http://127.0.0.1:${webPort}`;
    await waitForHttp(`${origin}/`);

    const browser = await runBrowserJourneys({ origin, screenshotsDir: opts.screenshotsDir });

    const current = normalizeSnapshot({
      version: 1,
      capturedAt: new Date().toISOString(),
      commit: gitCommit(),
      bundleOptInNote: opts.bundleOptInNote,
      metrics: {
        ...emptyMetrics(),
        smokePassed: smoke.passed,
        benchPassed: bench.passed,
        browserChecksPassed: browser.browserChecksPassed,
        browserChecksTotal: browser.browserChecksTotal,
        consoleErrors: browser.totals.consoleErrors,
        pageErrors: browser.totals.pageErrors,
        failedRequests: browser.totals.failedRequests,
        bundleJsGzipBytes: bundles.jsGzip,
        bundleCssGzipBytes: bundles.cssGzip,
        desktopOverflowPx: browser.totals.desktopOverflowPx,
        mobileOverflowPx: browser.totals.mobileOverflowPx,
        landingLoadMs: browser.totals.landingLoadMs,
        editorBootMs: browser.totals.editorBootMs,
      },
      journeys: browser.journeys,
      bundles: {
        jsRawBytes: bundles.jsRaw,
        cssRawBytes: bundles.cssRaw,
        jsGzipBytes: bundles.jsGzip,
        cssGzipBytes: bundles.cssGzip,
      },
      smoke,
      bench,
    });

    if (opts.updateBaseline) {
      const baselineOut = {
        version: 1,
        capturedAt: current.capturedAt,
        commit: current.commit,
        metrics: current.metrics,
        journeys: current.journeys,
        bundles: current.bundles,
      };
      mkdirSync(path.dirname(opts.baseline), { recursive: true });
      writeFileSync(opts.baseline, `${JSON.stringify(baselineOut, null, 2)}\n`);
      process.stdout.write(`Updated baseline at ${opts.baseline}\n`);
    }

    const baseline = opts.updateBaseline ? current : readBaseline(opts.baseline);
    const comparison = compareSnapshots(current, baseline, { bundleOptInNote: opts.bundleOptInNote });
    process.stdout.write(`\n${comparison.markdown}\n`);

    const payload = {
      verdict: comparison.verdict,
      exitCode: comparison.exitCode,
      regressions: comparison.regressions,
      improvements: comparison.improvements,
      current,
      baseline,
      markdown: comparison.markdown,
    };
    if (opts.jsonOut) {
      mkdirSync(path.dirname(opts.jsonOut), { recursive: true });
      writeFileSync(opts.jsonOut, `${JSON.stringify(payload, null, 2)}\n`);
    }
    if (opts.mdOut) {
      mkdirSync(path.dirname(opts.mdOut), { recursive: true });
      writeFileSync(opts.mdOut, comparison.markdown);
    }

    if (smoke.code !== 0 || bench.code !== 0) {
      return 1;
    }
    return comparison.exitCode;
  } finally {
    await closeServer(staticServer);
    if (api && !api.killed) {
      api.kill('SIGTERM');
      await new Promise((resolve) => {
        const timer = setTimeout(() => {
          api.kill('SIGKILL');
          resolve();
        }, 4000);
        api.on('close', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }
}

const isDirect = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirect) {
  main().then((code) => {
    process.exit(code);
  }).catch((error) => {
    console.error(error?.stack || error);
    process.exit(1);
  });
}

export { parseArgs, measureBundles, parseVitestCounts };
