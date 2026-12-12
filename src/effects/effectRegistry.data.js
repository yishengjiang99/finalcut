// Generated from shared/effect-registry.json by scripts/generate-effect-catalog.js.
// Do not edit. Run `npm run schema:effects`.
export const effectRegistry = {
  "version": 1,
  "categories": [
    "audio",
    "color",
    "visual"
  ],
  "effects": [
    {
      "id": "bass",
      "category": "audio",
      "summary": "Boost or cut bass",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "adjust_bass"
      ],
      "params": [
        {
          "name": "gain",
          "type": "number",
          "required": true,
          "default": 0,
          "min": -20,
          "max": 20,
          "description": "Bass gain in dB. Positive boosts, negative cuts."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "bass_adjustment",
        "channel": "audio",
        "ffmpeg": "bass=g={gain}"
      }
    },
    {
      "id": "brightness",
      "category": "color",
      "summary": "Brightness",
      "media": [
        "video",
        "image"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "adjust_brightness"
      ],
      "params": [
        {
          "name": "brightness",
          "type": "number",
          "required": true,
          "min": -1,
          "max": 1,
          "description": "Brightness. Negative darkens, positive brightens, 0 is unchanged."
        }
      ],
      "ios": {
        "kind": "brightness",
        "avFoundation": "CIColorControls.inputBrightness"
      },
      "server": {
        "operation": "adjust_brightness",
        "channel": "video",
        "ffmpeg": "eq=brightness={brightness}"
      }
    },
    {
      "id": "chorus",
      "category": "audio",
      "summary": "Chorus: delayed, pitch-modulated copies",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_chorus"
      ],
      "params": [
        {
          "name": "in_gain",
          "type": "number",
          "required": false,
          "default": 0.5,
          "min": 0,
          "max": 1,
          "description": "Input gain."
        },
        {
          "name": "out_gain",
          "type": "number",
          "required": false,
          "default": 0.9,
          "min": 0,
          "max": 1,
          "description": "Output gain."
        },
        {
          "name": "delays",
          "type": "string",
          "required": false,
          "default": "40|60|80",
          "description": "Delay times in milliseconds, separated by |."
        },
        {
          "name": "decays",
          "type": "string",
          "required": false,
          "default": "0.4|0.5|0.6",
          "description": "Decay factors, separated by |."
        },
        {
          "name": "speeds",
          "type": "string",
          "required": false,
          "default": "0.5|0.6|0.7",
          "description": "Modulation speeds in Hz, separated by |."
        },
        {
          "name": "depths",
          "type": "string",
          "required": false,
          "default": "0.25|0.4|0.35",
          "description": "Modulation depths, separated by |."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_chorus",
        "channel": "audio",
        "ffmpeg": "chorus={in_gain}:{out_gain}:{delays}:{decays}:{speeds}:{depths}:t"
      }
    },
    {
      "id": "color_controls",
      "category": "color",
      "summary": "Brightness, contrast, and saturation together",
      "media": [
        "video",
        "image"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "set_clip_effect:color_controls"
      ],
      "params": [
        {
          "name": "brightness",
          "type": "number",
          "required": false,
          "default": 0,
          "min": -1,
          "max": 1,
          "description": "Brightness from -1 to 1."
        },
        {
          "name": "contrast",
          "type": "number",
          "required": false,
          "default": 1,
          "min": 0,
          "max": 2,
          "description": "Contrast from 0 to 2. 1 is unchanged."
        },
        {
          "name": "saturation",
          "type": "number",
          "required": false,
          "default": 1,
          "min": 0,
          "max": 2,
          "description": "Saturation from 0 to 2. 1 is unchanged."
        }
      ],
      "ios": {
        "kind": "colorControls",
        "avFoundation": "CIColorControls"
      },
      "server": {
        "operation": "color_controls",
        "channel": "video",
        "ffmpeg": "eq=brightness={brightness}:contrast={contrast}:saturation={saturation}"
      }
    },
    {
      "id": "color_filter",
      "category": "color",
      "summary": "Named colour tint or look",
      "media": [
        "video",
        "image"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "apply_color_filter",
        "set_clip_effect:color_filter"
      ],
      "params": [
        {
          "name": "filter",
          "type": "string",
          "required": true,
          "enum": [
            "red",
            "green",
            "blue",
            "yellow",
            "cyan",
            "magenta",
            "sepia",
            "grayscale",
            "black_and_white",
            "invert",
            "warm",
            "cool",
            "vintage"
          ],
          "description": "Colour filter preset."
        },
        {
          "name": "intensity",
          "type": "number",
          "required": false,
          "default": 1,
          "min": 0,
          "max": 1,
          "description": "Strength from 0 to 1. Ignored for invert and vintage."
        }
      ],
      "ios": {
        "kind": "colorFilter",
        "avFoundation": "CIColorMatrix / CIColorControls"
      },
      "server": {
        "operation": "apply_color_filter",
        "channel": "video",
        "ffmpeg": null
      }
    },
    {
      "id": "compressor",
      "category": "audio",
      "summary": "Dynamic range compression",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_compressor"
      ],
      "params": [
        {
          "name": "threshold",
          "type": "number",
          "required": false,
          "default": 0,
          "min": -60,
          "max": 0,
          "description": "Threshold in dB."
        },
        {
          "name": "ratio",
          "type": "number",
          "required": false,
          "default": 4,
          "min": 1,
          "max": 20,
          "description": "Compression ratio."
        },
        {
          "name": "attack",
          "type": "number",
          "required": false,
          "default": 20,
          "min": 0.01,
          "max": 2000,
          "description": "Attack time in milliseconds."
        },
        {
          "name": "release",
          "type": "number",
          "required": false,
          "default": 250,
          "min": 0.01,
          "max": 9000,
          "description": "Release time in milliseconds."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_compressor",
        "channel": "audio",
        "ffmpeg": "acompressor=threshold={threshold}dB:ratio={ratio}:attack={attack}:release={release}"
      }
    },
    {
      "id": "contrast",
      "category": "color",
      "summary": "Contrast",
      "media": [
        "video",
        "image"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "adjust_contrast"
      ],
      "params": [
        {
          "name": "contrast",
          "type": "number",
          "required": true,
          "min": 0,
          "max": 3,
          "description": "Contrast multiplier. 1 is unchanged."
        }
      ],
      "ios": {
        "kind": "contrast",
        "avFoundation": "CIColorControls.inputContrast"
      },
      "server": {
        "operation": "adjust_contrast",
        "channel": "video",
        "ffmpeg": "eq=contrast={contrast}"
      }
    },
    {
      "id": "crop",
      "category": "visual",
      "summary": "Crop the frame",
      "media": [
        "video",
        "image"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "set_clip_effect:crop"
      ],
      "params": [
        {
          "name": "x",
          "type": "integer",
          "required": true,
          "min": 0,
          "max": 16384,
          "description": "Left edge in pixels."
        },
        {
          "name": "y",
          "type": "integer",
          "required": true,
          "min": 0,
          "max": 16384,
          "description": "Top edge in pixels."
        },
        {
          "name": "width",
          "type": "integer",
          "required": true,
          "min": 1,
          "max": 16384,
          "description": "Width in pixels."
        },
        {
          "name": "height",
          "type": "integer",
          "required": true,
          "min": 1,
          "max": 16384,
          "description": "Height in pixels."
        }
      ],
      "ios": {
        "kind": "crop",
        "avFoundation": "CICrop"
      },
      "server": {
        "operation": "crop_video",
        "channel": "video",
        "ffmpeg": null,
        "args": {
          "x": "x",
          "y": "y",
          "width": "width",
          "height": "height"
        }
      }
    },
    {
      "id": "delay",
      "category": "audio",
      "summary": "Delay the audio in milliseconds",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": true,
      "legacyTools": [
        "audio_delay"
      ],
      "params": [
        {
          "name": "delay",
          "type": "number",
          "required": true,
          "default": 0,
          "min": 0,
          "max": 10000,
          "description": "Delay in milliseconds."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "delay_audio",
        "channel": "audio",
        "ffmpeg": "adelay={delay}|{delay}"
      }
    },
    {
      "id": "dynamic_normalize",
      "category": "audio",
      "summary": "Tame volume swings while keeping musical dynamics",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_dynamic_normalize"
      ],
      "params": [
        {
          "name": "mode",
          "type": "string",
          "required": false,
          "default": "dynaudnorm",
          "enum": [
            "dynaudnorm",
            "compand"
          ],
          "description": "dynaudnorm smooths loudness jumps. compand applies a gentle curve."
        },
        {
          "name": "frame_length",
          "type": "number",
          "required": false,
          "default": 150,
          "min": 10,
          "max": 8000,
          "description": "dynaudnorm frame length in milliseconds."
        },
        {
          "name": "gaussian_size",
          "type": "integer",
          "required": false,
          "default": 31,
          "min": 3,
          "max": 301,
          "description": "dynaudnorm Gaussian window size (odd)."
        },
        {
          "name": "attacks",
          "type": "number",
          "required": false,
          "default": 0.3,
          "min": 0.01,
          "max": 10,
          "description": "compand attack time in seconds."
        },
        {
          "name": "decays",
          "type": "number",
          "required": false,
          "default": 0.8,
          "min": 0.01,
          "max": 10,
          "description": "compand decay time in seconds."
        },
        {
          "name": "points",
          "type": "string",
          "required": false,
          "default": "-70/-70|-40/-30|-20/-15|0/-12",
          "description": "compand transfer points."
        },
        {
          "name": "gain",
          "type": "number",
          "required": false,
          "default": 3,
          "min": -20,
          "max": 20,
          "description": "compand makeup gain in dB."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_dynamic_normalize",
        "channel": "audio",
        "ffmpeg": null
      }
    },
    {
      "id": "echo",
      "category": "audio",
      "summary": "Echo with delay and decay",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_echo"
      ],
      "params": [
        {
          "name": "delay",
          "type": "number",
          "required": true,
          "default": 1000,
          "min": 0,
          "max": 5000,
          "description": "Echo delay in milliseconds."
        },
        {
          "name": "decay",
          "type": "number",
          "required": true,
          "default": 0.5,
          "min": 0,
          "max": 1,
          "description": "Echo decay from 0 to 1."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "echo_effect",
        "channel": "audio",
        "ffmpeg": "aecho=1.0:0.7:{delay}:{decay}"
      }
    },
    {
      "id": "equalizer",
      "category": "audio",
      "summary": "Parametric equalizer band",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_equalizer"
      ],
      "params": [
        {
          "name": "frequency",
          "type": "number",
          "required": true,
          "min": 20,
          "max": 20000,
          "description": "Center frequency in Hz."
        },
        {
          "name": "width",
          "type": "number",
          "required": false,
          "default": 200,
          "min": 1,
          "max": 10000,
          "description": "Bandwidth in Hz."
        },
        {
          "name": "gain",
          "type": "number",
          "required": true,
          "default": 0,
          "min": -20,
          "max": 20,
          "description": "Gain in dB."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "equalizer",
        "channel": "audio",
        "ffmpeg": "equalizer=f={frequency}:width_type=h:width={width}:g={gain}"
      }
    },
    {
      "id": "fade",
      "category": "audio",
      "summary": "Fade audio in or out",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_fade"
      ],
      "params": [
        {
          "name": "type",
          "type": "string",
          "required": true,
          "enum": [
            "in",
            "out"
          ],
          "description": "in fades up from silence. out fades down to silence."
        },
        {
          "name": "duration",
          "type": "number",
          "required": true,
          "default": 3,
          "min": 0,
          "exclusiveMin": true,
          "max": 600,
          "description": "Duration of the fade effect in seconds."
        },
        {
          "name": "start",
          "type": "number",
          "required": false,
          "min": 0,
          "max": 86400,
          "description": "Time in seconds when the fade begins. If omitted, a fade in starts at 0 and a fade out starts at (clip length - duration, not below 0)."
        }
      ],
      "ios": {
        "kind": "fade",
        "avFoundation": "AVMutableAudioMixInputParameters volume ramp"
      },
      "server": {
        "operation": "audio_fade",
        "channel": "audio",
        "ffmpeg": null
      }
    },
    {
      "id": "flanger",
      "category": "audio",
      "summary": "Flanger sweep",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_flanger"
      ],
      "params": [
        {
          "name": "delay",
          "type": "number",
          "required": false,
          "default": 0,
          "min": 0,
          "max": 30,
          "description": "Base delay in milliseconds."
        },
        {
          "name": "depth",
          "type": "number",
          "required": false,
          "default": 2,
          "min": 0,
          "max": 10,
          "description": "Sweep depth in milliseconds."
        },
        {
          "name": "regen",
          "type": "number",
          "required": false,
          "default": 0,
          "min": -95,
          "max": 95,
          "description": "Feedback percentage."
        },
        {
          "name": "width",
          "type": "number",
          "required": false,
          "default": 71,
          "min": 0,
          "max": 100,
          "description": "Delayed-signal mix percentage."
        },
        {
          "name": "speed",
          "type": "number",
          "required": false,
          "default": 0.5,
          "min": 0.1,
          "max": 10,
          "description": "Sweep speed in Hz."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_flanger",
        "channel": "audio",
        "ffmpeg": "flanger=delay={delay}:depth={depth}:regen={regen}:width={width}:speed={speed}"
      }
    },
    {
      "id": "flip_horizontal",
      "category": "visual",
      "summary": "Flip horizontally",
      "media": [
        "video",
        "image"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "set_clip_effect:flip_horizontal"
      ],
      "params": [],
      "ios": {
        "kind": "flipHorizontal",
        "avFoundation": "CIAffineTransform scaleX -1"
      },
      "server": {
        "operation": "flip_video_horizontal",
        "channel": "video",
        "ffmpeg": "hflip"
      }
    },
    {
      "id": "flip_vertical",
      "category": "visual",
      "summary": "Flip vertically",
      "media": [
        "video",
        "image"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "set_clip_effect:flip_vertical"
      ],
      "params": [],
      "ios": {
        "kind": "flipVertical",
        "avFoundation": "CIAffineTransform scaleY -1"
      },
      "server": {
        "operation": "flip_video_vertical",
        "channel": "video",
        "ffmpeg": "vflip"
      }
    },
    {
      "id": "gate",
      "category": "audio",
      "summary": "Noise gate",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_gate"
      ],
      "params": [
        {
          "name": "threshold",
          "type": "number",
          "required": false,
          "default": -50,
          "min": -80,
          "max": 0,
          "description": "Threshold in dB."
        },
        {
          "name": "ratio",
          "type": "number",
          "required": false,
          "default": 2,
          "min": 1,
          "max": 20,
          "description": "Reduction ratio."
        },
        {
          "name": "attack",
          "type": "number",
          "required": false,
          "default": 20,
          "min": 0.01,
          "max": 2000,
          "description": "Attack time in milliseconds."
        },
        {
          "name": "release",
          "type": "number",
          "required": false,
          "default": 250,
          "min": 0.01,
          "max": 9000,
          "description": "Release time in milliseconds."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_gate",
        "channel": "audio",
        "ffmpeg": "agate=threshold={threshold}dB:ratio={ratio}:attack={attack}:release={release}"
      }
    },
    {
      "id": "highpass",
      "category": "audio",
      "summary": "Remove frequencies below a cutoff",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_highpass"
      ],
      "params": [
        {
          "name": "frequency",
          "type": "number",
          "required": true,
          "default": 200,
          "min": 1,
          "max": 20000,
          "description": "Cutoff frequency in Hz."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "highpass_filter",
        "channel": "audio",
        "ffmpeg": "highpass=f={frequency}"
      }
    },
    {
      "id": "hue",
      "category": "color",
      "summary": "Hue rotation",
      "media": [
        "video",
        "image"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "adjust_hue",
        "set_clip_effect:hue"
      ],
      "params": [
        {
          "name": "degrees",
          "type": "number",
          "required": true,
          "min": -360,
          "max": 360,
          "description": "Hue rotation in degrees."
        }
      ],
      "ios": {
        "kind": "hue",
        "avFoundation": "CIHueAdjust"
      },
      "server": {
        "operation": "adjust_hue",
        "channel": "video",
        "ffmpeg": "hue=h={degrees}"
      }
    },
    {
      "id": "limiter",
      "category": "audio",
      "summary": "Limit peak level",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_limiter"
      ],
      "params": [
        {
          "name": "level",
          "type": "number",
          "required": false,
          "default": 1,
          "min": 0.5,
          "max": 1,
          "description": "Maximum output level."
        },
        {
          "name": "attack",
          "type": "number",
          "required": false,
          "default": 5,
          "min": 0.01,
          "max": 100,
          "description": "Attack time in milliseconds."
        },
        {
          "name": "release",
          "type": "number",
          "required": false,
          "default": 50,
          "min": 0.01,
          "max": 1000,
          "description": "Release time in milliseconds."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_limiter",
        "channel": "audio",
        "ffmpeg": "alimiter=level_in=1:level_out=1:limit={level}:attack={attack}:release={release}"
      }
    },
    {
      "id": "lowpass",
      "category": "audio",
      "summary": "Remove frequencies above a cutoff",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_lowpass"
      ],
      "params": [
        {
          "name": "frequency",
          "type": "number",
          "required": true,
          "default": 3000,
          "min": 1,
          "max": 20000,
          "description": "Cutoff frequency in Hz."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "lowpass_filter",
        "channel": "audio",
        "ffmpeg": "lowpass=f={frequency}"
      }
    },
    {
      "id": "normalize",
      "category": "audio",
      "summary": "Normalize loudness to a LUFS target",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "normalize_audio"
      ],
      "params": [
        {
          "name": "target",
          "type": "number",
          "required": true,
          "default": -16,
          "min": -70,
          "max": 0,
          "description": "Target loudness in LUFS."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "normalize_audio",
        "channel": "audio",
        "ffmpeg": "loudnorm=I={target}:TP=-1.5:LRA=11"
      }
    },
    {
      "id": "pan",
      "category": "audio",
      "summary": "Pan between left and right",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_pan"
      ],
      "params": [
        {
          "name": "pan",
          "type": "number",
          "required": true,
          "min": -1,
          "max": 1,
          "description": "Pan position. -1 is full left, 1 is full right, 0 is center."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_pan",
        "channel": "audio",
        "ffmpeg": null
      }
    },
    {
      "id": "phaser",
      "category": "audio",
      "summary": "Phaser",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_phaser"
      ],
      "params": [
        {
          "name": "in_gain",
          "type": "number",
          "required": false,
          "default": 0.4,
          "min": 0,
          "max": 1,
          "description": "Input gain."
        },
        {
          "name": "out_gain",
          "type": "number",
          "required": false,
          "default": 0.74,
          "min": 0,
          "max": 1,
          "description": "Output gain."
        },
        {
          "name": "delay",
          "type": "number",
          "required": false,
          "default": 3,
          "min": 0,
          "max": 20,
          "description": "Delay in milliseconds."
        },
        {
          "name": "decay",
          "type": "number",
          "required": false,
          "default": 0.4,
          "min": 0,
          "max": 0.99,
          "description": "Decay of the delayed signal."
        },
        {
          "name": "speed",
          "type": "number",
          "required": false,
          "default": 0.5,
          "min": 0.1,
          "max": 2,
          "description": "Modulation speed in Hz."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_phaser",
        "channel": "audio",
        "ffmpeg": "aphaser=in_gain={in_gain}:out_gain={out_gain}:delay={delay}:decay={decay}:speed={speed}"
      }
    },
    {
      "id": "reverse",
      "category": "audio",
      "summary": "Play the audio backwards",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": true,
      "legacyTools": [
        "audio_reverse"
      ],
      "params": [],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_reverse",
        "channel": "audio",
        "ffmpeg": "areverse"
      }
    },
    {
      "id": "rotate",
      "category": "visual",
      "summary": "Rotate the frame",
      "media": [
        "video",
        "image"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "set_clip_effect:rotate"
      ],
      "params": [
        {
          "name": "degrees",
          "type": "number",
          "required": true,
          "min": -3600,
          "max": 3600,
          "description": "Clockwise rotation in degrees."
        }
      ],
      "ios": {
        "kind": "rotate",
        "avFoundation": "CIAffineTransform rotation"
      },
      "server": {
        "operation": "rotate_video",
        "channel": "video",
        "ffmpeg": null,
        "args": {
          "degrees": "angle"
        }
      }
    },
    {
      "id": "saturation",
      "category": "color",
      "summary": "Saturation",
      "media": [
        "video",
        "image"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "adjust_saturation"
      ],
      "params": [
        {
          "name": "saturation",
          "type": "number",
          "required": true,
          "min": 0,
          "max": 3,
          "description": "Saturation multiplier. 0 is grayscale, 1 is unchanged."
        }
      ],
      "ios": {
        "kind": "saturation",
        "avFoundation": "CIColorControls.inputSaturation"
      },
      "server": {
        "operation": "adjust_saturation",
        "channel": "video",
        "ffmpeg": "eq=saturation={saturation}"
      }
    },
    {
      "id": "silence_remove",
      "category": "audio",
      "summary": "Trim silence from the start and end of the audio",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": true,
      "legacyTools": [
        "audio_silence_remove"
      ],
      "params": [
        {
          "name": "start_threshold",
          "type": "number",
          "required": false,
          "default": -50,
          "min": -80,
          "max": 0,
          "description": "Start-silence threshold in dB."
        },
        {
          "name": "start_duration",
          "type": "number",
          "required": false,
          "default": 0.5,
          "min": 0,
          "max": 30,
          "description": "Minimum leading silence to remove, in seconds."
        },
        {
          "name": "stop_threshold",
          "type": "number",
          "required": false,
          "default": -50,
          "min": -80,
          "max": 0,
          "description": "End-silence threshold in dB."
        },
        {
          "name": "stop_duration",
          "type": "number",
          "required": false,
          "default": 0.5,
          "min": 0,
          "max": 30,
          "description": "Minimum trailing silence to remove, in seconds."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_silence_remove",
        "channel": "audio",
        "ffmpeg": "silenceremove=start_periods=1:start_threshold={start_threshold}dB:start_duration={start_duration}:stop_periods=-1:stop_threshold={stop_threshold}dB:stop_duration={stop_duration}"
      }
    },
    {
      "id": "stereo_widen",
      "category": "audio",
      "summary": "Widen or narrow the stereo image",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_stereo_widen"
      ],
      "params": [
        {
          "name": "delay",
          "type": "number",
          "required": false,
          "default": 20,
          "min": 1,
          "max": 100,
          "description": "Widening delay in milliseconds."
        },
        {
          "name": "feedback",
          "type": "number",
          "required": false,
          "default": 0.3,
          "min": 0,
          "max": 0.9,
          "description": "Feedback amount."
        },
        {
          "name": "crossfeed",
          "type": "number",
          "required": false,
          "default": 0.3,
          "min": 0,
          "max": 0.8,
          "description": "Crossfeed amount."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_stereo_widen",
        "channel": "audio",
        "ffmpeg": "stereowiden=delay={delay}:feedback={feedback}:crossfeed={crossfeed}"
      }
    },
    {
      "id": "treble",
      "category": "audio",
      "summary": "Boost or cut treble",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "adjust_treble"
      ],
      "params": [
        {
          "name": "gain",
          "type": "number",
          "required": true,
          "default": 0,
          "min": -20,
          "max": 20,
          "description": "Treble gain in dB. Positive boosts, negative cuts."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "treble_adjustment",
        "channel": "audio",
        "ffmpeg": "treble=g={gain}"
      }
    },
    {
      "id": "tremolo",
      "category": "audio",
      "summary": "Periodic volume variation",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_tremolo"
      ],
      "params": [
        {
          "name": "frequency",
          "type": "number",
          "required": false,
          "default": 5,
          "min": 0.1,
          "max": 20,
          "description": "Modulation frequency in Hz."
        },
        {
          "name": "depth",
          "type": "number",
          "required": false,
          "default": 0.5,
          "min": 0,
          "max": 1,
          "description": "Modulation depth."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_tremolo",
        "channel": "audio",
        "ffmpeg": "tremolo=f={frequency}:d={depth}"
      }
    },
    {
      "id": "vibrato",
      "category": "audio",
      "summary": "Periodic pitch variation",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "audio_vibrato"
      ],
      "params": [
        {
          "name": "frequency",
          "type": "number",
          "required": false,
          "default": 5,
          "min": 0.1,
          "max": 20,
          "description": "Modulation frequency in Hz."
        },
        {
          "name": "depth",
          "type": "number",
          "required": false,
          "default": 0.5,
          "min": 0,
          "max": 1,
          "description": "Modulation depth."
        }
      ],
      "ios": {
        "kind": null,
        "avFoundation": null
      },
      "server": {
        "operation": "audio_vibrato",
        "channel": "audio",
        "ffmpeg": "vibrato=f={frequency}:d={depth}"
      }
    },
    {
      "id": "volume",
      "category": "audio",
      "summary": "Linear volume multiplier",
      "media": [
        "video",
        "audio"
      ],
      "timelineChanging": false,
      "legacyTools": [
        "adjust_audio_volume"
      ],
      "params": [
        {
          "name": "volume",
          "type": "number",
          "required": true,
          "default": 1,
          "min": 0,
          "max": 4,
          "description": "Volume multiplier. 1 is unchanged, 0 is silent."
        }
      ],
      "ios": {
        "kind": "volume",
        "avFoundation": "AVMutableAudioMixInputParameters.setVolume"
      },
      "server": {
        "operation": "adjust_volume",
        "channel": "audio",
        "ffmpeg": "volume={volume}"
      }
    }
  ]
};
