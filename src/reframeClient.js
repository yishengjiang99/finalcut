// Client helpers for Phase D intelligent reframing in the web editor.
// Presets and safe-area insets match src/server/reframeKeyframes.js. Planning
// is pure; applying a crop goes through an injected executor so unit tests
// never spawn ffmpeg.

import {
  PLATFORM_SAFE_AREAS,
  REFRAME_KEYFRAME_ASPECTS,
  REFRAME_KEYFRAME_OUTPUTS,
  observationsFromMediaIndex,
  planReframeKeyframes,
} from './server/reframeKeyframes.js';
import { createSkillsDirectorClient } from './skillsDirectorClient.js';

export const DEFAULT_REFRAME_PRESET = '9:16';

export const REFRAME_ASPECT_PRESETS = Object.freeze([
  Object.freeze({
    id: '9:16',
    label: '9:16 Vertical',
    shortLabel: '9:16',
    hint: 'TikTok / Reels / Shorts',
    width: REFRAME_KEYFRAME_ASPECTS['9:16'].width,
    height: REFRAME_KEYFRAME_ASPECTS['9:16'].height,
    output: REFRAME_KEYFRAME_OUTPUTS['9:16'],
  }),
  Object.freeze({
    id: '1:1',
    label: '1:1 Square',
    shortLabel: '1:1',
    hint: 'Square feed posts',
    width: REFRAME_KEYFRAME_ASPECTS['1:1'].width,
    height: REFRAME_KEYFRAME_ASPECTS['1:1'].height,
    output: REFRAME_KEYFRAME_OUTPUTS['1:1'],
  }),
  Object.freeze({
    id: '4:5',
    label: '4:5 Portrait',
    shortLabel: '4:5',
    hint: 'Instagram portrait feed',
    width: REFRAME_KEYFRAME_ASPECTS['4:5'].width,
    height: REFRAME_KEYFRAME_ASPECTS['4:5'].height,
    output: REFRAME_KEYFRAME_OUTPUTS['4:5'],
  }),
  Object.freeze({
    id: '16:9',
    label: '16:9 Landscape',
    shortLabel: '16:9',
    hint: 'YouTube / landscape',
    width: REFRAME_KEYFRAME_ASPECTS['16:9'].width,
    height: REFRAME_KEYFRAME_ASPECTS['16:9'].height,
    output: REFRAME_KEYFRAME_OUTPUTS['16:9'],
  }),
]);

const PRESET_BY_ID = new Map(REFRAME_ASPECT_PRESETS.map((preset) => [preset.id, preset]));

export function isReframePreset(value) {
  return PRESET_BY_ID.has(String(value || ''));
}

export function reframePreset(value) {
  return PRESET_BY_ID.get(String(value || '')) || PRESET_BY_ID.get(DEFAULT_REFRAME_PRESET);
}

/**
 * Visible picture rect inside an element that uses object-fit: contain.
 * Coordinates are relative to the element's content box.
 */
export function containedMediaRect(box = {}, media = {}) {
  const boxWidth = Number(box.width);
  const boxHeight = Number(box.height);
  const mediaWidth = Number(media.width);
  const mediaHeight = Number(media.height);
  if (!(boxWidth > 0) || !(boxHeight > 0) || !(mediaWidth > 0) || !(mediaHeight > 0)) return null;
  const scale = Math.min(boxWidth / mediaWidth, boxHeight / mediaHeight);
  const width = mediaWidth * scale;
  const height = mediaHeight * scale;
  return {
    left: (boxWidth - width) / 2,
    top: (boxHeight - height) / 2,
    width,
    height,
  };
}

function videoAspectSize(root, fallbackEl) {
  const video = root?.querySelector?.('video');
  if (video && video.videoWidth > 0 && video.videoHeight > 0) {
    return { width: video.videoWidth, height: video.videoHeight };
  }
  if (!fallbackEl) return { width: 0, height: 0 };
  if (fallbackEl.tagName === 'CANVAS') {
    return { width: fallbackEl.width || 0, height: fallbackEl.height || 0 };
  }
  if (fallbackEl.tagName === 'VIDEO') {
    return { width: fallbackEl.videoWidth || 0, height: fallbackEl.videoHeight || 0 };
  }
  if (fallbackEl.tagName === 'IMG') {
    return { width: fallbackEl.naturalWidth || 0, height: fallbackEl.naturalHeight || 0 };
  }
  return { width: 0, height: 0 };
}

function objectFitOf(el) {
  if (!el || typeof getComputedStyle !== 'function') return 'contain';
  try {
    return getComputedStyle(el).objectFit || 'contain';
  } catch {
    return 'contain';
  }
}

/**
 * Overlay box for the displayed video picture, relative to `root`.
 * Uses the expanded player canvas (not the control strip) and the
 * `<video>` element's videoWidth/videoHeight aspect ratio.
 */
export function measureSafeAreaBox(root) {
  if (!root || typeof root.querySelector !== 'function') return null;
  const canvas = root.querySelector('canvas');
  const video = root.querySelector('video');
  const picture = (canvas && canvas.getBoundingClientRect().width > 2)
    ? canvas
    : (video && video.getBoundingClientRect().width > 2 ? video : null)
      || root.querySelector('img.preview-stage-still')
      || root.querySelector('img');
  if (!picture || typeof picture.getBoundingClientRect !== 'function') return null;
  const rootRect = root.getBoundingClientRect();
  const mediaRect = picture.getBoundingClientRect();
  if (!(mediaRect.width > 0) || !(mediaRect.height > 0)) return null;
  const fit = objectFitOf(picture);
  const intrinsic = videoAspectSize(root, picture);
  const content = fit === 'cover'
    ? { left: 0, top: 0, width: mediaRect.width, height: mediaRect.height }
    : containedMediaRect(mediaRect, intrinsic) || { left: 0, top: 0, width: mediaRect.width, height: mediaRect.height };
  let height = content.height;
  const seek = root.querySelector('input[aria-label="Seek"]');
  if (seek && typeof seek.getBoundingClientRect === 'function') {
    const seekTop = seek.getBoundingClientRect().top - rootRect.top;
    const pictureTop = mediaRect.top - rootRect.top + content.top;
    if (seekTop > pictureTop && seekTop < pictureTop + height) {
      height = seekTop - pictureTop;
    }
  }
  return {
    left: mediaRect.left - rootRect.left + content.left,
    top: mediaRect.top - rootRect.top + content.top,
    width: content.width,
    height,
  };
}

export function safeAreaMargins(preset = DEFAULT_REFRAME_PRESET) {
  const key = isReframePreset(preset) ? preset : DEFAULT_REFRAME_PRESET;
  const inset = PLATFORM_SAFE_AREAS[key] || PLATFORM_SAFE_AREAS['9:16'];
  return { top: inset.top, bottom: inset.bottom, left: inset.left, right: inset.right };
}

export function isVideoClip({ mimeType, isAudio } = {}) {
  if (isAudio) return false;
  const mime = String(mimeType || '').toLowerCase();
  if (mime.startsWith('audio/') || mime.startsWith('image/')) return false;
  return mime.startsWith('video/') || mime === '';
}

export function applyReframeDisabledReason({ busy = false, isVideo = false, hasClip = false } = {}) {
  if (!hasClip) return 'Add a video clip to reframe.';
  if (!isVideo) return 'Reframe works on video clips. Select a video, not audio or a photo.';
  if (busy) return 'Wait for the current edit to finish before reframing.';
  return '';
}

export function friendlyReframeError(error, fallback = 'Could not reframe this clip. Nothing was changed.') {
  const code = error?.code;
  const message = typeof error === 'string' ? error : (error?.message || '');
  if (code === 'skipped_by_user' || /chose not to upload|declined/i.test(message)) {
    return 'Reframe needs a quick subject scan, and the upload was skipped. Nothing was changed.';
  }
  if (code === 'needs_video' || /video clip/i.test(message)) {
    return 'Reframe works on video clips. Select a video, then try again.';
  }
  if (code === 'busy') return 'Wait for the current edit to finish before reframing.';
  if (code === 'unauthenticated' || /sign in/i.test(message)) {
    return 'Sign in to plan a subject-tracked reframe, then try again.';
  }
  if (/network|failed to fetch|offline/i.test(message)) {
    return 'Could not reach the reframe planner. Check the connection and try again. Nothing was changed.';
  }
  if (message && !/[{[]/.test(message) && message.length < 180) return message;
  return fallback;
}

export function buildReframePrompt(preset = DEFAULT_REFRAME_PRESET) {
  const chosen = reframePreset(preset);
  if (chosen.id === '9:16') {
    return 'Reframe this video to 9:16 Vertical for TikTok, Reels, and Shorts. Crop to fill the frame with no black bars, keep the main subject in frame, and leave the platform HUD zones clear.';
  }
  if (chosen.id === '1:1') {
    return 'Reframe this video to 1:1 Square. Crop to fill the frame with no black bars and keep the main subject in frame.';
  }
  if (chosen.id === '4:5') {
    return 'Reframe this video to 4:5 Portrait for an Instagram feed post. Crop to fill the frame with no black bars and keep the main subject in frame.';
  }
  return 'Reframe this video to 16:9 Landscape. Crop to fill the frame with no black bars and keep the main subject in frame.';
}

export function observationsForPlan(mediaIndex, sourceWidth, sourceHeight) {
  return observationsFromMediaIndex(mediaIndex, sourceWidth, sourceHeight).map((obs) => ({
    time: obs.time,
    subjectId: obs.subjectId,
    id: obs.evidenceId,
    kind: obs.kind,
    confidence: obs.confidence,
    box: obs.box,
  }));
}

export function planLocalReframe({
  preset = DEFAULT_REFRAME_PRESET,
  sourceWidth,
  sourceHeight,
  mediaIndex = null,
  observations = null,
  safeArea = true,
  duration = 0,
} = {}) {
  const chosen = reframePreset(preset);
  return planReframeKeyframes({
    preset: chosen.id,
    sourceWidth,
    sourceHeight,
    mediaIndex: mediaIndex || undefined,
    observations: Array.isArray(observations) ? observations : undefined,
    safeArea: safeArea ? true : false,
    duration,
  });
}

export function buildReframeApplyArgs({
  preset = DEFAULT_REFRAME_PRESET,
  sourceWidth,
  sourceHeight,
  observations = [],
  safeArea = true,
  duration = 0,
} = {}) {
  const chosen = reframePreset(preset);
  // Tracking options keep 16:9 on the Phase D planner path. Bare preset "16:9"
  // is rejected by the iOS reframe_video center-crop helper.
  return {
    preset: chosen.id,
    sourceWidth,
    sourceHeight,
    observations: Array.isArray(observations) ? observations : [],
    safeArea: Boolean(safeArea),
    duration,
  };
}

function defaultSkillsClient() {
  return createSkillsDirectorClient();
}

/**
 * Plan a reframe through the Phase H skill when it is reachable, otherwise
 * the local Phase D planner. Never throws for missing observations.
 */
export async function requestReframePlan({
  preset = DEFAULT_REFRAME_PRESET,
  sourceWidth,
  sourceHeight,
  mediaIndex = null,
  safeArea = true,
  duration = 0,
  client = null,
} = {}) {
  const chosen = reframePreset(preset);
  const local = () => planLocalReframe({
    preset: chosen.id,
    sourceWidth,
    sourceHeight,
    mediaIndex,
    safeArea,
    duration,
  });

  if (mediaIndex && client !== false) {
    try {
      const skills = client || defaultSkillsClient();
      const invoked = await skills.invokeSkill('plan_intelligent_reframe', {
        mediaIndex,
        sourceWidth,
        sourceHeight,
        preset: chosen.id,
        safeArea: safeArea ? true : false,
        duration,
      });
      const plan = invoked?.result?.plan || invoked?.plan;
      if (plan && Array.isArray(plan.keyframes)) {
        return { plan, source: 'skill' };
      }
    } catch {
      // Local planner is the fallback when the skill endpoint is unavailable.
    }
  }
  return { plan: local(), source: 'local' };
}

export async function applyIntelligentReframe({
  bytes,
  mimeType,
  filename = 'clip',
  preset = DEFAULT_REFRAME_PRESET,
  safeArea = true,
  busy = false,
  isVideo = true,
  loadIndex,
  analyzeClip,
  probeSize,
  processReframe,
  planRemote = true,
  client = null,
  setVideoFileData,
  addMessage,
} = {}) {
  if (busy) {
    const error = new Error(applyReframeDisabledReason({ busy: true, isVideo: true, hasClip: true }));
    error.code = 'busy';
    throw error;
  }
  if (!bytes) {
    const error = new Error('Add a video clip to reframe.');
    error.code = 'needs_video';
    throw error;
  }
  if (!isVideo || !isVideoClip({ mimeType })) {
    const error = new Error(applyReframeDisabledReason({ isVideo: false, hasClip: true }));
    error.code = 'needs_video';
    throw error;
  }
  if (typeof probeSize !== 'function' || typeof processReframe !== 'function') {
    const error = new Error('Reframe is not ready in this editor session.');
    error.code = 'unavailable';
    throw error;
  }

  const size = await probeSize(bytes, mimeType);
  const sourceWidth = Number(size?.width);
  const sourceHeight = Number(size?.height);
  if (!(sourceWidth >= 2) || !(sourceHeight >= 2)) {
    throw new Error('Could not read this clip’s frame size. Nothing was changed.');
  }

  let mediaIndex = null;
  let scanNote = '';
  try {
    if (typeof loadIndex === 'function') mediaIndex = await loadIndex(bytes);
    if (!mediaIndex && typeof analyzeClip === 'function') {
      mediaIndex = await analyzeClip({ bytes, mimeType, filename });
    }
  } catch (error) {
    if (error?.code === 'skipped_by_user') {
      scanNote = ' Subject scan was skipped, so this is a centered crop.';
    } else {
      scanNote = ' Subject scan was unavailable, so this is a centered crop.';
    }
    mediaIndex = null;
  }

  const duration = Number(mediaIndex?.durationSeconds) || 0;
  const observations = observationsForPlan(mediaIndex, sourceWidth, sourceHeight);
  // The executor re-plans from these same observations, so the summary must
  // describe that local plan rather than a remote skill preview.
  const appliedPlan = planLocalReframe({
    preset,
    sourceWidth,
    sourceHeight,
    observations,
    safeArea,
    duration,
  });
  if (planRemote && mediaIndex) {
    await requestReframePlan({
      preset,
      sourceWidth,
      sourceHeight,
      mediaIndex,
      safeArea,
      duration,
      client,
    });
  }
  const args = buildReframeApplyArgs({
    preset,
    sourceWidth,
    sourceHeight,
    observations,
    safeArea,
    duration,
  });
  const data = await processReframe(args, bytes, mimeType);
  if (!data) throw new Error('The reframe did not return a clip. Nothing was changed.');

  if (typeof setVideoFileData === 'function') setVideoFileData(data);
  const chosen = reframePreset(preset);
  const tracked = appliedPlan.mode === 'tracked';
  const summary = tracked
    ? `Reframed to ${chosen.label} (${chosen.hint}) and kept the subject in frame.`
    : `Reframed to ${chosen.label} (${chosen.hint}).${scanNote || ' No subject was tracked, so the crop is centered.'}`;
  if (typeof addMessage === 'function') {
    const resultType = String(mimeType || 'video/mp4').split(';')[0].trim() || 'video/mp4';
    addMessage({
      text: `Processed video (reframed to ${chosen.id}):\n${summary}`,
      videoUrl: URL.createObjectURL(new Blob([data], { type: resultType })),
      mimeType: resultType,
    });
  }
  return { ok: true, plan: appliedPlan, source: 'local', bytes: data, summary };
}
