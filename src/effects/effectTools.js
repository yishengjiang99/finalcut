/**
 * The three tools that replace the single-purpose audio/color tools and
 * set_clip_effect. Schemas stay small: effect names live in the system-prompt
 * index, and parameter limits come back from list_effects.
 */
import { EDIT_RANGE_SCHEMA, EDIT_TARGET_SCHEMA } from '../server/editTarget.js';
import { effectRegistry } from './effectModel.js';

const categories = effectRegistry.categories;

export const EFFECT_TOOL_NAMES = Object.freeze(['apply_effect', 'clear_effect', 'list_effects']);

export const effectTools = Object.freeze([
  {
    type: 'function',
    function: {
      name: 'apply_effect',
      description: 'Apply one audio, color, or visual effect from the shared effect index. Set target to a clipId, a trackId, or project: true. params are that effect\'s parameters (numbers outside min/max are clamped; unknown names are rejected). range is an optional { start, end } window in seconds. Call list_effects when you need parameter names or limits. Out of range values are clamped.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: EDIT_TARGET_SCHEMA,
          effect: { type: 'string', description: 'Effect id from the effect index (for example volume, brightness, color_filter, fade).' },
          params: {
            type: 'object',
            description: 'Parameters for that effect. Omitted keys use the effect default. Unknown keys are rejected.',
            additionalProperties: true,
          },
          range: EDIT_RANGE_SCHEMA,
        },
        required: ['target', 'effect'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'clear_effect',
      description: 'Remove effects from a clip, an audio track, or the whole project. Omit effect to clear every effect on the target. Pass effect to clear only that id. range limits the clear to effects whose window overlaps { start, end }; effects with no window stay.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          target: EDIT_TARGET_SCHEMA,
          effect: { type: 'string', description: 'Optional effect id. Omit to clear every effect on the target.' },
          range: EDIT_RANGE_SCHEMA,
        },
        required: ['target'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_effects',
      description: 'List effects the editor can apply, with parameter names, types, defaults, and min/max/enum limits. Optional category filters to audio, color, or visual. Names in the system prompt are exactly these ids.',
      parameters: {
        type: 'object',
        additionalProperties: false,
        properties: {
          category: {
            type: 'string',
            enum: [...categories],
            description: 'Optional category filter.',
          },
        },
        required: [],
      },
    },
  },
]);
