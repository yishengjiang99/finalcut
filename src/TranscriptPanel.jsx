import React, { useEffect, useMemo, useState } from 'react';
import { compileTranscriptEditPlan } from './server/transcriptEdit.js';
import { ensureClipTranscript, loadClipMediaIndex, toolFunctions } from './toolFunctions.js';

const round1 = (n) => (Number.isFinite(n) ? Math.round(n * 10) / 10 : n);

function formatTime(seconds) {
  if (!Number.isFinite(seconds)) return '–';
  const m = Math.floor(seconds / 60);
  const s = seconds - m * 60;
  return `${m}:${s.toFixed(1).padStart(4, '0')}`;
}

/**
 * Transcript-first editor: inspect MediaIndex transcript segments, select
 * lines to cut, preview the remaining duration, and apply the compiled
 * remove_range plan. Spoken text stays in this panel — it is not sent to
 * the chat model.
 */
export default function TranscriptPanel({
  bytes,
  mimeType,
  label,
  disabled = false,
  setVideoFileData,
  addMessage,
}) {
  const [status, setStatus] = useState('idle');
  const [error, setError] = useState('');
  const [transcript, setTranscript] = useState(null);
  const [index, setIndex] = useState(null);
  const [selected, setSelected] = useState(() => new Set());
  const [applying, setApplying] = useState(false);
  const [resultText, setResultText] = useState('');

  useEffect(() => {
    setTranscript(null);
    setIndex(null);
    setSelected(new Set());
    setError('');
    setStatus(bytes ? 'idle' : 'empty');
  }, [bytes]);

  const segments = transcript?.segments || [];
  const duration = transcript?.durationSeconds ?? index?.durationSeconds ?? null;

  const preview = useMemo(() => {
    if (!index || selected.size === 0) return null;
    return compileTranscriptEditPlan(index, { evidenceIds: [...selected] });
  }, [index, selected]);

  const load = async () => {
    if (!bytes || disabled) return;
    setStatus('loading');
    setError('');
    setResultText('');
    try {
      const loaded = await ensureClipTranscript({ bytes, mimeType, filename: label || 'clip' });
      const mediaIndex = await loadClipMediaIndex(bytes);
      setTranscript(loaded);
      setIndex(mediaIndex);
      setSelected(new Set());
      if (!loaded?.segments?.length) {
        setStatus('none');
        setError('No transcript segments were measured for this clip. Generate captions if it has speech, then load the transcript again.');
        return;
      }
      setStatus('ready');
    } catch (err) {
      setStatus('error');
      setError(err?.message || 'Could not load the transcript.');
    }
  };

  const toggle = (evidenceId) => {
    setSelected(prev => {
      const next = new Set(prev);
      if (next.has(evidenceId)) next.delete(evidenceId);
      else next.add(evidenceId);
      return next;
    });
  };

  const apply = async () => {
    if (!bytes || !preview?.ok || applying || disabled) return;
    setApplying(true);
    setError('');
    setResultText('');
    try {
      const result = await toolFunctions.delete_transcript_segments(
        { evidenceIds: [...selected] },
        bytes,
        setVideoFileData,
        addMessage,
      );
      if (/^Failed\b/i.test(String(result))) {
        setError(String(result));
        return;
      }
      setSelected(new Set());
      setTranscript(null);
      setIndex(null);
      setStatus('idle');
      setResultText(String(result));
    } catch (err) {
      setError(err?.message || 'The transcript cut failed.');
    } finally {
      setApplying(false);
    }
  };

  if (!bytes) {
    return (
      <div className="view transcript-view">
        <h2>Transcript</h2>
        <p className="lead">Add a video or audio file, then load its transcript to cut by what was said.</p>
      </div>
    );
  }

  return (
    <div className="view transcript-view">
      <h2>Transcript</h2>
      <p className="lead">
        Spoken lines for <b>{label || 'the open clip'}</b>
        {duration != null ? <> · {round1(duration)}s</> : null}.
        Select segments to cut. The remaining parts are joined in one edit.
      </p>
      <div className="view-actions">
        <button className="chip-btn primary" disabled={disabled || status === 'loading'} onClick={load}>
          {status === 'loading' ? 'Loading transcript…' : (segments.length ? 'Reload transcript' : 'Load transcript')}
        </button>
        <button
          className="chip-btn"
          disabled={disabled || applying || !preview?.ok}
          onClick={apply}
        >
          {applying ? 'Cutting…' : 'Cut selected'}
        </button>
      </div>
      {preview?.ok && (
        <p className="transcript-preview" role="status">
          Cutting {selected.size} segment{selected.size === 1 ? '' : 's'} leaves about {round1(preview.expectedDurationSec)}s
          ({preview.citedEvidenceIds.join(', ')}).
        </p>
      )}
      {preview && !preview.ok && selected.size > 0 && (
        <p className="transcript-error" role="alert">{preview.error}</p>
      )}
      {error && <p className="transcript-error" role="alert">{error}</p>}
      {resultText && <p className="transcript-preview" role="status">{resultText}</p>}
      {status === 'ready' && (
        <ul className="transcript-list">
          {segments.map(segment => {
            const checked = selected.has(segment.evidenceId);
            return (
              <li key={segment.evidenceId} className={`transcript-row${checked ? ' selected' : ''}`}>
                <label>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={disabled || applying}
                    onChange={() => toggle(segment.evidenceId)}
                  />
                  <span className="transcript-time">{formatTime(segment.start)}–{formatTime(segment.end)}</span>
                  <span className="transcript-text">{segment.text}</span>
                  <span className="transcript-id">{segment.evidenceId}</span>
                </label>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
