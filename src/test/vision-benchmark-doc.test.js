// @vitest-environment node
// §5.0 holds one device run (VisionBenchmarkTests on an iPhone 16e). This locks
// it: every row is measured with numeric cells, no cell is left pending, and the
// chosen sample rate matches MediaAnalyzer.sampleRate. A later device run may
// replace the numbers, but not with estimates or blanks.
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const doc = readFileSync(new URL('../../docs/ios/ON_DEVICE_TOOLS.md', import.meta.url), 'utf8');
const readme = readFileSync(new URL('../../ios/README.md', import.meta.url), 'utf8');
const swift = readFileSync(new URL('../../ios/FinalCut/NativeEditing/VisionBenchmark.swift', import.meta.url), 'utf8');
const analyzer = readFileSync(new URL('../../ios/FinalCut/NativeEditing/MediaAnalyzer.swift', import.meta.url), 'utf8');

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
  it('records a measured device run and the chosen sample rate', () => {
    const section = section50(doc);
    for (const name of REQUESTS) expect(section).toContain(name);
    expect(section).toContain('2–5 fps');
    expect(section).not.toContain('pending device run');
    expect(section).toMatch(/simulator/i);
    expect(section).toContain(ENTRY);
    expect(section).toContain('nearest-rank');

    const rows = section.split('\n').filter((line) => line.startsWith('| `VN'));
    expect(rows).toHaveLength(REQUESTS.length);
    for (const row of rows) {
      const cells = row.split('|').map((cell) => cell.trim()).filter(Boolean);
      expect(cells).toHaveLength(6);
      expect(cells[2]).toMatch(/^\d+$/);
      expect(cells[3]).toMatch(/^\d+(\.\d+)?$/);
      expect(cells[4]).toMatch(/^\d+(\.\d+)?$/);
      expect(Number(cells[4])).toBeGreaterThanOrEqual(Number(cells[3]));
      expect(cells[5]).toBe('measured');
    }

    const meta = ['Device model', 'iOS version', 'Frames', 'Peak thermal state'];
    for (const label of meta) {
      const line = section.split('\n').find((item) => item.startsWith(`| ${label} |`));
      expect(line, label).toBeTruthy();
      const cells = line.split('|').map((cell) => cell.trim()).filter(Boolean);
      expect(cells[1]).toBeTruthy();
    }
    const fps = Number(analyzer.match(/static let sampleRate = ([\d.]+)/)[1]);
    const rate = section.split('\n').find((item) => item.startsWith('| Analysis sample rate |'));
    expect(rate).toContain(`${fps} fps`);
    expect(section).toContain(`**Sample rate: ${fps} fps.**`);
  });

  it('documents the same hidden gesture in the app, the README, and §5.0', () => {
    expect(swift).toContain(ENTRY);
    expect(readme).toContain(ENTRY);
    expect(section50(doc)).toContain(ENTRY);
    expect(swift).toContain('sampleRate: 2 fps in analyze_media (MediaAnalyzer.sampleRate; docs/ios/ON_DEVICE_TOOLS.md §5.0)');
    expect(readme).toContain('sandboxReceipt');
  });
});
