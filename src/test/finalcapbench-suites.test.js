// Unit checks for the FinalCapBench Phase D/E/G/H suite registration.
// Pure: no ffmpeg, no child_process.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  FINALCAPBENCH_NEW_SUITES,
  FINALCAPBENCH_PHASES,
} from '../../evals/finalcapbench/meta.js';
import { keepDuration, remainingKeepIntervals } from '../../evals/finalcapbench/helpers.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '../..');

describe('FinalCapBench suite registration', () => {
  it('covers all 9 phases and the four post-#209 suites', () => {
    expect(FINALCAPBENCH_PHASES).toEqual(['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I']);
    expect(FINALCAPBENCH_NEW_SUITES).toEqual(['phase-d', 'phase-e', 'phase-g', 'phase-h']);
  });

  it('computes remaining keep intervals as the complement of deletions', () => {
    const keep = remainingKeepIntervals(
      [{ start: 9, end: 11 }, { start: 1, end: 3 }],
      12,
    );
    expect(keep).toEqual([
      { start: 0, end: 1 },
      { start: 3, end: 9 },
      { start: 11, end: 12 },
    ]);
    expect(keepDuration(keep)).toBe(8);
  });

  it('keeps bench suite sources free of child_process ffmpeg spawning', () => {
    const files = [
      'evals/finalcapbench/helpers.js',
      'evals/finalcapbench/phase-d.js',
      'evals/finalcapbench/phase-e.js',
      'evals/finalcapbench/phase-g.js',
      'evals/finalcapbench/phase-h.js',
      'evals/finalcapbench/register.js',
      'src/test/finalcap-bench.test.js',
    ];
    for (const file of files) {
      const source = readFileSync(path.join(repoRoot, file), 'utf8');
      expect(source, file).not.toMatch(/from ['"]node:child_process['"]|from ['"]child_process['"]|require\(['"]child_process['"]\)/);
      expect(source, file).not.toMatch(/\b(execSync|spawnSync|execFileSync)\s*\(/);
    }
  });
});
