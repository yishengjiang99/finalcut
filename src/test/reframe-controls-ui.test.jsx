// Intelligent Reframe UI: aspect presets, Safe Areas overlay, Apply Reframe
// dispatch, busy gating, and non-video clip disabling.
// Pure/mocked — this file never shells out to ffmpeg via child_process.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PLATFORM_SAFE_AREAS } from '../server/reframeKeyframes.js';
import { buildVisualFilter as wasmFilter } from '../wasm/ops/process.js';
import {
  DEFAULT_REFRAME_PRESET,
  REFRAME_ASPECT_PRESETS,
  applyIntelligentReframe,
  applyReframeDisabledReason,
  buildReframeApplyArgs,
  buildReframePrompt,
  containedMediaRect,
  friendlyReframeError,
  isVideoClip,
  measureSafeAreaBox,
  planLocalReframe,
  requestReframePlan,
  safeAreaMargins,
} from '../reframeClient.js';

vi.mock('../toolFunctions.js', () => ({
  ensureClipVisionIndex: vi.fn(),
  loadClipMediaIndex: vi.fn(),
  probeClipFrameSize: vi.fn(),
  runReframeVideo: vi.fn(),
}));

import ReframeControls, { SafeAreaOverlay } from '../ReframeControls.jsx';

const VIDEO_BYTES = new Uint8Array([1, 2, 3, 4]);

function renderControls(props = {}) {
  return render(
    <ReframeControls
      bytes={VIDEO_BYTES}
      mimeType="video/mp4"
      label="clip.mp4"
      applyReframe={props.applyReframe || vi.fn(async () => ({ summary: 'Reframed to 9:16 Vertical (TikTok / Reels / Shorts) and kept the subject in frame.' }))}
      {...props}
    />,
  );
}

describe('reframeClient presets and safe areas', () => {
  it('defines the four social aspect presets', () => {
    expect(REFRAME_ASPECT_PRESETS.map((item) => item.id)).toEqual(['9:16', '1:1', '4:5', '16:9']);
    expect(REFRAME_ASPECT_PRESETS[0].hint).toMatch(/TikTok/);
    expect(DEFAULT_REFRAME_PRESET).toBe('9:16');
  });

  it('computes the letterboxed content rect for a 16:9 source in a wider box', () => {
    expect(containedMediaRect(
      { width: 920, height: 270 },
      { width: 1920, height: 1080 },
    )).toEqual({
      left: 220,
      top: 0,
      width: 480,
      height: 270,
    });
  });

  it('places the safe-area box on the visible 16:9 picture, not the full preview chrome', () => {
    const root = document.createElement('div');
    const video = document.createElement('video');
    Object.defineProperty(video, 'videoWidth', { value: 1920 });
    Object.defineProperty(video, 'videoHeight', { value: 1080 });
    video.getBoundingClientRect = () => ({ left: 100, top: 50, width: 1, height: 1, right: 101, bottom: 51 });
    const canvas = document.createElement('canvas');
    canvas.width = 1920;
    canvas.height = 1080;
    canvas.style.objectFit = 'contain';
    root.appendChild(video);
    root.appendChild(canvas);
    document.body.appendChild(root);
    root.getBoundingClientRect = () => ({ left: 100, top: 50, width: 920, height: 318, right: 1020, bottom: 368 });
    canvas.getBoundingClientRect = () => ({ left: 100, top: 50, width: 920, height: 270, right: 1020, bottom: 320 });
    const seek = document.createElement('input');
    seek.setAttribute('aria-label', 'Seek');
    seek.getBoundingClientRect = () => ({ left: 110, top: 292, width: 900, height: 22, right: 1010, bottom: 314 });
    root.appendChild(seek);
    expect(measureSafeAreaBox(root)).toEqual({
      left: 220,
      top: 0,
      width: 480,
      height: 270,
    });
    root.remove();
  });

  it('uses Phase D platform HUD insets, including TikTok/Reels top bottom and right zones', () => {
    expect(safeAreaMargins('9:16')).toEqual(PLATFORM_SAFE_AREAS['9:16']);
    expect(safeAreaMargins('9:16').top).toBe(0.12);
    expect(safeAreaMargins('9:16').bottom).toBe(0.18);
    expect(safeAreaMargins('9:16').right).toBe(0.06);
    expect(safeAreaMargins('1:1')).toEqual(PLATFORM_SAFE_AREAS['1:1']);
    expect(safeAreaMargins('4:5')).toEqual(PLATFORM_SAFE_AREAS['4:5']);
    expect(safeAreaMargins('16:9')).toEqual(PLATFORM_SAFE_AREAS['16:9']);
  });

  it('builds a 9:16 plan without throwing when observations are missing', () => {
    const plan = planLocalReframe({
      preset: '9:16',
      sourceWidth: 1920,
      sourceHeight: 1080,
      safeArea: true,
    });
    expect(plan.mode).toBe('static_fallback');
    expect(plan.outputWidth).toBe(1080);
    expect(plan.outputHeight).toBe(1920);
    expect(plan.keyframes.length).toBeGreaterThan(0);
  });

  it('plans 16:9 through tracking args so the iOS center-crop helper is not required', () => {
    const args = buildReframeApplyArgs({
      preset: '16:9',
      sourceWidth: 1080,
      sourceHeight: 1920,
      observations: [],
      safeArea: true,
    });
    expect(args.preset).toBe('16:9');
    expect(args.observations).toEqual([]);
    expect(args.safeArea).toBe(true);
    const filter = wasmFilter('reframe_video', args);
    expect(filter).toContain('scale=1920:1080');
  });

  it('falls back to the local planner when the skill endpoint is unavailable', async () => {
    const client = {
      invokeSkill: vi.fn(async () => {
        throw new Error('network down');
      }),
    };
    const planned = await requestReframePlan({
      preset: '1:1',
      sourceWidth: 1920,
      sourceHeight: 1080,
      mediaIndex: { schemaVersion: 2, faces: [], people: [], animals: [] },
      client,
    });
    expect(client.invokeSkill).toHaveBeenCalled();
    expect(planned.source).toBe('local');
    expect(planned.plan.outputWidth).toBe(1080);
    expect(planned.plan.outputHeight).toBe(1080);
  });

  it('explains apply errors in plain English', () => {
    expect(friendlyReframeError({ code: 'skipped_by_user' })).toMatch(/upload was skipped/);
    expect(friendlyReframeError({ code: 'busy' })).toMatch(/current edit/);
    expect(friendlyReframeError({ message: 'Failed to fetch' })).toMatch(/connection/);
    expect(buildReframePrompt('9:16')).toMatch(/TikTok/);
    expect(isVideoClip({ mimeType: 'video/mp4' })).toBe(true);
    expect(isVideoClip({ mimeType: 'audio/mpeg', isAudio: true })).toBe(false);
    expect(isVideoClip({ mimeType: 'image/png' })).toBe(false);
    expect(applyReframeDisabledReason({ hasClip: true, isVideo: false })).toMatch(/video clips/);
  });
});

describe('applyIntelligentReframe', () => {
  it('plans then dispatches a reframe without spawning ffmpeg', async () => {
    const processReframe = vi.fn(async () => new Uint8Array([9, 9, 9]));
    const setVideoFileData = vi.fn();
    const addMessage = vi.fn();
    const result = await applyIntelligentReframe({
      bytes: VIDEO_BYTES,
      mimeType: 'video/mp4',
      preset: '9:16',
      safeArea: true,
      isVideo: true,
      probeSize: async () => ({ width: 1920, height: 1080 }),
      loadIndex: async () => null,
      analyzeClip: async () => null,
      processReframe,
      setVideoFileData,
      addMessage,
    });
    expect(processReframe).toHaveBeenCalledWith(
      expect.objectContaining({
        preset: '9:16',
        sourceWidth: 1920,
        sourceHeight: 1080,
        safeArea: true,
      }),
      VIDEO_BYTES,
      'video/mp4',
    );
    expect(setVideoFileData).toHaveBeenCalled();
    expect(addMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringMatching(/reframed to 9:16/i),
    }));
    expect(result.ok).toBe(true);
    expect(result.summary).toMatch(/centered/);
  });

  it('describes the applied local plan and does not call the remote planner', async () => {
    const processReframe = vi.fn(async () => new Uint8Array([9, 9, 9]));
    const result = await applyIntelligentReframe({
      bytes: VIDEO_BYTES,
      mimeType: 'video/mp4',
      preset: '9:16',
      safeArea: true,
      isVideo: true,
      probeSize: async () => ({ width: 1920, height: 1080 }),
      loadIndex: async () => ({ schemaVersion: 2, faces: [], people: [], animals: [], durationSeconds: 4 }),
      processReframe,
      setVideoFileData: vi.fn(),
      addMessage: vi.fn(),
    });
    expect(result.plan.mode).toBe('static_fallback');
    expect(result.summary).toMatch(/centered/);
    expect(result.summary).not.toMatch(/kept the subject/);
  });

  it('refuses to run while the editor is busy or the clip is not video', async () => {
    await expect(applyIntelligentReframe({
      bytes: VIDEO_BYTES,
      mimeType: 'video/mp4',
      busy: true,
      probeSize: async () => ({ width: 1920, height: 1080 }),
      processReframe: vi.fn(),
    })).rejects.toMatchObject({ code: 'busy' });

    await expect(applyIntelligentReframe({
      bytes: VIDEO_BYTES,
      mimeType: 'audio/mpeg',
      isVideo: false,
      probeSize: async () => ({ width: 0, height: 0 }),
      processReframe: vi.fn(),
    })).rejects.toMatchObject({ code: 'needs_video' });
  });
});

describe('ReframeControls', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.URL.createObjectURL = vi.fn(() => 'blob:reframe');
  });

  it('lets the user pick a target aspect ratio', () => {
    const onPresetChange = vi.fn();
    renderControls({ onPresetChange });
    expect(screen.getByRole('button', { name: '9:16' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: '1:1' }));
    expect(screen.getByRole('button', { name: '1:1' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: '4:5' }));
    expect(onPresetChange).toHaveBeenCalledWith('4:5');
    fireEvent.click(screen.getByRole('button', { name: '16:9' }));
    expect(screen.getByRole('button', { name: '16:9' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/YouTube \/ landscape/)).toBeInTheDocument();
  });

  it('toggles the Safe Areas overlay with pointer-events none so preview controls stay clickable', () => {
    const onShowSafeAreasChange = vi.fn();
    const { rerender } = render(
      <div>
        <SafeAreaOverlay visible={false} preset="9:16" />
        <ReframeControls
          bytes={VIDEO_BYTES}
          mimeType="video/mp4"
          applyReframe={vi.fn()}
          onShowSafeAreasChange={onShowSafeAreasChange}
        />
      </div>,
    );
    expect(screen.queryByTestId('safe-area-overlay')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Safe Areas' }));
    expect(onShowSafeAreasChange).toHaveBeenCalledWith(true);

    rerender(
      <div>
        <SafeAreaOverlay visible preset="9:16" />
        <ReframeControls
          bytes={VIDEO_BYTES}
          mimeType="video/mp4"
          applyReframe={vi.fn()}
          showSafeAreas
          onShowSafeAreasChange={onShowSafeAreasChange}
        />
      </div>,
    );
    const overlay = screen.getByTestId('safe-area-overlay');
    expect(overlay).toBeInTheDocument();
    expect(overlay).toHaveStyle({ pointerEvents: 'none' });
    expect(overlay.getAttribute('data-preset')).toBe('9:16');
    expect(overlay.querySelector('.safe-area-top')).toHaveStyle({ height: '12%' });
    expect(overlay.querySelector('.safe-area-bottom')).toHaveStyle({ height: '18%' });
    expect(overlay.querySelector('.safe-area-right')).toHaveStyle({ width: '6%' });
  });

  it('sizes the visible overlay to a letterboxed 16:9 canvas', async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 1920;
    canvas.height = 1080;
    const { container } = render(
      <div className="preview-stage-picture">
        <canvas
          width={1920}
          height={1080}
          ref={(el) => {
            if (!el) return;
            el.getBoundingClientRect = () => ({
              left: 100, top: 50, width: 920, height: 270, right: 1020, bottom: 320,
            });
          }}
        />
        <SafeAreaOverlay visible preset="9:16" />
      </div>,
    );
    const root = container.querySelector('.preview-stage-picture');
    root.getBoundingClientRect = () => ({
      left: 100, top: 50, width: 920, height: 318, right: 1020, bottom: 368,
    });
    window.dispatchEvent(new Event('resize'));
    await waitFor(() => {
      const overlay = screen.getByTestId('safe-area-overlay');
      expect(overlay).toHaveStyle({
        left: '220px',
        top: '0px',
        width: '480px',
        height: '270px',
        pointerEvents: 'none',
      });
    });
    expect(canvas).toBeTruthy();
  });

  it('hides the Safe Areas overlay when the preview collapses and restores it when the picture returns', async () => {
    function Harness({ showPicture }) {
      return (
        <div className="preview-stage-picture" data-testid="picture-root">
          {showPicture ? (
            <canvas
              width={1920}
              height={1080}
              ref={(el) => {
                if (!el) return;
                el.getBoundingClientRect = () => ({
                  left: 100, top: 50, width: 920, height: 270, right: 1020, bottom: 320,
                });
              }}
            />
          ) : (
            <div data-testid="collapsed-preview">Collapsed</div>
          )}
          <SafeAreaOverlay visible preset="9:16" />
        </div>
      );
    }

    const { rerender, container } = render(<Harness showPicture />);
    const root = container.querySelector('.preview-stage-picture');
    root.getBoundingClientRect = () => ({
      left: 100, top: 50, width: 920, height: 318, right: 1020, bottom: 368,
    });
    window.dispatchEvent(new Event('resize'));
    await waitFor(() => {
      expect(screen.getByTestId('safe-area-overlay')).toHaveStyle({
        width: '480px',
        height: '270px',
      });
    });

    rerender(<Harness showPicture={false} />);
    await waitFor(() => {
      expect(screen.getByTestId('safe-area-overlay')).toHaveStyle({ visibility: 'hidden' });
    });

    rerender(<Harness showPicture />);
    const restored = container.querySelector('.preview-stage-picture');
    restored.getBoundingClientRect = () => ({
      left: 100, top: 50, width: 920, height: 318, right: 1020, bottom: 368,
    });
    await waitFor(() => {
      expect(screen.getByTestId('safe-area-overlay')).toHaveStyle({
        width: '480px',
        height: '270px',
      });
    });
  });

  it('dispatches Apply Reframe on a video clip', async () => {
    const applyReframe = vi.fn(async () => ({
      summary: 'Reframed to 4:5 Portrait (Instagram portrait feed) and kept the subject in frame.',
    }));
    renderControls({ applyReframe });
    fireEvent.click(screen.getByRole('button', { name: '4:5' }));
    fireEvent.click(screen.getByTestId('apply-reframe'));
    await waitFor(() => expect(applyReframe).toHaveBeenCalledTimes(1));
    expect(applyReframe).toHaveBeenCalledWith(expect.objectContaining({
      bytes: VIDEO_BYTES,
      mimeType: 'video/mp4',
      preset: '4:5',
      isVideo: true,
    }));
    expect(await screen.findByRole('status')).toHaveTextContent(/4:5 Portrait/);
  });

  it('disables Apply Reframe while the editor is busy', () => {
    const applyReframe = vi.fn();
    renderControls({ busy: true, applyReframe });
    const apply = screen.getByTestId('apply-reframe');
    expect(apply).toBeDisabled();
    expect(apply).toHaveAttribute('title', expect.stringMatching(/current edit/i));
    fireEvent.click(apply);
    expect(applyReframe).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: '9:16' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Safe Areas' })).toBeDisabled();
  });

  it('disables Apply Reframe on audio and photo clips with a clear label', () => {
    const applyReframe = vi.fn();
    const { rerender } = renderControls({
      mimeType: 'audio/mpeg',
      isAudio: true,
      applyReframe,
    });
    const audioApply = screen.getByTestId('apply-reframe');
    expect(audioApply).toBeDisabled();
    expect(audioApply.getAttribute('title')).toMatch(/video clips/i);
    expect(screen.getByText(/Select a video, not audio or a photo/)).toBeInTheDocument();
    fireEvent.click(audioApply);
    expect(applyReframe).not.toHaveBeenCalled();

    rerender(
      <ReframeControls
        bytes={VIDEO_BYTES}
        mimeType="image/png"
        applyReframe={applyReframe}
      />,
    );
    expect(screen.getByTestId('apply-reframe')).toBeDisabled();
    expect(screen.getByTestId('apply-reframe').getAttribute('title')).toMatch(/video clips/i);
  });

  it('shows a plain-English error when apply fails', async () => {
    const applyReframe = vi.fn(async () => {
      const error = new Error('Failed to fetch');
      throw error;
    });
    renderControls({ applyReframe });
    fireEvent.click(screen.getByTestId('apply-reframe'));
    expect(await screen.findByRole('alert')).toHaveTextContent(/connection/);
    expect(screen.getByRole('alert').textContent).not.toMatch(/Failed to fetch/);
  });

  it('resets preset and Safe Areas when a new project starts', () => {
    const onShowSafeAreasChange = vi.fn();
    const onPresetChange = vi.fn();
    const { rerender } = renderControls({
      resetKey: 0,
      onShowSafeAreasChange,
      onPresetChange,
    });
    fireEvent.click(screen.getByRole('button', { name: '1:1' }));
    fireEvent.click(screen.getByRole('button', { name: 'Safe Areas' }));
    rerender(
      <ReframeControls
        bytes={VIDEO_BYTES}
        mimeType="video/mp4"
        resetKey={1}
        applyReframe={vi.fn()}
        onShowSafeAreasChange={onShowSafeAreasChange}
        onPresetChange={onPresetChange}
      />,
    );
    expect(screen.getByRole('button', { name: '9:16' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Safe Areas' })).toHaveAttribute('aria-pressed', 'false');
    expect(onShowSafeAreasChange).toHaveBeenCalledWith(false);
    expect(onPresetChange).toHaveBeenCalledWith('9:16');
  });
});

describe('reframe UI tests stay off the ffmpeg binary', () => {
  it('does not import child_process or spawn ffmpeg', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const clientSrc = readFileSync(path.join(here, '..', 'reframeClient.js'), 'utf8');
    const uiSrc = readFileSync(path.join(here, '..', 'ReframeControls.jsx'), 'utf8');
    for (const src of [clientSrc, uiSrc]) {
      expect(src).not.toMatch(/from ['"]node:child_process['"]|from ['"]child_process['"]|require\(['"]child_process['"]\)/);
      expect(src).not.toMatch(/\bexecSync\b|\bspawnSync\b|\bexecFileSync\b/);
    }
  });
});
