// Generated from shared/effect-registry.json by scripts/generate-effect-catalog.js.
// Do not edit. Run `npm run schema:effects`.

/// Effect names, parameter constraints, and iOS/server mapping.
/// Both this file and the Node registry are generated from the same JSON.
enum EffectCatalog {
    struct Param: Equatable {
        var name: String
        var type: String
        var required: Bool
        var min: Double?
        var max: Double?
        var exclusiveMin: Bool
        var defaultNumber: Double?
        var defaultString: String?
        var enumValues: [String]
    }

    struct EffectSpec: Equatable {
        var id: String
        var category: String
        var summary: String
        var media: [String]
        var params: [Param]
        var iosKind: String?
        var serverOperation: String
        var serverChannel: String
        var argMap: [String: String]
    }

    static let indexPrompt = "Effect index (use apply_effect / clear_effect; call list_effects for parameters): audio: bass, chorus, compressor, delay, dynamic_normalize, echo, equalizer, fade, flanger, gate, highpass, limiter, lowpass, normalize, pan, phaser, reverse, silence_remove, stereo_widen, treble, tremolo, vibrato, volume | color: brightness, color_controls, color_filter, contrast, hue, saturation | visual: crop, flip_horizontal, flip_vertical, rotate"

    static let effects: [EffectSpec] = [
    EffectSpec(
      id: "bass",
      category: "audio",
      summary: "Boost or cut bass",
      media: ["video", "audio"],
      params: [Param(name: "gain", type: "number", required: true, min: -20, max: 20, exclusiveMin: false, defaultNumber: 0, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "bass_adjustment",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "brightness",
      category: "color",
      summary: "Brightness",
      media: ["video", "image"],
      params: [Param(name: "brightness", type: "number", required: true, min: -1, max: 1, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: [])],
      iosKind: "brightness",
      serverOperation: "adjust_brightness",
      serverChannel: "video",
      argMap: [:]
    ),
    EffectSpec(
      id: "chorus",
      category: "audio",
      summary: "Chorus: delayed, pitch-modulated copies",
      media: ["video", "audio"],
      params: [Param(name: "in_gain", type: "number", required: false, min: 0, max: 1, exclusiveMin: false, defaultNumber: 0.5, defaultString: nil, enumValues: []), Param(name: "out_gain", type: "number", required: false, min: 0, max: 1, exclusiveMin: false, defaultNumber: 0.9, defaultString: nil, enumValues: []), Param(name: "delays", type: "string", required: false, min: nil, max: nil, exclusiveMin: false, defaultNumber: nil, defaultString: "40|60|80", enumValues: []), Param(name: "decays", type: "string", required: false, min: nil, max: nil, exclusiveMin: false, defaultNumber: nil, defaultString: "0.4|0.5|0.6", enumValues: []), Param(name: "speeds", type: "string", required: false, min: nil, max: nil, exclusiveMin: false, defaultNumber: nil, defaultString: "0.5|0.6|0.7", enumValues: []), Param(name: "depths", type: "string", required: false, min: nil, max: nil, exclusiveMin: false, defaultNumber: nil, defaultString: "0.25|0.4|0.35", enumValues: [])],
      iosKind: nil,
      serverOperation: "audio_chorus",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "color_controls",
      category: "color",
      summary: "Brightness, contrast, and saturation together",
      media: ["video", "image"],
      params: [Param(name: "brightness", type: "number", required: false, min: -1, max: 1, exclusiveMin: false, defaultNumber: 0, defaultString: nil, enumValues: []), Param(name: "contrast", type: "number", required: false, min: 0, max: 2, exclusiveMin: false, defaultNumber: 1, defaultString: nil, enumValues: []), Param(name: "saturation", type: "number", required: false, min: 0, max: 2, exclusiveMin: false, defaultNumber: 1, defaultString: nil, enumValues: [])],
      iosKind: "colorControls",
      serverOperation: "color_controls",
      serverChannel: "video",
      argMap: [:]
    ),
    EffectSpec(
      id: "color_filter",
      category: "color",
      summary: "Named colour tint or look",
      media: ["video", "image"],
      params: [Param(name: "filter", type: "string", required: true, min: nil, max: nil, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: ["red", "green", "blue", "yellow", "cyan", "magenta", "sepia", "grayscale", "black_and_white", "invert", "warm", "cool", "vintage"]), Param(name: "intensity", type: "number", required: false, min: 0, max: 1, exclusiveMin: false, defaultNumber: 1, defaultString: nil, enumValues: [])],
      iosKind: "colorFilter",
      serverOperation: "apply_color_filter",
      serverChannel: "video",
      argMap: [:]
    ),
    EffectSpec(
      id: "compressor",
      category: "audio",
      summary: "Dynamic range compression",
      media: ["video", "audio"],
      params: [Param(name: "threshold", type: "number", required: false, min: -60, max: 0, exclusiveMin: false, defaultNumber: 0, defaultString: nil, enumValues: []), Param(name: "ratio", type: "number", required: false, min: 1, max: 20, exclusiveMin: false, defaultNumber: 4, defaultString: nil, enumValues: []), Param(name: "attack", type: "number", required: false, min: 0.01, max: 2000, exclusiveMin: false, defaultNumber: 20, defaultString: nil, enumValues: []), Param(name: "release", type: "number", required: false, min: 0.01, max: 9000, exclusiveMin: false, defaultNumber: 250, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "audio_compressor",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "contrast",
      category: "color",
      summary: "Contrast",
      media: ["video", "image"],
      params: [Param(name: "contrast", type: "number", required: true, min: 0, max: 3, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: [])],
      iosKind: "contrast",
      serverOperation: "adjust_contrast",
      serverChannel: "video",
      argMap: [:]
    ),
    EffectSpec(
      id: "crop",
      category: "visual",
      summary: "Crop the frame",
      media: ["video", "image"],
      params: [Param(name: "x", type: "integer", required: true, min: 0, max: 16384, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: []), Param(name: "y", type: "integer", required: true, min: 0, max: 16384, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: []), Param(name: "width", type: "integer", required: true, min: 1, max: 16384, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: []), Param(name: "height", type: "integer", required: true, min: 1, max: 16384, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: [])],
      iosKind: "crop",
      serverOperation: "crop_video",
      serverChannel: "video",
      argMap: ["height": "height", "width": "width", "x": "x", "y": "y"]
    ),
    EffectSpec(
      id: "delay",
      category: "audio",
      summary: "Delay the audio in milliseconds",
      media: ["video", "audio"],
      params: [Param(name: "delay", type: "number", required: true, min: 0, max: 10000, exclusiveMin: false, defaultNumber: 0, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "delay_audio",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "dynamic_normalize",
      category: "audio",
      summary: "Tame volume swings while keeping musical dynamics",
      media: ["video", "audio"],
      params: [Param(name: "mode", type: "string", required: false, min: nil, max: nil, exclusiveMin: false, defaultNumber: nil, defaultString: "dynaudnorm", enumValues: ["dynaudnorm", "compand"]), Param(name: "frame_length", type: "number", required: false, min: 10, max: 8000, exclusiveMin: false, defaultNumber: 150, defaultString: nil, enumValues: []), Param(name: "gaussian_size", type: "integer", required: false, min: 3, max: 301, exclusiveMin: false, defaultNumber: 31, defaultString: nil, enumValues: []), Param(name: "attacks", type: "number", required: false, min: 0.01, max: 10, exclusiveMin: false, defaultNumber: 0.3, defaultString: nil, enumValues: []), Param(name: "decays", type: "number", required: false, min: 0.01, max: 10, exclusiveMin: false, defaultNumber: 0.8, defaultString: nil, enumValues: []), Param(name: "points", type: "string", required: false, min: nil, max: nil, exclusiveMin: false, defaultNumber: nil, defaultString: "-70/-70|-40/-30|-20/-15|0/-12", enumValues: []), Param(name: "gain", type: "number", required: false, min: -20, max: 20, exclusiveMin: false, defaultNumber: 3, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "audio_dynamic_normalize",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "echo",
      category: "audio",
      summary: "Echo with delay and decay",
      media: ["video", "audio"],
      params: [Param(name: "delay", type: "number", required: true, min: 0, max: 5000, exclusiveMin: false, defaultNumber: 1000, defaultString: nil, enumValues: []), Param(name: "decay", type: "number", required: true, min: 0, max: 1, exclusiveMin: false, defaultNumber: 0.5, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "echo_effect",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "equalizer",
      category: "audio",
      summary: "Parametric equalizer band",
      media: ["video", "audio"],
      params: [Param(name: "frequency", type: "number", required: true, min: 20, max: 20000, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: []), Param(name: "width", type: "number", required: false, min: 1, max: 10000, exclusiveMin: false, defaultNumber: 200, defaultString: nil, enumValues: []), Param(name: "gain", type: "number", required: true, min: -20, max: 20, exclusiveMin: false, defaultNumber: 0, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "equalizer",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "fade",
      category: "audio",
      summary: "Fade audio in or out",
      media: ["video", "audio"],
      params: [Param(name: "type", type: "string", required: true, min: nil, max: nil, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: ["in", "out"]), Param(name: "duration", type: "number", required: true, min: 0, max: 600, exclusiveMin: true, defaultNumber: 3, defaultString: nil, enumValues: []), Param(name: "start", type: "number", required: false, min: 0, max: 86400, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: [])],
      iosKind: "fade",
      serverOperation: "audio_fade",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "flanger",
      category: "audio",
      summary: "Flanger sweep",
      media: ["video", "audio"],
      params: [Param(name: "delay", type: "number", required: false, min: 0, max: 30, exclusiveMin: false, defaultNumber: 0, defaultString: nil, enumValues: []), Param(name: "depth", type: "number", required: false, min: 0, max: 10, exclusiveMin: false, defaultNumber: 2, defaultString: nil, enumValues: []), Param(name: "regen", type: "number", required: false, min: -95, max: 95, exclusiveMin: false, defaultNumber: 0, defaultString: nil, enumValues: []), Param(name: "width", type: "number", required: false, min: 0, max: 100, exclusiveMin: false, defaultNumber: 71, defaultString: nil, enumValues: []), Param(name: "speed", type: "number", required: false, min: 0.1, max: 10, exclusiveMin: false, defaultNumber: 0.5, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "audio_flanger",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "flip_horizontal",
      category: "visual",
      summary: "Flip horizontally",
      media: ["video", "image"],
      params: [],
      iosKind: "flipHorizontal",
      serverOperation: "flip_video_horizontal",
      serverChannel: "video",
      argMap: [:]
    ),
    EffectSpec(
      id: "flip_vertical",
      category: "visual",
      summary: "Flip vertically",
      media: ["video", "image"],
      params: [],
      iosKind: "flipVertical",
      serverOperation: "flip_video_vertical",
      serverChannel: "video",
      argMap: [:]
    ),
    EffectSpec(
      id: "gate",
      category: "audio",
      summary: "Noise gate",
      media: ["video", "audio"],
      params: [Param(name: "threshold", type: "number", required: false, min: -80, max: 0, exclusiveMin: false, defaultNumber: -50, defaultString: nil, enumValues: []), Param(name: "ratio", type: "number", required: false, min: 1, max: 20, exclusiveMin: false, defaultNumber: 2, defaultString: nil, enumValues: []), Param(name: "attack", type: "number", required: false, min: 0.01, max: 2000, exclusiveMin: false, defaultNumber: 20, defaultString: nil, enumValues: []), Param(name: "release", type: "number", required: false, min: 0.01, max: 9000, exclusiveMin: false, defaultNumber: 250, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "audio_gate",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "highpass",
      category: "audio",
      summary: "Remove frequencies below a cutoff",
      media: ["video", "audio"],
      params: [Param(name: "frequency", type: "number", required: true, min: 1, max: 20000, exclusiveMin: false, defaultNumber: 200, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "highpass_filter",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "hue",
      category: "color",
      summary: "Hue rotation",
      media: ["video", "image"],
      params: [Param(name: "degrees", type: "number", required: true, min: -360, max: 360, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: [])],
      iosKind: "hue",
      serverOperation: "adjust_hue",
      serverChannel: "video",
      argMap: [:]
    ),
    EffectSpec(
      id: "limiter",
      category: "audio",
      summary: "Limit peak level",
      media: ["video", "audio"],
      params: [Param(name: "level", type: "number", required: false, min: 0.5, max: 1, exclusiveMin: false, defaultNumber: 1, defaultString: nil, enumValues: []), Param(name: "attack", type: "number", required: false, min: 0.01, max: 100, exclusiveMin: false, defaultNumber: 5, defaultString: nil, enumValues: []), Param(name: "release", type: "number", required: false, min: 0.01, max: 1000, exclusiveMin: false, defaultNumber: 50, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "audio_limiter",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "lowpass",
      category: "audio",
      summary: "Remove frequencies above a cutoff",
      media: ["video", "audio"],
      params: [Param(name: "frequency", type: "number", required: true, min: 1, max: 20000, exclusiveMin: false, defaultNumber: 3000, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "lowpass_filter",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "normalize",
      category: "audio",
      summary: "Normalize loudness to a LUFS target",
      media: ["video", "audio"],
      params: [Param(name: "target", type: "number", required: true, min: -70, max: 0, exclusiveMin: false, defaultNumber: -16, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "normalize_audio",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "pan",
      category: "audio",
      summary: "Pan between left and right",
      media: ["video", "audio"],
      params: [Param(name: "pan", type: "number", required: true, min: -1, max: 1, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "audio_pan",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "phaser",
      category: "audio",
      summary: "Phaser",
      media: ["video", "audio"],
      params: [Param(name: "in_gain", type: "number", required: false, min: 0, max: 1, exclusiveMin: false, defaultNumber: 0.4, defaultString: nil, enumValues: []), Param(name: "out_gain", type: "number", required: false, min: 0, max: 1, exclusiveMin: false, defaultNumber: 0.74, defaultString: nil, enumValues: []), Param(name: "delay", type: "number", required: false, min: 0, max: 20, exclusiveMin: false, defaultNumber: 3, defaultString: nil, enumValues: []), Param(name: "decay", type: "number", required: false, min: 0, max: 0.99, exclusiveMin: false, defaultNumber: 0.4, defaultString: nil, enumValues: []), Param(name: "speed", type: "number", required: false, min: 0.1, max: 2, exclusiveMin: false, defaultNumber: 0.5, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "audio_phaser",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "reverse",
      category: "audio",
      summary: "Play the audio backwards",
      media: ["video", "audio"],
      params: [],
      iosKind: nil,
      serverOperation: "audio_reverse",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "rotate",
      category: "visual",
      summary: "Rotate the frame",
      media: ["video", "image"],
      params: [Param(name: "degrees", type: "number", required: true, min: -3600, max: 3600, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: [])],
      iosKind: "rotate",
      serverOperation: "rotate_video",
      serverChannel: "video",
      argMap: ["degrees": "angle"]
    ),
    EffectSpec(
      id: "saturation",
      category: "color",
      summary: "Saturation",
      media: ["video", "image"],
      params: [Param(name: "saturation", type: "number", required: true, min: 0, max: 3, exclusiveMin: false, defaultNumber: nil, defaultString: nil, enumValues: [])],
      iosKind: "saturation",
      serverOperation: "adjust_saturation",
      serverChannel: "video",
      argMap: [:]
    ),
    EffectSpec(
      id: "silence_remove",
      category: "audio",
      summary: "Trim silence from the start and end of the audio",
      media: ["video", "audio"],
      params: [Param(name: "start_threshold", type: "number", required: false, min: -80, max: 0, exclusiveMin: false, defaultNumber: -50, defaultString: nil, enumValues: []), Param(name: "start_duration", type: "number", required: false, min: 0, max: 30, exclusiveMin: false, defaultNumber: 0.5, defaultString: nil, enumValues: []), Param(name: "stop_threshold", type: "number", required: false, min: -80, max: 0, exclusiveMin: false, defaultNumber: -50, defaultString: nil, enumValues: []), Param(name: "stop_duration", type: "number", required: false, min: 0, max: 30, exclusiveMin: false, defaultNumber: 0.5, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "audio_silence_remove",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "stereo_widen",
      category: "audio",
      summary: "Widen or narrow the stereo image",
      media: ["video", "audio"],
      params: [Param(name: "delay", type: "number", required: false, min: 1, max: 100, exclusiveMin: false, defaultNumber: 20, defaultString: nil, enumValues: []), Param(name: "feedback", type: "number", required: false, min: 0, max: 0.9, exclusiveMin: false, defaultNumber: 0.3, defaultString: nil, enumValues: []), Param(name: "crossfeed", type: "number", required: false, min: 0, max: 0.8, exclusiveMin: false, defaultNumber: 0.3, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "audio_stereo_widen",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "treble",
      category: "audio",
      summary: "Boost or cut treble",
      media: ["video", "audio"],
      params: [Param(name: "gain", type: "number", required: true, min: -20, max: 20, exclusiveMin: false, defaultNumber: 0, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "treble_adjustment",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "tremolo",
      category: "audio",
      summary: "Periodic volume variation",
      media: ["video", "audio"],
      params: [Param(name: "frequency", type: "number", required: false, min: 0.1, max: 20, exclusiveMin: false, defaultNumber: 5, defaultString: nil, enumValues: []), Param(name: "depth", type: "number", required: false, min: 0, max: 1, exclusiveMin: false, defaultNumber: 0.5, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "audio_tremolo",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "vibrato",
      category: "audio",
      summary: "Periodic pitch variation",
      media: ["video", "audio"],
      params: [Param(name: "frequency", type: "number", required: false, min: 0.1, max: 20, exclusiveMin: false, defaultNumber: 5, defaultString: nil, enumValues: []), Param(name: "depth", type: "number", required: false, min: 0, max: 1, exclusiveMin: false, defaultNumber: 0.5, defaultString: nil, enumValues: [])],
      iosKind: nil,
      serverOperation: "audio_vibrato",
      serverChannel: "audio",
      argMap: [:]
    ),
    EffectSpec(
      id: "volume",
      category: "audio",
      summary: "Linear volume multiplier",
      media: ["video", "audio"],
      params: [Param(name: "volume", type: "number", required: true, min: 0, max: 4, exclusiveMin: false, defaultNumber: 1, defaultString: nil, enumValues: [])],
      iosKind: "volume",
      serverOperation: "adjust_volume",
      serverChannel: "audio",
      argMap: [:]
    )
    ]

    static func spec(_ id: String) -> EffectSpec? {
        effects.first { $0.id == id }
    }
}
