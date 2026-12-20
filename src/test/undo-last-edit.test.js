// True undo + the web chat undo_last_edit tool. Pure / mocked — no ffmpeg.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { planUndoLastEdit, applyUndoStep, mediaForUndo, lastEditAfterUndo } from '../editUndo.js';
import { webToolsFor, WEB_PROFILE } from '../server/v2.js';
import { UNDO_LAST_EDIT_TOOL_NAME, undoLastEditToolDefinition, mediaTypesForTool } from '../server/toolsSchema.js';
import { toolFunctions } from '../toolFunctions.js';
import { runClientTurn } from '../clientTurn.js';

describe('true undo planning', () => {
  const media = [
    { id: 1, parentId: null, label: 'original' },
    { id: 2, parentId: 1, label: 'black and white' },
    { id: 3, parentId: 2, label: 'trimmed' },
  ];

  it('restores the parent and removes the result plus anything derived from it', () => {
    expect(planUndoLastEdit({ media, activeId: 2 })).toEqual({
      ok: true, restoreId: 1, removeIds: [2, 3],
    });
  });

  it('undoes only the targeted result when asked for that clip', () => {
    expect(planUndoLastEdit({ media, targetId: 3 })).toEqual({
      ok: true, restoreId: 2, removeIds: [3],
    });
  });

  it('fails honestly on an original clip', () => {
    expect(planUndoLastEdit({ media, activeId: 1 })).toEqual({ ok: false, error: 'nothing_to_undo' });
  });

  it('keeps a restored clip\'s real parent so a second undo can walk the chain', () => {
    const history = new Map(media.map(item => [item.id, item]));
    const staleRendered = [{ id: 1, parentId: null, label: 'original' }];
    const first = applyUndoStep({
      media: staleRendered,
      history,
      activeId: 3,
      lastEdit: { resultId: 3, parentId: 2 },
    });
    expect(first).toMatchObject({ ok: true, restoreId: 2, activeId: 2 });
    expect(first.lastEdit).toEqual({ resultId: 2, parentId: 1 });

    const second = applyUndoStep({
      media: first.media,
      history: first.media,
      activeId: first.activeId,
      lastEdit: first.lastEdit,
      removedIds: first.removedIds,
    });
    expect(second).toMatchObject({ ok: true, restoreId: 1, activeId: 1 });
    expect(second.lastEdit).toBeNull();
  });

  it('does not rewrite a known parent to parentId null when the rendered list is stale', () => {
    const history = [
      { id: 1, parentId: null },
      { id: 2, parentId: 1 },
      { id: 3, parentId: 2 },
    ];
    const snapshot = mediaForUndo({
      rendered: [{ id: 1, parentId: null }],
      history,
      lastEdit: { resultId: 3, parentId: 2 },
    });
    expect(snapshot.find(item => item.id === 2)).toMatchObject({ id: 2, parentId: 1 });
    expect(lastEditAfterUndo(snapshot, 2)).toEqual({ resultId: 2, parentId: 1 });
  });
});

describe('undo_last_edit chat tool', () => {
  it('is offered to web chat for video, photo, and audio, and listed in toolsSchema', () => {
    expect(undoLastEditToolDefinition.function.name).toBe(UNDO_LAST_EDIT_TOOL_NAME);
    expect(mediaTypesForTool('undo_last_edit')).toEqual(['video', 'image', 'audio']);
    for (const mediaType of ['video', 'image', 'audio']) {
      expect(webToolsFor({ mediaType }).map(t => t.function.name)).toContain('undo_last_edit');
    }
    expect(WEB_PROFILE.guidance.join('\n')).toContain('undo_last_edit');
  });

  it('executes the project undo and restores the previous bytes', async () => {
    const previous = new Uint8Array([1, 1, 1]);
    const setVideoFileData = vi.fn();
    const addMessage = vi.fn();
    const project = {
      undoLastEdit: vi.fn(async () => ({
        ok: true,
        bytes: previous,
        message: 'Undid the last edit. The previous clip is active again, and the undone result was removed from Project Media.',
      })),
    };
    const result = await toolFunctions.undo_last_edit({}, new Uint8Array([2, 2, 2]), setVideoFileData, addMessage, project);
    expect(project.undoLastEdit).toHaveBeenCalled();
    expect(setVideoFileData).toHaveBeenCalledWith(previous);
    expect(result).toMatch(/Undid the last edit/);
    expect(result).toMatch(/removed from Project Media/);
  });

  it('fails honestly when there is nothing to undo', async () => {
    const setVideoFileData = vi.fn();
    const result = await toolFunctions.undo_last_edit(
      {},
      new Uint8Array([1]),
      setVideoFileData,
      vi.fn(),
      { undoLastEdit: async () => ({ ok: false, message: 'There is no edit to undo.' }) },
    );
    expect(result).toMatch(/^Failed to undo/);
    expect(result).toMatch(/Nothing was changed/);
    expect(setVideoFileData).not.toHaveBeenCalled();
  });
});

describe('client turn runs undo_last_edit through the project', () => {
  beforeEach(() => {
    global.URL.createObjectURL = vi.fn(() => 'mock-url');
  });

  it('calls project.undoLastEdit when the model asks to undo', async () => {
    const previous = new Uint8Array([7, 7, 7]);
    const undoLastEdit = vi.fn(async () => ({
      ok: true,
      bytes: previous,
      message: 'Undid the last edit. The previous clip is active again, and the undone result was removed from Project Media.',
    }));
    let working = new Uint8Array([8, 8, 8]);
    const messages = [{ role: 'user', content: 'make it black and white, then undo that', id: 1 }];
    const posts = [];
    const post = async (body) => {
      posts.push(body);
      if (posts.length === 1) {
        return {
          status: 'tool_calls',
          turnToken: 't1',
          messages: [
            { role: 'user', content: messages[0].content },
            { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'undo_last_edit', arguments: '{}' } }] },
          ],
          toolCalls: [{ id: 'c1', name: 'undo_last_edit', arguments: {} }],
        };
      }
      return { status: 'done', message: 'Undid the black and white look.' };
    };

    await runClientTurn({
      messages,
      videoFileData: working,
      post,
      ui: {
        setProcessing: () => {},
        setVideoFileData: (data) => { working = data; },
        addMessage: () => {},
        addAssistantMessage: () => 2,
        nextId: (() => { let n = 10; return () => n++; })(),
        project: { listClips: () => [], undoLastEdit },
      },
    });

    expect(undoLastEdit).toHaveBeenCalled();
    expect(working).toBe(previous);
    const toolMsg = messages.find(m => m.role === 'tool' && m.name === 'undo_last_edit');
    expect(toolMsg).toBeDefined();
    expect(JSON.parse(toolMsg.content).ok).toBe(true);
  });
});
