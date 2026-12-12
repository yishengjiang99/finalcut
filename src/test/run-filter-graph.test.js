import { describe, it, expect, beforeEach } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { validateFilterChain, buildCommand } from '../../server/ffmpeg/ffmpeg-commander.js';
import { offeredToolsFor } from '../server/toolsSchema.js';
import { CLOUD_MEDIA_EDITS_MIN_BUILD, RUN_FILTER_GRAPH_MIN_BUILD } from '../server/iosHeavyEdits.js';
import { runFilterGraphToolDefinition, RUN_FILTER_GRAPH_GUIDANCE } from '../runFilterGraph.js';
import {
  planFilterGraph,
  executePlannedGraph,
  verifyFilterGraphPlan,
  FILTER_GRAPH_RECIPE_TIMEOUT_MS,
  FILTER_GRAPH_TIMEOUT_MS,
  resetStabilizeFilterCache,
} from '../server/filterGraphJob.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const discovery = {
  hasFilter: async () => true,
  hasEncoder: async () => true,
  suggestFilters: async () => [],
};
const UBUNTU = `
 T.. vidstabdetect     V->V       Extract relative transformations
 T.. vidstabtransform  V->V       Transform the frames
 ... deshake           V->V       Stabilize shaky video.
 ... silencedetect     A->A       Detect silence
`;

function filtersRun() {
  const calls = [];
  const run = async (_bin, args, opts) => {
    calls.push({ args, timeoutMs: opts?.timeoutMs });
    if (args.includes('-filters')) return { code: 0, stdout: UBUNTU, stderr: '' };
    return { code: 0, stdout: '', stderr: '' };
  };
  return { calls, run };
}

const probeOf = (duration, hasAudio = true) => async () => ({ duration, hasAudio });

beforeEach(() => {
  resetStabilizeFilterCache();
});

describe('run_filter_graph schema snapshot', () => {
  it('matches the committed tool schema', () => {
    const snap = JSON.parse(readFileSync(path.join(here, 'fixtures', 'tools-snapshots', 'run-filter-graph.json'), 'utf8'));
    expect(JSON.parse(JSON.stringify(runFilterGraphToolDefinition))).toEqual(snap.tool);
    expect(RUN_FILTER_GRAPH_GUIDANCE).toBe(snap.guidance);
    expect(snap.tool.function.description).toMatch(/AVFoundation/);
    expect(snap.tool.function.description).toMatch(/Core Image/);
    expect(snap.tool.function.parameters.properties.recipe.enum).toEqual(['stabilize', 'remove_silences']);
  });

  it('is offered only to video builds that contain the executor', () => {
    const at = (build, mediaType) => offeredToolsFor({ userAgent: `FinalCap-iOS/${build}`, mediaType }).map(t => t.function.name);
    expect(RUN_FILTER_GRAPH_MIN_BUILD).toBe(64);
    for (const build of [CLOUD_MEDIA_EDITS_MIN_BUILD, RUN_FILTER_GRAPH_MIN_BUILD - 1]) {
      const video = at(build, 'video');
      expect(video, `build ${build}`).toContain('ffmpeg_cli');
      expect(video, `build ${build}`).toContain('stabilize_video');
      expect(video, `build ${build}`).toContain('remove_silences');
      expect(video, `build ${build}`).not.toContain('run_filter_graph');
      expect(at(build, 'image'), `build ${build} photo`).not.toContain('run_filter_graph');
      expect(at(build, 'image'), `build ${build} photo`).not.toContain('stabilize_video');
    }
    const next = at(RUN_FILTER_GRAPH_MIN_BUILD, 'video');
    expect(next).toContain('run_filter_graph');
    expect(next).not.toContain('ffmpeg_cli');
    expect(next).not.toContain('stabilize_video');
    expect(next).not.toContain('remove_silences');
    expect(at(RUN_FILTER_GRAPH_MIN_BUILD, 'image')).not.toContain('run_filter_graph');
  });
});

describe('sandbox allowlist', () => {
  it('accepts silencedetect, vidstab, loudnorm, scdet, and bundled-font drawtext', async () => {
    for (const chain of [
      'silencedetect=noise=-35dB:d=0.5',
      'vidstabdetect=shakiness=5:accuracy=15',
      'vidstabtransform=smoothing=30:optzoom=2:crop=keep',
      'deshake=rx=32:ry=32:edge=3',
      'loudnorm=I=-16:TP=-1.5:LRA=11',
      'scdet=threshold=10',
      'drawtext=text=Hi:font=Inter',
      'drawtext=text=Hi:font=NotoSansSC',
    ]) {
      expect((await validateFilterChain(chain, discovery)).errors, chain).toEqual([]);
    }
  });

  it('rejects movie, subtitles, path lut3d, sendcmd, fontfile, urls, and shell breaks', async () => {
    for (const chain of [
      'movie=/etc/passwd',
      'amovie=/tmp/a.wav',
      'subtitles=captions.srt',
      'lut3d=look.cube',
      'sendcmd=c=0.0',
      'drawtext=fontfile=/tmp/Evil.ttf:text=Hi',
      'drawtext=text=http://evil.example/x',
      'vidstabdetect=shakiness=5:result=/tmp/x.trf',
      'vidstabtransform=input=/tmp/x.trf',
      'loudnorm=I=-16;curl',
      'scale=../../../etc/passwd',
    ]) {
      expect((await validateFilterChain(chain, discovery)).errors.length, chain).toBeGreaterThan(0);
    }
    expect((await validateFilterChain('drawtext=text=Hi:font=ComicSans', discovery)).errors[0]).toMatch(/bundled font/);
  });

  it('injects a bundled font and never a caller-supplied font file', async () => {
    const cmd = await buildCommand({
      inputPath: 'in.mp4',
      outputPath: 'out.mp4',
      intent: { videoFilters: 'drawtext=text=Hi:font=Inter', videoCodec: 'libx264' },
    }, discovery);
    const vf = cmd.args[cmd.args.indexOf('-vf') + 1];
    expect(vf).toMatch(/fontfile=.*Inter-Bold\.ttf/);
    expect(vf).not.toMatch(/font=/);
    expect(vf).not.toMatch(/\/tmp\/|https?:/);
  });
});

describe('plan before run, timeout, and cost cap', () => {
  it('refuses to encode until a matching plan succeeds', async () => {
    const { calls, run } = filtersRun();
    const skipped = await executePlannedGraph({
      args: { recipe: 'stabilize' },
      inputPath: '/tmp/in.mp4',
      outputPath: '/tmp/out.mp4',
      discovery,
      run,
      probe: probeOf(2),
    });
    expect(skipped.ok).toBe(false);
    expect(skipped.code).toBe('plan_required');
    expect(calls).toEqual([]);

    const plan = await planFilterGraph({ args: { recipe: 'stabilize' }, discovery, run });
    expect(plan.ok).toBe(true);
    expect(plan.method).toBe('vidstab');
    expect(plan.explanation).toMatch(/shakiness 5/);
    expect(plan.explanation).toMatch(/smoothing 30/);
    expect(plan.timeoutMs).toBe(FILTER_GRAPH_RECIPE_TIMEOUT_MS);

    const mismatched = await executePlannedGraph({
      args: { recipe: 'remove_silences', plan_id: plan.plan_id },
      inputPath: '/tmp/in.mp4',
      outputPath: '/tmp/out.mp4',
      discovery,
      run,
      probe: probeOf(2),
    });
    expect(mismatched.code).toBe('plan_mismatch');

    const expired = verifyFilterGraphPlan({
      args: { recipe: 'stabilize', plan_id: plan.plan_id },
      now: () => plan.expiresAt + 1,
    });
    expect(expired.code).toBe('plan_expired');

    const forged = verifyFilterGraphPlan({
      args: { recipe: 'stabilize', plan_id: plan.plan_id },
      secret: 'filter-graph-plan',
    });
    expect(forged.ok).toBe(false);
  });

  it('rejects a graph over the cost cap before ffmpeg runs', async () => {
    const { calls, run } = filtersRun();
    const planned = await planFilterGraph({
      args: { recipe: 'stabilize', duration_seconds: 10_000 },
      discovery,
      run,
    });
    expect(planned.ok).toBe(false);
    expect(planned.code).toBe('cost_cap_exceeded');

    const short = await planFilterGraph({ args: { recipe: 'stabilize' }, discovery, run });
    const executed = await executePlannedGraph({
      args: { recipe: 'stabilize', plan_id: short.plan_id },
      inputPath: '/tmp/in.mp4',
      outputPath: '/tmp/out.mp4',
      discovery,
      run,
      probe: probeOf(10_000),
    });
    expect(executed.code).toBe('cost_cap_exceeded');
    expect(calls.every(call => call.args.includes('-filters'))).toBe(true);
  });

  it('passes the timeout cap through and reports a timeout', async () => {
    const { calls, run } = filtersRun();
    const plan = await planFilterGraph({ args: { audio_filters: 'loudnorm=I=-16:TP=-1.5:LRA=11' }, discovery, run });
    expect(plan.ok).toBe(true);
    expect(plan.timeoutMs).toBe(FILTER_GRAPH_TIMEOUT_MS);
    const seen = [];
    const timingOut = async (_bin, args, opts) => {
      seen.push(opts?.timeoutMs);
      return { code: 1, stdout: '', stderr: '', timedOut: true };
    };
    const result = await executePlannedGraph({
      args: { audio_filters: 'loudnorm=I=-16:TP=-1.5:LRA=11', plan_id: plan.plan_id },
      inputPath: '/tmp/in.mp4',
      outputPath: '/tmp/out.mp4',
      discovery,
      run: timingOut,
      probe: probeOf(4),
    });
    expect(result.code).toBe('filter_graph_timeout');
    expect(seen).toEqual([FILTER_GRAPH_TIMEOUT_MS]);
    expect(calls.every(call => call.args.includes('-filters'))).toBe(true);
  });

  it('tells the planner to keep on-device filters on the device', async () => {
    const scale = await planFilterGraph({ args: { video_filters: 'scale=1280:720,hflip' }, discovery });
    expect(scale.ok).toBe(false);
    expect(scale.code).toBe('prefer_on_device');
    expect(scale.error).toMatch(/AVFoundation/);
    const server = await planFilterGraph({ args: { audio_filters: 'loudnorm=I=-16' }, discovery });
    expect(server.ok).toBe(true);
  });
});

describe('stabilize and remove_silences recipes', () => {
  it('runs vidstab two-pass and falls back to AAC when audio copy fails', async () => {
    resetStabilizeFilterCache();
    const calls = [];
    const run = async (_bin, args, opts) => {
      calls.push({ args, timeoutMs: opts?.timeoutMs });
      if (args.includes('-filters')) return { code: 0, stdout: UBUNTU, stderr: '' };
      if (args.includes('-c:a') && args[args.indexOf('-c:a') + 1] === 'copy') {
        return { code: 1, stdout: '', stderr: 'pcm_s16le is not supported in mp4' };
      }
      return { code: 0, stdout: '', stderr: '' };
    };
    const plan = await planFilterGraph({ args: { recipe: 'stabilize', shakiness: 5 }, discovery, run });
    const result = await executePlannedGraph({
      args: { recipe: 'stabilize', shakiness: 5, plan_id: plan.plan_id },
      inputPath: '/tmp/in.mov',
      outputPath: '/tmp/out.mp4',
      discovery,
      run,
      probe: probeOf(2, true),
    });
    expect(result.ok).toBe(true);
    expect(result.method).toBe('vidstab');
    const detect = calls.find(call => call.args.join(' ').includes('vidstabdetect'));
    expect(detect.args.join(' ')).toMatch(/shakiness=5/);
    expect(detect.timeoutMs).toBe(FILTER_GRAPH_RECIPE_TIMEOUT_MS);
    const transform = calls.find(call => call.args.join(' ').includes('vidstabtransform'));
    expect(transform.args.join(' ')).toMatch(/smoothing=30/);
    const audio = calls.filter(call => call.args.includes('-c:a')).map(call => call.args[call.args.indexOf('-c:a') + 1]);
    expect(audio).toEqual(['copy', 'aac']);
  });

  it('uses deshake when libvidstab is absent', async () => {
    resetStabilizeFilterCache();
    const calls = [];
    const run = async (_bin, args) => {
      calls.push(args);
      if (args.includes('-filters')) return { code: 0, stdout: ' ... deshake           V->V       Stabilize shaky video.\n', stderr: '' };
      return { code: 0, stdout: '', stderr: '' };
    };
    const plan = await planFilterGraph({ args: { recipe: 'stabilize' }, discovery, run });
    expect(plan.method).toBe('deshake');
    const result = await executePlannedGraph({
      args: { recipe: 'stabilize', plan_id: plan.plan_id },
      inputPath: '/tmp/in.mp4',
      outputPath: '/tmp/out.mp4',
      discovery,
      run,
      probe: probeOf(2, false),
    });
    expect(result.method).toBe('deshake');
    expect(calls.some(args => args.join(' ').includes('deshake=rx=32:ry=32:edge=3'))).toBe(true);
    expect(calls.some(args => args.join(' ').includes('vidstab'))).toBe(false);
  });

  it('remuxes a clip with no audio instead of cutting it', async () => {
    const calls = [];
    const run = async (_bin, args) => {
      calls.push(args);
      return { code: 0, stdout: '', stderr: '' };
    };
    const plan = await planFilterGraph({ args: { recipe: 'remove_silences' }, discovery, run });
    expect(plan.ok).toBe(true);
    expect(plan.explanation).toMatch(/-35/);
    expect(plan.explanation).toMatch(/0\.5/);
    expect(plan.explanation).toMatch(/0\.15/);
    expect(plan.explanation).toMatch(/no audio/);
    const result = await executePlannedGraph({
      args: { recipe: 'remove_silences', plan_id: plan.plan_id },
      inputPath: '/tmp/in.mp4',
      outputPath: '/tmp/out.mp4',
      discovery,
      run,
      probe: probeOf(4, false),
    });
    expect(result.ok).toBe(true);
    expect(result.removed).toBe(false);
    expect(result.reason).toBe('no_audio');
    const remux = calls.find(args => args.includes('-c') && args.includes('copy'));
    expect(remux).toBeTruthy();
    expect(calls.some(args => args.includes('-filter_complex'))).toBe(false);
  });
});
