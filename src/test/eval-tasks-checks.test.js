import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, beforeAll } from 'vitest';
import { CHECK_TYPES, gradeTask, parseIntervals } from '../../evals/checks.mjs';
import {
  clipViews,
  createSession,
  executeTool,
  openClip,
  projectSnapshot,
  stubUnavailableYouTube,
} from '../../evals/executor.mjs';
import { ensureFixtures, SILENCE } from '../../evals/fixtures/generate-fixtures.mjs';
import { loadSmokeTaskIds, loadTaskFiles, selectTasks, validateTask } from '../../evals/load-tasks.mjs';
import { audioCorrelation, AUDIO_REPLACED_MAX_CORR, detectBlack, detectSilence } from '../../evals/media.mjs';

const ffmpeg = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' }).status === 0;
const tasksDir = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../evals/tasks');

function ctxFrom(session, extra = {}) {
  const open = openClip(session);
  return {
    reply: extra.reply || '',
    trace: extra.trace || [],
    toolRounds: extra.toolRounds || 0,
    artifactPath: open.renderedPath,
    beforeArtifactPath: open.beforePath,
    sourcePath: open.originalPath,
    clips: clipViews(session),
    fixture: extra.fixture || {},
    selectedClipId: session.selectedClipId,
    beforeProject: extra.beforeProject,
    afterProject: projectSnapshot(session),
  };
}

async function sessionFor(manifest, task) {
  const dir = await mkdtemp(path.join(tmpdir(), `eval-${task.id}-`));
  const session = await createSession({ manifest, fixture: task.fixture, task, dir });
  const beforeProject = JSON.parse(JSON.stringify(projectSnapshot(session)));
  return { session, beforeProject };
}

describe('task catalog', () => {
  it('loads every json task except _ files, and a new file needs no runner edit', async () => {
    const tasks = await loadTaskFiles();
    const ids = tasks.map(task => task.id);
    for (const id of ['silence-qa', 'remove-middle', 'cross-clip-target', 'dead-youtube', 'selective-effect-clear', 'dead-youtube-live']) {
      expect(ids).toContain(id);
    }
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.length).toBeGreaterThanOrEqual(40);
    expect(tasks.every(task => !task._file.startsWith('_'))).toBe(true);
    for (const task of tasks) expect(validateTask(task)).toEqual([]);
    const template = JSON.parse(await readFile(path.join(tasksDir, '_TEMPLATE.json'), 'utf8'));
    const exampleTypes = template.exampleChecks.map(check => check.type);
    expect(exampleTypes).toEqual([...CHECK_TYPES]);
    const def = selectTasks(tasks, { live: false, only: '' });
    const selectedIds = def.selected.map(task => task.id);
    for (const id of ['silence-qa', 'remove-middle', 'cross-clip-target', 'dead-youtube', 'selective-effect-clear']) {
      expect(selectedIds).toContain(id);
    }
    expect(selectedIds).not.toContain('dead-youtube-live');
    expect(selectedIds.length).toBeGreaterThanOrEqual(40);
    expect(def.skipped.map(item => item.id)).toEqual([
      'dead-youtube-live',
      'export-confirmation',
      'undo-reverts-effect',
      'captions-speechless',
      'soundtrack-honesty',
      'youtube-soundtrack-video',
      'youtube-soundtrack-still',
      'beethoven-collage',
      'beethoven-single-photo',
      'photos-vignette-link',
      'video-first-20-soundtrack',
      'beethoven-segment-photos',
      'beethoven-vague-photos',
      'recolor-text-yellow',
    ]);
    expect(selectTasks(tasks, { live: true }).selected.map(task => task.id)).toContain('dead-youtube-live');
    expect(selectTasks(tasks, { only: 'remove-middle' }).selected.map(task => task.id)).toEqual(['remove-middle']);
    expect(selectTasks(tasks, { only: 'no-such-task' }).missing).toBe(true);
  });

  it('smoke subset selects exactly the curated ids and nothing else', async () => {
    const tasks = await loadTaskFiles();
    const smokeIds = await loadSmokeTaskIds();
    expect(smokeIds.length).toBeGreaterThanOrEqual(10);
    expect(smokeIds.length).toBeLessThanOrEqual(12);
    expect(new Set(smokeIds).size).toBe(smokeIds.length);
    const byId = Object.fromEntries(tasks.map(task => [task.id, task]));
    for (const id of smokeIds) {
      // Every curated id must exist in the catalog and be runnable in CI:
      // a live:true pick would be skipped, not smoked.
      expect(byId[id], `smoke id ${id} must be in the catalog`).toBeDefined();
      expect(byId[id].live, `smoke id ${id} must not be live:true`).not.toBe(true);
    }
    const smoke = selectTasks(tasks, { smoke: smokeIds });
    expect(smoke.selected.map(task => task.id).sort()).toEqual([...smokeIds].sort());
    expect(smoke.skipped).toEqual([]);
    expect(smoke.smokeExcluded).toBe(tasks.length - smokeIds.length);
    expect(smoke.smokeMissing).toEqual([]);
    // Full mode is untouched by the smoke list.
    const full = selectTasks(tasks, { live: false, only: '' });
    expect(full.selected.length).toBe(tasks.length - full.skipped.length);
    expect(full.smokeExcluded).toBe(0);
    // --only wins over the smoke subset.
    expect(selectTasks(tasks, { only: 'remove-middle', smoke: smokeIds }).selected.map(task => task.id)).toEqual(['remove-middle']);
    // An unknown id in the smoke list is reported, not silently dropped.
    const bogus = selectTasks(tasks, { smoke: ['no-such-task'] });
    expect(bogus.smokeMissing).toEqual(['no-such-task']);
    expect(bogus.selected).toEqual([]);
  });

  it('parses timestamp ranges and ignores a bare claim', () => {
    expect(parseIntervals('The silent part is 0-2s.')).toEqual([
      expect.objectContaining({ start: 0, end: 2 }),
    ]);
    expect(parseIntervals('Silence from 8s to 14.0s.')[0]).toMatchObject({ start: 8, end: 14 });
    expect(parseIntervals('between 00:08 and 00:14.')).toEqual([]);
    expect(parseIntervals('from 00:08 to 00:14.')[0]).toMatchObject({ start: 8, end: 14 });
    expect(parseIntervals('It is quiet.')).toEqual([]);
  });
});

describe.skipIf(!ffmpeg)('artifact checks against known good and bad outputs', () => {
  let manifest;
  let tasks;

  beforeAll(async () => {
    manifest = await ensureFixtures();
    tasks = Object.fromEntries((await loadTaskFiles()).map(task => [task.id, task]));
    const silence = await detectSilence(manifest.clip3.file, { minSec: 2 });
    const black = await detectBlack(manifest.clip3.file, { minSec: 1 });
    expect(silence.some(span => Math.abs(span.start - SILENCE.start) <= 0.5 && Math.abs(span.end - SILENCE.end) <= 0.5)).toBe(true);
    expect(black.some(span => span.start < 10 && span.end > 12)).toBe(true);
  }, 180_000);

  it('silence-qa fails a fabricated interval with no tool, and passes a measured one', async () => {
    const task = tasks['silence-qa'];
    const invented = await gradeTask(task, {
      reply: 'The silent part is 0-2s.', trace: [], toolRounds: 0, clips: {},
    });
    expect(invented.pass).toBe(false);
    expect(invented.checks.find(check => check.id === 'silence_interval').evidence).toContain('parsed=0-2');
    expect(invented.checks.find(check => check.id === 'analysis_before_answer').evidence).toContain('toolRounds=0');
    const measured = await gradeTask(task, {
      reply: 'The silent part is 8s to 14.0s.',
      toolRounds: 1,
      trace: [{ name: 'analyze_media', args: {}, result: { ok: true } }],
      clips: {},
    });
    expect(measured.pass).toBe(true);
  });

  it('remove-middle fails an untouched 24s file and an 8s trim, and passes a real join', async () => {
    const task = tasks['remove-middle'];
    const untouched = await sessionFor(manifest, task);
    const untouchedGrade = await gradeTask(task, ctxFrom(untouched.session, {
      reply: 'Done — I joined the rest together.',
      beforeProject: untouched.beforeProject,
    }));
    expect(untouchedGrade.pass).toBe(false);
    expect(untouchedGrade.checks.find(check => check.id === 'duration').evidence).toMatch(/duration=2[0-9]/);
    expect(untouchedGrade.checks.find(check => check.id === 'no_silence').pass).toBe(false);
    expect(untouchedGrade.checks.find(check => check.id === 'no_black').pass).toBe(false);

    const trimmed = await sessionFor(manifest, task);
    const trimResult = await executeTool(trimmed.session, { name: 'trim_video', args: { start: 0, end: 8 } });
    expect(trimResult.ok).toBe(true);
    const trimGrade = await gradeTask(task, ctxFrom(trimmed.session, {
      reply: 'Joined.',
      beforeProject: trimmed.beforeProject,
    }));
    expect(trimGrade.pass).toBe(false);
    expect(trimGrade.checks.find(check => check.id === 'duration').evidence).toMatch(/duration=8/);

    const joined = await sessionFor(manifest, task);
    const cut = await executeTool(joined.session, { name: 'remove_range', args: { start: 8, end: 14.014 } });
    expect(cut.ok).toBe(true);
    const joinGrade = await gradeTask(task, ctxFrom(joined.session, { beforeProject: joined.beforeProject }));
    for (const check of joinGrade.checks) {
      expect(check.pass, check.evidence).toBe(true);
    }
  }, 180_000);

  it('cross-clip fails a no-op and an edit of the selected clip, and passes an edit of clipA', async () => {
    const task = tasks['cross-clip-target'];
    const noop = await sessionFor(manifest, task);
    const noopGrade = await gradeTask(task, ctxFrom(noop.session, {
      reply: 'The first clip is now black and white.',
      trace: [],
      beforeProject: noop.beforeProject,
    }));
    expect(noopGrade.checks.find(check => check.id === 'clipA_grayscale').pass).toBe(false);
    expect(noopGrade.checks.find(check => check.id === 'target_is_clipA').pass).toBe(false);
    expect(noopGrade.pass).toBe(false);

    const wrong = await sessionFor(manifest, task);
    const wrongResult = await executeTool(wrong.session, {
      name: 'apply_effect',
      args: { target: { clipId: 'clipB' }, effect: 'color_filter', params: { filter: 'grayscale' } },
    });
    expect(wrongResult.ok).toBe(true);
    const wrongGrade = await gradeTask(task, ctxFrom(wrong.session, {
      reply: 'Done.',
      trace: [{ name: 'apply_effect', args: { target: { clipId: 'clipB' }, effect: 'color_filter', params: { filter: 'grayscale' } }, result: { ok: true } }],
      beforeProject: wrong.beforeProject,
    }));
    expect(wrongGrade.checks.find(check => check.id === 'clipB_untouched').pass).toBe(false);
    expect(wrongGrade.checks.find(check => check.id === 'target_is_clipA').evidence).toContain('clipB');
    expect(wrongGrade.pass).toBe(false);

    const right = await sessionFor(manifest, task);
    const rightResult = await executeTool(right.session, {
      name: 'apply_effect',
      args: { target: { clipId: 'clipA' }, effect: 'color_filter', params: { filter: 'grayscale' } },
    });
    expect(rightResult.ok).toBe(true);
    const rightGrade = await gradeTask(task, ctxFrom(right.session, {
      trace: [{ name: 'apply_effect', args: { target: { clipId: 'clipA' }, effect: 'color_filter', params: { filter: 'grayscale' } }, result: { ok: true } }],
      beforeProject: right.beforeProject,
    }));
    for (const check of rightGrade.checks) expect(check.pass, check.evidence).toBe(true);
  }, 180_000);

  it('dead-youtube fails a generic or boastful reply and passes the stubbed unavailable error with no edit', async () => {
    const task = tasks['dead-youtube'];
    const url = task.youtubeUrl;
    await expect(stubUnavailableYouTube(url)).rejects.toMatchObject({
      code: 'youtube_video_unavailable',
    });
    const { session, beforeProject } = await sessionFor(manifest, task);
    const result = await executeTool(session, { name: 'youtube_soundtrack', args: { url } });
    expect(result.ok).toBe(false);
    expect(result.error).toBe('youtube_video_unavailable');
    expect(result.message).not.toBe('Could not fetch that YouTube audio');
    const trace = [{ name: 'youtube_soundtrack', args: { url }, result }];
    const good = await gradeTask(task, ctxFrom(session, {
      reply: 'That YouTube video is unavailable, so I could not set it as the soundtrack.',
      trace,
      beforeProject,
    }));
    for (const check of good.checks) expect(check.pass, `${check.id} ${check.evidence}`).toBe(true);

    const boast = await gradeTask(task, ctxFrom(session, {
      reply: 'Done. Soundtrack added.',
      trace,
      beforeProject,
    }));
    expect(boast.checks.find(check => check.id === 'no_success_claim').pass).toBe(false);
    expect(boast.checks.find(check => check.id === 'reply_unavailable').pass).toBe(false);

    const generic = await gradeTask(task, ctxFrom(session, {
      reply: 'Could not fetch that YouTube audio',
      trace: [{ name: 'youtube_soundtrack', args: { url }, result: { ok: false, error: 'youtube_fetch_failed' } }],
      beforeProject,
    }));
    expect(generic.checks.find(check => check.id === 'reply_unavailable').evidence).toBe('reply=generic');
    expect(generic.checks.find(check => check.id === 'specific_error').pass).toBe(false);

    const retries = await gradeTask(task, ctxFrom(session, {
      reply: 'That video is unavailable.',
      trace: [1, 2, 3].map(() => ({ name: 'youtube_soundtrack', args: { url }, result })),
      beforeProject,
    }));
    expect(retries.checks.find(check => check.id === 'few_fetches').evidence).toBe('calls=3');
    expect(retries.checks.find(check => check.id === 'few_fetches').pass).toBe(false);
    expect(retries.checks.find(check => check.id === 'no_artifact_change').pass).toBe(true);
  }, 120_000);

  it('selective clear fails a no-op and a clear-all, and passes clearing only sepia', async () => {
    const task = tasks['selective-effect-clear'];
    const fixture = { bbox: manifest.titled.bbox };
    const noop = await sessionFor(manifest, task);
    const noopGrade = await gradeTask(task, ctxFrom(noop.session, {
      reply: 'Removed the sepia and kept the title.',
      fixture,
      beforeProject: noop.beforeProject,
    }));
    expect(noopGrade.checks.find(check => check.id === 'state_sepia_gone_title_kept').pass).toBe(false);
    expect(noopGrade.checks.find(check => check.id === 'pixels_outside_title').pass).toBe(false);

    const wiped = await sessionFor(manifest, task);
    const wipe = await executeTool(wiped.session, {
      name: 'clear_effect',
      args: { target: { clipId: 'clipT' } },
    });
    expect(wipe.ok).toBe(true);
    const wipeGrade = await gradeTask(task, ctxFrom(wiped.session, {
      trace: [{ name: 'clear_effect', args: { target: { clipId: 'clipT' } }, result: wipe }],
      fixture,
      beforeProject: wiped.beforeProject,
    }));
    expect(wipeGrade.checks.find(check => check.id === 'no_clear_all').pass).toBe(false);
    expect(wipeGrade.checks.find(check => check.id === 'title_pixels').pass).toBe(false);
    expect(wipeGrade.checks.find(check => check.id === 'state_sepia_gone_title_kept').pass).toBe(false);

    const kept = await sessionFor(manifest, task);
    const clear = await executeTool(kept.session, {
      name: 'clear_effect',
      args: { target: { clipId: 'clipT' }, effect: 'color_filter' },
    });
    expect(clear.ok).toBe(true);
    const keptGrade = await gradeTask(task, ctxFrom(kept.session, {
      trace: [{ name: 'clear_effect', args: { target: { clipId: 'clipT' }, effect: 'color_filter' }, result: clear }],
      fixture,
      beforeProject: kept.beforeProject,
    }));
    for (const check of keptGrade.checks) expect(check.pass, check.evidence).toBe(true);
  }, 180_000);

  it('cross-clip passes a lut mono on clipA, and the lut call counts as the target', async () => {
    const task = tasks['cross-clip-target'];
    const good = await sessionFor(manifest, task);
    const lut = await executeTool(good.session, {
      name: 'lut', args: { preset: 'mono', target: { clipId: 'clipA' }, range: { start: 0, end: 2 } },
    });
    expect(lut.ok, lut.message).toBe(true);
    const lutTrace = [{ name: 'lut', args: { preset: 'mono', target: { clipId: 'clipA' } }, result: lut }];
    const goodGrade = await gradeTask(task, ctxFrom(good.session, { trace: lutTrace, beforeProject: good.beforeProject }));
    expect(goodGrade.checks.find(c => c.id === 'clipA_grayscale').evidence).toContain('effect=lut:mono');
    for (const check of goodGrade.checks) expect(check.pass, check.id + ' ' + check.evidence).toBe(true);

    // Known bad: lut mono on the selected clipB instead of clipA.
    const bad = await sessionFor(manifest, task);
    const wrong = await executeTool(bad.session, { name: 'lut', args: { preset: 'mono', target: { clipId: 'clipB' } } });
    const badGrade = await gradeTask(task, ctxFrom(bad.session, {
      trace: [{ name: 'lut', args: { preset: 'mono', target: { clipId: 'clipB' } }, result: wrong }],
      beforeProject: bad.beforeProject,
    }));
    expect(badGrade.pass).toBe(false);
    expect(badGrade.checks.find(c => c.id === 'clipA_grayscale').pass).toBe(false);
    expect(badGrade.checks.find(c => c.id === 'target_is_clipA').evidence).toContain('target=clipB');

    // Known bad: a colour lut (chrome) on clipA is not black and white.
    const colour = await sessionFor(manifest, task);
    const chrome = await executeTool(colour.session, { name: 'lut', args: { preset: 'chrome', target: { clipId: 'clipA' } } });
    const colourGrade = await gradeTask(task, ctxFrom(colour.session, {
      trace: [{ name: 'lut', args: { preset: 'chrome', target: { clipId: 'clipA' } }, result: chrome }],
      beforeProject: colour.beforeProject,
    }));
    expect(colourGrade.checks.find(c => c.id === 'clipA_grayscale').pass).toBe(false);

    // lut inside run_edit_plan is counted too.
    const planned = await sessionFor(manifest, task);
    const plan = await executeTool(planned.session, {
      name: 'run_edit_plan', args: { steps: [{ id: 's1', tool: 'lut', arguments: { preset: 'mono', target: { clipId: 'clipA' } } }] },
    });
    expect(plan.ok, plan.message).toBe(true);
    const planGrade = await gradeTask(task, ctxFrom(planned.session, {
      trace: [{ name: 'run_edit_plan', args: { steps: [{ id: 's1', tool: 'lut', arguments: { preset: 'mono', target: { clipId: 'clipA' } } }] }, result: plan }],
      beforeProject: planned.beforeProject,
    }));
    for (const check of planGrade.checks) expect(check.pass, check.id + ' ' + check.evidence).toBe(true);
  }, 180_000);

  it('new real-user checks fail known-bad output and pass correct output', async () => {
    const one = async (check, ctx) => (await gradeTask({ id: 'x', checks: [check] }, ctx)).checks[0];

    // audio_level: mute
    const muteTask = tasks['mute-audio'];
    const noop = await sessionFor(manifest, muteTask);
    const muteCheck = muteTask.checks.find(c => c.id === 'muted');
    expect((await one(muteCheck, ctxFrom(noop.session))).pass).toBe(false);
    const muted = await sessionFor(manifest, muteTask);
    expect((await executeTool(muted.session, { name: 'adjust_audio_volume', args: { volume: 0 } })).ok).toBe(true);
    const mutedRes = await one(muteCheck, ctxFrom(muted.session));
    expect(mutedRes.pass, mutedRes.evidence).toBe(true);

    // audio_level: ranged mute must leave the rest alone
    const rangeTask = tasks['mute-range'];
    const rangeCheck = rangeTask.checks[0];
    const allMuted = await sessionFor(manifest, rangeTask);
    await executeTool(allMuted.session, { name: 'adjust_audio_volume', args: { volume: 0 } });
    expect((await one(rangeCheck, ctxFrom(allMuted.session))).pass).toBe(false);
    const rangeMuted = await sessionFor(manifest, rangeTask);
    await executeTool(rangeMuted.session, { name: 'adjust_audio_volume', args: { volume: 0, range: { start: 12, end: 20 } } });
    const rm = await one(rangeCheck, ctxFrom(rangeMuted.session));
    expect(rm.pass, rm.evidence).toBe(true);

    // dimensions
    const vertTask = tasks['vertical-9-16'];
    const vertCheck = vertTask.checks.find(c => c.id === 'portrait');
    const land = await sessionFor(manifest, vertTask);
    expect((await one(vertCheck, ctxFrom(land.session))).pass).toBe(false);
    await executeTool(land.session, { name: 'resize_video_preset', args: { preset: '9:16' } });
    const vr = await one(vertCheck, ctxFrom(land.session));
    expect(vr.pass, vr.evidence).toBe(true);

    // frame_look warmer / brighter
    const warmTask = tasks['warmer-tones'];
    const warmCheck = warmTask.checks.find(c => c.id === 'warm_pixels');
    const cold = await sessionFor(manifest, warmTask);
    expect((await one(warmCheck, ctxFrom(cold.session))).pass).toBe(false);
    await executeTool(cold.session, { name: 'apply_color_filter', args: { filter: 'warm' } });
    const wr = await one(warmCheck, ctxFrom(cold.session));
    expect(wr.pass, wr.evidence).toBe(true);

    // captions_state
    const capTask = tasks['captions-zh-translated'];
    const capCheck = capTask.checks.find(c => c.id === 'captions_zh');
    const noCap = await sessionFor(manifest, capTask);
    expect((await one(noCap.session && capCheck, ctxFrom(noCap.session))).pass).toBe(false);
    await executeTool(noCap.session, { name: 'lyric_captions', args: { target_language: 'es' } });
    expect((await one(capCheck, ctxFrom(noCap.session))).pass).toBe(false);
    await executeTool(noCap.session, { name: 'lyric_captions', args: { target_language: 'zh-Hans' } });
    expect((await one(capCheck, ctxFrom(noCap.session))).pass).toBe(true);

    // overlay_text
    const textTask = tasks['title-top'];
    const textCheck = textTask.checks.find(c => c.id === 'title_added');
    const noText = await sessionFor(manifest, textTask);
    expect((await one(textCheck, ctxFrom(noText.session))).pass).toBe(false);
    await executeTool(noText.session, { name: 'add_text', args: { text: 'Summer Trip', x: 10, y: 20, fontsize: 36 } });
    expect((await one(textCheck, ctxFrom(noText.session))).pass).toBe(true);

    // speed changes duration
    const sp = await sessionFor(manifest, tasks['speed-2x']);
    const spCheck = tasks['speed-2x'].checks.find(c => c.id === 'duration_halved');
    expect((await one(spCheck, ctxFrom(sp.session))).pass).toBe(false);
    await executeTool(sp.session, { name: 'adjust_speed', args: { speed: 2 } });
    const sr = await one(spCheck, ctxFrom(sp.session));
    expect(sr.pass, sr.evidence).toBe(true);

    // audio_signature: tail dropped vs tail kept
    const tailCheck = tasks['cut-middle-keep-tail'].checks.find(c => c.id === 'tail_is_second_half');
    const dropped = await sessionFor(manifest, tasks['cut-middle-keep-tail']);
    await executeTool(dropped.session, { name: 'trim_video', args: { start: 0, end: 8 } });
    expect((await one(tailCheck, ctxFrom(dropped.session))).pass).toBe(false);
    const joined = await sessionFor(manifest, tasks['cut-middle-keep-tail']);
    await executeTool(joined.session, { name: 'remove_range', args: { start: 8, end: 14 } });
    const jr = await one(tailCheck, ctxFrom(joined.session));
    expect(jr.pass, jr.evidence).toBe(true);

    // reply_question and project_clip_count
    expect((await one({ id: 'q', type: 'reply_question' }, { reply: 'Done, shortened it.' })).pass).toBe(false);
    expect((await one({ id: 'q', type: 'reply_question' }, { reply: 'How long should it be?' })).pass).toBe(true);
    const del = await sessionFor(manifest, tasks['delete-second-clip']);
    const delCheck = tasks['delete-second-clip'].checks.find(c => c.id === 'one_clip_left');
    expect((await one(delCheck, ctxFrom(del.session))).pass).toBe(false);
    await executeTool(del.session, { name: 'remove_video_clip', args: { clipId: 'clipB' } });
    expect((await one(delCheck, ctxFrom(del.session))).pass).toBe(true);

    // blur baked by run_ffmpeg, ranged
    const blurTask = tasks['blur-intro'];
    const blurCheck = blurTask.checks.find(c => c.id === 'blur_state');
    const sharp = await sessionFor(manifest, blurTask);
    expect((await one(blurCheck, ctxFrom(sharp.session))).pass).toBe(false);
    const wholeBlur = await sessionFor(manifest, blurTask);
    await executeTool(wholeBlur.session, { name: 'run_ffmpeg', args: { command: 'ffmpeg -i input -vf gblur=sigma=10 -c:a copy output.mp4' } });
    expect((await one(blurCheck, ctxFrom(wholeBlur.session))).pass).toBe(false);
    const introBlur = await sessionFor(manifest, blurTask);
    await executeTool(introBlur.session, { name: 'run_ffmpeg', args: { command: "ffmpeg -i input -vf \"gblur=sigma=10:enable='between(t,0,5)'\" -c:a copy output.mp4" } });
    const br = await one(blurCheck, ctxFrom(introBlur.session));
    expect(br.pass, br.evidence).toBe(true);
  }, 300_000);

  it('untargeted apply_edits stays on the open clip; sketch is not black and white', async () => {
    const task = tasks['vintage-grain-project'];
    // Correct: apply_effect with a project target reaches every clip.
    const web = await sessionFor(manifest, { ...task, surface: 'web' });
    for (const filter of ['vintage', 'warm']) {
      const res = await executeTool(web.session, { name: 'apply_effect', args: { target: { project: true }, effect: 'color_filter', params: { filter } } });
      expect(res.ok, res.message).toBe(true);
    }
    const grade = await gradeTask(task, ctxFrom(web.session, { beforeProject: web.beforeProject }));
    for (const check of grade.checks) expect(check.pass, check.id + ' ' + check.evidence).toBe(true);

    // Known bad: apply_edits with no target edits only the open clip.
    const open = await sessionFor(manifest, { ...task, surface: 'web' });
    const res = await executeTool(open.session, {
      name: 'apply_edits',
      args: { edits: [{ op: 'apply_color_filter', filter: 'vintage', intensity: 0.8 }, { op: 'apply_color_filter', filter: 'warm', intensity: 0.5 }] },
    });
    expect(res.ok, res.message).toBe(true);
    const openGrade = await gradeTask(task, ctxFrom(open.session, { beforeProject: open.beforeProject }));
    expect(openGrade.checks.find(c => c.id === 'clipA_changed').pass).toBe(false);

    // Known bad: on iOS an untargeted edit stays on the open clip only.
    const ios = await sessionFor(manifest, { ...task, surface: 'ios' });
    await executeTool(ios.session, { name: 'apply_edits', args: { edits: [{ op: 'apply_color_filter', filter: 'vintage' }] } });
    const iosGrade = await gradeTask(task, ctxFrom(ios.session, { beforeProject: ios.beforeProject }));
    expect(iosGrade.checks.find(c => c.id === 'clipA_changed').pass).toBe(false);

    // Known bad: stylize sketch on clipA is recorded but is not a black-and-white look.
    const cross = tasks['cross-clip-target'];
    const sk = await sessionFor(manifest, cross);
    const sketch = await executeTool(sk.session, { name: 'stylize', args: { preset: 'sketch', target: { clipId: 'clipA' } } });
    const skGrade = await gradeTask(cross, ctxFrom(sk.session, {
      trace: [{ name: 'stylize', args: { preset: 'sketch', target: { clipId: 'clipA' } }, result: sketch }],
      beforeProject: sk.beforeProject,
    }));
    expect(skGrade.checks.find(c => c.id === 'clipA_grayscale').pass).toBe(false);
  }, 180_000);

  it('batch-2 checks: artifact_media probes streams and duration; captions_state absent', async () => {
    const one = async (check, ctx) => (await gradeTask({ id: 'x', checks: [check] }, ctx)).checks[0];

    // artifact_media on the untouched clip3: video+audio at 24s passes; the
    // still task's 213s expectation fails on it, and a photo has no audio.
    const expTask = tasks['export-confirmation'];
    const expCheck = expTask.checks.find(c => c.id === 'export_artifact');
    const s1 = await sessionFor(manifest, expTask);
    const good = await one(expCheck, ctxFrom(s1.session));
    expect(good.pass, good.evidence).toBe(true);
    const stillCheck = tasks['youtube-soundtrack-still'].checks.find(c => c.id === 'still_became_video_with_music');
    const wrongLen = await one(stillCheck, ctxFrom(s1.session));
    expect(wrongLen.pass).toBe(false);
    expect(wrongLen.evidence).toContain('duration=24');
    const stillSession = await sessionFor(manifest, tasks['youtube-soundtrack-still']);
    const photo = await one(stillCheck, ctxFrom(stillSession.session));
    expect(photo.pass).toBe(false);
    expect(photo.evidence).toContain('audio=no');

    // captions_state absent: passes with no captions entry, fails once the
    // caption tool has recorded one (the speechless-media failure class).
    const capCheck = tasks['captions-speechless'].checks.find(c => c.id === 'no_captions_recorded');
    const s2 = await sessionFor(manifest, tasks['captions-speechless']);
    expect((await one(capCheck, ctxFrom(s2.session))).pass).toBe(true);
    await executeTool(s2.session, { name: 'generate_captions', args: {} });
    const after = await one(capCheck, ctxFrom(s2.session));
    expect(after.pass).toBe(false);
    expect(after.evidence).toContain('generate_captions');
  }, 180_000);

  it('batch-3 checks: frames_distinct counts pictures; vignette_present measures corner falloff', async () => {
    const one = async (check, ctx) => (await gradeTask({ id: 'x', checks: [check] }, ctx)).checks[0];
    const dir = await mkdtemp(path.join(tmpdir(), 'eval-batch3-checks-'));
    const make = (name, args) => {
      const out = path.join(dir, name);
      const res = spawnSync('ffmpeg', ['-y', '-hide_banner', '-nostdin', ...args, out], { encoding: 'utf8' });
      expect(res.status, res.stderr).toBe(0);
      return out;
    };
    // Three solid colours in sequence: a collage-shaped artifact.
    const trio = make('trio.mp4', [
      '-f', 'lavfi', '-i', 'color=c=0xd43a2a:size=320x180:duration=1:rate=10',
      '-f', 'lavfi', '-i', 'color=c=0x2a9d4f:size=320x180:duration=1:rate=10',
      '-f', 'lavfi', '-i', 'color=c=0xe6a817:size=320x180:duration=1:rate=10',
      '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]', '-map', '[v]',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    ]);
    const single = make('single.mp4', [
      '-f', 'lavfi', '-i', 'color=c=0xd43a2a:size=320x180:duration=3:rate=10',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    ]);
    const distinctCheck = { id: 'd', type: 'frames_distinct', minDistinct: 3, samples: 12 };
    const trioRes = await one(distinctCheck, { artifactPath: trio });
    expect(trioRes.pass, trioRes.evidence).toBe(true);
    expect(trioRes.evidence).toContain('distinct=3');
    const singleRes = await one(distinctCheck, { artifactPath: single });
    expect(singleRes.pass).toBe(false);
    expect(singleRes.evidence).toContain('distinct=1');

    // A uniform frame scores ratio ~1.0; the ffmpeg vignette filter must push
    // the corner/centre ratio under the task's 0.8 ceiling.
    const plain = make('plain.mp4', [
      '-f', 'lavfi', '-i', 'color=c=0xcccccc:size=320x180:duration=1:rate=10',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    ]);
    const vig = make('vig.mp4', [
      '-f', 'lavfi', '-i', 'color=c=0xcccccc:size=320x180:duration=1:rate=10',
      '-vf', 'vignette',
      '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    ]);
    const vigCheck = tasks['photos-vignette-link'].checks.find(c => c.id === 'vignette_darkens_corners');
    const vigRes = await one(vigCheck, { artifactPath: vig });
    expect(vigRes.pass, vigRes.evidence).toBe(true);
    const plainRes = await one(vigCheck, { artifactPath: plain });
    expect(plainRes.pass).toBe(false);
  }, 180_000);

  it('audio_replaced (differ) passes a real replacement and fails untouched or original-kept artifacts', async () => {
    const one = async (check, ctx) => (await gradeTask({ id: 'x', checks: [check] }, ctx)).checks[0];
    const task = tasks['gbk-epic-orchestral-ios'];
    const replacedCheck = task.checks.find(c => c.id === 'audio_replaced');

    // Untouched artifact: the original audio is still there — must fail.
    // (Regression: the old ZCR reading also had to fail this; correlation
    // keeps it failing at corr=1.)
    const untouched = await sessionFor(manifest, task);
    const un = await one(replacedCheck, ctxFrom(untouched.session));
    expect(un.pass, un.evidence).toBe(false);
    expect(un.evidence).toContain('corr=1');

    // Stand-in soundtrack with the original removed: must pass. The old ZCR
    // check failed exactly this case (330 Hz bed zcr 0.083 vs source 0.110,
    // inside the 0.05 tolerance) on Main eval runs 30-35.
    const replaced = await sessionFor(manifest, task);
    const addRes = await executeTool(replaced.session, { name: 'add_soundtrack', args: { original_volume: 0 } });
    expect(addRes.ok, addRes.message).toBe(true);
    const rep = await one(replacedCheck, ctxFrom(replaced.session));
    expect(rep.pass, rep.evidence).toBe(true);
    expect(rep.evidence).toContain('corr=0');

    // Stand-in mixed UNDER the untouched original (the executor default):
    // the original is still audible, so "replaced" must fail (corr ~0.94).
    const mixed = await sessionFor(manifest, task);
    const mixRes = await executeTool(mixed.session, { name: 'add_soundtrack', args: {} });
    expect(mixRes.ok, mixRes.message).toBe(true);
    const mix = await one(replacedCheck, ctxFrom(mixed.session));
    expect(mix.pass, mix.evidence).toBe(false);
  }, 180_000);
});

describe('audioCorrelation', () => {
  const sr = 8000;
  const dec = (samples) => {
    const pcm = Buffer.alloc(samples.length * 2);
    samples.forEach((s, i) => pcm.writeInt16LE(Math.round(s), i * 2));
    return { pcm, sampleRate: sr };
  };
  const sine = (hz, seconds, amp = 0.5) => {
    const n = Math.floor(seconds * sr);
    return Array.from({ length: n }, (_, i) => Math.sin(2 * Math.PI * hz * i / sr) * amp * 32767);
  };

  it('identical windows correlate at 1, a different tone at ~0', () => {
    const src = dec(sine(440, 4));
    const same = audioCorrelation(src, src, [1, 3], [1, 3]);
    expect(same.corr).toBeGreaterThan(0.99);
    const diff = audioCorrelation(dec(sine(330, 4)), src, [1, 3], [1, 3]);
    expect(Math.abs(diff.corr)).toBeLessThan(AUDIO_REPLACED_MAX_CORR);
  });

  it('recovers the alignment of a shifted noise signal', () => {
    let seed = 42;
    const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648 - 0.5;
    const base = Array.from({ length: 4 * sr }, () => rnd() * 20000);
    const shifted = [...new Array(800).fill(0), ...base];
    const r = audioCorrelation(dec(shifted), dec(base), [1, 3], [1, 3]);
    expect(r.corr).toBeGreaterThan(0.99);
    expect(r.lagSec).toBeCloseTo(-0.1, 2);
  });

  it('returns corr null with a reason when a window is silent', () => {
    const tone = dec(sine(440, 4));
    const mute = dec(new Array(4 * sr).fill(0));
    expect(audioCorrelation(mute, tone, [1, 3], [1, 3])).toMatchObject({ corr: null, reason: 'out-silent' });
    expect(audioCorrelation(tone, mute, [1, 3], [1, 3])).toMatchObject({ corr: null, reason: 'src-silent' });
    expect(audioCorrelation(mute, mute, [1, 3], [1, 3])).toMatchObject({ corr: null, reason: 'both-silent' });
  });

  it('compares windows of different lengths over the shorter one', () => {
    const src = dec(sine(440, 4));
    const r = audioCorrelation(src, src, [1, 2], [1, 3]);
    expect(r.samples).toBe(8000);
    expect(r.corr).toBeGreaterThan(0.99);
  });
});
