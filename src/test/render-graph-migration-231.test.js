import { describe, it, expect } from 'vitest';
import { migrateSingleChainToRenderGraph } from '../server/renderGraphCompiler.js';
import { validateRenderGraph } from '../server/renderGraph.js';
import { invokeEditingSkill } from '../server/editingSkills.js';

const input = { id: 'in0', path: 'clip.mp4', duration: 10, hasAudio: true, width: 1280, height: 720 };

describe('#231 migration must fail loudly on unrepresentable steps', () => {
  it('throws with a dropped-steps list for remove_range instead of rendering the uncut clip', () => {
    let caught = null;
    try {
      migrateSingleChainToRenderGraph({
        input,
        plan: {
          steps: [
            { id: 's1', tool: 'trim_video', arguments: { start: 0, end: 10 } },
            { id: 's2', tool: 'remove_range', arguments: { start: 3, end: 5 } },
          ],
        },
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).not.toBeNull();
    expect(caught.code).toBe('migration_dropped_steps');
    expect(caught.droppedSteps).toEqual([{ index: 1, tool: 'remove_range' }]);
    expect(caught.message).toMatch(/remove_range/);
  });

  it('names every dropped step (resize_video, concat_videos) in one error', () => {
    let caught = null;
    try {
      migrateSingleChainToRenderGraph({
        input,
        steps: [
          { tool: 'resize_video', arguments: { width: 720, height: 1280 } },
          { tool: 'concat_videos', arguments: {} },
        ],
      });
    } catch (error) {
      caught = error;
    }
    expect(caught?.droppedSteps).toEqual([
      { index: 0, tool: 'resize_video' },
      { index: 1, tool: 'concat_videos' },
    ]);
  });

  it('still migrates fully representable specs', () => {
    const graph = migrateSingleChainToRenderGraph({
      input,
      plan: {
        steps: [
          { id: 's1', tool: 'trim_video', arguments: { start: 1, end: 7 } },
          { id: 's2', tool: 'add_text', arguments: { text: 'HI', x: 10, y: 10 } },
        ],
      },
    });
    expect(validateRenderGraph(graph).ok).toBe(true);
  });

  it('the compose_render_graph skill surfaces the failure as a result, not a silent ok', async () => {
    const res = await invokeEditingSkill('compose_render_graph', {
      action: 'migrate',
      spec: {
        input,
        steps: [{ tool: 'remove_range', arguments: { start: 3, end: 5 } }],
      },
    }, {});
    expect(res.ok).toBe(false);
    expect(res.code).toBe('migration_dropped_steps');
    expect(res.droppedSteps).toEqual([{ index: 0, tool: 'remove_range' }]);
  });
});
