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

/**
 * Build the media list undo should walk. Rendered React state can lag a turn,
 * so the synchronous edit-history map fills in clips and parent ids. A parent
 * already in history keeps its real parentId — it is never rewritten to null.
 */
export function mediaForUndo({ rendered = [], history = [], lastEdit = null, removedIds = [] } = {}) {
  const removed = new Set(removedIds);
  const byId = new Map();
  const ingest = (item) => {
    if (!item || item.id == null || removed.has(item.id)) return;
    const prev = byId.get(item.id);
    const parentId = item.parentId ?? prev?.parentId ?? null;
    byId.set(item.id, {
      id: item.id,
      parentId,
      label: item.label || prev?.label || '',
    });
  };
  for (const item of rendered) ingest(item);
  const historyItems = history instanceof Map ? [...history.values()] : history;
  for (const item of historyItems) ingest(item);
  if (lastEdit?.resultId != null) ingest({ id: lastEdit.resultId, parentId: lastEdit.parentId ?? null });
  // If a parent is missing from both lists, recover it from history rather than inventing parentId: null.
  for (const item of [...byId.values()]) {
    if (item.parentId != null && !byId.has(item.parentId) && !removed.has(item.parentId)) {
      const known = history instanceof Map ? history.get(item.parentId) : historyItems.find(h => h.id === item.parentId);
      ingest(known || { id: item.parentId, parentId: null });
    }
  }
  return [...byId.values()];
}

/** Drop undo maps so a new project cannot inherit the previous project's history. */
export function resetEditUndoState({
  editHistoryRef = null,
  removedMediaIdsRef = null,
  lastEditRef = null,
} = {}) {
  if (editHistoryRef) editHistoryRef.current = new Map();
  if (removedMediaIdsRef) removedMediaIdsRef.current = new Set();
  if (lastEditRef) lastEditRef.current = null;
}

/** After undoing onto `restoreId`, the next undo should target that clip's own parent. */
export function lastEditAfterUndo(media, restoreId) {
  const list = Array.isArray(media) ? media : [];
  const restored = list.find(item => item.id === restoreId);
  if (!restored || restored.parentId == null) return null;
  return { resultId: restored.id, parentId: restored.parentId };
}

/** Apply one undo to a history snapshot; returns the next state for a chained undo. */
export function applyUndoStep({ media = [], history = media, activeId = null, lastEdit = null, targetId = null, removedIds = [] } = {}) {
  const snapshot = mediaForUndo({ rendered: media, history, lastEdit, removedIds });
  const undoId = targetId ?? (lastEdit?.resultId === activeId ? lastEdit.resultId : activeId);
  const plan = planUndoLastEdit({ media: snapshot, activeId, targetId: undoId });
  if (!plan.ok) return { ...plan, media: snapshot, activeId, lastEdit, removedIds };
  const nextRemoved = [...removedIds, ...plan.removeIds];
  const nextMedia = snapshot.filter(item => !plan.removeIds.includes(item.id));
  return {
    ok: true,
    restoreId: plan.restoreId,
    removeIds: plan.removeIds,
    media: nextMedia,
    activeId: plan.restoreId,
    lastEdit: lastEditAfterUndo(snapshot, plan.restoreId),
    removedIds: nextRemoved,
  };
}
