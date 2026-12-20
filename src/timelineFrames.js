// Filmstrip thumbnail generation with a generation counter so a slow grab from
// the previous clip can never paint onto the newly selected clip.

export function createFrameGeneration() {
  let current = 0;
  return {
    /** Start a new generation and return its token. Call when the active clip changes. */
    next() {
      current += 1;
      return current;
    },
    current() {
      return current;
    },
    isCurrent(token) {
      return token === current;
    },
    /** Invalidate in-flight work without starting a replacement grab. */
    abort() {
      current += 1;
      return current;
    },
  };
}

/** True when this async thumbnail batch still belongs to the clip on screen. */
export function shouldApplyFrames(token, generation, { aborted = false } = {}) {
  if (aborted) return false;
  if (generation == null) return false;
  if (typeof generation.isCurrent === 'function') return generation.isCurrent(token);
  return token === generation;
}

/**
 * Apply frames only if the token is still current. Returns the frames that
 * should be shown (empty when the result is stale).
 */
export function framesForGeneration(token, generation, frames, options) {
  return shouldApplyFrames(token, generation, options) ? (frames || []) : [];
}

/** Immediate reset used when switching clips, before the next grab finishes. */
export function clearedFilmstrip() {
  return { frames: [], duration: 0, playhead: 0, sel: { start: 0, end: 0 } };
}
