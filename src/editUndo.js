// True undo for the web editor: restore the clip the last edit was made from
// and drop the result clip (and anything derived from it) from Project Media.

/**
 * Plan an undo of `targetId` (defaults to the active clip).
 * @returns {{ ok: true, restoreId: number, removeIds: number[] } | { ok: false, error: string }}
 */
export function planUndoLastEdit({ media = [], activeId = null, targetId = null } = {}) {
  const list = Array.isArray(media) ? media : [];
  const undoId = targetId ?? activeId;
  if (undoId == null) return { ok: false, error: 'nothing_to_undo' };
  const target = list.find(item => item.id === undoId);
  if (!target) return { ok: false, error: 'nothing_to_undo' };
  if (target.parentId == null) return { ok: false, error: 'nothing_to_undo' };
  const parent = list.find(item => item.id === target.parentId);
  if (!parent) return { ok: false, error: 'parent_missing' };

  const remove = new Set([target.id]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const item of list) {
      if (item.parentId != null && remove.has(item.parentId) && !remove.has(item.id)) {
        remove.add(item.id);
        grew = true;
      }
    }
  }
  return { ok: true, restoreId: parent.id, removeIds: [...remove] };
}

export function undoFailureMessage(error) {
  if (error === 'parent_missing') return 'The clip this edit was made from is no longer in the project';
  return 'There is no edit to undo.';
}
