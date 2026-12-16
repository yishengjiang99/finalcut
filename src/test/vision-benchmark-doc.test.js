// @vitest-environment node
// Phase 0 records no timings until a device run. This locks the skeleton so a
// later edit cannot fill §5.0 with estimated milliseconds.
// When a device table is pasted over those cells, update this assertion in the
// same commit. Leaving it as-is will fail once the cells are no longer pending.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const doc = readFileSync(new URL('../../docs/ios/ON_DEVICE_TOOLS.md', import.meta.url), 'utf8');
const readme = readFileSync(new URL('../../ios/README.md', import.meta.url), 'utf8');
const swift = readFileSync(new URL('../../ios/FinalCut/NativeEditing/VisionBenchmark.swift', import.meta.url), 'utf8');

const ENTRY = 'Open Settings (tap the FinalCap title), then long-press the Privacy paragraph for one second.';

const REQUESTS = [
  'VNGeneratePersonSegmentationRequest',
  'VNGenerateForegroundInstanceMaskRequest',
  'VNDetectFaceRectanglesRequest',
  'VNTrackObjectRequest',
  'VNClassifyImageRequest',
  'VNGenerateImageFeaturePrintRequest',
  'VNDetectHorizonRequest',
  'VNRecognizeAnimalsRequest',
  'VNCalculateImageAestheticsScoresRequest',
];

function section50(text) {
  const start = text.indexOf('### 5.0 ');
  const end = text.indexOf('\n### 5.1 ');
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  return text.slice(start, end);
}

describe('Phase 0 vision benchmark doc', () => {
  it('keeps measured cells pending and does not invent timings', () => {
    const section = section50(doc);
    for (const name of REQUESTS) expect(section).toContain(name);
    expect(section).toContain('2–5 fps');
    expect(section).toContain('not chosen');
    expect(section).toContain('pending device run');
    expect(section).toMatch(/simulator/i);
    expect(section).toContain(ENTRY);
    expect(section).toContain('nearest-rank');

    const rows = section.split('\n').filter((line) => line.startsWith('| `VN'));
    expect(rows).toHaveLength(REQUESTS.length);
    for (const row of rows) {
      const cells = row.split('|').map((cell) => cell.trim()).filter(Boolean);
      expect(cells).toHaveLength(6);
      expect(cells[2]).toBe('pending device run');
      expect(cells[3]).toBe('pending device run');
      expect(cells[4]).toBe('pending device run');
      expect(cells[5]).toBe('pending device run');
    }

    const meta = ['Device model', 'iOS version', 'Frames', 'Peak thermal state'];
    for (const label of meta) {
      const line = section.split('\n').find((item) => item.startsWith(`| ${label} |`));
      expect(line, label).toBeTruthy();
      const cells = line.split('|').map((cell) => cell.trim()).filter(Boolean);
      expect(cells[1]).toBe('pending device run');
    }
    const rate = section.split('\n').find((item) => item.startsWith('| Analysis sample rate |'));
    expect(rate).toContain('not chosen');
  });

  it('documents the same hidden gesture in the app, the README, and §5.0', () => {
    expect(swift).toContain(ENTRY);
    expect(readme).toContain(ENTRY);
    expect(section50(doc)).toContain(ENTRY);
    expect(swift).toContain('sampleRate: not chosen (target 2–5 fps; docs/ios/ON_DEVICE_TOOLS.md §5.0)');
    expect(readme).toContain('sandboxReceipt');
  });
});
