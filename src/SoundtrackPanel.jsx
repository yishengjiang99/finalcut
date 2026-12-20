import React, { useEffect, useRef, useState } from 'react';
import {
  DEFAULT_DUCK_UNDER_SPEECH,
  DEFAULT_SOUNDTRACK_MOOD,
  SOUNDTRACK_MOOD_PRESETS,
  buildDuckingAudioFilter,
  friendlySoundtrackClientError,
  generateAndMixAdaptiveSoundtrack,
  generateSoundtrackDisabledReason,
  isVideoClip,
  soundtrackMoodPreset,
} from './soundtrackClient.js';
import {
  ensureClipTranscript,
  loadClipMediaIndex,
  sampleAuthHeaders,
} from './toolFunctions.js';
import './SoundtrackPanel.css';

async function defaultProbeDuration(bytes, mimeType) {
  const engine = await import('./wasm/ffmpegEngine.js');
  const probed = engine.summarizeProbe(await engine.probeMedia(bytes, mimeType));
  return Number.isFinite(probed?.duration) ? probed.duration : 0;
}

async function defaultDuckTrack(audioBytes, windows) {
  const filter = buildDuckingAudioFilter(windows);
  if (!filter) return audioBytes;
  const engine = await import('./wasm/ffmpegEngine.js');
  const command = `ffmpeg -i input -af "${filter}" -c:a pcm_s16le output.wav`;
  const ran = await engine.runCliCommand(command, audioBytes, 'audio/wav');
  return ran?.data || audioBytes;
}

async function defaultMixClip({ bytes, mimeType, audioBytes, originalVolume }) {
  const engine = await import('./wasm/ffmpegEngine.js');
  return engine.addAudioTrack(
    {
      mode: originalVolume > 0 ? 'mix' : 'replace',
      volume: 1,
      startOffset: 0,
      originalVolume,
      padToVideoEnd: true,
    },
    bytes,
    mimeType,
    { bytes: audioBytes, extension: 'wav' },
  );
}

async function defaultGenerate(args) {
  return generateAndMixAdaptiveSoundtrack({
    ...args,
    loadIndex: args.loadIndex || loadClipMediaIndex,
    analyzeClip: args.analyzeClip || ensureClipTranscript,
    headers: args.headers || (() => sampleAuthHeaders()),
    probeDuration: args.probeDuration || defaultProbeDuration,
    mixClip: args.mixClip || defaultMixClip,
    duckTrack: args.duckTrack || defaultDuckTrack,
  });
}

/**
 * Music / Soundtrack view: pick a mood, optionally duck under speech, and
 * generate + mix a Phase C adaptive soundtrack in one click.
 */
export default function SoundtrackPanel({
  bytes = null,
  mimeType = '',
  label = '',
  isAudio = false,
  disabled = false,
  resetKey = 0,
  setVideoFileData,
  addMessage,
  onBusyChange,
  generateMix = defaultGenerate,
  loadIndex,
  analyzeClip,
} = {}) {
  const [mood, setMood] = useState(DEFAULT_SOUNDTRACK_MOOD);
  const [customStyle, setCustomStyle] = useState('');
  const [duckUnderSpeech, setDuckUnderSpeech] = useState(DEFAULT_DUCK_UNDER_SPEECH);
  const [generating, setGenerating] = useState(false);
  const [progress, setProgress] = useState('');
  const [status, setStatus] = useState('');
  const [error, setError] = useState('');
  const [scoreSummary, setScoreSummary] = useState('');
  const onBusyChangeRef = useRef(onBusyChange);
  onBusyChangeRef.current = onBusyChange;
  const lastGeneratedBytesRef = useRef(null);
  const runTokenRef = useRef(0);

  const hasClip = Boolean(bytes);
  const video = isVideoClip({ mimeType, isAudio });
  const blocked = generateSoundtrackDisabledReason({
    busy: disabled || generating,
    isVideo: video,
    hasClip,
  });
  const chosen = soundtrackMoodPreset(mood);

  const markAppBusy = (value) => {
    if (typeof onBusyChangeRef.current === 'function') onBusyChangeRef.current(Boolean(value));
  };

  useEffect(() => {
    runTokenRef.current += 1;
    lastGeneratedBytesRef.current = null;
    setMood(DEFAULT_SOUNDTRACK_MOOD);
    setCustomStyle('');
    setDuckUnderSpeech(DEFAULT_DUCK_UNDER_SPEECH);
    setGenerating(false);
    setProgress('');
    setStatus('');
    setError('');
    setScoreSummary('');
    markAppBusy(false);
    return () => {
      runTokenRef.current += 1;
    };
    // Reset is driven by a new project, not by callback identity.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resetKey]);

  useEffect(() => {
    if (bytes && bytes === lastGeneratedBytesRef.current) return;
    lastGeneratedBytesRef.current = null;
    setStatus('');
    setError('');
    setScoreSummary('');
    setProgress('');
  }, [bytes]);

  const generate = async () => {
    if (blocked) return;
    const token = runTokenRef.current;
    const stale = () => token !== runTokenRef.current;
    setGenerating(true);
    setError('');
    setStatus('');
    setScoreSummary('');
    setProgress('Analyzing clip…');
    markAppBusy(true);
    try {
      const result = await generateMix({
        bytes,
        mimeType,
        filename: label || 'clip',
        isAudio,
        preset: mood,
        customStyle,
        duckUnderSpeech,
        busy: false,
        setVideoFileData: (data) => {
          if (stale()) return;
          lastGeneratedBytesRef.current = data ?? null;
          if (typeof setVideoFileData === 'function') setVideoFileData(data);
        },
        addMessage: (message) => {
          if (stale()) return;
          if (typeof addMessage === 'function') addMessage(message);
        },
        loadIndex,
        analyzeClip,
        onProgress: (labelText) => {
          if (!stale()) setProgress(labelText);
        },
      });
      if (stale()) return;
      if (result?.bytes) lastGeneratedBytesRef.current = result.bytes;
      setProgress('');
      setStatus(result?.summary || `${chosen.label} soundtrack added.`);
      setScoreSummary(result?.scoreSummary || '');
    } catch (err) {
      if (stale()) return;
      setProgress('');
      setStatus('');
      setScoreSummary('');
      setError(friendlySoundtrackClientError(err));
    } finally {
      if (!stale()) {
        setGenerating(false);
        markAppBusy(false);
      }
    }
  };

  return (
    <div className="view soundtrack-view" data-testid="soundtrack-panel">
      <h2>Music / Soundtrack</h2>
      <p className="lead">
        {hasClip
          ? <>Add a mood-matched soundtrack to <b>{label || 'the open clip'}</b>. Speech ducking is on by default so dialogue stays clear.</>
          : 'Add a video clip, then generate a mood-matched soundtrack in one click.'}
      </p>

      <section className="st-section">
        <h3>Mood</h3>
        <div className="st-presets" role="group" aria-label="Soundtrack mood">
          {SOUNDTRACK_MOOD_PRESETS.map((item) => (
            <button
              key={item.id}
              type="button"
              className={`chip-btn${mood === item.id ? ' on' : ''}`}
              aria-pressed={mood === item.id}
              title={`${item.label} · ${item.hint} · ${item.bpm} BPM`}
              disabled={disabled || generating}
              onClick={() => {
                setMood(item.id);
                setStatus('');
                setError('');
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
        <p className="st-hint">{chosen.label} · {chosen.hint} · about {chosen.bpm} BPM</p>

        <label className="st-field">
          <span>Custom style note (optional)</span>
          <input
            type="text"
            value={customStyle}
            maxLength={120}
            disabled={disabled || generating}
            placeholder="e.g. warm piano, no drums"
            aria-label="Custom style note"
            onChange={(event) => setCustomStyle(event.target.value)}
          />
        </label>

        <label className="st-toggle">
          <input
            type="checkbox"
            checked={duckUnderSpeech}
            disabled={disabled || generating}
            onChange={(event) => setDuckUnderSpeech(event.target.checked)}
          />
          <span>Duck under speech</span>
        </label>

        <button
          type="button"
          className="chip-btn primary"
          data-testid="generate-mix-soundtrack"
          disabled={Boolean(blocked)}
          title={blocked || `Generate and mix a ${chosen.label} soundtrack`}
          onClick={generate}
        >
          {generating ? 'Generating…' : 'Generate & Mix Soundtrack'}
        </button>

        {blocked && !generating && <p className="st-hint">{blocked}</p>}
        {generating && progress && <p className="st-progress" role="status">{progress}</p>}
        {status && <p className="st-ok" role="status">{status}</p>}
        {scoreSummary && (
          <p className="st-summary" data-testid="soundtrack-score-summary">{scoreSummary}</p>
        )}
        {error && <p className="st-error" role="alert">{error}</p>}
      </section>
    </div>
  );
}
