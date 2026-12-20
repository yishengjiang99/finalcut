import { describe, it, expect, vi, beforeEach } from 'vitest';
import { useState } from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import CaptionCueEditor from '../CaptionCueEditor.jsx';
import { setTrack, getTrack, updateTrackLines, formatCaptionTimestamp } from '../captionTrack.js';

function LiveCueEditor({ initial, hasTranslation = false }) {
  const [lines, setLines] = useState(initial);
  return (
    <CaptionCueEditor
      lines={lines}
      hasTranslation={hasTranslation}
      onChangeLine={(index, text, translation) => {
        setLines(prev => prev.map((line, i) => (
          i === index ? { ...line, text, ...(translation !== undefined ? { translation } : {}) } : line
        )));
      }}
      onDeleteLine={(index) => setLines(prev => prev.filter((_, i) => i !== index))}
    />
  );
}

const lines = [
  { start: 0, end: 1.5, text: 'Hello there', translation: '' },
  { start: 2, end: 4, text: 'Second line', translation: '第二行' },
];

describe('Captions tab viewer/editor', () => {
  beforeEach(() => {
    globalThis.localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  });

  it('renders start/end timestamps and editable text for each cue', () => {
    render(<CaptionCueEditor lines={lines} hasTranslation />);
    expect(screen.getByTestId('caption-cue-editor')).toBeInTheDocument();
    expect(screen.getByTestId('caption-cue-start-0')).toHaveTextContent(formatCaptionTimestamp(0));
    expect(screen.getByTestId('caption-cue-end-0')).toHaveTextContent(formatCaptionTimestamp(1.5));
    expect(screen.getByTestId('caption-cue-text-0')).toHaveValue('Hello there');
    expect(screen.getByTestId('caption-cue-text-1')).toHaveValue('Second line');
    expect(screen.getByTestId('caption-cue-translation-1')).toHaveValue('第二行');
  });

  it('lets the user edit a line and delete another', () => {
    const onChangeLine = vi.fn();
    const onDeleteLine = vi.fn();
    render(<CaptionCueEditor lines={lines} hasTranslation onChangeLine={onChangeLine} onDeleteLine={onDeleteLine} />);
    fireEvent.change(screen.getByTestId('caption-cue-text-0'), { target: { value: 'Hello edited' } });
    expect(onChangeLine).toHaveBeenCalledWith(0, 'Hello edited');
    fireEvent.click(screen.getByTestId('caption-cue-delete-1'));
    expect(onDeleteLine).toHaveBeenCalledWith(1);
  });

  it('writes edits back onto the caption track the preview and export read', () => {
    const bytes = new Uint8Array([3, 1, 4]);
    setTrack(bytes, { lines });
    updateTrackLines(bytes, [{ ...lines[0], text: 'Hello edited' }, lines[1]]);
    expect(getTrack(bytes).lines[0].text).toBe('Hello edited');
    updateTrackLines(bytes, getTrack(bytes).lines.filter((_, i) => i !== 1));
    expect(getTrack(bytes).lines).toHaveLength(1);
    updateTrackLines(bytes, []);
    expect(getTrack(bytes)).toBeNull();
  });

  it('keeps a cue when its text is cleared so the user can retype', () => {
    const bytes = new Uint8Array([5, 5, 5]);
    setTrack(bytes, { lines: [{ start: 0, end: 1, text: 'Hello', translation: '' }, { start: 1, end: 2, text: 'World', translation: '' }] });
    updateTrackLines(bytes, [{ start: 0, end: 1, text: '', translation: '' }, { start: 1, end: 2, text: 'World', translation: '' }]);
    expect(getTrack(bytes).lines.map(l => l.text)).toEqual(['', 'World']);
    expect(getTrack(bytes).lines[0].start).toBe(0);
    expect(getTrack(bytes).lines[0].end).toBe(1);
  });

  it('lets the user clear a cue and retype without losing the cue or its timestamps', () => {
    render(<LiveCueEditor initial={[{ start: 0, end: 1.5, text: 'Hello there', translation: '' }]} />);
    const field = screen.getByTestId('caption-cue-text-0');
    fireEvent.change(field, { target: { value: '' } });
    expect(screen.getByTestId('caption-cue-0')).toBeInTheDocument();
    expect(screen.getByTestId('caption-cue-text-0')).toHaveValue('');
    expect(screen.getByTestId('caption-cue-start-0')).toHaveTextContent(formatCaptionTimestamp(0));
    expect(screen.getByTestId('caption-cue-end-0')).toHaveTextContent(formatCaptionTimestamp(1.5));
    fireEvent.change(screen.getByTestId('caption-cue-text-0'), { target: { value: 'Retyped line' } });
    expect(screen.getByTestId('caption-cue-text-0')).toHaveValue('Retyped line');
    expect(screen.getByTestId('caption-cue-start-0')).toHaveTextContent(formatCaptionTimestamp(0));
    expect(screen.getByTestId('caption-cue-end-0')).toHaveTextContent(formatCaptionTimestamp(1.5));
  });

  it('keeps the translation field mounted after the translation is cleared', () => {
    const onChangeLine = vi.fn();
    const { rerender } = render(
      <CaptionCueEditor lines={lines} hasTranslation onChangeLine={onChangeLine} />,
    );
    fireEvent.change(screen.getByTestId('caption-cue-translation-1'), { target: { value: '' } });
    expect(onChangeLine).toHaveBeenCalledWith(1, 'Second line', '');
    rerender(
      <CaptionCueEditor
        lines={[lines[0], { ...lines[1], translation: '' }]}
        hasTranslation
        onChangeLine={onChangeLine}
      />,
    );
    expect(screen.getByTestId('caption-cue-translation-1')).toHaveValue('');
  });

  it('shows an empty state when there are no cues', () => {
    render(<CaptionCueEditor lines={[]} />);
    expect(screen.getByTestId('caption-cue-empty')).toHaveTextContent('No caption lines');
  });
});
