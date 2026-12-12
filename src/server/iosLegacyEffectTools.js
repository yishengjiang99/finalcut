// iOS-only copies of the single-purpose audio/color tools. Web uses apply_effect.
// Offered to FinalCap-iOS builds below EFFECT_REGISTRY_MIN_BUILD. Not part of src/tools.js.
export const IOS_LEGACY_EFFECT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'adjust_audio_volume',
      description: 'Adjust the volume level of the audio track. Can be used to make audio louder or quieter.',
      parameters: {
        type: 'object',
        properties: {
          volume: { 
            type: 'number', 
            description: 'Volume multiplier (e.g., 0.5 for half volume, 2.0 for double volume, 1.0 for no change).',
            default: 1.0
          }
        },
        required: ['volume']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'audio_fade',
      description: 'Apply fade in or fade out effect to the audio. Useful for smooth transitions at the beginning or end of videos.',
      parameters: {
        type: 'object',
        properties: {
          type: {
            type: 'string',
            description: 'Type of fade: "in" for fade in at start, "out" for fade out at end.',
            enum: ['in', 'out']
          },
          duration: {
            type: 'number',
            description: 'Duration of the fade effect in seconds.',
            default: 3
          },
          start: {
            type: 'number',
            description: 'Optional. Time in seconds from the beginning of the clip at which the fade begins; the fade runs from start to start + duration. Fade in: silent before start, rising to full volume by start + duration. Fade out: full volume until start, silent from start + duration on. If omitted, a fade in starts at 0 and a fade out starts at (clip length - duration, not below 0), so it ends at the end of the clip.',
            minimum: 0
          }
        },
        required: ['type', 'duration']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'adjust_brightness',
      description: 'Adjust the brightness level of the video or photo. Can be used to make it lighter or darker. Works on photos (jpg/png/webp/heic) as well as videos.',
      parameters: {
        type: 'object',
        properties: {
          brightness: {
            type: 'number',
            description: 'Brightness adjustment value. Range: -1.0 to 1.0. Negative values darken the video, positive values brighten it. 0 means no change.'
          }
        },
        required: ['brightness']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'adjust_hue',
      description: 'Rotate the hue (color) of the video or photo. Shifts all colors by the specified angle on the color wheel. Works on photos (jpg/png/webp/heic) as well as videos.',
      parameters: {
        type: 'object',
        properties: {
          degrees: {
            type: 'number',
            description: 'Hue rotation angle in degrees. Range: -360 to 360. 0 means no change, 180 inverts colors.'
          }
        },
        required: ['degrees']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'adjust_saturation',
      description: 'Adjust the color saturation (intensity) of the video or photo. Can make colors more vivid or more muted (0 = grayscale). Works on photos (jpg/png/webp/heic) as well as videos.',
      parameters: {
        type: 'object',
        properties: {
          saturation: {
            type: 'number',
            description: 'Saturation multiplier. Range: 0 to 3. Values < 1 desaturate (0 = grayscale), values > 1 oversaturate, 1 = no change.'
          }
        },
        required: ['saturation']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'apply_color_filter',
      description: 'Apply a color filter / tint / look to the photo or video, e.g. "apply a red filter", "make it black and white", "sepia", "vintage", "warm tones". Works on photos (jpg/png/webp/heic) as well as videos.',
      parameters: {
        type: 'object',
        properties: {
          filter: {
            type: 'string',
            description: 'Color filter preset.',
            enum: ['red', 'green', 'blue', 'yellow', 'cyan', 'magenta', 'sepia', 'grayscale', 'black_and_white', 'invert', 'warm', 'cool', 'vintage']
          },
          intensity: {
            type: 'number',
            description: 'Filter strength from 0.0 (no effect) to 1.0 (full effect). Default 1.0. Ignored for invert and vintage.',
            default: 1
          }
        },
        required: ['filter']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'adjust_contrast',
      description: 'Adjust the contrast of the photo or video. Works on photos (jpg/png/webp/heic) as well as videos.',
      parameters: {
        type: 'object',
        properties: {
          contrast: {
            type: 'number',
            description: 'Contrast multiplier. Range: 0 to 3. 1 = no change, >1 more contrast, <1 less contrast.'
          }
        },
        required: ['contrast']
      }
    }
  },
];

export const IOS_LEGACY_EFFECT_TOOL_NAMES = Object.freeze(IOS_LEGACY_EFFECT_TOOLS.map(t => t.function.name));
