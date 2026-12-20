// Pure unit tests for the Before/After Change Verification comparator.
// This file never shells out to ffmpeg via child_process.
import { describe, it, expect } from 'vitest';
import {
  TRACKED_METRICS,
  compareSnapshots,
  formatDelta,
  renderScorecardMarkdown,
  verdictExitCode,
} from '../../scripts/verify-change-core.mjs';

function passingJourneys() {
  return [
    { id: 'landing-auth-desktop', title: 'Landing & auth gate', ok: true, viewport: 'desktop' },
    { id: 'editor-boot-desktop', title: 'Sample editor boot', ok: true, viewport: 'desktop' },
    { id: 'branches-desktop', title: 'Creative branches', ok: true, viewport: 'desktop' },
  ];
}

function baseMetrics(overrides = {}) {
  return {
    smokePassed: 40,
    benchPassed: 25,
    browserChecksPassed: 3,
    browserChecksTotal: 3,
    consoleErrors: 0,
    pageErrors: 0,
    failedRequests: 0,
    bundleJsGzipBytes: 400_000,
    bundleCssGzipBytes: 20_000,
    desktopOverflowPx: 0,
    mobileOverflowPx: 0,
    landingLoadMs: 800,
    editorBootMs: 1500,
    ...overrides,
  };
}

function snapshot(metrics = {}, journeys = passingJourneys(), extra = {}) {
  return { metrics: baseMetrics(metrics), journeys, ...extra };
}

describe('verify-change-core', () => {
  it('tracks the required metric keys', () => {
    expect(TRACKED_METRICS).toEqual([
      'smokePassed',
      'benchPassed',
      'browserChecksPassed',
      'browserChecksTotal',
      'consoleErrors',
      'pageErrors',
      'failedRequests',
      'bundleJsGzipBytes',
      'bundleCssGzipBytes',
      'desktopOverflowPx',
      'mobileOverflowPx',
      'landingLoadMs',
      'editorBootMs',
    ]);
  });

  it('formats exact signed deltas and percent change', () => {
    expect(formatDelta(10, 12).text).toBe('+2 (+20%)');
    expect(formatDelta(10, 7).text).toBe('-3 (-30%)');
    expect(formatDelta(10, 10).text).toBe('0 (0%)');
    expect(formatDelta(0, 5).text).toBe('+5');
    expect(formatDelta(0, 5).percent).toBe('n/a');
  });

  it('returns PASS when nothing regressed and nothing improved', () => {
    const baseline = snapshot();
    const current = snapshot();
    const result = compareSnapshots(current, baseline);
    expect(result.verdict).toBe('PASS');
    expect(result.exitCode).toBe(0);
    expect(verdictExitCode(result.verdict)).toBe(0);
    expect(result.regressions).toEqual([]);
    expect(result.improvements).toEqual([]);
  });

  it('returns IMPROVED when a measurable metric gets better and nothing regresses', () => {
    const baseline = snapshot();
    const current = snapshot({ smokePassed: 42, bundleJsGzipBytes: 390_000 });
    const result = compareSnapshots(current, baseline);
    expect(result.verdict).toBe('IMPROVED');
    expect(result.exitCode).toBe(0);
    expect(result.improvements).toEqual(expect.arrayContaining(['smokePassed', 'bundleJsGzipBytes']));
  });

  it('returns IMPROVED for fewer console errors, page errors, or failed requests', () => {
    const baseline = snapshot({ consoleErrors: 2, pageErrors: 1, failedRequests: 3 });
    const current = snapshot({ consoleErrors: 0, pageErrors: 0, failedRequests: 0 });
    const result = compareSnapshots(current, baseline);
    expect(result.verdict).toBe('IMPROVED');
    expect(result.improvements).toEqual(expect.arrayContaining([
      'consoleErrors',
      'pageErrors',
      'failedRequests',
    ]));
  });

  it('REGRESSED when any browser journey failed', () => {
    const journeys = passingJourneys();
    journeys[1] = { ...journeys[1], ok: false, detail: 'Export not visible' };
    const result = compareSnapshots(
      snapshot({ browserChecksPassed: 2 }, journeys),
      snapshot(),
    );
    expect(result.verdict).toBe('REGRESSED');
    expect(result.exitCode).toBe(1);
    expect(result.regressions.join(' ')).toMatch(/browser journey failed/);
  });

  it('REGRESSED on any console.error', () => {
    const result = compareSnapshots(snapshot({ consoleErrors: 1 }), snapshot());
    expect(result.verdict).toBe('REGRESSED');
    expect(result.regressions.join(' ')).toMatch(/console\.error/);
  });

  it('REGRESSED on any pageerror', () => {
    const result = compareSnapshots(snapshot({ pageErrors: 2 }), snapshot());
    expect(result.verdict).toBe('REGRESSED');
    expect(result.regressions.join(' ')).toMatch(/pageerror/);
  });

  it('REGRESSED on any failed asset request', () => {
    const result = compareSnapshots(snapshot({ failedRequests: 1 }), snapshot());
    expect(result.verdict).toBe('REGRESSED');
    expect(result.regressions.join(' ')).toMatch(/failed asset requests/);
  });

  it('REGRESSED on mobile horizontal overflow above 1px', () => {
    const result = compareSnapshots(snapshot({ mobileOverflowPx: 2 }), snapshot());
    expect(result.verdict).toBe('REGRESSED');
    expect(result.regressions.join(' ')).toMatch(/mobile horizontal overflow/);
  });

  it('allows 1px overflow as subpixel tolerance', () => {
    const result = compareSnapshots(
      snapshot({ desktopOverflowPx: 1, mobileOverflowPx: 1 }),
      snapshot({ desktopOverflowPx: 1, mobileOverflowPx: 1 }),
    );
    expect(result.verdict).toBe('PASS');
  });

  it('REGRESSED on desktop horizontal overflow above 1px', () => {
    const result = compareSnapshots(snapshot({ desktopOverflowPx: 8 }), snapshot());
    expect(result.verdict).toBe('REGRESSED');
    expect(result.regressions.join(' ')).toMatch(/desktop horizontal overflow/);
  });

  it('REGRESSED when smokePassed drops below baseline', () => {
    const result = compareSnapshots(snapshot({ smokePassed: 39 }), snapshot({ smokePassed: 40 }));
    expect(result.verdict).toBe('REGRESSED');
    expect(result.regressions.join(' ')).toMatch(/smokePassed dropped/);
  });

  it('REGRESSED when benchPassed drops below baseline', () => {
    const result = compareSnapshots(snapshot({ benchPassed: 20 }), snapshot({ benchPassed: 25 }));
    expect(result.verdict).toBe('REGRESSED');
    expect(result.regressions.join(' ')).toMatch(/benchPassed dropped/);
  });

  it('REGRESSED when JS gzip bundle grows by more than 15% and more than 50 KB', () => {
    const result = compareSnapshots(
      snapshot({ bundleJsGzipBytes: 400_000 + 70_000 }),
      snapshot({ bundleJsGzipBytes: 400_000 }),
    );
    expect(result.verdict).toBe('REGRESSED');
    expect(result.regressions.join(' ')).toMatch(/JS gzipped bundle/);
  });

  it('REGRESSED when CSS gzip bundle grows by more than 15% and more than 50 KB', () => {
    const result = compareSnapshots(
      snapshot({ bundleCssGzipBytes: 80_000 + 60_000 }),
      snapshot({ bundleCssGzipBytes: 80_000 }),
    );
    expect(result.verdict).toBe('REGRESSED');
    expect(result.regressions.join(' ')).toMatch(/CSS gzipped bundle/);
  });

  it('does not treat bundle growth as a regression unless both 15% and 50 KB are exceeded', () => {
    const underPercent = compareSnapshots(
      snapshot({ bundleJsGzipBytes: 400_000 + 40_000 }),
      snapshot({ bundleJsGzipBytes: 400_000 }),
    );
    expect(underPercent.verdict).toBe('PASS');

    const underBytes = compareSnapshots(
      snapshot({ bundleCssGzipBytes: 20_000 + 10_000 }),
      snapshot({ bundleCssGzipBytes: 20_000 }),
    );
    expect(underBytes.verdict).toBe('PASS');
  });

  it('allows large bundle growth when an explicit opt-in note is present', () => {
    const result = compareSnapshots(
      snapshot({ bundleJsGzipBytes: 400_000 + 80_000 }, passingJourneys(), {
        bundleOptInNote: 'Ships the offline caption model',
      }),
      snapshot({ bundleJsGzipBytes: 400_000 }),
    );
    expect(result.verdict).not.toBe('REGRESSED');
  });

  it('renders a Markdown scorecard with metrics, deltas, journeys, and verdict', () => {
    const result = compareSnapshots(
      snapshot({ smokePassed: 41, landingLoadMs: 700 }),
      snapshot(),
    );
    const md = result.markdown;
    expect(md).toContain('## Change Verification Scorecard');
    expect(md).toContain('| Metric | Before | After | Delta |');
    expect(md).toContain('Smoke tests passed');
    expect(md).toContain('+1 (+2.5%)');
    expect(md).toContain('### Journeys');
    expect(md).toContain('**PASS** Landing & auth gate (desktop)');
    expect(md).toContain('**Verdict: IMPROVED**');
    expect(renderScorecardMarkdown(result)).toBe(md);
  });

  it('includes FAIL journeys in the Markdown scorecard', () => {
    const journeys = passingJourneys();
    journeys[0] = { ...journeys[0], ok: false, detail: 'auth gate bypassed' };
    const result = compareSnapshots(snapshot({ browserChecksPassed: 2 }, journeys), snapshot());
    expect(result.markdown).toContain('**FAIL** Landing & auth gate (desktop) — auth gate bypassed');
    expect(result.markdown).toContain('**Verdict: REGRESSED**');
  });
});
