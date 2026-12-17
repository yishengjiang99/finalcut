import Foundation

/// Tool names/required args from the server's versioned schema
/// (`GET /api/tools/schema`, committed as `docs/api/tools-schema.v1.json`),
/// plus how iOS executes each tool call today (server jobs API, captions flow, or locally).
///
/// Rule: a tool is **never** sent to the server with missing required args.
enum ToolCatalog {
    static let schemaVersion = "1"

    static let requiredArgs: [String: [String]] = [
        "resize_video": ["width", "height"],
        "crop_video": ["x", "y", "width", "height"],
        "rotate_video": ["angle"],
        "flip_video_horizontal": [],
        "add_text": ["text"],
        "trim_video": ["start", "end"],
        "adjust_speed": ["speed"],
        "add_audio_track": ["audioFile"],
        "adjust_audio_volume": ["volume"],
        "audio_fade": ["type", "duration"],
        "audio_highpass": ["frequency"],
        "audio_lowpass": ["frequency"],
        "audio_echo": ["delay", "decay"],
        "adjust_bass": ["gain"],
        "adjust_treble": ["gain"],
        "audio_equalizer": ["frequency", "gain"],
        "normalize_audio": ["target"],
        "audio_delay": ["delay"],
        "audio_chorus": [],
        "audio_flanger": [],
        "audio_phaser": [],
        "audio_vibrato": [],
        "audio_tremolo": [],
        "audio_compressor": [],
        "audio_dynamic_normalize": [],
        "audio_gate": [],
        "audio_stereo_widen": [],
        "audio_reverse": [],
        "audio_limiter": [],
        "audio_silence_remove": [],
        "audio_pan": ["pan"],
        "resize_video_preset": ["preset"],
        // Subject-tracked crop to 9:16, 1:1, or 4:5. The executor analyzes
        // with Vision, then renders through the server when Cloud processing is on.
        "reframe_video": ["preset"],
        "adjust_brightness": ["brightness"],
        "adjust_hue": ["degrees"],
        "adjust_saturation": ["saturation"],
        "get_video_dimensions": [],
        "convert_video_format": ["format"],
        "convert_audio_format": ["format"],
        "extract_audio": [],
        "get_supported_formats": [],
        "generate_captions": [],
        "style_captions": [],
        "clear_captions": [],
        // Transcript answers (no burn). Same on-device recognizer as generate_captions.
        "read_speech": [],
        // Cloud jobs (POST /api/jobs/process-video). Not in NativeToolParser, so they
        // upload when Cloud processing is on and the result rebases the undo stack.
        "stabilize_video": [],
        "remove_silences": [],
        // Sandboxed server filter graph (POST /api/filter-graph plan, then a process-video job).
        // stabilize_video and remove_silences are recipes of this tool.
        "run_filter_graph": ["action"],
        // Cloud transcription + translation, audio-only upload (docs/api/LYRIC_CAPTIONS.md).
        "lyric_captions": ["target_language"],
        // Server-side FFmpeg fallback (POST /api/ffmpeg-cli[/run]). Known to the planner so an
        // unhandled request falls through to the cloud path instead of "unknown_tool"; never in
        // NativeToolParser.supportedTools, so on-device planning yields unsupportedOnDevice.
        "ffmpeg_cli": ["action"],
        // YouTube soundtrack (docs/api/YOUTUBE_SOUNDTRACK.md): runs through
        // `NativeToolParser` → `EditorViewModel.runYouTubeSoundtrack` (server fetch of
        // the audio, on-device mix); never the jobs API.
        "youtube_soundtrack": ["url"],
        // Generated soundtrack (server runs GBK, returns WAV; on-device mix). Build 39+.
        "add_soundtrack": ["prompt", "duration_seconds"],
        // Multi-clip timeline tools — the landed server contract
        // (src/server/iosTimelineTools.js; camelCase args; build 14+;
        // Timeline/TimelineToolExecutor.swift).
        "get_project_timeline": [],
        "list_project_assets": [],
        "get_clip_details": ["clipId"],
        "get_audio_track_details": ["trackId"],
        "get_project_info": [],
        "get_project_duration": [],
        "append_video_clips": ["clips"],
        "insert_video_clip": ["assetId", "atIndex"],
        "reorder_video_clips": ["orderedClipIds"],
        "split_video_clip": ["clipId", "atProjectTime"],
        "trim_video_clip": ["clipId", "sourceStart", "sourceEnd"],
        "remove_video_clip": ["clipId"],
        "duplicate_video_clip": ["clipId"],
        "set_clip_speed": ["speed"],
        "set_clip_effect": ["effect"],
        "apply_effect": ["target", "effect"],
        "clear_effect": ["target"],
        "list_effects": [],
        "set_clip_original_audio": [],
        "set_clip_transition": ["clipId", "kind"],
        "create_audio_track": [],
        "add_audio_clip": ["assetId", "timelineStart"],
        "move_audio_clip": ["clipId", "timelineStart"],
        "trim_audio_clip": ["clipId", "sourceStart", "sourceDuration"],
        "remove_audio_clip": ["clipId"],
        "set_audio_clip_volume": ["volume"],
        "set_audio_track_volume": ["volume"],
        "mute_audio_track": ["muted"],
        "set_audio_clip_fade": ["clipId"],
        "loop_audio_clip": ["clipId"],
        "apply_audio_ducking": ["trackId"],
        "set_project_canvas": ["width", "height"],
        "batch_timeline_edits": ["operations"],
        "run_edit_plan": ["steps"],
        "sync_cuts_to_beats": [],
        // On-device highlight reel (build 71+). Scored and assembled in HighlightReelExecutor.
        "make_highlight_reel": [],
        // On-device Vision analysis (MediaAnalyzer, Timeline/MediaAnalysisExecutor.swift). Read-only.
        "analyze_media": [],
        "search_media": [],
        // On-device cover-frame picks (src/server/iosVisionTools.js, ThumbnailPicker.swift).
        "pick_thumbnail": [],
        "edit_recipe": ["action"],
        "select_timeline_clip": [],
        "seek_playhead": ["seconds"],
        "apply_color_filter": ["filter"],
        "adjust_contrast": ["contrast"],
        "flip_video_vertical": [],
        "convert_image_format": ["format"],
        "channel_mixer": ["preset"],
        "color_adjust": ["adjust"],
        "apply_filter": ["name"],
        "stylize": ["preset"],
        "blur_sharpen": ["mode"],
        "lut": ["preset"],
        "vignette_grain": ["effect"],
        "segment": ["action"],
        "audio_effect": ["effect"],
        // Measured on device. No angle argument — a guessed tilt would be an estimate.
        "level_horizon": [],
    ]

    /// Legacy web `toolFunctions` names → schema names.
    static let aliases: [String: String] = [
        "adjust_volume": "adjust_audio_volume",
        "highpass_filter": "audio_highpass",
        "lowpass_filter": "audio_lowpass",
        "echo_effect": "audio_echo",
        "bass_adjustment": "adjust_bass",
        "treble_adjustment": "adjust_treble",
        "equalizer": "audio_equalizer",
        "delay_audio": "audio_delay",
        "get_video_info": "get_video_dimensions",
    ]

    /// Schema tool name → `ffmpegOps` operation when they differ.
    static let serverOperation: [String: String] = [
        "adjust_speed": "speed_video",
        "adjust_audio_volume": "adjust_volume",
        "audio_highpass": "highpass_filter",
        "audio_lowpass": "lowpass_filter",
        "audio_echo": "echo_effect",
        "adjust_bass": "bass_adjustment",
        "adjust_treble": "treble_adjustment",
        "audio_equalizer": "equalizer",
        "audio_delay": "delay_audio",
        "resize_video_preset": "resize_video",
    ]

    static let presetSizes: [String: (width: Int, height: Int)] = [
        "9:16": (1080, 1920), "16:9": (1920, 1080), "1:1": (1080, 1080),
        "2:3": (1080, 1620), "3:2": (1620, 1080),
    ]

    /// Tools the jobs API cannot run for iOS yet (secondary inputs / multi-clip).
    static let unavailableOnIOS: Set<String> = ["add_audio_track", "add_video_transition"]

    /// Server operations that accept photos (docs/PHOTO_SUPPORT.md). Everything else on a
    /// photo is answered locally with `unsupported_for_photo` without uploading.
    static let photoSupportedOperations: Set<String> = [
        "resize_video", "crop_video", "rotate_video", "flip_video_horizontal", "flip_video_vertical",
        "add_text", "adjust_brightness", "adjust_contrast", "adjust_hue", "adjust_saturation",
        "apply_color_filter", "convert_image_format",
        "apply_effect", "clear_effect", "list_effects", "reframe_video",
        "channel_mixer", "color_adjust", "apply_filter", "stylize",
        "blur_sharpen", "lut", "vignette_grain", "segment",
        "level_horizon",
    ]

    static func canonicalName(_ name: String) -> String {
        aliases[name] ?? name
    }

    static func isKnown(_ name: String) -> Bool {
        requiredArgs[canonicalName(name)] != nil
    }

    /// Required args that are absent, null, or empty strings.
    static func missingRequiredArgs(tool: String, arguments: [String: JSONValue]) -> [String] {
        let required = requiredArgs[canonicalName(tool)] ?? []
        return required.filter { key in
            guard let value = arguments[key] else { return true }
            switch value {
            case .null: return true
            case .string(let s): return s.trimmingCharacters(in: .whitespaces).isEmpty
            default: return false
            }
        }
    }

    enum Plan: Equatable {
        /// Run on the server jobs API with this operation + args.
        case serverJob(operation: String, args: [String: JSONValue])
        /// Run the captions three-step flow (generate → translate? → burn?).
        case captions(language: String, translateLanguage: String?, burnIn: Bool)
        /// Answered on device without an upload.
        case localQuery(tool: String)
        /// Server-side FFmpeg fallback: upload the video to POST /api/ffmpeg-cli/run
        /// (or JSON-only discover/plan) and download the processed result.
        case ffmpegCli(arguments: [String: JSONValue])
        /// Sandboxed filter-graph job. `run` without a plan_id is rejected; the executor
        /// plans first, then uploads. The job result is rebased, so it stays undoable.
        case filterGraph(arguments: [String: JSONValue])
        /// Not executed; returned to the model as `{ ok: false, error }`.
        case reject(error: String)
    }

    /// Decide how to execute a model tool call. `mediaDuration` (seconds) lets us fill
    /// `audio_fade.start`, which the server reads but the schema doesn't expose.
    static func plan(
        tool rawName: String,
        arguments: [String: JSONValue],
        mediaDuration: Double? = nil,
        isPhoto: Bool = false
    ) -> Plan {
        let plan = basePlan(tool: rawName, arguments: arguments, mediaDuration: mediaDuration)
        guard isPhoto else { return plan }
        let tool = canonicalName(rawName)
        if tool == "stabilize_video" || tool == "remove_silences" || tool == FilterGraphPlanner.toolName {
            return .reject(error: ServerErrorCode.unsupportedForPhoto)
        }
        switch plan {
        case .ffmpegCli, .filterGraph:
            // Photos never take the FFmpeg fallback; native tools convert to a still video first.
            return .reject(error: ServerErrorCode.unsupportedForPhoto)
        default:
            // Captions, soundtrack, trim, and other timeline tools are planned
            // as usual; the executor turns the photo into a still video first.
            return plan
        }
    }

    private static func basePlan(tool rawName: String, arguments: [String: JSONValue], mediaDuration: Double?) -> Plan {
        let tool = canonicalName(rawName)
        // Known web tools with no iOS path say so, rather than looking unknown.
        if unavailableOnIOS.contains(tool) {
            return .reject(error: "not_available_on_ios")
        }
        guard requiredArgs[tool] != nil else { return .reject(error: "unknown_tool") }
        let missing = missingRequiredArgs(tool: tool, arguments: arguments)
        if !missing.isEmpty {
            return .reject(error: "missing_required_args: \(missing.joined(separator: ", "))")
        }
        switch tool {
        case "get_video_dimensions", "get_supported_formats":
            return .localQuery(tool: tool)
        case "generate_captions":
            let language = arguments["language"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 } ?? "auto"
            let translate = arguments["translate_language"]?.stringValue.flatMap { $0.isEmpty ? nil : $0 }
            let burnIn = arguments["burn_in"]?.boolValue ?? true
            return .captions(language: language, translateLanguage: translate, burnIn: burnIn)
        case "style_captions", "clear_captions":
            // On-device only. NativeToolParser runs these; never upload the video for a restyle.
            return .reject(error: "unsupported_on_device")
        case "resize_video_preset":
            guard let preset = arguments["preset"]?.stringValue, let size = presetSizes[preset] else {
                return .reject(error: "invalid_arguments: preset must be one of \(presetSizes.keys.sorted().joined(separator: ", "))")
            }
            return .serverJob(operation: "resize_video", args: [
                "width": .number(Double(size.width)),
                "height": .number(Double(size.height)),
            ])
        case SmartReframe.toolName:
            // Fallback when the executor did not attach a tracked path: the server
            // center-crops. The chat path analyzes first and sends keyframes.
            guard let preset = SmartReframe.canonicalPreset(arguments["preset"]?.stringValue) else {
                return .reject(error: "invalid_arguments: preset must be 9:16, 1:1, or 4:5")
            }
            var args = arguments
            args["preset"] = .string(preset)
            return .serverJob(operation: SmartReframe.toolName, args: args)
        case "audio_fade":
            var args = arguments
            if args["start"] == nil {
                let duration = args["duration"]?.doubleValue ?? 0
                let isOut = args["type"]?.stringValue == "out"
                let start = isOut ? max(0, (mediaDuration ?? duration) - duration) : 0
                args["start"] = .number(start)
            }
            return .serverJob(operation: "audio_fade", args: args)
        case "apply_effect":
            return .serverJob(operation: "apply_effect", args: arguments)
        case "list_effects":
            return .localQuery(tool: "list_effects")
        case "clear_effect":
            return .reject(error: "unsupported_on_device")
        case "stabilize_video":
            return FilterGraphPlanner.plan(arguments: FilterGraphPlanner.arguments(recipe: "stabilize", extra: arguments))
        case "remove_silences":
            return FilterGraphPlanner.plan(arguments: FilterGraphPlanner.arguments(recipe: "remove_silences", extra: arguments))
        case FilterGraphPlanner.toolName:
            return FilterGraphPlanner.plan(arguments: arguments)
        case "ffmpeg_cli":
            return .ffmpegCli(arguments: arguments)
        case "lyric_captions":
            // Runs through `NativeToolParser` → `EditorViewModel.runLyricCaptions` (never the video upload path).
            return .reject(error: "unsupported_on_device")
        case "level_horizon":
            // Measured and applied on device. Never upload the clip for a straighten.
            return .reject(error: "unsupported_on_device")
        case "make_highlight_reel", "analyze_media", "search_media", "pick_thumbnail":
            // Measured with Vision on device and dispatched before this planner. Never uploaded.
            return .reject(error: "unsupported_on_device")
        default:
            return .serverJob(operation: serverOperation[tool] ?? tool, args: arguments)
        }
    }
}

/// Where a composer message goes. Only exact sample-chip taps take a local shortcut
/// ("Generate captions" is a chat prompt: the model calls `generate_captions`, which runs on
/// the device, exactly as if the user typed or said it);
/// all other free text is sent to the server chat so the model picks the tool and args.
enum EditorRoute: Equatable {
    case captions(EditorViewModel.CaptionIntent)
    case tool(name: String, arguments: [String: JSONValue])
    case chat(String)

    /// Design order (NATIVE_EDIT_UX.md): every chip runs on the device.
    static let designVideoChips = [
        "Generate captions",
        "Red filter",
        "Speed up 2×",
        "Add a title",
        "Fade out audio",
    ]

    /// On-device `generate_captions` (SpeechAnalyzer / SFSpeechRecognizer) ships in build 10.
    /// If it's ever pulled, set this false: the chip hides instead of routing to the server.
    static let onDeviceCaptionsAvailable = true

    /// Video chips shown in this build.
    static var sampleChips: [String] {
        designVideoChips.filter { $0 != "Generate captions" || onDeviceCaptionsAvailable }
    }

    /// Photo-safe chips (NATIVE_EDIT_UX.md §7).
    static let photoChips = [
        "Make it warm",
        "Black and white",
        "More contrast",
    ]

    static func chips(isPhoto: Bool) -> [String] {
        isPhoto ? photoChips : sampleChips
    }

    static func route(for text: String) -> EditorRoute {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        switch trimmed.lowercased() {
        case "make it warm":
            return .tool(name: "apply_effect", arguments: [
                "target": .object(["project": .bool(true)]),
                "effect": .string("color_filter"),
                "params": .object(["filter": .string("warm")]),
            ])
        case "black and white":
            return .tool(name: "apply_effect", arguments: [
                "target": .object(["project": .bool(true)]),
                "effect": .string("color_filter"),
                "params": .object(["filter": .string("grayscale")]),
            ])
        case "more contrast":
            return .tool(name: "apply_effect", arguments: [
                "target": .object(["project": .bool(true)]),
                "effect": .string("contrast"),
                "params": .object(["contrast": .number(1.3)]),
            ])
        case "speed up 2×", "speed up 2x":
            return .tool(name: "adjust_speed", arguments: ["speed": .number(2)])
        case "add a title":
            return .tool(name: "add_text", arguments: [
                "text": .string("My Video"), "x": .number(40), "y": .number(40),
                "fontsize": .number(64), "color": .string("white"),
            ])
        case "fade out audio", "fade out":
            return .tool(name: "apply_effect", arguments: [
                "target": .object(["project": .bool(true)]),
                "effect": .string("fade"),
                "params": .object(["type": .string("out"), "duration": .number(1)]),
            ])
        case "translate to spanish":
            return .captions(.translate(language: "Spanish"))
        case "burn in":
            return .captions(.burnIn)
        case "red filter":
            return .tool(name: "apply_effect", arguments: [
                "target": .object(["project": .bool(true)]),
                "effect": .string("color_filter"),
                "params": .object(["filter": .string("red")]),
            ])
        default:
            return .chat(trimmed)
        }
    }
}

/// How a `run_filter_graph` call is executed. Planning is mandatory before the cloud job.
enum FilterGraphPlanner {
    static let toolName = "run_filter_graph"

    /// Discover and plan are JSON-only. Run without a plan_id must plan first, then upload.
    enum Step: Equatable {
        case json(action: String)
        case job(needsPlan: Bool, arguments: [String: JSONValue])
        case reject(String)
    }

    static func arguments(recipe: String, extra: [String: JSONValue] = [:]) -> [String: JSONValue] {
        var args = extra
        args["action"] = args["action"] ?? .string("run")
        args["recipe"] = .string(recipe)
        return args
    }

    static func arguments(for route: HeavyEditRoute) -> [String: JSONValue] {
        switch route {
        case .stabilize: return arguments(recipe: "stabilize")
        case .removeSilences: return arguments(recipe: "remove_silences")
        }
    }

    static func step(_ arguments: [String: JSONValue]) -> Step {
        switch arguments["action"]?.stringValue ?? "" {
        case "discover", "plan":
            return .json(action: arguments["action"]?.stringValue ?? "plan")
        case "run":
            let planId = arguments["plan_id"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return .job(needsPlan: planId.isEmpty, arguments: arguments)
        default:
            return .reject("invalid_arguments")
        }
    }

    /// A run with no plan_id is not sent to the job API until planning succeeds.
    static func plan(arguments: [String: JSONValue]) -> ToolCatalog.Plan {
        switch step(arguments) {
        case .reject(let error):
            return .reject(error: error)
        case .json:
            return .filterGraph(arguments: arguments)
        case .job(let needsPlan, let args):
            if needsPlan { return .reject(error: "plan_required") }
            return .serverJob(operation: toolName, args: args)
        }
    }

    static func labelTool(_ arguments: [String: JSONValue]) -> String {
        switch arguments["recipe"]?.stringValue {
        case "stabilize": return "stabilize_video"
        case "remove_silences": return "remove_silences"
        default: return toolName
        }
    }

    static func handles(_ tool: String) -> Bool {
        tool == toolName || tool == "stabilize_video" || tool == "remove_silences"
    }
}

/// Natural-language routing for the two cloud edits. `EditorRoute` still returns
/// `.chat` for free text. `startTurn` checks this first so "stabilize this",
/// "remove the silences", and "cut the pauses" run the `run_filter_graph` recipes
/// directly. Other wording reaches the planner, which is offered the same tool.
/// Mute and "add silence" are not these edits.
enum HeavyEditRoute: Equatable {
    case stabilize
    case removeSilences

    var tool: String { FilterGraphPlanner.toolName }

    var arguments: [String: JSONValue] { FilterGraphPlanner.arguments(for: self) }

    static func route(_ text: String) -> HeavyEditRoute? {
        let lower = text.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !lower.isEmpty else { return nil }
        if isStabilize(lower) { return .stabilize }
        if isRemoveSilences(lower) { return .removeSilences }
        return nil
    }

    private static func isStabilize(_ lower: String) -> Bool {
        // "stabilize" / "stabilise" and their inflections. "stability" does not match.
        if lower.contains("stabiliz") || lower.contains("stabilis") { return true }
        if lower.contains("deshake") || lower.contains("de-shake") || lower.contains("unshake") { return true }
        let mentionsShake = lower.contains("shake") || lower.contains("shaky")
        guard mentionsShake else { return false }
        // "remove the shaky part" is a cut, not a stabilize.
        return ["fix", "reduc", "less", "stop", "smooth", "steady"].contains { lower.contains($0) }
    }

    private static func isRemoveSilences(_ lower: String) -> Bool {
        if lower.contains("silence the") || lower.hasPrefix("silence ") || lower.contains("mute") { return false }
        if lower.contains("add silence") || lower.contains("insert silence") { return false }
        let aboutSilence = lower.contains("silence") || lower.contains("dead air") || lower.contains("dead space")
        let aboutPause = lower.contains("pause")
        let aboutQuiet = lower.contains("quiet part") || lower.contains("quiet gap") || lower.contains("quiet bits")
            || lower.contains("quiet section")
        guard aboutSilence || aboutPause || aboutQuiet else { return false }
        let verbs = ["remov", "cut", "trim", "strip", "delete", "chop", "jump cut"]
        return verbs.contains { lower.contains($0) }
    }
}
