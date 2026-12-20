import React from 'react';
import { formatCaptionTimestamp } from './captionTrack.js';

/**
 * Captions-tab viewer/editor: start/end timestamps and editable text per cue.
 * Edits stay on the live caption track; Export burns whatever is here.
 */
export default function CaptionCueEditor({
  lines = [],
  disabled = false,
  hasTranslation = false,
  onChangeLine,
  onDeleteLine,
}) {
  if (!lines.length) {
    return <p className="rail-empty" data-testid="caption-cue-empty">No caption lines on this clip.</p>;
  }
  return (
    <div className="caption-cue-editor" data-testid="caption-cue-editor">
      {lines.map((line, index) => (
        <div className="caption-cue" key={`${line.start}-${line.end}-${index}`} data-testid={`caption-cue-${index}`}>
          <div className="caption-cue-times">
            <span data-testid={`caption-cue-start-${index}`}>{formatCaptionTimestamp(line.start)}</span>
            <span aria-hidden="true">→</span>
            <span data-testid={`caption-cue-end-${index}`}>{formatCaptionTimestamp(line.end)}</span>
          </div>
          <label className="caption-cue-text">
            <span className="sr-only">Caption line {index + 1}</span>
            <textarea
              data-testid={`caption-cue-text-${index}`}
              value={line.text}
              disabled={disabled}
              rows={2}
              onChange={(event) => onChangeLine?.(index, event.target.value)}
            />
          </label>
          {hasTranslation ? (
            <label className="caption-cue-text">
              <span className="sr-only">Translation line {index + 1}</span>
              <textarea
                data-testid={`caption-cue-translation-${index}`}
                value={line.translation || ''}
                disabled={disabled}
                rows={2}
                onChange={(event) => onChangeLine?.(index, line.text, event.target.value)}
              />
            </label>
          ) : null}
          <button
            type="button"
            className="chip-btn"
            data-testid={`caption-cue-delete-${index}`}
            disabled={disabled}
            onClick={() => onDeleteLine?.(index)}
          >
            Delete
          </button>
        </div>
      ))}
    </div>
  );
}
