// @vitest-environment node
// Agent-facing text is checked like code (evals/agent-text/SCORECARD.md): one short root instruction
// file, and every file path it, blog/AGENTS.md, the docs or the code names must exist, so stale prose
// fails CI instead of misleading the next agent.
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';

const ROOT = new URL('../../', import.meta.url).pathname;
const read = (p) => readFileSync(path.join(ROOT, p), 'utf8');
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'vendor', 'ios/build', '.claude', 'tmp']);

function walk(dir, keep, out = []) {
  for (const name of readdirSync(path.join(ROOT, dir))) {
    const rel = dir ? `${dir}/${name}` : name;
    if (SKIP_DIRS.has(name) || SKIP_DIRS.has(rel)) continue;
    const st = statSync(path.join(ROOT, rel));
    if (st.isDirectory()) walk(rel, keep, out);
    else if (keep(rel)) out.push(rel);
  }
  return out;
}

describe('agent text', () => {
  it('has exactly one root instruction file, AGENTS.md, under 1 KB', () => {
    const extra = ['agents.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules', '.github/copilot-instructions.md']
      .filter((f) => readdirSync(path.join(ROOT, path.dirname(f))).includes(path.basename(f)));
    expect(extra).toEqual([]);
    expect(existsSync(path.join(ROOT, '.cursor/rules'))).toBe(false);
    expect(Buffer.byteLength(read('AGENTS.md'))).toBeLessThanOrEqual(1024);
  });

  it('every repo path in backticks in AGENTS.md files exists', () => {
    const missing = [];
    for (const file of ['AGENTS.md', 'blog/AGENTS.md'].filter((f) => existsSync(path.join(ROOT, f)))) {
      for (const [, ref] of read(file).matchAll(/`([^`\s]+)`/g)) {
        const p = ref.replace(/^\.\//, '').replace(/[),.:]+$/, '');
        if (/[<>*$={}]|^\/|^https?:|^-/.test(p) || !/\//.test(p) || !/^(src|scripts|server|blog|docs|tests|ios|public|\.github)\//.test(p)) continue;
        if (!existsSync(path.join(ROOT, p))) missing.push(`${file}: ${p}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('every docs/*.md path named in code exists', () => {
    // Paths that live in another repo, said so on the same line.
    const OTHER_REPO = /filmcraft/;
    const code = walk('', (f) => /\.(js|mjs|cjs|jsx|ts|swift|py|sh|ya?ml|conf)$/.test(f) || f === '.env.example' || f === 'server.js');
    const missing = [];
    for (const file of code) {
      read(file).split('\n').forEach((line, i) => {
        for (const [ref] of line.matchAll(/docs\/[A-Za-z0-9_./-]+\.md/g)) {
          if (!existsSync(path.join(ROOT, ref)) && !OTHER_REPO.test(line)) missing.push(`${file}:${i + 1} ${ref}`);
        }
      });
    }
    expect(missing).toEqual([]);
  });

  it('every relative Markdown link in docs/, READMEs and AGENTS.md files resolves', () => {
    const md = walk('', (f) => f.endsWith('.md') && (f.startsWith('docs/') || /(^|\/)(README|AGENTS)\.md$/.test(f)));
    const broken = [];
    for (const file of md) {
      const prose = read(file).replace(/```[\s\S]*?```/g, '').replace(/`[^`\n]*`/g, '');
      for (const [, target] of prose.matchAll(/\]\(([^)\s]+)\)/g)) {
        if (/^(https?:|mailto:|#|\/)/.test(target) || /[<{]/.test(target)) continue;
        const p = path.normalize(path.join(path.dirname(file), decodeURI(target.split('#')[0])));
        if (!existsSync(path.join(ROOT, p))) broken.push(`${file} -> ${target}`);
      }
    }
    expect(broken).toEqual([]);
  });
});
