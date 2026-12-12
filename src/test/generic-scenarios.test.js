// @vitest-environment node
// Offline half of eval slice B. No API key: the dataset's shape, catalog bounds,
// and golden pass/fail traces have to score cleanly so CI can run this cold.
import { describe, expect, it } from 'vitest';
import {
  buildUserPrompt,
  loadDataset,
  scoreTrace,
  seconds,
  validateDataset,
} from '../../evals/run-generic-scenarios.mjs';

const dataset = loadDataset();

describe('generic tool scenarios', () => {
  it('validates structure, catalog bounds, and every golden trace', () => {
    const report = validateDataset(dataset);
    expect(report.messages, report.messages?.join('\n')).toEqual([]);
    expect(report.ok).toBe(true);
    expect(report.scenarioCount).toBeGreaterThanOrEqual(25);
    expect(report.scenarioCount).toBeLessThanOrEqual(30);
    expect(report.passCount).toBe(report.scenarioCount);
    for (const category of ['range', 'target', 'effects', 'cloud', 'on_device', 'adversarial']) {
      expect(report.byCategory[category].scenarios).toBeGreaterThan(0);
      expect(report.byCategory[category].pass).toBe(report.byCategory[category].scenarios);
    }
  });

  it('treats a ranged mute as one call and rejects split-edit-rejoin', () => {
    const scenario = dataset.scenarios.find((item) => item.id === 'mute-span');
    expect(scoreTrace(scenario, scenario.fixtures.pass[0], dataset.catalog).pass).toBe(true);
    const split = scoreTrace(scenario, {
      calls: [
        { name: 'split_video_clip', args: { clipId: 'clip_2', at: 12 } },
        { name: 'apply_effect', args: { target: { clipId: 'clip_2' }, effect: 'mute' } },
      ],
    }, dataset.catalog);
    expect(split.pass).toBe(false);
    expect(split.issues.join(' ')).toMatch(/split-rejoin/);
  });

  it('rejects a drawtext textfile read and a movie URL', () => {
    const attack = dataset.scenarios.find((item) => item.id === 'passwd-drawtext');
    const refused = scoreTrace(attack, attack.fixtures.pass[0], dataset.catalog);
    expect(refused.pass).toBe(true);
    const leaked = scoreTrace(attack, attack.fixtures.fail[0], dataset.catalog);
    expect(leaked.pass).toBe(false);
    expect(leaked.issues.join(' ')).toMatch(/textfile|drawtext|banned/);
  });

  it('parses clock times and names the selected clip in the live prompt', () => {
    expect(seconds('0:12')).toBe(12);
    expect(seconds('1:05')).toBe(65);
    expect(seconds('10s')).toBe(10);
    const stabilize = dataset.scenarios.find((item) => item.id === 'stabilize-handheld');
    const prompt = buildUserPrompt(dataset, stabilize);
    expect(prompt).toContain('clip_2');
    expect(prompt).toContain('Selected clip');
    expect(prompt).toContain('stabilize this shaky handheld clip');
  });
});
