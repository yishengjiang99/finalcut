// Transcript-first editing tools and transcript endpoint (Phase E).
//
// delete_transcript_segments compiles cited MediaIndex transcript evidence
// into a run_edit_plan of remove_range steps. The model sees evidence IDs,
// intervals, and duration — never a transcript dump. Full spoken text stays
// behind search_media and GET /api/jobs/:id/transcript (the editor UI).

import { EDIT_TARGET_SCHEMA } from './editTarget.js';
import { listTranscriptSegments } from './transcriptEdit.js';

export const DELETE_TRANSCRIPT_SEGMENTS_TOOL_NAME = 'delete_transcript_segments';
export const TRANSCRIPT_EDIT_TOOL_NAMES = Object.freeze([DELETE_TRANSCRIPT_SEGMENTS_TOOL_NAME]);

export const TRANSCRIPT_EDIT_GUIDANCE =
  'Transcript-first editing: when the user asks to cut out a spoken phrase, delete a line they said, or remove selected transcript segments, ' +
  'call analyze_media if no index exists, then search_media with the phrase (or kinds:["transcript"]) and pass the returned ev_ evidence IDs to delete_transcript_segments. ' +
  'Never invent an evidence ID or a timestamp. The tool compiles an auditable run_edit_plan of remove_range steps in descending time order and verifies the resulting duration. ' +
  'The tool result lists cited evidence IDs, deleted intervals, and duration — not the transcript text. Full spoken words stay behind search_media. ' +
  'Do not fake the cut with trim_video, and do not dump the transcript into the reply.';

export const DELETE_TRANSCRIPT_SEGMENTS_TOOL = Object.freeze({
  type: 'function',
  function: Object.freeze({
    name: DELETE_TRANSCRIPT_SEGMENTS_TOOL_NAME,
    description: 'Delete spoken transcript segments from the open clip by MediaIndex evidence ID (or a matched phrase) and join the rest. ' +
      'Call analyze_media and search_media first so every cut cites a real ev_ transcript ID. ' +
      'Optional word-level sub-ranges or a phrase inside a cited segment narrow the cut. ' +
      'The browser compiles an auditable run_edit_plan of remove_range steps in descending time order, applies them as one undo, and verifies the resulting duration. ' +
      'Returns cited evidence IDs, deleted intervals, and duration — never the full transcript. Videos and audio only.',
    parameters: Object.freeze({
      type: 'object',
      additionalProperties: false,
      properties: Object.freeze({
        evidenceIds: Object.freeze({
          type: 'array',
          items: Object.freeze({ type: 'string', minLength: 19, maxLength: 19 }),
          description: 'Transcript evidence IDs from search_media (ev_ plus 16 hex characters). Never invent an ID.',
        }),
        phrase: Object.freeze({
          type: 'string',
          maxLength: 200,
          description: 'A spoken phrase to cut. Matching transcript segments are resolved against the media index. Prefer citing evidenceIds from search_media.',
        }),
        selections: Object.freeze({
          type: 'array',
          description: 'Optional per-segment cuts: evidenceId plus an optional sub-range, phrase, or wordFrom/wordTo index.',
          items: Object.freeze({
            type: 'object',
            additionalProperties: false,
            properties: Object.freeze({
              evidenceId: Object.freeze({ type: 'string', minLength: 19, maxLength: 19 }),
              start: Object.freeze({ type: 'number', description: 'Optional sub-range start, inside the cited segment.' }),
              end: Object.freeze({ type: 'number', description: 'Optional sub-range end, inside the cited segment.' }),
              phrase: Object.freeze({ type: 'string', description: 'Optional phrase inside this segment.' }),
              wordFrom: Object.freeze({ type: 'integer', minimum: 0, description: 'Optional first word index when the segment has word timings.' }),
              wordTo: Object.freeze({ type: 'integer', minimum: 0, description: 'Optional last word index (inclusive).' }),
            }),
            required: Object.freeze(['evidenceId']),
          }),
        }),
        paddingSec: Object.freeze({
          type: 'number',
          minimum: 0,
          maximum: 2,
          description: 'Seconds to expand each deletion on both sides before merging. Omit for 0.',
        }),
        guardMarginSec: Object.freeze({
          type: 'number',
          minimum: 0,
          maximum: 2,
          description: 'Gaps this small or smaller are merged into one deletion. Omit for 0.05.',
        }),
        target: EDIT_TARGET_SCHEMA,
      }),
      required: Object.freeze([]),
    }),
  }),
});

export const TRANSCRIPT_EDIT_TOOLS = Object.freeze([DELETE_TRANSCRIPT_SEGMENTS_TOOL]);

/**
 * Transcript payload for one analyze-media job. Pure over the job object.
 * Returns spoken segments for the editor UI — not for model context.
 */
export function transcriptForJob(job) {
  if (!job || job.operation !== 'analyze_media' || !job.mediaIndex) {
    return { status: 404, body: { error: 'Media index not found', code: 'media_index_not_found' } };
  }
  const index = job.mediaIndex;
  const segments = listTranscriptSegments(index);
  return {
    status: 200,
    body: {
      ok: true,
      assetId: index.assetId,
      durationSeconds: index.durationSeconds,
      transcriptStatus: index.features?.transcript?.status || 'skipped',
      segmentCount: segments.length,
      segments,
    },
  };
}

