import Foundation

/// Parses `apply_effect`, `clear_effect`, and `list_effects` against the generated catalog.
/// Target and range go through `EditTargetParsing` (`Timeline/EditTarget.swift`).
enum RegistryEffectPlan: Equatable {
    case list([String: JSONValue])
    case command(ProjectCommand)
    case native(NativeOp, effectID: String)
    /// Device cannot render this effect. The caller may send it to the server.
    case unsupported
    case failure(String)
}

enum RegistryEffectPlanner {
    private static let stringParam = try! NSRegularExpression(pattern: "^[0-9A-Za-z.|/+_-]{0,80}$")

    static func plan(tool: String, arguments: [String: JSONValue], isPhoto: Bool) -> RegistryEffectPlan? {
        switch tool {
        case "list_effects":
            return list(arguments["category"])
        case "apply_effect":
            return apply(arguments, isPhoto: isPhoto)
        case "clear_effect":
            return clear(arguments, isPhoto: isPhoto)
        default:
            return nil
        }
    }

    static func list(_ category: JSONValue?) -> RegistryEffectPlan {
        let wanted = category == nil || category == .null ? nil : category?.stringValue
        if let wanted, !["audio", "color", "visual"].contains(wanted) {
            return .failure("invalid_arguments")
        }
        let effects = EffectCatalog.effects.filter { wanted == nil || $0.category == wanted }
        let rows: [JSONValue] = effects.map { spec in
            var params: [JSONValue] = []
            for param in spec.params {
                var row: [String: JSONValue] = [
                    "name": .string(param.name),
                    "type": .string(param.type),
                    "required": .bool(param.required),
                ]
                if let min = param.min { row["min"] = .number(min) }
                if let max = param.max { row["max"] = .number(max) }
                if let value = param.defaultNumber { row["default"] = .number(value) }
                if let value = param.defaultString { row["default"] = .string(value) }
                if !param.enumValues.isEmpty { row["enum"] = .array(param.enumValues.map(JSONValue.string)) }
                params.append(.object(row))
            }
            return .object([
                "id": .string(spec.id),
                "category": .string(spec.category),
                "summary": .string(spec.summary),
                "media": .array(spec.media.map(JSONValue.string)),
                "params": .array(params),
            ])
        }
        return .list(["effects": .array(rows)])
    }

    private static func apply(_ arguments: [String: JSONValue], isPhoto: Bool) -> RegistryEffectPlan {
        guard let effectID = arguments["effect"]?.stringValue, let spec = EffectCatalog.spec(effectID) else {
            return .failure("invalid_arguments")
        }
        if isPhoto && !spec.media.contains("image") { return .failure(ServerErrorCode.unsupportedForPhoto) }
        guard let scoped = scope(arguments) else { return .failure("invalid_arguments") }
        guard let resolved = resolve(spec, params: arguments["params"]) else { return .failure("invalid_arguments") }
        if spec.iosKind == nil { return isPhoto ? .failure(ServerErrorCode.unsupportedForPhoto) : .unsupported }
        let request = makeRequest(spec: spec, values: resolved, target: scoped.target, window: scoped.range)
        if isPhoto, let op = nativeOp(request) { return .native(op, effectID: spec.id) }
        return .command(.applyNamedEffect(request))
    }

    private static func clear(_ arguments: [String: JSONValue], isPhoto: Bool) -> RegistryEffectPlan {
        if let effectID = arguments["effect"]?.stringValue, EffectCatalog.spec(effectID) == nil {
            return .failure("invalid_arguments")
        }
        let effectID = arguments["effect"]?.stringValue
        if isPhoto, let effectID, let spec = EffectCatalog.spec(effectID), !spec.media.contains("image") {
            return .failure(ServerErrorCode.unsupportedForPhoto)
        }
        guard let scoped = scope(arguments) else { return .failure("invalid_arguments") }
        return .command(.clearNamedEffect(ClearNamedEffect(target: scoped.target, effectID: effectID, range: scoped.range)))
    }

    /// `EditTargetParsing` allows an omitted target. These tools require one.
    private static func scope(_ arguments: [String: JSONValue]) -> (target: EditTarget, range: EditRange?)? {
        guard case .success(let parsed) = EditTargetParsing.parse(args: arguments, legacyKey: nil),
              let target = parsed.target else { return nil }
        return (target, parsed.range)
    }

    /// Numbers outside inclusive bounds clamp. Exclusive bounds, enums, and unknown names fail.
    static func resolve(_ spec: EffectCatalog.EffectSpec, params raw: JSONValue?) -> [String: JSONValue]? {
        let input = raw == nil || raw == .null ? [:] : (raw?.objectValue ?? [:])
        if raw != nil && raw != .null && raw?.objectValue == nil { return nil }
        let known = Set(spec.params.map(\.name))
        if input.keys.contains(where: { !known.contains($0) }) { return nil }
        var values: [String: JSONValue] = [:]
        for param in spec.params {
            let given = input[param.name]
            if given == nil || given == .null {
                if let number = param.defaultNumber { values[param.name] = .number(number); continue }
                if let string = param.defaultString { values[param.name] = .string(string); continue }
                if param.required { return nil }
                continue
            }
            if !param.enumValues.isEmpty {
                guard let text = given?.stringValue, param.enumValues.contains(text) else { return nil }
                values[param.name] = .string(text)
                continue
            }
            if param.type == "string" {
                guard let text = given?.stringValue else { return nil }
                let whole = NSRange(location: 0, length: (text as NSString).length)
                guard stringParam.firstMatch(in: text, range: whole) != nil else { return nil }
                values[param.name] = .string(text)
                continue
            }
            guard var number = given?.doubleValue else { return nil }
            if param.type == "integer" { number = number.rounded() }
            if param.exclusiveMin, let min = param.min, number <= min { return nil }
            if let min = param.min, number < min { number = min }
            if let max = param.max, number > max { number = max }
            values[param.name] = .number(number)
        }
        return values
    }

    private static func number(_ values: [String: JSONValue], _ name: String, _ fallback: Double = 0) -> Double {
        values[name]?.doubleValue ?? fallback
    }

    static func makeRequest(spec: EffectCatalog.EffectSpec, values: [String: JSONValue], target: EditTarget, window: EditRange?) -> ApplyNamedEffect {
        var range = window
        var params = values
        if spec.id == "fade", let window {
            params["start"] = .number(window.start)
            params["duration"] = .number(window.end - window.start)
            range = window
        }
        return ApplyNamedEffect(
            target: target,
            effectID: spec.id,
            clipEffect: clipEffect(spec.id, params),
            audio: audioChange(spec.id, params),
            range: spec.id == "volume" || spec.id == "fade" ? nil : range
        )
    }

    static func clipEffect(_ id: String, _ values: [String: JSONValue]) -> ClipEffect? {
        switch id {
        case "brightness":
            return .colorControls(brightness: number(values, "brightness"), contrast: 1, saturation: 1)
        case "contrast":
            return .colorControls(brightness: 0, contrast: number(values, "contrast", 1), saturation: 1)
        case "saturation":
            return .colorControls(brightness: 0, contrast: 1, saturation: number(values, "saturation", 1))
        case "color_controls":
            return .colorControls(
                brightness: number(values, "brightness"),
                contrast: number(values, "contrast", 1),
                saturation: number(values, "saturation", 1))
        case "hue":
            return .hue(degrees: number(values, "degrees"))
        case "color_filter":
            guard let filter = values["filter"]?.stringValue else { return nil }
            return .colorFilter(filter: filter, intensity: number(values, "intensity", 1))
        case "crop":
            return .crop(
                x: Int(number(values, "x")), y: Int(number(values, "y")),
                width: Int(number(values, "width")), height: Int(number(values, "height")))
        case "rotate":
            return .rotate(degrees: number(values, "degrees"))
        case "level_horizon":
            guard let radians = values["radians"]?.doubleValue, radians.isFinite else { return nil }
            return .levelHorizon(radians: radians)
        case "flip_horizontal": return .flipHorizontal
        case "flip_vertical": return .flipVertical
        default: return nil
        }
    }

    static func audioChange(_ id: String, _ values: [String: JSONValue]) -> NamedAudioChange? {
        switch id {
        case "volume": return .volume(number(values, "volume", 1))
        case "fade": return .fade(isIn: values["type"]?.stringValue != "out", duration: number(values, "duration", 1))
        default: return nil
        }
    }

    static func nativeOp(_ request: ApplyNamedEffect) -> NativeOp? {
        if let effect = request.clipEffect { return effect.nativeOp }
        switch request.audio {
        case .volume(let gain): return .volume(gain)
        case .fade(let isIn, let duration): return .fade(isIn: isIn, duration: duration, start: nil)
        case nil: return nil
        }
    }
}
