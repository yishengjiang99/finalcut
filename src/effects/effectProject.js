/**
 * In-memory effect ledger with undo/redo. The iOS editor uses the same
 * apply/clear rules on EditorProject; this is the server-side model the
 * Node tests (and any caller without a baked file) exercise.
 */
import { resolveApplyEffect, resolveClearEffect } from './effectModel.js';

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function blankClip(clip) {
  return {
    id: clip.id,
    kind: clip.kind || 'video',
    effects: [],
    gain: clip.gain ?? 1,
    fadeIn: clip.fadeIn ?? 0,
    fadeOut: clip.fadeOut ?? 0,
  };
}

export function createEffectProject({ clips = [], tracks = [] } = {}) {
  return {
    clips: clips.map(blankClip),
    tracks: tracks.map(track => ({ id: track.id, gain: track.gain ?? 1 })),
    undo: [],
    redo: [],
  };
}

function snapshot(project) {
  return { clips: clone(project.clips), tracks: clone(project.tracks) };
}

function restore(project, state) {
  project.clips = state.clips;
  project.tracks = state.tracks;
}

function remember(project) {
  project.undo.push(snapshot(project));
  project.redo = [];
}

function targetClips(project, target) {
  if (target.scope === 'project') return project.clips;
  if (target.scope === 'clip') {
    const clip = project.clips.find(item => item.id === target.clipId);
    if (!clip) {
      const error = new Error(`clip not found: ${target.clipId}`);
      error.code = 'clip_not_found';
      throw error;
    }
    return [clip];
  }
  return [];
}

function rangesOverlap(a, b) {
  if (!a || !b) return false;
  return a.start < b.end && b.start < a.end;
}

function effectMatches(entry, effectId, range) {
  if (effectId && entry.effect !== effectId) return false;
  if (!range) return true;
  // A ranged clear removes effects applied to an overlapping window.
  // An effect with no window covers the whole target and is left in place.
  return Boolean(entry.range) && rangesOverlap(entry.range, range);
}

function applyAudio(clip, resolved) {
  if (resolved.effect === 'volume') clip.gain = resolved.params.volume;
  else if (resolved.effect === 'fade') {
    if (resolved.params.type === 'in') clip.fadeIn = resolved.params.duration;
    else clip.fadeOut = resolved.params.duration;
  }
}

/**
 * Apply one resolved effect. Layered effects (everything except volume and
 * fade, which write the clip's gain / edge fades) are appended. Re-applying
 * volume or fade replaces that value.
 */
export function applyEffect(project, args) {
  const resolved = resolveApplyEffect(args);
  remember(project);
  if (resolved.target.scope === 'track') {
    if (resolved.effect !== 'volume') {
      project.undo.pop();
      const error = new Error('only volume can target a track');
      error.code = 'invalid_arguments';
      throw error;
    }
    const track = project.tracks.find(item => item.id === resolved.target.trackId);
    if (!track) {
      project.undo.pop();
      const error = new Error(`track not found: ${resolved.target.trackId}`);
      error.code = 'audio_track_not_found';
      throw error;
    }
    track.gain = resolved.params.volume;
    return { ...resolved, appliedTo: [track.id] };
  }
  const clips = targetClips(project, resolved.target);
  if (!clips.length) {
    project.undo.pop();
    const error = new Error('nothing to apply the effect to');
    error.code = 'invalid_arguments';
    throw error;
  }
  for (const clip of clips) {
    if (resolved.effect === 'volume' || resolved.effect === 'fade') applyAudio(clip, resolved);
    const entry = {
      effect: resolved.effect,
      params: { ...resolved.params },
      range: resolved.range ? { ...resolved.range } : null,
    };
    const existing = clip.effects.findIndex(item => item.effect === resolved.effect && !item.range && !entry.range);
    if ((resolved.effect === 'volume' || resolved.effect === 'fade') && existing >= 0) clip.effects[existing] = entry;
    else clip.effects.push(entry);
  }
  return { ...resolved, appliedTo: clips.map(clip => clip.id) };
}

export function clearEffect(project, args) {
  const resolved = resolveClearEffect(args);
  remember(project);
  const touched = [];
  if (resolved.target.scope === 'track') {
    const track = project.tracks.find(item => item.id === resolved.target.trackId);
    if (!track) {
      project.undo.pop();
      const error = new Error(`track not found: ${resolved.target.trackId}`);
      error.code = 'audio_track_not_found';
      throw error;
    }
    if (!resolved.effect || resolved.effect === 'volume') {
      track.gain = 1;
      touched.push(track.id);
    }
    return { ...resolved, clearedFrom: touched };
  }
  const clips = targetClips(project, resolved.target);
  if (resolved.target.scope === 'project' && !resolved.range && (!resolved.effect || resolved.effect === 'volume')) {
    for (const track of project.tracks) track.gain = 1;
  }
  for (const clip of clips) {
    const before = clip.effects.length + clip.gain + clip.fadeIn + clip.fadeOut;
    clip.effects = clip.effects.filter(entry => !effectMatches(entry, resolved.effect, resolved.range));
    if (!resolved.range && (!resolved.effect || resolved.effect === 'volume')) clip.gain = 1;
    if (!resolved.range && (!resolved.effect || resolved.effect === 'fade')) {
      clip.fadeIn = 0;
      clip.fadeOut = 0;
    }
    const after = clip.effects.length + clip.gain + clip.fadeIn + clip.fadeOut;
    if (before !== after || clip.effects.length === 0) touched.push(clip.id);
  }
  return { ...resolved, clearedFrom: touched };
}

export function undoEffects(project) {
  const previous = project.undo.pop();
  if (!previous) return false;
  project.redo.push(snapshot(project));
  restore(project, previous);
  return true;
}

export function redoEffects(project) {
  const next = project.redo.pop();
  if (!next) return false;
  project.undo.push(snapshot(project));
  restore(project, next);
  return true;
}
