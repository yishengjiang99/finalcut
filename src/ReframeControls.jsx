import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_REFRAME_PRESET,
  REFRAME_ASPECT_PRESETS,
  applyIntelligentReframe,
  applyReframeDisabledReason,
  friendlyReframeError,
  isVideoClip,
  measureSafeAreaBox,
  reframePreset,
  safeAreaMargins,
} from './reframeClient.js';
import {
  ensureClipVisionIndex,
  loadClipMediaIndex,
  probeClipFrameSize,
  runReframeVideo,
} from './toolFunctions.js';
import './ReframeControls.css';

export function SafeAreaOverlay({
  visible = false,
  preset = DEFAULT_REFRAME_PRESET,
} = {}) {
  const overlayRef = useRef(null);
  const [box, setBox] = useState(null);

  useEffect(() => {
    if (!visible) {
      setBox(null);
      return undefined;
    }
    const root = overlayRef.current?.parentElement;
    if (!root) return undefined;

    const update = () => {
      const next = measureSafeAreaBox(root);
      setBox((prev) => {
        if (!next) return null;
        if (prev
          && Math.abs(prev.left - next.left) < 0.5
          && Math.abs(prev.top - next.top) < 0.5
          && Math.abs(prev.width - next.width) < 0.5
          && Math.abs(prev.height - next.height) < 0.5) {
          return prev;
        }
        return next;
      });
    };

    update();
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(update) : null;
    observer?.observe(root);
    const media = root.querySelector('canvas, video, img');
    if (media) observer?.observe(media);
    const canvas = root.querySelector('canvas');
    if (canvas) observer?.observe(canvas);
    const mutations = typeof MutationObserver === 'function' ? new MutationObserver(update) : null;
    mutations?.observe(root, { childList: true, subtree: true });
    const video = root.querySelector('video');
    video?.addEventListener('loadedmetadata', update);
    video?.addEventListener('loadeddata', update);
    window.addEventListener('resize', update);
    const timer = window.setInterval(update, 400);
    return () => {
      observer?.disconnect();
      mutations?.disconnect();
      video?.removeEventListener('loadedmetadata', update);
      video?.removeEventListener('loadeddata', update);
      window.removeEventListener('resize', update);
      window.clearInterval(timer);
    };
  }, [visible, preset]);

  if (!visible) return null;
  const inset = safeAreaMargins(preset);
  const chosen = reframePreset(preset);
  const placed = box && box.width > 0 && box.height > 0;
  return (
    <div
      ref={overlayRef}
      className="safe-area-overlay"
      data-testid="safe-area-overlay"
      data-preset={chosen.id}
      aria-hidden="true"
      style={{
        pointerEvents: 'none',
        ...(placed ? {
          left: `${box.left}px`,
          top: `${box.top}px`,
          width: `${box.width}px`,
          height: `${box.height}px`,
          right: 'auto',
          bottom: 'auto',
        } : { visibility: 'hidden' }),
      }}
    >
      <div className="safe-area-band safe-area-top" style={{ height: `${inset.top * 100}%` }} />
      <div className="safe-area-band safe-area-bottom" style={{ height: `${inset.bottom * 100}%` }} />
      <div
        className="safe-area-band safe-area-left"
        style={{ width: `${inset.left * 100}%`, top: `${inset.top * 100}%`, bottom: `${inset.bottom * 100}%` }}
      />
      <div
        className="safe-area-band safe-area-right"
        style={{ width: `${inset.right * 100}%`, top: `${inset.top * 100}%`, bottom: `${inset.bottom * 100}%` }}
      />
      <div
        className="safe-area-frame"
        style={{
          top: `${inset.top * 100}%`,
          bottom: `${inset.bottom * 100}%`,
          left: `${inset.left * 100}%`,
          right: `${inset.right * 100}%`,
        }}
      />
    </div>
  );
}

async function defaultApply(args) {
  return applyIntelligentReframe({
    ...args,
    loadIndex: args.loadIndex || loadClipMediaIndex,
    analyzeClip: args.analyzeClip || ensureClipVisionIndex,
    probeSize: args.probeSize || probeClipFrameSize,
    processReframe: args.processReframe || runReframeVideo,
  });
}

/**
 * Compact Reframe controls: aspect presets, Safe Areas overlay toggle, and
 * 1-click Apply Reframe. Overlay rendering stays in SafeAreaOverlay so the
 * preview can host a non-interactive guide.
 */
export default function ReframeControls({
  bytes = null,
  mimeType = '',
  label = '',
  isAudio = false,
  busy = false,
  resetKey = 0,
  showSafeAreas = false,
  onShowSafeAreasChange,
  onPresetChange,
  onBusyChange,
  applyReframe = defaultApply,
  setVideoFileData,
  addMessage,
  loadIndex,
  analyzeClip,
  probeSize,
  processReframe,
} = {}) {
  const [preset, setPreset] = useState(DEFAULT_REFRAME_PRESET);
  const [safeAreas, setSafeAreas] = useState(Boolean(showSafeAreas));
  const [applying, setApplying] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');

  const hasClip = Boolean(bytes);
  const video = isVideoClip({ mimeType, isAudio });
  const blocked = applyReframeDisabledReason({
    busy: busy || applying,
    isVideo: video,
    hasClip,
  });
  const chosen = useMemo(() => reframePreset(preset), [preset]);

  useEffect(() => {
    setPreset(DEFAULT_REFRAME_PRESET);
    setSafeAreas(false);
    setApplying(false);
    setStatus('');
    setError('');
    if (typeof onShowSafeAreasChange === 'function') onShowSafeAreasChange(false);
    if (typeof onPresetChange === 'function') onPresetChange(DEFAULT_REFRAME_PRESET);
    if (typeof onBusyChange === 'function') onBusyChange(false);
    // Reset is driven by a new project, not by callback identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  useEffect(() => {
    setSafeAreas(Boolean(showSafeAreas));
  }, [showSafeAreas]);

  const selectPreset = (id) => {
    setPreset(id);
    setStatus('');
    setError('');
    if (typeof onPresetChange === 'function') onPresetChange(id);
  };

  const toggleSafeAreas = () => {
    const next = !safeAreas;
    setSafeAreas(next);
    if (typeof onShowSafeAreasChange === 'function') onShowSafeAreasChange(next);
  };

  const apply = async () => {
    if (blocked) return;
    setApplying(true);
    setError('');
    setStatus('Reframing…');
    if (typeof onBusyChange === 'function') onBusyChange(true);
    try {
      const result = await applyReframe({
        bytes,
        mimeType,
        filename: label || 'clip',
        preset,
        safeArea: true,
        busy: false,
        isVideo: video,
        setVideoFileData,
        addMessage,
        loadIndex,
        analyzeClip,
        probeSize,
        processReframe,
      });
      setStatus(result?.summary || `Reframed to ${chosen.label}.`);
    } catch (err) {
      setStatus('');
      setError(friendlyReframeError(err));
    } finally {
      setApplying(false);
      if (typeof onBusyChange === 'function') onBusyChange(false);
    }
  };

  return (
    <div className="reframe-controls" data-testid="reframe-controls">
      <div className="reframe-controls-row">
        <span className="reframe-controls-label">Reframe</span>
        <div className="reframe-presets" role="group" aria-label="Target aspect ratio">
          {REFRAME_ASPECT_PRESETS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`chip-btn${preset === item.id ? ' on' : ''}`}
              aria-pressed={preset === item.id}
              title={`${item.label} · ${item.hint}`}
              disabled={busy || applying}
              onClick={() => selectPreset(item.id)}
            >
              {item.shortLabel}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={`chip-btn${safeAreas ? ' on' : ''}`}
          aria-pressed={safeAreas}
          title="Show platform HUD safe areas on the preview"
          disabled={busy || applying}
          onClick={toggleSafeAreas}
        >
          Safe Areas
        </button>
        <button
          type="button"
          className="chip-btn primary"
          data-testid="apply-reframe"
          disabled={Boolean(blocked)}
          title={blocked || `Apply ${chosen.label} subject-tracked reframe`}
          onClick={apply}
        >
          {applying ? 'Reframing…' : 'Apply Reframe'}
        </button>
      </div>
      <p className="reframe-hint">
        {blocked && !applying ? blocked : `${chosen.label} · ${chosen.hint}`}
      </p>
      {status && <p className="reframe-status" role="status">{status}</p>}
      {error && <p className="reframe-error" role="alert">{error}</p>}
    </div>
  );
}
