import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

// JSON Schema draft-04 style `exclusiveMinimum: true` is rejected by xAI's tool
// schema validation ("Bad Request"), which breaks every chat request that offers
// the tool. exclusiveMinimum/exclusiveMaximum must be numbers.
function walk(node, where, bad) {
  if (Array.isArray(node)) return node.forEach((n, i) => walk(n, `${where}[${i}]`, bad));
  if (!node || typeof node !== 'object') return;
  for (const key of ['exclusiveMinimum', 'exclusiveMaximum']) {
    if (key in node && typeof node[key] !== 'number') bad.push(`${where}.${key}=${JSON.stringify(node[key])}`);
  }
  for (const [k, v] of Object.entries(node)) walk(v, `${where}.${k}`, bad);
}

function sourceFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(e => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return e.name === 'test' || e.name === 'node_modules' ? [] : sourceFiles(p);
    return /\.(js|mjs|json)$/.test(e.name) ? [p] : [];
  });
}

describe('tool schemas', () => {
  it('use numeric exclusiveMinimum/exclusiveMaximum everywhere in src', () => {
    const bad = [];
    for (const file of sourceFiles(path.resolve('src'))) {
      const text = fs.readFileSync(file, 'utf8');
      const re = /exclusive(Minimum|Maximum)\s*:\s*([^,\n}]+)/g;
      let m;
      while ((m = re.exec(text))) {
        const value = m[2].trim();
        if (/^(true|false)$/.test(value)) bad.push(`${file}: exclusive${m[1]}: ${value}`);
      }
      if (file.endsWith('.json')) walk(JSON.parse(text), file, bad);
    }
    expect(bad).toEqual([]);
  });
});
