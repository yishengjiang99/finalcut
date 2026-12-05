// Deploy, nginx and e2e scripts hardcode /ffmpeg-core/<mode>/<version>/ paths. A core bump that
// misses one ships a deploy check for files that no longer exist (f515e58 after #106).
import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { CORE_VERSION, LEGACY_CORE_VERSION } from '../wasm/ffmpegHost.js';

const ROOT = path.resolve(__dirname, '..', '..');
const DIRS = ['.github', 'scripts', 'tests'];
const EXT = /\.(ya?ml|sh|mjs|js)$/;

function files(dir) {
  return readdirSync(dir).flatMap((name) => {
    const p = path.join(dir, name);
    return statSync(p).isDirectory() ? files(p) : EXT.test(name) ? [p] : [];
  });
}

function pinnedRefs() {
  const refs = [];
  for (const file of DIRS.flatMap((d) => files(path.join(ROOT, d)))) {
    const text = readFileSync(file, 'utf8');
    const rel = path.relative(ROOT, file);
    for (const m of text.matchAll(/ffmpeg-core\/(mt|st)\/(\d[\w.-]*)\//g)) refs.push({ rel, mode: m[1], version: m[2] });
    for (const m of text.matchAll(/\b(LEGACY_)?CORE_VERSION:-(\d[\w.-]*)/g)) refs.push({ rel, mode: m[1] ? 'legacy' : 'mt', version: m[2] });
    for (const m of text.matchAll(/^const FORK = '([^']+)'/gm)) refs.push({ rel, mode: 'mt', version: m[1] });
  }
  return refs;
}

const allowed = { mt: [CORE_VERSION], st: [CORE_VERSION, LEGACY_CORE_VERSION], legacy: [LEGACY_CORE_VERSION] };

describe('hardcoded ffmpeg core versions', () => {
  it('finds the deploy check paths', () => {
    expect(pinnedRefs().some((r) => r.rel === '.github/workflows/deploy-grepawk.yml')).toBe(true);
  });

  it('match CORE_VERSION / LEGACY_CORE_VERSION in src/wasm/ffmpegHost.js', () => {
    const stale = pinnedRefs()
      .filter((r) => !allowed[r.mode].includes(r.version))
      .map((r) => `${r.rel}: ${r.mode} ${r.version} (use ${allowed[r.mode].join(' or ')} from src/wasm/ffmpegHost.js)`);
    expect(stale).toEqual([]);
  });
});
