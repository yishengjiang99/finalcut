// Pure Before/After Change Verification comparator.
// No I/O, no child_process, no ffmpeg — unit tests import this module directly.

export const TRACKED_METRICS = Object.freeze([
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

export const BUNDLE_GROWTH_RATIO = 0.15;
export const BUNDLE_GROWTH_BYTES = 50 * 1024;
export const OVERFLOW_TOLERANCE_PX = 1;

const HIGHER_IS_BETTER = new Set([
  'smokePassed',
  'benchPassed',
  'browserChecksPassed',
  'browserChecksTotal',
]);

const LOWER_IS_BETTER = new Set([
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

const IMPROVEMENT_METRICS = new Set([
  'smokePassed',
  'benchPassed',
  'browserChecksPassed',
  'consoleErrors',
  'pageErrors',
  'failedRequests',
  'bundleJsGzipBytes',
  'bundleCssGzipBytes',
]);

const METRIC_LABELS = Object.freeze({
  smokePassed: 'Smoke tests passed',
  benchPassed: 'Bench gates passed',
  browserChecksPassed: 'Browser checks passed',
  browserChecksTotal: 'Browser checks total',
  consoleErrors: 'console.error count',
  pageErrors: 'pageerror count',
  failedRequests: 'Failed asset requests (≥400)',
  bundleJsGzipBytes: 'JS bundle gzip bytes',
  bundleCssGzipBytes: 'CSS bundle gzip bytes',
  desktopOverflowPx: 'Desktop horizontal overflow (px)',
  mobileOverflowPx: 'Mobile horizontal overflow (px)',
  landingLoadMs: 'Landing load (ms)',
  editorBootMs: 'Editor boot (ms)',
});

export function emptyMetrics() {
  return Object.fromEntries(TRACKED_METRICS.map((key) => [key, 0]));
}

export function normalizeSnapshot(snapshot = {}) {
  const metrics = { ...emptyMetrics(), ...(snapshot.metrics || snapshot) };
  for (const key of TRACKED_METRICS) {
    const value = Number(metrics[key]);
    metrics[key] = Number.isFinite(value) ? value : 0;
  }
  const journeys = Array.isArray(snapshot.journeys) ? snapshot.journeys.map(normalizeJourney) : [];
  return {
    version: snapshot.version || 1,
    capturedAt: snapshot.capturedAt || null,
    commit: snapshot.commit || null,
    metrics,
    journeys,
    bundleOptInNote: typeof snapshot.bundleOptInNote === 'string' ? snapshot.bundleOptInNote.trim() : '',
  };
}

function normalizeJourney(journey) {
  if (!journey || typeof journey !== 'object') {
    return { id: 'unknown', title: 'unknown', ok: false, detail: 'invalid journey' };
  }
  return {
    id: String(journey.id || journey.title || 'unknown'),
    title: String(journey.title || journey.id || 'unknown'),
    ok: Boolean(journey.ok),
    detail: journey.detail ? String(journey.detail) : '',
    viewport: journey.viewport ? String(journey.viewport) : '',
  };
}

export function formatDelta(before, after) {
  const prev = Number(before) || 0;
  const next = Number(after) || 0;
  const diff = next - prev;
  const signed = diff > 0 ? `+${trimNumber(diff)}` : trimNumber(diff);
  if (prev === 0) {
    return { absolute: diff, text: signed, percent: next === 0 ? '0%' : 'n/a', percentValue: null };
  }
  const pct = (diff / Math.abs(prev)) * 100;
  const pctText = `${pct > 0 ? '+' : ''}${trimNumber(pct)}%`;
  return { absolute: diff, text: `${signed} (${pctText})`, percent: pctText, percentValue: pct };
}

function trimNumber(value) {
  if (!Number.isFinite(value)) return '0';
  if (Number.isInteger(value)) return String(value);
  return String(Math.round(value * 100) / 100);
}

function bundleGrewTooMuch(before, after) {
  const prev = Number(before) || 0;
  const next = Number(after) || 0;
  const growth = next - prev;
  if (growth <= BUNDLE_GROWTH_BYTES) return false;
  if (prev <= 0) return growth > BUNDLE_GROWTH_BYTES;
  return growth / prev > BUNDLE_GROWTH_RATIO && growth > BUNDLE_GROWTH_BYTES;
}

function metricImproved(key, before, after) {
  if (!IMPROVEMENT_METRICS.has(key)) return false;
  if (HIGHER_IS_BETTER.has(key)) return after > before;
  if (LOWER_IS_BETTER.has(key)) return after < before;
  return false;
}

export function collectRegressions(currentSnap, baselineSnap, options = {}) {
  const current = normalizeSnapshot(currentSnap);
  const baseline = baselineSnap ? normalizeSnapshot(baselineSnap) : null;
  const reasons = [];
  const optIn = Boolean(
    (options.bundleOptInNote && String(options.bundleOptInNote).trim())
    || current.bundleOptInNote,
  );

  const failedJourneys = current.journeys.filter((journey) => !journey.ok);
  if (failedJourneys.length) {
    reasons.push(`browser journey failed: ${failedJourneys.map((j) => j.id).join(', ')}`);
  }
  if (current.metrics.browserChecksTotal > 0
    && current.metrics.browserChecksPassed < current.metrics.browserChecksTotal) {
    reasons.push(
      `browser checks ${current.metrics.browserChecksPassed}/${current.metrics.browserChecksTotal} passed`,
    );
  }
  if (current.metrics.consoleErrors > 0) {
    reasons.push(`console.error count is ${current.metrics.consoleErrors}`);
  }
  if (current.metrics.pageErrors > 0) {
    reasons.push(`pageerror count is ${current.metrics.pageErrors}`);
  }
  if (current.metrics.failedRequests > 0) {
    reasons.push(`failed asset requests (≥400): ${current.metrics.failedRequests}`);
  }
  if (current.metrics.desktopOverflowPx > OVERFLOW_TOLERANCE_PX) {
    reasons.push(`desktop horizontal overflow ${current.metrics.desktopOverflowPx}px`);
  }
  if (current.metrics.mobileOverflowPx > OVERFLOW_TOLERANCE_PX) {
    reasons.push(`mobile horizontal overflow ${current.metrics.mobileOverflowPx}px`);
  }

  if (baseline) {
    if (current.metrics.smokePassed < baseline.metrics.smokePassed) {
      reasons.push(
        `smokePassed dropped from ${baseline.metrics.smokePassed} to ${current.metrics.smokePassed}`,
      );
    }
    if (current.metrics.benchPassed < baseline.metrics.benchPassed) {
      reasons.push(
        `benchPassed dropped from ${baseline.metrics.benchPassed} to ${current.metrics.benchPassed}`,
      );
    }
    if (!optIn && bundleGrewTooMuch(baseline.metrics.bundleJsGzipBytes, current.metrics.bundleJsGzipBytes)) {
      reasons.push('JS gzipped bundle grew by >15% and >50 KB without an opt-in note');
    }
    if (!optIn && bundleGrewTooMuch(baseline.metrics.bundleCssGzipBytes, current.metrics.bundleCssGzipBytes)) {
      reasons.push('CSS gzipped bundle grew by >15% and >50 KB without an opt-in note');
    }
  }

  return reasons;
}

export function collectImprovements(currentSnap, baselineSnap) {
  if (!baselineSnap) return [];
  const current = normalizeSnapshot(currentSnap);
  const baseline = normalizeSnapshot(baselineSnap);
  const improvements = [];
  for (const key of TRACKED_METRICS) {
    if (metricImproved(key, baseline.metrics[key], current.metrics[key])) {
      improvements.push(key);
    }
  }
  return improvements;
}

export function compareSnapshots(currentSnap, baselineSnap, options = {}) {
  const current = normalizeSnapshot(currentSnap);
  const baseline = baselineSnap ? normalizeSnapshot(baselineSnap) : normalizeSnapshot({ metrics: emptyMetrics(), journeys: [] });
  const hasBaseline = Boolean(baselineSnap);
  const regressions = collectRegressions(current, hasBaseline ? baseline : null, options);
  const improvements = collectImprovements(current, hasBaseline ? baseline : null);

  const rows = TRACKED_METRICS.map((key) => {
    const before = hasBaseline ? baseline.metrics[key] : null;
    const after = current.metrics[key];
    const delta = hasBaseline ? formatDelta(before, after) : { absolute: 0, text: '—', percent: '—', percentValue: null };
    return {
      key,
      label: METRIC_LABELS[key] || key,
      before,
      after,
      delta,
    };
  });

  let verdict = 'PASS';
  if (regressions.length) verdict = 'REGRESSED';
  else if (improvements.length) verdict = 'IMPROVED';

  const result = {
    verdict,
    exitCode: verdict === 'REGRESSED' ? 1 : 0,
    regressions,
    improvements,
    rows,
    current,
    baseline: hasBaseline ? baseline : null,
    journeys: current.journeys,
  };
  result.markdown = renderScorecardMarkdown(result);
  return result;
}

export function renderScorecardMarkdown(result) {
  const verdict = result.verdict || 'PASS';
  const lines = [
    '## Change Verification Scorecard',
    '',
    `**Verdict: ${verdict}**`,
    '',
    '| Metric | Before | After | Delta |',
    '| --- | ---: | ---: | --- |',
  ];

  for (const row of result.rows || []) {
    const before = row.before == null ? '—' : formatMetricValue(row.key, row.before);
    const after = formatMetricValue(row.key, row.after);
    lines.push(`| ${row.label} | ${before} | ${after} | ${row.delta?.text ?? '—'} |`);
  }

  lines.push('', '### Journeys', '');
  const journeys = result.journeys || result.current?.journeys || [];
  if (!journeys.length) {
    lines.push('_No browser journeys recorded._');
  } else {
    for (const journey of journeys) {
      const mark = journey.ok ? 'PASS' : 'FAIL';
      const viewport = journey.viewport ? ` (${journey.viewport})` : '';
      const detail = journey.detail ? ` — ${journey.detail}` : '';
      lines.push(`- **${mark}** ${journey.title || journey.id}${viewport}${detail}`);
    }
  }

  if (result.regressions?.length) {
    lines.push('', '### Regressions', '');
    for (const reason of result.regressions) lines.push(`- ${reason}`);
  }
  if (result.improvements?.length) {
    lines.push('', '### Improvements', '');
    for (const key of result.improvements) {
      lines.push(`- ${METRIC_LABELS[key] || key}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

function formatMetricValue(key, value) {
  const n = Number(value) || 0;
  if (key === 'bundleJsGzipBytes' || key === 'bundleCssGzipBytes') {
    return `${n} (${formatKb(n)})`;
  }
  return String(n);
}

function formatKb(bytes) {
  return `${(Number(bytes) / 1024).toFixed(1)} KB`;
}

export function verdictExitCode(verdict) {
  return verdict === 'REGRESSED' ? 1 : 0;
}
