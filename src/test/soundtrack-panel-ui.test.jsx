// Adaptive Soundtrack UI: mood presets, ducking toggle, custom style note,
// busy gating, non-video disabling, plain-English errors, and mix dispatch.
// Pure/mocked — this file never shells out to ffmpeg via child_process.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMediaIndex } from '../server/mediaIndex.js';
import {
  DEFAULT_DUCK_UNDER_SPEECH,
  DEFAULT_SOUNDTRACK_MOOD,
  SOUNDTRACK_MOOD_PRESETS,
  buildAdaptiveScoreInput,
  buildDuckingAudioFilter,
  buildSoundtrackGenerateArgs,
  clipDurationSeconds,
  duckingWindowsFromScore,
  fetchGeneratedSoundtrackBytes,
  formatScoreSummary,
  friendlySoundtrackClientError,
  generateAndMixAdaptiveSoundtrack,
  generateSoundtrackDisabledReason,
  isVideoClip,
  requestAdaptiveScore,
  soundtrackMoodPreset,
  speechIntervalsFromIndex,
} from '../soundtrackClient.js';

vi.mock('../toolFunctions.js', () => ({
  ensureClipTranscript: vi.fn(),
  loadClipMediaIndex: vi.fn(),
  sampleAuthHeaders: vi.fn(() => ({})),
}));

import SoundtrackPanel from '../SoundtrackPanel.jsx';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const readSrc = (name) => readFileSync(path.join(ROOT, '..', name), 'utf8');
const VIDEO_BYTES = new Uint8Array([1, 2, 3, 4]);
const WAV_BYTES = new Uint8Array([82, 73, 70, 70]);
const MIXED_BYTES = new Uint8Array([9, 9, 9]);
const FINGERPRINT = 'e'.repeat(64);
const JARGON = /expectedRevision|STALE_REVISION/i;
const RELOAD = /\b(?:reload|refresh|reopen)\s+(?:the\s+)?(?:editor|page|tab|app|browser)\b/i;

function sampleIndex() {
  return buildMediaIndex({
    assetId: 'asset_ui_score',
    fingerprint: FINGERPRINT,
    durationSeconds: 12,
    hasAudio: true,
    status: 'complete',
    features: {
      scenes: { status: 'complete' },
      silence: { status: 'complete' },
      loudness: { status: 'complete' },
      black: { status: 'complete' },
      transcript: { status: 'complete' },
    },
    shots: [
      { start: 0, end: 5, confidence: 1, provenance: 'ffmpeg-scdet' },
      { start: 5, end: 12, confidence: 0.9, provenance: 'ffmpeg-scdet' },
    ],
    silences: [{ start: 6, end: 7.5, confidence: 1, provenance: 'ffmpeg-silencedetect' }],
    loudness: { integratedLufs: -16.2, truePeakDbtp: -1.1, loudnessRangeLu: 4.2 },
    transcript: [
      { start: 1, end: 3, text: 'welcome back to the channel', confidence: null, provenance: 'supplied-transcript' },
    ],
  });
}

function sampleScore(overrides = {}) {
  return {
    schemaVersion: 1,
    direction: 'video_to_music',
    durationSeconds: 12,
    tempoBpm: 120,
    style: 'pop',
    mood: 'upbeat',
    hitPoints: [{ time: 0, kind: 'start' }, { time: 5, kind: 'shot_change' }],
    ducking: [{ start: 1, end: 3, gainDb: -8 }],
    ...overrides,
  };
}

function jsonResponse(body, { ok = true, status = 200 } = {}) {
  return {
    ok,
    status,
    headers: { get: () => 'application/json' },
    json: async () => body,
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

function renderPanel(props = {}) {
  return render(
    <SoundtrackPanel
      bytes={VIDEO_BYTES}
      mimeType="video/mp4"
      label="clip.mp4"
      generateMix={props.generateMix || vi.fn(async () => ({
        summary: 'Upbeat soundtrack added and ducked under speech.',
        scoreSummary: '120 BPM · pop · upbeat · music ducked under 1 speech stretch',
      }))}
      {...props}
    />,
  );
}

describe('soundtrackClient presets and helpers', () => {
  it('defines the five mood presets with BPM and energy hints', () => {
    expect(SOUNDTRACK_MOOD_PRESETS.map((item) => item.label)).toEqual([
      'Upbeat', 'Cinematic', 'Lo-fi', 'Dramatic', 'Ambient',
    ]);
    expect(DEFAULT_SOUNDTRACK_MOOD).toBe('upbeat');
    expect(DEFAULT_DUCK_UNDER_SPEECH).toBe(true);
    expect(soundtrackMoodPreset('Lo-fi')).toMatchObject({ id: 'lofi', bpm: 84, style: 'jazz' });
    expect(soundtrackMoodPreset('cinematic').style).toBe('classical');
    expect(soundtrackMoodPreset('dramatic').bpm).toBe(72);
    expect(soundtrackMoodPreset('ambient').energy).toBeLessThan(0.3);
  });

  it('derives clip duration and speech intervals without copying transcript text', () => {
    const index = sampleIndex();
    expect(clipDurationSeconds({ mediaIndex: index })).toBe(12);
    expect(clipDurationSeconds({ probedDuration: 9.25 })).toBe(9.25);
    const windows = speechIntervalsFromIndex(index);
    expect(windows).toEqual([{ start: 1, end: 3 }]);
    expect(JSON.stringify(windows)).not.toMatch(/welcome back/);
  });

  it('builds generate args from the mood preset, custom note, and Phase C score', () => {
    const args = buildSoundtrackGenerateArgs({
      preset: 'lofi',
      customStyle: 'warm piano, no drums',
      durationSeconds: 12,
      score: sampleScore({ tempoBpm: 84, style: 'jazz', mood: 'lo-fi' }),
    });
    expect(args.duration_seconds).toBe(12);
    expect(args.style).toBe('jazz');
    expect(args.tempo).toBe(84);
    expect(args.mood).toMatch(/lo-fi/);
    expect(args.mood).toMatch(/warm piano/);
    expect(args.prompt).toMatch(/Lo-fi/);
    expect(args.prompt).toMatch(/warm piano/);
    expect(buildAdaptiveScoreInput({
      mediaIndex: sampleIndex(),
      preset: 'dramatic',
      customStyle: 'dark strings',
    })).toMatchObject({
      includeScore: true,
      style: 'baroque',
      mood: 'dramatic; dark strings',
      tempoHint: 72,
    });
  });

  it('builds a ducking filter from speech windows and formats a beat summary', () => {
    const windows = duckingWindowsFromScore(sampleScore());
    expect(windows[0]).toMatchObject({ start: 1, end: 3, gainDb: -8 });
    expect(buildDuckingAudioFilter(windows)).toMatch(/between\(t,1,3\)/);
    expect(formatScoreSummary(sampleScore(), { duckUnderSpeech: true })).toMatch(/120 BPM/);
    expect(formatScoreSummary(sampleScore(), { duckUnderSpeech: true })).toMatch(/ducked under 1 speech stretch/);
    expect(formatScoreSummary(sampleScore(), { duckUnderSpeech: false })).toMatch(/speech ducking off/);
  });

  it('formats soundtrack errors in plain English with no revision jargon or reload advice', () => {
    const stale = friendlySoundtrackClientError({
      code: 'STALE_REVISION',
      message: 'expectedRevision 4 does not match current revision 5. Please reload the editor.',
    });
    expect(stale).not.toMatch(JARGON);
    expect(stale).not.toMatch(RELOAD);
    expect(stale).toMatch(/try again/i);

    const blob = friendlySoundtrackClientError('{"error":"STALE_REVISION","expectedRevision":2}');
    expect(blob).not.toMatch(JARGON);
    expect(blob).not.toMatch(RELOAD);

    expect(friendlySoundtrackClientError({ code: 'needs_video' })).toMatch(/video clips/);
    expect(friendlySoundtrackClientError({ message: 'Failed to fetch' })).toMatch(/connection/);
    expect(isVideoClip({ mimeType: 'video/mp4' })).toBe(true);
    expect(isVideoClip({ mimeType: 'audio/mpeg', isAudio: true })).toBe(false);
    expect(isVideoClip({ mimeType: 'image/png' })).toBe(false);
    expect(generateSoundtrackDisabledReason({ hasClip: true, isVideo: false })).toMatch(/video clips/);
  });
});

describe('soundtrackClient server flow', () => {
  it('invokes Phase C adaptive_score_brief and posts generate args', async () => {
    const fetchImpl = vi.fn(async (url) => {
      if (String(url).includes('/api/skills/adaptive_score_brief/invoke')) {
        return jsonResponse({ ok: true, result: { brief: { durationSeconds: 12 }, score: sampleScore() } });
      }
      return {
        ok: true,
        status: 200,
        headers: { get: () => 'audio/wav' },
        arrayBuffer: async () => WAV_BYTES.buffer,
        json: async () => ({}),
      };
    });
    const scored = await requestAdaptiveScore({
      mediaIndex: sampleIndex(),
      preset: 'upbeat',
      fetch: fetchImpl,
    });
    expect(scored.score.tempoBpm).toBe(120);
    expect(fetchImpl.mock.calls[0][0]).toBe('/api/skills/adaptive_score_brief/invoke');
    const invokeBody = JSON.parse(fetchImpl.mock.calls[0][1].body);
    expect(invokeBody.input.includeScore).toBe(true);
    expect(invokeBody.input.tempoHint).toBe(120);

    const wav = await fetchGeneratedSoundtrackBytes({
      args: { prompt: 'Original Upbeat soundtrack', duration_seconds: 12, style: 'pop' },
      fetch: fetchImpl,
    });
    expect([...wav]).toEqual([82, 73, 70, 70]);
    expect(fetchImpl.mock.calls[1][0]).toBe('/api/soundtrack/generate');
  });

  it('scores, ducks, mixes, and never shells out to ffmpeg', async () => {
    const mixClip = vi.fn(async () => MIXED_BYTES);
    const duckTrack = vi.fn(async (bytes) => bytes);
    const setVideoFileData = vi.fn();
    const addMessage = vi.fn();
    global.URL.createObjectURL = vi.fn(() => 'blob:soundtrack');

    const result = await generateAndMixAdaptiveSoundtrack({
      bytes: VIDEO_BYTES,
      mimeType: 'video/mp4',
      preset: 'cinematic',
      customStyle: 'slow strings',
      duckUnderSpeech: true,
      loadIndex: async () => sampleIndex(),
      requestScore: async () => ({ score: sampleScore({ tempoBpm: 90, style: 'classical', mood: 'cinematic' }) }),
      fetchGenerated: async ({ args }) => {
        expect(args.style).toBe('classical');
        expect(args.tempo).toBe(90);
        expect(args.prompt).toMatch(/slow strings/);
        return WAV_BYTES;
      },
      mixClip,
      duckTrack,
      setVideoFileData,
      addMessage,
    });

    expect(duckTrack).toHaveBeenCalled();
    expect(mixClip).toHaveBeenCalledWith(expect.objectContaining({
      bytes: VIDEO_BYTES,
      mimeType: 'video/mp4',
      duckUnderSpeech: true,
      originalVolume: 1,
    }));
    expect(setVideoFileData).toHaveBeenCalledWith(MIXED_BYTES);
    expect(addMessage).toHaveBeenCalledWith(expect.objectContaining({
      text: expect.stringMatching(/adaptive soundtrack/i),
    }));
    expect(result.ok).toBe(true);
    expect(result.scoreSummary).toMatch(/90 BPM/);
    expect(result.speechIntervals).toEqual([{ start: 1, end: 3 }]);
  });

  it('refuses to run while busy or when the clip is not video', async () => {
    await expect(generateAndMixAdaptiveSoundtrack({
      bytes: VIDEO_BYTES,
      mimeType: 'video/mp4',
      busy: true,
      mixClip: vi.fn(),
    })).rejects.toMatchObject({ code: 'busy' });

    await expect(generateAndMixAdaptiveSoundtrack({
      bytes: VIDEO_BYTES,
      mimeType: 'audio/mpeg',
      isAudio: true,
      mixClip: vi.fn(),
    })).rejects.toMatchObject({ code: 'needs_video' });
  });
});

describe('SoundtrackPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    global.URL.createObjectURL = vi.fn(() => 'blob:soundtrack');
  });

  it('lets the user pick a mood preset', () => {
    renderPanel();
    expect(screen.getByRole('button', { name: 'Upbeat' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Cinematic' }));
    expect(screen.getByRole('button', { name: 'Cinematic' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Lo-fi' }));
    expect(screen.getByRole('button', { name: 'Lo-fi' })).toHaveAttribute('aria-pressed', 'true');
    fireEvent.click(screen.getByRole('button', { name: 'Dramatic' }));
    fireEvent.click(screen.getByRole('button', { name: 'Ambient' }));
    expect(screen.getByRole('button', { name: 'Ambient' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByText(/Soft and spacious/)).toBeInTheDocument();
  });

  it('toggles Duck under speech, which starts on', () => {
    renderPanel();
    const toggle = screen.getByRole('checkbox', { name: /Duck under speech/i });
    expect(toggle).toBeChecked();
    fireEvent.click(toggle);
    expect(toggle).not.toBeChecked();
    fireEvent.click(toggle);
    expect(toggle).toBeChecked();
  });

  it('accepts an optional custom style note', () => {
    renderPanel();
    const input = screen.getByLabelText('Custom style note');
    fireEvent.change(input, { target: { value: 'warm piano, no drums' } });
    expect(input).toHaveValue('warm piano, no drums');
  });

  it('dispatches Generate & Mix Soundtrack with the chosen mood, note, and ducking flag', async () => {
    const generateMix = vi.fn(async () => ({
      summary: 'Cinematic soundtrack added and ducked under speech.',
      scoreSummary: '90 BPM · classical · cinematic · 2 hit points on the cuts · music ducked under 1 speech stretch',
    }));
    renderPanel({ generateMix });
    fireEvent.click(screen.getByRole('button', { name: 'Cinematic' }));
    fireEvent.change(screen.getByLabelText('Custom style note'), { target: { value: 'slow strings' } });
    fireEvent.click(screen.getByTestId('generate-mix-soundtrack'));
    await waitFor(() => expect(generateMix).toHaveBeenCalledTimes(1));
    expect(generateMix).toHaveBeenCalledWith(expect.objectContaining({
      bytes: VIDEO_BYTES,
      mimeType: 'video/mp4',
      preset: 'cinematic',
      customStyle: 'slow strings',
      duckUnderSpeech: true,
    }));
    expect(await screen.findByRole('status')).toHaveTextContent(/Cinematic soundtrack added/);
    expect(screen.getByTestId('soundtrack-score-summary')).toHaveTextContent(/90 BPM/);
    expect(screen.getByTestId('soundtrack-score-summary')).toHaveTextContent(/ducked under 1 speech stretch/);
  });

  it('keeps the success status and score summary after the mixed clip replaces bytes', async () => {
    const mixed = new Uint8Array([9, 9, 9, 9]);
    function Harness() {
      const [bytes, setBytes] = useState(VIDEO_BYTES);
      return (
        <SoundtrackPanel
          bytes={bytes}
          mimeType="video/mp4"
          label="clip.mp4"
          setVideoFileData={setBytes}
          generateMix={async ({ setVideoFileData }) => {
            setVideoFileData(mixed);
            return {
              bytes: mixed,
              summary: 'Cinematic soundtrack added and ducked under speech.',
              scoreSummary: '90 BPM · classical · cinematic · music ducked under 1 speech stretch',
            };
          }}
        />
      );
    }
    render(<Harness />);
    fireEvent.click(screen.getByRole('button', { name: 'Cinematic' }));
    fireEvent.click(screen.getByTestId('generate-mix-soundtrack'));
    expect(await screen.findByText(/Cinematic soundtrack added/)).toBeInTheDocument();
    expect(screen.getByTestId('soundtrack-score-summary')).toHaveTextContent(/90 BPM/);
    expect(screen.getByTestId('soundtrack-score-summary')).toHaveTextContent(/ducked under 1 speech stretch/);
  });

  it('keeps status and score summary when re-rendered with the mixed bytes', async () => {
    const mixed = new Uint8Array([8, 8, 8, 8]);
    const generateMix = vi.fn(async ({ setVideoFileData }) => {
      setVideoFileData?.(mixed);
      return {
        bytes: mixed,
        summary: 'Upbeat soundtrack added and ducked under speech.',
        scoreSummary: '120 BPM · pop · upbeat · music ducked under 1 speech stretch',
      };
    });
    const { rerender } = renderPanel({ generateMix, setVideoFileData: vi.fn() });
    fireEvent.click(screen.getByTestId('generate-mix-soundtrack'));
    expect(await screen.findByText(/Upbeat soundtrack added/)).toBeInTheDocument();
    rerender(
      <SoundtrackPanel
        bytes={mixed}
        mimeType="video/mp4"
        label="clip.mp4"
        generateMix={generateMix}
        setVideoFileData={vi.fn()}
      />,
    );
    expect(screen.getByText(/Upbeat soundtrack added/)).toBeInTheDocument();
    expect(screen.getByTestId('soundtrack-score-summary')).toHaveTextContent(/120 BPM/);
    expect(screen.getByTestId('soundtrack-score-summary')).toHaveTextContent(/ducked under 1 speech stretch/);
  });

  it('sends duckUnderSpeech false after the toggle is turned off', async () => {
    const generateMix = vi.fn(async () => ({ summary: 'Upbeat soundtrack added.' }));
    renderPanel({ generateMix });
    fireEvent.click(screen.getByRole('checkbox', { name: /Duck under speech/i }));
    fireEvent.click(screen.getByTestId('generate-mix-soundtrack'));
    await waitFor(() => expect(generateMix).toHaveBeenCalledTimes(1));
    expect(generateMix).toHaveBeenCalledWith(expect.objectContaining({ duckUnderSpeech: false }));
  });

  it('disables Generate & Mix Soundtrack while the editor is busy', () => {
    const generateMix = vi.fn();
    renderPanel({ disabled: true, generateMix });
    const generate = screen.getByTestId('generate-mix-soundtrack');
    expect(generate).toBeDisabled();
    expect(generate).toHaveAttribute('title', expect.stringMatching(/current edit/i));
    fireEvent.click(generate);
    expect(generateMix).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Upbeat' })).toBeDisabled();
    expect(screen.getByRole('checkbox', { name: /Duck under speech/i })).toBeDisabled();
  });

  it('disables Generate & Mix Soundtrack when no video clip is loaded', () => {
    const generateMix = vi.fn();
    render(
      <SoundtrackPanel
        bytes={null}
        mimeType=""
        generateMix={generateMix}
      />,
    );
    const generate = screen.getByTestId('generate-mix-soundtrack');
    expect(generate).toBeDisabled();
    expect(screen.getByText(/Add a video clip to generate a soundtrack/)).toBeInTheDocument();
    fireEvent.click(generate);
    expect(generateMix).not.toHaveBeenCalled();
  });

  it('disables Generate & Mix Soundtrack on audio and photo clips', () => {
    const generateMix = vi.fn();
    const { rerender } = renderPanel({
      mimeType: 'audio/mpeg',
      isAudio: true,
      generateMix,
    });
    expect(screen.getByTestId('generate-mix-soundtrack')).toBeDisabled();
    expect(screen.getByTestId('generate-mix-soundtrack').getAttribute('title')).toMatch(/video clips/i);
    expect(screen.getByText(/Select a video, not audio or a photo/)).toBeInTheDocument();

    rerender(
      <SoundtrackPanel
        bytes={VIDEO_BYTES}
        mimeType="image/png"
        generateMix={generateMix}
      />,
    );
    expect(screen.getByTestId('generate-mix-soundtrack')).toBeDisabled();
  });

  it('shows loading progress while generating', async () => {
    let resolveMix;
    const generateMix = vi.fn(({ onProgress }) => new Promise((resolve) => {
      onProgress?.('Composing track…');
      resolveMix = resolve;
    }));
    renderPanel({ generateMix });
    fireEvent.click(screen.getByTestId('generate-mix-soundtrack'));
    expect(await screen.findByText('Composing track…')).toBeInTheDocument();
    expect(screen.getByTestId('generate-mix-soundtrack')).toHaveTextContent('Generating…');
    resolveMix({ summary: 'Upbeat soundtrack added.', scoreSummary: '120 BPM · pop' });
    expect(await screen.findByText(/Upbeat soundtrack added/)).toBeInTheDocument();
  });

  it('shows a plain-English error and never surfaces revision jargon or reload advice', async () => {
    const generateMix = vi.fn(async () => {
      const error = new Error('expectedRevision 3 does not match current revision. STALE_REVISION. Please reload the editor.');
      error.code = 'STALE_REVISION';
      throw error;
    });
    renderPanel({ generateMix });
    fireEvent.click(screen.getByTestId('generate-mix-soundtrack'));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).not.toMatch(JARGON);
    expect(alert.textContent).not.toMatch(RELOAD);
    expect(alert.textContent).toMatch(/try again/i);
  });

  it('lifts busy state to the editor while a soundtrack is generating', async () => {
    const onBusyChange = vi.fn();
    let resolveMix;
    const generateMix = vi.fn(() => new Promise((resolve) => { resolveMix = resolve; }));
    renderPanel({ generateMix, onBusyChange });
    fireEvent.click(screen.getByTestId('generate-mix-soundtrack'));
    await waitFor(() => expect(onBusyChange).toHaveBeenCalledWith(true));
    resolveMix({ summary: 'Upbeat soundtrack added.' });
    await waitFor(() => expect(onBusyChange).toHaveBeenLastCalledWith(false));
  });

  it('drops a late soundtrack result after resetKey changes mid-generation', async () => {
    const mixed = new Uint8Array([7, 7, 7, 7]);
    const setVideoFileData = vi.fn();
    const addMessage = vi.fn();
    let resolveMix;
    const generateMix = vi.fn(({ setVideoFileData: applyBytes, addMessage: notify }) => new Promise((resolve) => {
      resolveMix = () => {
        applyBytes?.(mixed);
        notify?.({ text: 'Processed video (adaptive soundtrack)' });
        resolve({
          bytes: mixed,
          summary: 'Upbeat soundtrack added and ducked under speech.',
          scoreSummary: '120 BPM · pop · upbeat',
        });
      };
    }));
    const { rerender } = render(
      <SoundtrackPanel
        bytes={VIDEO_BYTES}
        mimeType="video/mp4"
        label="clip.mp4"
        resetKey={0}
        generateMix={generateMix}
        setVideoFileData={setVideoFileData}
        addMessage={addMessage}
      />,
    );
    fireEvent.click(screen.getByTestId('generate-mix-soundtrack'));
    expect(await screen.findByText('Analyzing clip…')).toBeInTheDocument();
    rerender(
      <SoundtrackPanel
        bytes={VIDEO_BYTES}
        mimeType="video/mp4"
        label="clip.mp4"
        resetKey={1}
        generateMix={generateMix}
        setVideoFileData={setVideoFileData}
        addMessage={addMessage}
      />,
    );
    resolveMix();
    await waitFor(() => expect(screen.getByRole('button', { name: 'Upbeat' })).toHaveAttribute('aria-pressed', 'true'));
    expect(setVideoFileData).not.toHaveBeenCalled();
    expect(addMessage).not.toHaveBeenCalled();
    expect(screen.queryByText(/Upbeat soundtrack added/)).toBeNull();
    expect(screen.queryByTestId('soundtrack-score-summary')).toBeNull();
    expect(screen.queryByText('Analyzing clip…')).toBeNull();
  });

  it('resets mood, ducking, and status when a new project starts', () => {
    const { rerender } = renderPanel({ resetKey: 0 });
    fireEvent.click(screen.getByRole('button', { name: 'Ambient' }));
    fireEvent.click(screen.getByRole('checkbox', { name: /Duck under speech/i }));
    fireEvent.change(screen.getByLabelText('Custom style note'), { target: { value: 'night drive' } });
    rerender(
      <SoundtrackPanel
        bytes={VIDEO_BYTES}
        mimeType="video/mp4"
        resetKey={1}
        generateMix={vi.fn()}
      />,
    );
    expect(screen.getByRole('button', { name: 'Upbeat' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('checkbox', { name: /Duck under speech/i })).toBeChecked();
    expect(screen.getByLabelText('Custom style note')).toHaveValue('');
  });
});

describe('soundtrack UI stays modular and off the ffmpeg binary', () => {
  it('mounts SoundtrackPanel from App with busy and reset wiring', () => {
    const src = readSrc('App.jsx');
    expect(src).toMatch(/SoundtrackPanel/);
    expect(src).toMatch(/soundtrack-host/);
    expect(src).toMatch(/hidden=\{view !== 'soundtrack'\}/);
    expect(src).toMatch(/onBusyChange=\{handleSoundtrackBusyChange\}/);
    expect(src).toMatch(/soundtrackBusyRef/);
    expect(src).toMatch(/setSoundtrackResetKey/);
    expect(src).toMatch(/restoreProjectRecord[\s\S]*setSoundtrackResetKey/);
    expect(src).toMatch(/Import project<\/button>/);
    expect(src).toMatch(/projectImportRef\.current\?\.click\(\)\} disabled=\{editorBusy\}/);
    expect(src).toMatch(/\['soundtrack', 'Music'\]/);
    expect(src).not.toMatch(/featureFlag|rollout|cohort/i);
  });

  it('does not import child_process or spawn ffmpeg', () => {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const files = [
      path.join(here, '..', 'soundtrackClient.js'),
      path.join(here, '..', 'SoundtrackPanel.jsx'),
    ];
    for (const file of files) {
      const src = readFileSync(file, 'utf8');
      expect(src).not.toMatch(/from ['"]node:child_process['"]|from ['"]child_process['"]|require\(['"]child_process['"]\)/);
      expect(src).not.toMatch(/\b(execSync|spawnSync|execFileSync)\s*\(/);
    }
  });
});
