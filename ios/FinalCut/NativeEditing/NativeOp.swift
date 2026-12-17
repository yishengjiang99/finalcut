import CoreGraphics
import Foundation

/// One on-device edit. Frame ops run in a Core Image chain; timeline ops fold into an
/// `AVMutableComposition`; audio ops become an `AVAudioMix`. Values are already validated
/// against the canvas/duration they were applied to.
enum NativeOp: Equatable, Sendable {
    // Timeline (video only)
    case trim(start: Double, end: Double)
    case speed(Double)
    // Frame (video + photo)
    case crop(x: Int, y: Int, width: Int, height: Int)
    case rotate(degrees: Double)
    case flipHorizontal
    case flipVertical
    case resize(width: Int, height: Int)
    case pad(width: Int, height: Int)
    case colorControls(brightness: Double, contrast: Double, saturation: Double)
    case hue(degrees: Double)
    case colorFilter(filter: String, intensity: Double)
    case text(String, x: Int, y: Int, fontSize: Int, color: RGBAColor)
    // Grouped effect tools (docs/ios/ON_DEVICE_TOOLS.md §9; src/server/iosGroupedTools.js).
    case channelMixer(ChannelMixerOp)
    case colorAdjust(ColorAdjustOp)
    case applyFilter(ApplyFilterOp)
    case stylize(StylizeOp)
    case blurSharpen(BlurSharpenOp)
    case lut(LutOp)
    case vignetteGrain(VignetteGrainOp)
    case segment(SegmentOp)
    /// `radians` is the `CIStraightenFilter` inputAngle: the negated measured
    /// horizon, clamped to ±π. The filter rotates and scales to fill.
    case levelHorizon(radians: Double)
    // Audio (video only)
    case volume(Double)
    case fade(isIn: Bool, duration: Double, start: Double?)
    /// YouTube soundtrack (`youtube_soundtrack`): the fetched AAC in the app's cache,
    /// played from `startOffset` and trimmed to the video's length by the composer;
    /// the original audio is scaled to `originalVolume` (0 = replaced by the song).
    case soundtrack(file: URL, startOffset: Double, originalVolume: Double)
    case audioEffect(AudioEffectOp)
    // Output settings (applied on export)
    case outputFormat(String)
    /// Burned-in captions (on-device `generate_captions`), timed on the timeline at the
    /// moment they were made; later trims/speed changes remap them (`EditStack.captionCues`).
    /// `style` is the look they were created with. A later `captionStyle` overrides it.
    case captions(CaptionBurn)
    /// Restyle of the latest caption track (`style_captions`). Does not move the cues,
    /// so trims that happened before or after still apply. One undo restores the previous look.
    case captionStyle(CaptionOverlayStyle)
    /// Burned-in lyric / translated captions (`lyric_captions`, cloud transcription + translation),
    /// drawn by `LyricCaptionRenderer`. Replaces earlier captions; follows later trims/speed changes.
    case lyricCaptions(LyricCaptionTrack)

    var isTimeline: Bool {
        switch self { case .trim, .speed: return true; default: return false }
    }

    var isFrame: Bool {
        switch self {
        case .crop, .rotate, .flipHorizontal, .flipVertical, .resize, .pad, .colorControls, .hue, .colorFilter, .text,
             .channelMixer, .colorAdjust, .applyFilter, .stylize, .blurSharpen, .lut, .vignetteGrain, .segment,
             .levelHorizon:
            return true
        default:
            return false
        }
    }

    var isAudio: Bool {
        switch self { case .volume, .fade, .soundtrack, .audioEffect: return true; default: return false }
    }
}

struct RGBAColor: Equatable, Sendable {
    var r: Double, g: Double, b: Double, a: Double

    static let white = RGBAColor(r: 1, g: 1, b: 1, a: 1)

    var cgColor: CGColor { CGColor(srgbRed: r, green: g, blue: b, alpha: a) }

    private static let named: [String: RGBAColor] = [
        "white": .white,
        "black": RGBAColor(r: 0, g: 0, b: 0, a: 1),
        "red": RGBAColor(r: 1, g: 0, b: 0, a: 1),
        "green": RGBAColor(r: 0, g: 0.5, b: 0, a: 1),
        "lime": RGBAColor(r: 0, g: 1, b: 0, a: 1),
        "blue": RGBAColor(r: 0, g: 0, b: 1, a: 1),
        "yellow": RGBAColor(r: 1, g: 1, b: 0, a: 1),
        "cyan": RGBAColor(r: 0, g: 1, b: 1, a: 1),
        "magenta": RGBAColor(r: 1, g: 0, b: 1, a: 1),
        "orange": RGBAColor(r: 1, g: 0.647, b: 0, a: 1),
        "purple": RGBAColor(r: 0.5, g: 0, b: 0.5, a: 1),
        "pink": RGBAColor(r: 1, g: 0.753, b: 0.796, a: 1),
        "gray": RGBAColor(r: 0.5, g: 0.5, b: 0.5, a: 1),
        "grey": RGBAColor(r: 0.5, g: 0.5, b: 0.5, a: 1),
    ]

    /// Parses the server's `safeColor` forms: a name or `#rgb`/`#rrggbb`/`#rrggbbaa` (also `0x…`).
    static func parse(_ raw: String) -> RGBAColor? {
        let value = raw.trimmingCharacters(in: .whitespaces).lowercased()
        if let named = named[value] { return named }
        var hex = value
        if hex.hasPrefix("#") { hex.removeFirst() } else if hex.hasPrefix("0x") { hex.removeFirst(2) } else { return nil }
        if hex.count == 3 { hex = hex.map { "\($0)\($0)" }.joined() }
        guard hex.count == 6 || hex.count == 8, let v = UInt64(hex, radix: 16) else { return nil }
        if hex.count == 6 {
            return RGBAColor(r: Double((v >> 16) & 0xff) / 255, g: Double((v >> 8) & 0xff) / 255, b: Double(v & 0xff) / 255, a: 1)
        }
        return RGBAColor(r: Double((v >> 24) & 0xff) / 255, g: Double((v >> 16) & 0xff) / 255,
                         b: Double((v >> 8) & 0xff) / 255, a: Double(v & 0xff) / 255)
    }
}

/// The folded state an op is validated against.
struct NativeCanvas: Equatable, Sendable {
    var width: Int
    var height: Int
    /// Seconds (0 for photos).
    var duration: Double
    var isPhoto: Bool
    var hasAudio: Bool

    /// Applies `op`'s effect on size/duration.
    func applying(_ op: NativeOp) -> NativeCanvas {
        var next = self
        switch op {
        case .trim(let start, let end):
            next.duration = max(0, min(end, duration) - start)
        case .speed(let factor):
            next.duration = duration / factor
        case .crop(_, _, let w, let h):
            next.width = w; next.height = h
        case .rotate(let degrees):
            if Self.isQuarterTurn(degrees), Int((degrees / 90).rounded()).isOdd {
                swap(&next.width, &next.height)
            }
        case .resize(let w, let h), .pad(let w, let h):
            next.width = w; next.height = h
        default:
            break
        }
        return next
    }

    static func isQuarterTurn(_ degrees: Double) -> Bool {
        abs(degrees / 90 - (degrees / 90).rounded()) < 1e-6
    }
}

private extension Int {
    var isOdd: Bool { self % 2 != 0 }
}

enum NativeToolError: Error, Equatable {
    case invalidArguments(String)
    case unsupportedOnDevice
    case unsupportedForPhoto

    /// Stable string returned to the model.
    var toolError: String {
        switch self {
        case .invalidArguments: return ServerErrorCode.invalidArguments
        case .unsupportedOnDevice: return "unsupported_on_device"
        case .unsupportedForPhoto: return ServerErrorCode.unsupportedForPhoto
        }
    }
}

/// Result of parsing a tool call for on-device execution.
enum NativePlan: Equatable {
    /// Push this op onto the edit stack.
    case apply(NativeOp)
    /// Answer without changing the stack.
    case query(String)
    /// On-device captions: transcribe the edited clip's audio (async, not a plain op).
    case captions(language: String?, burnIn: Bool)
    /// `style_captions`: change the look of captions already on the timeline.
    case styleCaptions(CaptionStylePatch)
    /// `clear_captions`: remove every caption in one undoable step.
    case clearCaptions
    /// `lyric_captions`: cloud transcription + translation, burned in as an overlay.
    case lyricCaptions(LyricCaptionRequest)
    /// `read_speech`: transcribe and answer in chat. Does not change the edit stack.
    case readSpeech(SpeechTask)
    /// `youtube_soundtrack`: fetch the YouTube audio from the server, then push a
    /// `.soundtrack` op with the mix settings (async, not a plain op).
    case youtubeSoundtrack(url: String, startOffset: Double, originalVolume: Double)
    /// `add_soundtrack`: the server generates original music (GBK) from `arguments`,
    /// then a `.soundtrack` op mixes it in (async, not a plain op).
    case generatedSoundtrack(arguments: [String: JSONValue], originalVolume: Double)
}

/// Maps schema tool calls (docs/api/tools-schema.v1.json) onto `NativeOp`s, validating
/// arguments against the current canvas with the same rules as the server.
enum NativeToolParser {
    /// Tools that run on the device in this build (docs/ios/native-tools.md, "iOS allowlist").
    static let supportedTools: [String] = [
        "trim_video", "adjust_speed", "crop_video", "rotate_video", "flip_video_horizontal",
        "flip_video_vertical", "resize_video", "resize_video_preset", "adjust_brightness",
        "adjust_contrast", "adjust_saturation", "adjust_hue", "apply_color_filter", "add_text",
        "adjust_audio_volume", "audio_fade", "get_video_dimensions", "get_supported_formats",
        "convert_video_format", "convert_image_format", "generate_captions", "lyric_captions", "read_speech",
        "style_captions", "clear_captions",
        "youtube_soundtrack", "add_soundtrack",
        "channel_mixer", "color_adjust", "apply_filter", "stylize", "blur_sharpen",
        "lut", "vignette_grain", "segment", "audio_effect",
    ]

    static let photoTools: Set<String> = [
        "crop_video", "rotate_video", "flip_video_horizontal", "flip_video_vertical", "resize_video",
        "resize_video_preset", "adjust_brightness", "adjust_contrast", "adjust_saturation", "adjust_hue",
        "apply_color_filter", "add_text", "convert_image_format", "get_video_dimensions", "get_supported_formats",
        "apply_effect", "clear_effect", "list_effects",
        "channel_mixer", "color_adjust", "apply_filter", "stylize", "blur_sharpen",
        "lut", "vignette_grain", "segment",
        "level_horizon",
    ]

    static let colorFilters: Set<String> = [
        "red", "green", "blue", "yellow", "cyan", "magenta", "sepia", "grayscale",
        "black_and_white", "invert", "warm", "cool", "vintage",
    ]

    /// Reference sizes for each preset aspect (1080-class). The size actually
    /// applied is scaled to the canvas being edited — see `scaledPreset`.
    static let presets: [String: (Int, Int)] = [
        "9:16": (1080, 1920), "16:9": (1920, 1080), "1:1": (1080, 1080), "2:3": (1080, 1620), "3:2": (1620, 1080),
    ]

    /// Scales a preset's aspect to `canvas`: the result's long edge equals the
    /// canvas's long edge, so a preset never caps the source's resolution (a
    /// 4K portrait source gets a 2160×3840 canvas for 9:16, not 1080×1920)
    /// and a 1080p source reproduces the reference sizes. Dimensions are
    /// rounded to even, minimum 2.
    static func scaledPreset(_ size: (Int, Int), to canvas: NativeCanvas) -> (Int, Int) {
        let reference = Double(max(size.0, size.1))
        let target = Double(max(canvas.width, canvas.height))
        guard reference > 0, target > 0 else { return size }
        let scale = target / reference
        func even(_ v: Double) -> Int { max(2, Int((v / 2).rounded()) * 2) }
        return (even(Double(size.0) * scale), even(Double(size.1) * scale))
    }

    static func isSupported(_ tool: String) -> Bool {
        supportedTools.contains(ToolCatalog.canonicalName(tool))
    }

    static func plan(tool rawName: String, arguments a: [String: JSONValue], canvas: NativeCanvas) -> Result<NativePlan, NativeToolError> {
        let tool = ToolCatalog.canonicalName(rawName)
        guard ToolCatalog.isKnown(tool) else { return .failure(.invalidArguments("unknown_tool")) }
        guard supportedTools.contains(tool) else {
            return .failure(.unsupportedOnDevice)
        }
        // Timeline tools on a photo are planned here; the executor promotes the
        // photo to a still video (with a silent audio track) before running them.
        let missing = ToolCatalog.missingRequiredArgs(tool: tool, arguments: a)
        if !missing.isEmpty { return .failure(.invalidArguments("missing: \(missing.joined(separator: ", "))")) }

        func num(_ key: String) -> Double? {
            guard let v = a[key] else { return nil }
            if let d = v.doubleValue, d.isFinite { return d }
            if let s = v.stringValue, let d = Double(s.trimmingCharacters(in: .whitespaces)), d.isFinite { return d }
            return nil
        }
        func bad(_ why: String) -> Result<NativePlan, NativeToolError> { .failure(.invalidArguments(why)) }
        func op(_ o: NativeOp) -> Result<NativePlan, NativeToolError> { .success(.apply(o)) }

        switch tool {
        case "get_video_dimensions", "get_supported_formats":
            return .success(.query(tool))

        case "generate_captions":
            guard canvas.hasAudio || canvas.isPhoto else { return bad("no audio track") }
            let language = a["language"]?.stringValue?.trimmingCharacters(in: .whitespaces)
            let burnIn = a["burn_in"]?.boolValue ?? (a["burn_in"]?.stringValue).map { $0.lowercased() != "false" } ?? true
            return .success(.captions(language: (language?.isEmpty ?? true) || language?.lowercased() == "auto" ? nil : language,
                                      burnIn: burnIn))

        case "style_captions":
            return .success(.styleCaptions(CaptionStylePatch.parse(a)))

        case "clear_captions":
            return .success(.clearCaptions)

        case "read_speech":
            return .success(.readSpeech(SpeechQuestion.task(from: a)))

        case "lyric_captions":
            guard canvas.hasAudio || canvas.isPhoto else { return bad("no audio track") }
            guard let target = a["target_language"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !target.isEmpty, target.count <= 64 else { return bad("target_language") }
            var source: String?
            if let raw = a["source_language"], raw != .null {
                guard let s = raw.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines), s.count <= 64 else { return bad("source_language") }
                source = s.isEmpty || s.lowercased() == "auto" ? nil : s
            }
            var mode = LyricMode.auto
            if let raw = a["mode"], raw != .null {
                guard let m = raw.stringValue.flatMap({ LyricMode(rawValue: $0.lowercased()) }) else { return bad("mode") }
                mode = m
            }
            var position: Double?
            if a["position_from_bottom_pct"] != nil, a["position_from_bottom_pct"] != .null {
                guard let p = num("position_from_bottom_pct"), p >= 0, p <= 45 else { return bad("position_from_bottom_pct 0..45") }
                position = p
            }
            var fontSize: Int?
            if a["font_size"] != nil, a["font_size"] != .null {
                guard let f = num("font_size"), f >= 8, f <= 400 else { return bad("font_size 8..400") }
                fontSize = Int(f.rounded())
            }
            return .success(.lyricCaptions(LyricCaptionRequest(
                targetLanguage: target, sourceLanguage: source, mode: mode,
                positionFromBottomPct: position, fontSize: fontSize)))

        case "trim_video":
            guard let start = parseTime(a["start"]), let end = parseTime(a["end"]) else { return bad("start/end") }
            guard start >= 0, end > start, start < canvas.duration else { return bad("range") }
            return op(.trim(start: start, end: min(end, canvas.duration)))

        case "adjust_speed":
            guard let speed = num("speed"), speed >= 0.25, speed <= 4 else { return bad("speed 0.25-4") }
            return op(.speed(speed))

        case "crop_video":
            guard let x = num("x"), let y = num("y"), let w = num("width"), let h = num("height") else { return bad("crop") }
            let (xi, yi, wi, hi) = (Int(x.rounded()), Int(y.rounded()), Int(w.rounded()), Int(h.rounded()))
            guard xi >= 0, yi >= 0, wi >= 2, hi >= 2, xi + wi <= canvas.width, yi + hi <= canvas.height else {
                return bad("crop outside \(canvas.width)x\(canvas.height)")
            }
            return op(.crop(x: xi, y: yi, width: wi, height: hi))

        case "rotate_video":
            guard let angle = num("angle"), abs(angle) <= 3600 else { return bad("angle") }
            return op(.rotate(degrees: angle))

        case "flip_video_horizontal":
            return op(.flipHorizontal)
        case "flip_video_vertical":
            return op(.flipVertical)

        case "resize_video":
            guard var w = num("width").map({ Int($0.rounded()) }), var h = num("height").map({ Int($0.rounded()) }) else {
                return bad("width/height")
            }
            if w < 0 && h < 0 || w == 0 || h == 0 { return bad("width/height") }
            if w < 0 { w = Int((Double(h) * Double(canvas.width) / Double(canvas.height)).rounded()) }
            if h < 0 { h = Int((Double(w) * Double(canvas.height) / Double(canvas.width)).rounded()) }
            guard w >= 2, h >= 2, w <= 8192, h <= 8192 else { return bad("size") }
            return op(.resize(width: w, height: h))

        case "resize_video_preset":
            guard let preset = a["preset"]?.stringValue, let size = presets[preset] else { return bad("preset") }
            let scaled = scaledPreset(size, to: canvas)
            return op(.pad(width: scaled.0, height: scaled.1))

        case "adjust_brightness":
            guard let v = num("brightness"), v >= -1, v <= 1 else { return bad("brightness -1..1") }
            return op(.colorControls(brightness: v, contrast: 1, saturation: 1))
        case "adjust_contrast":
            guard let v = num("contrast"), v >= 0, v <= 3 else { return bad("contrast 0..3") }
            return op(.colorControls(brightness: 0, contrast: v, saturation: 1))
        case "adjust_saturation":
            guard let v = num("saturation"), v >= 0, v <= 3 else { return bad("saturation 0..3") }
            return op(.colorControls(brightness: 0, contrast: 1, saturation: v))
        case "adjust_hue":
            guard let v = num("degrees"), abs(v) <= 360 else { return bad("degrees") }
            return op(.hue(degrees: v))

        case "apply_color_filter":
            guard var filter = a["filter"]?.stringValue?.lowercased()
                .replacingOccurrences(of: "-", with: "_").replacingOccurrences(of: " ", with: "_") else { return bad("filter") }
            switch filter {
            case "gray", "greyscale", "monochrome": filter = "grayscale"
            case "b&w", "bw": filter = "black_and_white"
            case "negative": filter = "invert"
            default: break
            }
            guard colorFilters.contains(filter) else { return bad("filter") }
            let intensity = a["intensity"] == nil || a["intensity"] == .null ? 1 : num("intensity")
            guard let intensity, intensity >= 0, intensity <= 1 else { return bad("intensity 0..1") }
            return op(.colorFilter(filter: filter, intensity: intensity))

        case "add_text":
            guard let text = a["text"]?.stringValue, !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
                  text.count <= 500 else { return bad("text") }
            let x = num("x").map { Int($0.rounded()) } ?? 10
            let y = num("y").map { Int($0.rounded()) } ?? 10
            let size = num("fontsize").map { Int($0.rounded()) } ?? 24
            guard size >= 4, size <= 500 else { return bad("fontsize") }
            let colorName = a["color"]?.stringValue ?? "white"
            guard let color = RGBAColor.parse(colorName.isEmpty ? "white" : colorName) else { return bad("color") }
            return op(.text(text, x: x, y: y, fontSize: size, color: color))

        case "youtube_soundtrack":
            // Validation mirrors the web tool; the server re-validates the link
            // (invalid_youtube_url) and the 10-minute cap on fetch.
            guard let url = a["url"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !url.isEmpty, url.count <= 2048 else { return bad("url") }
            let startOffset = a["start_offset"] == nil || a["start_offset"] == .null ? 0 : num("start_offset")
            guard let startOffset, startOffset >= 0, startOffset <= 600 else { return bad("start_offset 0..600") }
            let originalVolume = a["original_volume"] == nil || a["original_volume"] == .null ? 0 : num("original_volume")
            guard let originalVolume, originalVolume >= 0, originalVolume <= 1 else { return bad("original_volume 0..1") }
            return .success(.youtubeSoundtrack(url: url, startOffset: startOffset, originalVolume: originalVolume))

        case "add_soundtrack":
            guard let prompt = a["prompt"]?.stringValue, !prompt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            else { return bad("prompt") }
            guard let duration = num("duration_seconds"), duration > 0 else { return bad("duration_seconds") }
            let originalVolume = a["original_volume"] == nil || a["original_volume"] == .null ? 0.3 : num("original_volume")
            guard let originalVolume, originalVolume >= 0, originalVolume <= 1 else { return bad("original_volume 0..1") }
            return .success(.generatedSoundtrack(arguments: a, originalVolume: originalVolume))

        case "adjust_audio_volume":
            guard canvas.hasAudio else { return bad("no audio track") }
            guard let v = num("volume"), v >= 0, v <= 4 else { return bad("volume 0..4") }
            return op(.volume(v))

        case "audio_fade":
            guard canvas.hasAudio else { return bad("no audio track") }
            guard let type = a["type"]?.stringValue?.lowercased(), type == "in" || type == "out" else { return bad("type") }
            guard let d = num("duration"), d > 0 else { return bad("duration") }
            var start: Double?
            if a["start"] != nil, a["start"] != .null {
                guard let s = num("start"), s >= 0, s < canvas.duration else { return bad("start") }
                start = s
            }
            return op(.fade(isIn: type == "in", duration: min(d, canvas.duration), start: start))

        case "convert_video_format":
            guard let f = a["format"]?.stringValue?.lowercased() else { return bad("format") }
            guard f == "mp4" || f == "mov" else { return .failure(.unsupportedOnDevice) }
            return op(.outputFormat(f))

        case "convert_image_format":
            guard canvas.isPhoto else { return bad("photos only") }
            guard var f = a["format"]?.stringValue?.lowercased() else { return bad("format") }
            if f == "jpeg" { f = "jpg" }
            guard f == "jpg" || f == "png" else { return .failure(.unsupportedOnDevice) }
            return op(.outputFormat(f))

        case "channel_mixer", "color_adjust", "apply_filter", "stylize", "blur_sharpen",
             "lut", "vignette_grain", "segment", "audio_effect":
            return GroupedToolParser.plan(tool: tool, arguments: a, canvas: canvas)

        default:
            return .failure(.unsupportedOnDevice)
        }
    }

    /// Seconds, or `[[HH:]MM:]SS[.ms]`, from a number or string.
    static func parseTime(_ value: JSONValue?) -> Double? {
        guard let value else { return nil }
        if let d = value.doubleValue { return d.isFinite ? d : nil }
        guard let s = value.stringValue?.trimmingCharacters(in: .whitespaces), !s.isEmpty else { return nil }
        let parts = s.split(separator: ":", omittingEmptySubsequences: false).map(String.init)
        guard parts.count <= 3 else { return nil }
        var total = 0.0
        for part in parts {
            guard let v = Double(part), v >= 0 else { return nil }
            total = total * 60 + v
        }
        return total
    }
}
