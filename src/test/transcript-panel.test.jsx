import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import TranscriptPanel from '../TranscriptPanel.jsx';

vi.mock('../toolFunctions.js', () => ({
  ensureClipTranscript: vi.fn(),
  loadClipMediaIndex: vi.fn(),
  toolFunctions: {
    delete_transcript_segments: vi.fn(),
  },
}));

import { ensureClipTranscript, loadClipMediaIndex, toolFunctions } from '../toolFunctions.js';
import { buildMediaIndex } from '../server/mediaIndex.js';

function sampleIndex() {
  return buildMediaIndex({
    assetId: 'asset_ui',
    fingerprint: 'b'.repeat(64),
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
    shots: [{ start: 0, end: 12, confidence: 1, provenance: 'ffmpeg-scdet' }],
    transcript: [
      { start: 1, end: 3, text: 'welcome back to the channel', confidence: null, provenance: 'supplied-transcript' },
      { start: 5, end: 8, text: 'this is the local first workflow', confidence: null, provenance: 'supplied-transcript' },
    ],
  });
}

describe('TranscriptPanel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('asks for a clip when none is open', () => {
    render(<TranscriptPanel bytes={null} addMessage={vi.fn()} setVideoFileData={vi.fn()} />);
    expect(screen.getByText(/Add a video or audio file/)).toBeInTheDocument();
  });

  it('loads segments, previews remaining duration, and applies the cut', async () => {
    const index = sampleIndex();
    ensureClipTranscript.mockResolvedValue({
      ok: true,
      durationSeconds: 12,
      transcriptStatus: 'complete',
      segments: index.transcript.map(segment => ({
        evidenceId: segment.id,
        start: segment.start,
        end: segment.end,
        text: segment.text,
      })),
    });
    loadClipMediaIndex.mockResolvedValue(index);
    toolFunctions.delete_transcript_segments.mockResolvedValue('Delete 1 transcript segment');

    render(
      <TranscriptPanel
        bytes={new Uint8Array([1, 2, 3])}
        mimeType="video/mp4"
        label="clip.mp4"
        addMessage={vi.fn()}
        setVideoFileData={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'Load transcript' }));
    await waitFor(() => expect(screen.getByText('welcome back to the channel')).toBeInTheDocument());
    expect(screen.getByText('this is the local first workflow')).toBeInTheDocument();

    fireEvent.click(screen.getAllByRole('checkbox')[0]);
    expect(screen.getByText(/leaves about 10s/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Cut selected' }));
    await waitFor(() => expect(toolFunctions.delete_transcript_segments).toHaveBeenCalledOnce());
    expect(toolFunctions.delete_transcript_segments.mock.calls[0][0].evidenceIds).toEqual([index.transcript[0].id]);
    await waitFor(() => expect(screen.getByText('Delete 1 transcript segment')).toBeInTheDocument());
  });
});
