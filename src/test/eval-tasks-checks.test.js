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
import { loadTaskFiles, selectTasks, validateTask } from '../../evals/load-tasks.mjs';
import { detectBlack, detectSilence } from '../../evals/media.mjs';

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
    expect(ids).toEqual([
      'silence-qa',
      'remove-middle',
      'cross-clip-target',
      'dead-youtube',
      'selective-effect-clear',
      'dead-youtube-live',
    ]);
    expect(tasks.every(task => !task._file.startsWith('_'))).toBe(true);
    for (const task of tasks) expect(validateTask(task)).toEqual([]);
    const template = JSON.parse(await readFile(path.join(tasksDir, '_TEMPLATE.json'), 'utf8'));
    const exampleTypes = template.exampleChecks.map(check => check.type);
    expect(exampleTypes).toEqual([...CHECK_TYPES]);
    const def = selectTasks(tasks, { live: false, only: '' });
    expect(def.selected.map(task => task.id)).toEqual([
      'silence-qa', 'remove-middle', 'cross-clip-target', 'dead-youtube', 'selective-effect-clear',
    ]);
    expect(def.skipped.map(item => item.id)).toEqual(['dead-youtube-live']);
    expect(selectTasks(tasks, { live: true }).selected.map(task => task.id)).toContain('dead-youtube-live');
    expect(selectTasks(tasks, { only: 'remove-middle' }).selected.map(task => task.id)).toEqual(['remove-middle']);
    expect(selectTasks(tasks, { only: 'no-such-task' }).missing).toBe(true);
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
});
