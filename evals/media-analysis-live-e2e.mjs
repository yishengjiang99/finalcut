// Live E2E for the Phase A media-analysis web flow against production.
//
// NOT a CI test — run it by hand after a deploy:
//
//   SANDBOX_TOKEN_FILE=~/workspace/e2e-finalcap/sandbox-token.txt \
//     node evals/media-analysis-live-e2e.mjs
//
// It signs in through the token-gated sandbox login (the token is read from
// the file named by SANDBOX_TOKEN_FILE and never printed), generates a small
// fixture clip with ffmpeg, then drives the REAL client executor
// (src/mediaAnalysisClient.js) against https://grepawk.com: analyze → poll →
// search, cache reuse, kind filters, a miss query, and a corrupt-file failure.
// Prints a pass/fail scorecard and exits non-zero on any failure.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createMediaAnalysisExecutor, formatAnalyzeSummary } from '../src/mediaAnalysisClient.js';

const BASE = process.env.FINALCAP_BASE_URL || 'https://grepawk.com';
const tokenFile = process.env.SANDBOX_TOKEN_FILE;
if (!tokenFile) {
  console.error('SANDBOX_TOKEN_FILE is not set — point it at the sandbox token file.');
  process.exit(2);
}
const token = fs.readFileSync(tokenFile, 'utf8').trim();
if (!token) {
  console.error('Sandbox token file is empty.');
  process.exit(2);
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}

const CAPTIONS = [
  { start: 0.5, end: 1.8, text: 'the megacook pipeline works' },
  { start: 3.0, end: 4.2, text: 'megacook again at the summit' },
  { start: 5.0, end: 5.8, text: 'nothing else matters' },
];

async function main() {
  // 1. Sandbox login → session cookie.
  const login = await fetch(`${BASE}/auth/sandbox-login?token=${encodeURIComponent(token)}`, {
    redirect: 'manual',
  });
  const cookie = (login.headers.getSetCookie?.() || []).map((c) => c.split(';')[0]).join('; ');
  check('sandbox login redirects with a session cookie', login.status === 302 && cookie.length > 0, `status ${login.status}`);
  if (!cookie) return finish();

  const executor = createMediaAnalysisExecutor({
    baseUrl: BASE,
    headers: () => ({ Cookie: cookie }),
    requestConsent: async () => true,
  });

  // 2. Fixture: 3 hard-cut scenes, a ≥2s silent gap, supplied caption segments.
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ma-live-e2e-'));
  const fixturePath = path.join(dir, 'fixture.mp4');
  const gen = spawnSync('ffmpeg', [
    '-y',
    '-f', 'lavfi', '-i', 'testsrc=duration=2:size=320x240:rate=10',
    '-f', 'lavfi', '-i', 'color=c=red:duration=2:size=320x240:rate=10',
    '-f', 'lavfi', '-i', 'color=c=blue:duration=2:size=320x240:rate=10',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
    '-filter_complex', "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v];[3:a]volume=0:enable='between(t,2.5,4.8)'[a]",
    '-map', '[v]', '-map', '[a]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', fixturePath,
  ], { encoding: 'utf8' });
  check('fixture generated with ffmpeg', gen.status === 0);
  if (gen.status !== 0) return finish();
  const bytes = new Uint8Array(fs.readFileSync(fixturePath));

  // 3. Analyze end to end.
  const { jobId, summary, cached } = await executor.analyzeClip({
    bytes, mimeType: 'video/mp4', transcriptSegments: CAPTIONS,
  });
  console.log(`     ${formatAnalyzeSummary(summary)}`);
  check('analyze completes', summary.status === 'complete' && !cached, `job ${jobId}, status ${summary.status}`);
  check('scene/silence/transcript counts sane',
    (summary.counts?.shots ?? 0) >= 3 && (summary.counts?.silences ?? 0) >= 1
      && summary.counts?.transcriptSegments === CAPTIONS.length,
    JSON.stringify(summary.counts));
  check('loudness measured', typeof summary.loudness?.integratedLufs === 'number',
    summary.loudness ? `${summary.loudness.integratedLufs} LUFS` : 'missing');
  check('summary carries no transcript text', !JSON.stringify(summary).includes('megacook'));

  // 4. Search: transcript hit whose evidence ID exists in the stored index.
  const hits = await executor.searchClip({ jobId, query: 'megacook' });
  check('transcript search finds both segments', hits.results?.length === 2, `${hits.results?.length} hits`);
  const indexRes = await fetch(`${BASE}/api/jobs/${jobId}/result`, { headers: { Cookie: cookie } });
  const index = await indexRes.json();
  const indexIds = new Set([...(index.shots || []), ...(index.silences || []), ...(index.transcript || [])]
    .map((item) => item.evidenceId || item.id));
  check('hit evidence IDs exist in the server index',
    (hits.results || []).every((h) => indexIds.has(h.evidenceId)));

  // 5. Kind filter + miss query.
  const silences = await executor.searchClip({ jobId, kinds: ['silence'] });
  check('silence filter returns the ≥2s gap',
    (silences.results || []).some((h) => h.kind === 'silence' && h.end - h.start >= 2));
  const miss = await executor.searchClip({ jobId, query: 'zanzibar quixotic' });
  check('miss query returns 0 results', (miss.results || []).length === 0);

  // 6. Cache: a second analyze of the same bytes reuses the job.
  const again = await executor.analyzeClip({ bytes, mimeType: 'video/mp4', transcriptSegments: CAPTIONS });
  check('repeat analyze reuses the cached job', again.cached === true && again.jobId === jobId);

  // 7. Corrupt bytes → failed index, honestly reported.
  const garbage = new Uint8Array(4096);
  for (let i = 0; i < garbage.length; i += 1) garbage[i] = (i * 31) % 251;
  const bad = await executor.analyzeClip({ bytes: garbage, mimeType: 'video/mp4' });
  check('corrupt file yields a failed analysis', bad.summary.status === 'failed', `status ${bad.summary.status}`);

  finish();
}

function finish() {
  const failed = results.filter((r) => !r.ok).length;
  console.log(`\n${results.length - failed}/${results.length} checks passed`);
  process.exit(failed ? 1 : 0);
}

main().catch((error) => {
  console.error(`FAIL  live E2E crashed: ${error.message}`);
  process.exit(1);
});
