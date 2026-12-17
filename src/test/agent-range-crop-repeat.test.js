import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { repeatedFailedCalls, repeatedCallMessage } from '../server/clientExecution.js';
import { applyEditsToolDefinition } from '../server/v2.js';

function turn(...calls) {
  const messages = [{ role: 'user', content: 'rotate, crop square, vignette' }];
  calls.forEach(([name, args, result], i) => {
    messages.push({ role: 'assistant', content: null, tool_calls: [{ id: 'c' + i, type: 'function', function: { name, arguments: JSON.stringify(args) } }] });
    messages.push({ role: 'tool', tool_call_id: 'c' + i, content: JSON.stringify(result) });
  });
  return messages;
}
const bad = { edits: [{ op: 'rotate_video', angle: 90 }, { op: 'crop_video', x: 0, y: 280, brightness: 720, contrast: 720 }] };

describe('identical failing calls', () => {
  it('detects a repeat of a call that already failed, ignoring key order', () => {
    const m = turn(['apply_edits', bad, { ok: false, error: 'invalid_arguments', message: 'crop_video needs width and height' }]);
    const again = { edits: [{ op: 'rotate_video', angle: 90 }, { op: 'crop_video', contrast: 720, brightness: 720, y: 280, x: 0 }] };
    const repeated = repeatedFailedCalls(m, [{ function: { name: 'apply_edits', arguments: JSON.stringify(again) } }]);
    expect(repeated.map(r => r.name)).toEqual(['apply_edits']);
    expect(repeatedCallMessage(repeated)).toContain('width and height');
  });

  it('lets a corrected call through', () => {
    const m = turn(['apply_edits', bad, { ok: false, error: 'invalid_arguments', message: 'bad' }]);
    const fixed = { edits: [{ op: 'rotate_video', angle: 90 }, { op: 'crop_video', width: 720, height: 720 }] };
    expect(repeatedFailedCalls(m, [{ function: { name: 'apply_edits', arguments: JSON.stringify(fixed) } }])).toEqual([]);
  });

  it('does not flag a repeat of a call that succeeded', () => {
    const m = turn(['adjust_speed', { speed: 2 }, { ok: true }]);
    expect(repeatedFailedCalls(m, [{ function: { name: 'adjust_speed', arguments: '{"speed":2}' } }])).toEqual([]);
  });
});

describe('apply_edits crop description', () => {
  it('says crop size goes in width and height and names the vignette route', () => {
    const text = applyEditsToolDefinition.function.parameters.properties.edits.description;
    expect(text).toContain('crop_video size goes ONLY in width and height');
    expect(text).toContain('vignette');
  });
});

describe('eval executor', () => {
  it('bakes speed so a later range is in the current timeline, and lists crop fields on a bad crop', async () => {
    const ex = await import('../../evals/executor.mjs');
    const { ensureFixtures } = await import('../../evals/media.mjs').catch(() => ({}));
    const manifestPath = path.resolve('evals/fixtures/cache/manifest.json');
    if (!fs.existsSync(manifestPath)) return;
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eval-speed-'));
    const session = await ex.createSession({ manifest, fixture: 'clip3', task: {}, dir });
    const speed = await ex.executeTool(session, { name: 'adjust_speed', args: { speed: 0.5 } });
    expect(speed.ok).toBe(true);
    expect(ex.openClip(session).speed || 1).toBe(1);
    const crop = await ex.executeTool(session, { name: 'crop_video', args: { x: 0, y: 280, brightness: 720 } });
    expect(crop.ok).toBe(false);
    expect(crop.message).toContain('crop_video takes only: width, height, x, y');
  }, 120_000);
});

describe('repeated run_ffmpeg', () => {
  it('flags an identical run_ffmpeg that already succeeded', () => {
    const cmd = { command: 'ffmpeg -i input -vf vignette -c:a copy output.mp4' };
    const m = turn(['run_ffmpeg', cmd, { ok: true, message: 'FFmpeg wrote a new clip.' }]);
    const repeated = repeatedFailedCalls(m, [{ function: { name: 'run_ffmpeg', arguments: JSON.stringify(cmd) } }]);
    expect(repeated).toHaveLength(1);
    expect(repeatedCallMessage(repeated)).toContain('already ran successfully');
  });

  it('treats a run_ffmpeg result whose message starts with Failed as a failure', () => {
    const cmd = { command: 'ffmpeg -i input -vf nope output.mp4' };
    const m = turn(['run_ffmpeg', cmd, { message: 'Failed to run FFmpeg: no such filter' }]);
    expect(repeatedFailedCalls(m, [{ function: { name: 'run_ffmpeg', arguments: JSON.stringify(cmd) } }])).toHaveLength(1);
  });
});
