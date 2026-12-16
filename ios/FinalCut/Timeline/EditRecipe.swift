import Foundation

/// A saved look: on-device edit steps with clip targets and time ranges removed,
/// so the same grade, title, or speed can be applied to another clip.
struct EditRecipe: Codable, Equatable, Identifiable, Sendable {
    var id: UUID
    var name: String
    var steps: [EditRecipeStep]
    var createdAt: Date
    var updatedAt: Date
}

struct EditRecipeStep: Codable, Equatable, Sendable {
    var id: String
    var tool: String
    var arguments: [String: JSONValue]
}

enum EditRecipeError: Error, Equatable {
    case invalidName
    case nothingToSave
    case notFound
    case nameTaken
    case tooMany
    case invalidSteps

    var code: String {
        switch self {
        case .invalidName, .invalidSteps: return "invalid_arguments"
        case .nothingToSave: return "nothing_to_save"
        case .notFound: return "recipe_not_found"
        case .nameTaken: return "name_taken"
        case .tooMany: return "too_many_recipes"
        }
    }

    var message: String {
        switch self {
        case .invalidName:
            return "The look needs a name of 1 to \(EditRecipeLibrary.maxNameLength) characters."
        case .nothingToSave:
            return "There is no on-device edit to save. Apply a look first, or pass steps."
        case .notFound:
            return "No saved look has that name."
        case .nameTaken:
            return "Another saved look already has that name."
        case .tooMany:
            return "The phone already has \(EditRecipeLibrary.maxRecipes) saved looks. Delete one, then save again."
        case .invalidSteps:
            return "Each step needs a tool and arguments."
        }
    }
}

/// Pure recipe library: capture, strip, bind, and name matching. Persistence is
/// `EditRecipeStore`. Applying the bound steps is one `run_edit_plan` (one undo).
struct EditRecipeLibrary: Codable, Equatable, Sendable {
    static let maxRecipes = 40
    static let maxSteps = 20
    static let maxNameLength = 48

    var recipes: [EditRecipe] = []
    /// Last capturable on-device edit or plan, already parameterized.
    var pending: [EditRecipeStep] = []
    /// False at the start of a user turn, so the next edit starts a new look.
    /// Further edits in that same turn append. Not written to disk.
    var burstOpen = false

    /// Reads, view changes, cloud jobs, and edits that only make sense for one asset.
    static let notReusable: Set<String> = [
        "edit_recipe", "run_edit_plan", "batch_timeline_edits",
        "list_effects", "get_video_dimensions", "get_supported_formats", "get_video_info",
        "get_project_timeline", "list_project_assets", "get_clip_details",
        "get_audio_track_details", "get_project_info", "get_project_duration",
        "select_timeline_clip", "seek_playhead",
        "read_speech", "analyze_media", "search_media",
        "run_filter_graph", "ffmpeg_cli", "stabilize_video", "remove_silences",
        "lyric_captions", "generate_captions", "youtube_soundtrack", "add_soundtrack",
        "convert_image_format", "convert_video_format", "convert_audio_format", "extract_audio",
        "append_video_clips", "insert_video_clip", "reorder_video_clips", "split_video_clip",
        "remove_video_clip", "duplicate_video_clip",
        "create_audio_track", "add_audio_clip", "move_audio_clip", "remove_audio_clip",
        "loop_audio_clip", "apply_audio_ducking",
    ]

    /// Clip and asset ids, plus call metadata. `target` and `range` are stripped
    /// separately, and only when they are the edit-scope objects.
    static let identityKeys: Set<String> = [
        "clipId", "clipIds", "trackId", "assetId", "assetIds", "orderedClipIds",
        "toTrackId", "againstTrackIds", "expectedRevision", "idempotencyKey",
    ]

    static func isReusable(_ tool: String) -> Bool {
        !tool.isEmpty && !notReusable.contains(tool)
    }

    /// Collapse whitespace. Empty and over-long names are rejected.
    static func normalizeName(_ raw: String) -> String? {
        let name = raw.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        guard !name.isEmpty, name.count <= maxNameLength else { return nil }
        return name
    }

    /// "My Vlog Look" and "vlog look" are the same saved look.
    static func lookupKey(_ name: String) -> String {
        var key = name.lowercased()
        if key.hasPrefix("my ") { key.removeFirst(3) }
        return key
    }

    func recipe(named raw: String) -> EditRecipe? {
        guard let name = Self.normalizeName(raw) else { return nil }
        let key = Self.lookupKey(name)
        return recipes.first { Self.lookupKey($0.name) == key }
    }

    func sortedByRecent() -> [EditRecipe] {
        recipes.sorted { $0.updatedAt > $1.updatedAt }
    }

    /// Drop clip-specific targets and ranges. Keep effect parameters, text, and
    /// step references that point at a step still in the list.
    static func parameterize(_ steps: [EditRecipeStep]) -> [EditRecipeStep] {
        let kept = steps.compactMap { step -> EditRecipeStep? in
            guard isReusable(step.tool) else { return nil }
            var copy = step
            copy.arguments = stripScope(step.arguments)
            return copy
        }
        return stripDanglingRefs(kept)
    }

    static func stripScope(_ arguments: [String: JSONValue]) -> [String: JSONValue] {
        var out: [String: JSONValue] = [:]
        for (key, value) in arguments {
            if key == "target", value.objectValue != nil { continue }
            if key == "range", value.objectValue != nil { continue }
            if identityKeys.contains(key) { continue }
            out[key] = value
        }
        return out
    }

    /// Put `target` back on every step. A clip target also restores `clipId`
    /// for tools that still read that argument. The saved time range stays off.
    static func bind(_ steps: [EditRecipeStep], target: JSONValue) -> [EditRecipeStep] {
        steps.map { step in
            var copy = step
            copy.arguments["target"] = target
            copy.arguments.removeValue(forKey: "range")
            if let clip = target["clipId"]?.stringValue {
                copy.arguments["clipId"] = .string(clip)
            } else {
                copy.arguments.removeValue(forKey: "clipId")
            }
            if let track = target["trackId"]?.stringValue {
                copy.arguments["trackId"] = .string(track)
            } else {
                copy.arguments.removeValue(forKey: "trackId")
            }
            return copy
        }
    }

    static func planArguments(for steps: [EditRecipeStep]) -> [String: JSONValue] {
        [
            "steps": .array(steps.map { step in
                .object([
                    "id": .string(step.id),
                    "tool": .string(step.tool),
                    "arguments": .object(step.arguments),
                ])
            }),
        ]
    }

    /// One successful on-device edit, or the steps of a successful plan.
    static func capture(tool: String, arguments: [String: JSONValue]) -> [EditRecipeStep]? {
        if tool == "run_edit_plan" {
            guard let raw = arguments["steps"]?.arrayValue,
                  let parsed = parseSteps(raw) else { return nil }
            let cleaned = parameterize(parsed)
            return cleaned.isEmpty ? nil : cleaned
        }
        guard isReusable(tool) else { return nil }
        let cleaned = parameterize([EditRecipeStep(id: "s1", tool: tool, arguments: arguments)])
        return cleaned.isEmpty ? nil : cleaned
    }

    static func parseSteps(_ raw: [JSONValue]) -> [EditRecipeStep]? {
        guard !raw.isEmpty, raw.count <= maxSteps else { return nil }
        var steps: [EditRecipeStep] = []
        for item in raw {
            guard let object = item.objectValue,
                  let tool = object["tool"]?.stringValue, !tool.isEmpty,
                  let arguments = object["arguments"]?.objectValue else { return nil }
            let id = object["id"]?.stringValue ?? ""
            steps.append(EditRecipeStep(id: id, tool: tool, arguments: arguments))
        }
        return normalizedIDs(steps)
    }

    mutating func beginUserTurn() {
        burstOpen = false
    }

    /// Remember a successful edit. A new user turn replaces the pending look;
    /// more edits in that same turn append. A plan always replaces.
    @discardableResult
    mutating func noteSuccessfulEdit(tool: String, arguments: [String: JSONValue]) -> Bool {
        guard var captured = Self.capture(tool: tool, arguments: arguments) else { return false }
        if tool == "run_edit_plan" || !burstOpen {
            pending = captured
        } else {
            var used = Set(pending.map(\.id))
            for index in captured.indices {
                if used.contains(captured[index].id) {
                    captured[index].id = Self.freshID(used)
                }
                used.insert(captured[index].id)
            }
            pending.append(contentsOf: captured)
            if pending.count > Self.maxSteps {
                pending.removeFirst(pending.count - Self.maxSteps)
            }
            pending = Self.normalizedIDs(pending)
        }
        burstOpen = true
        return true
    }

    /// `steps` nil saves the pending look. The same name (ignoring "my " and case) updates in place.
    mutating func save(name raw: String, steps explicit: [EditRecipeStep]?) -> Result<EditRecipe, EditRecipeError> {
        guard let name = Self.normalizeName(raw) else { return .failure(.invalidName) }
        let source: [EditRecipeStep]
        if let explicit {
            let cleaned = Self.parameterize(explicit)
            guard !cleaned.isEmpty else { return .failure(.nothingToSave) }
            source = Self.normalizedIDs(cleaned)
        } else if !pending.isEmpty {
            source = pending
        } else {
            return .failure(.nothingToSave)
        }
        let now = Date()
        if let index = index(named: name) {
            recipes[index].name = name
            recipes[index].steps = source
            recipes[index].updatedAt = now
            return .success(recipes[index])
        }
        guard recipes.count < Self.maxRecipes else { return .failure(.tooMany) }
        let recipe = EditRecipe(id: UUID(), name: name, steps: source, createdAt: now, updatedAt: now)
        recipes.append(recipe)
        return .success(recipe)
    }

    mutating func rename(name raw: String, to newRaw: String) -> Result<EditRecipe, EditRecipeError> {
        guard let newName = Self.normalizeName(newRaw) else { return .failure(.invalidName) }
        guard let index = index(named: raw) else { return .failure(.notFound) }
        if let other = self.index(named: newName), other != index { return .failure(.nameTaken) }
        recipes[index].name = newName
        recipes[index].updatedAt = Date()
        return .success(recipes[index])
    }

    mutating func delete(named raw: String) -> Result<EditRecipe, EditRecipeError> {
        guard let index = index(named: raw) else { return .failure(.notFound) }
        return .success(recipes.remove(at: index))
    }

    func listOutput() -> [String: JSONValue] {
        let rows: [JSONValue] = sortedByRecent().map { recipe in
            .object([
                "id": .string(recipe.id.uuidString),
                "name": .string(recipe.name),
                "stepCount": .number(Double(recipe.steps.count)),
                "tools": .array(recipe.steps.map { .string($0.tool) }),
                "updatedAt": .string(Self.iso.string(from: recipe.updatedAt)),
            ])
        }
        let message = rows.isEmpty
            ? "No saved looks yet."
            : "Saved looks: \(sortedByRecent().map(\.name).joined(separator: ", "))."
        return [
            "recipes": .array(rows),
            "count": .number(Double(recipes.count)),
            "message": .string(message),
        ]
    }

    private func index(named raw: String) -> Int? {
        guard let name = Self.normalizeName(raw) else { return nil }
        let key = Self.lookupKey(name)
        return recipes.firstIndex { Self.lookupKey($0.name) == key }
    }

    private static let iso: ISO8601DateFormatter = {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime]
        return formatter
    }()

    static func stripDanglingRefs(_ steps: [EditRecipeStep]) -> [EditRecipeStep] {
        let ids = Set(steps.map(\.id))
        return steps.map { step in
            var copy = step
            copy.arguments = removingDangling(copy.arguments, ids: ids)
            return copy
        }
    }

    private static func removingDangling(_ arguments: [String: JSONValue], ids: Set<String>) -> [String: JSONValue] {
        var out: [String: JSONValue] = [:]
        for (key, value) in arguments {
            if let kept = removingDanglingValue(value, ids: ids) { out[key] = kept }
        }
        return out
    }

    private static func removingDanglingValue(_ value: JSONValue, ids: Set<String>) -> JSONValue? {
        switch value {
        case .string(let text):
            if let ref = EditPlan.parseRef(text), !ids.contains(ref.step) { return nil }
            return value
        case .array(let items):
            return .array(items.compactMap { removingDanglingValue($0, ids: ids) })
        case .object(let object):
            return .object(removingDangling(object, ids: ids))
        default:
            return value
        }
    }

    static func normalizedIDs(_ steps: [EditRecipeStep]) -> [EditRecipeStep] {
        var used = Set<String>()
        var map: [String: String] = [:]
        var assigned: [EditRecipeStep] = []
        for step in steps {
            var id = step.id
            if !isStepID(id) || used.contains(id) { id = freshID(used) }
            used.insert(id)
            map[step.id] = id
            var copy = step
            copy.id = id
            assigned.append(copy)
        }
        return assigned.map { step in
            var copy = step
            copy.arguments = rewriteRefs(copy.arguments, map: map)
            return copy
        }
    }

    private static func isStepID(_ id: String) -> Bool {
        guard (1...32).contains(id.count), let first = id.first, first.isLetter || first == "_" else { return false }
        return id.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }
    }

    static func freshID(_ used: Set<String>) -> String {
        var number = used.count + 1
        while used.contains("s\(number)") { number += 1 }
        return "s\(number)"
    }

    private static func rewriteRefs(_ arguments: [String: JSONValue], map: [String: String]) -> [String: JSONValue] {
        var out: [String: JSONValue] = [:]
        for (key, value) in arguments { out[key] = rewriteRefValue(value, map: map) }
        return out
    }

    private static func rewriteRefValue(_ value: JSONValue, map: [String: String]) -> JSONValue {
        switch value {
        case .string(let text):
            guard let ref = EditPlan.parseRef(text), let renamed = map[ref.step] else { return value }
            return .string("$\(renamed).\(ref.field)")
        case .array(let items):
            return .array(items.map { rewriteRefValue($0, map: map) })
        case .object(let object):
            return .object(rewriteRefs(object, map: map))
        default:
            return value
        }
    }
}

/// Local JSON in UserDefaults. There is no per-user recipe endpoint on the server.
enum EditRecipeStore {
    static let defaultsKey = "finalcap.editRecipes.v1"

    private struct Payload: Codable {
        var schemaVersion: Int
        var recipes: [EditRecipe]
        var pending: [EditRecipeStep]
    }

    static func load(defaults: UserDefaults) -> EditRecipeLibrary {
        guard let data = defaults.data(forKey: defaultsKey),
              let payload = try? JSONDecoder().decode(Payload.self, from: data),
              payload.schemaVersion == 1 else {
            return EditRecipeLibrary()
        }
        return EditRecipeLibrary(recipes: payload.recipes, pending: payload.pending, burstOpen: false)
    }

    static func save(_ library: EditRecipeLibrary, defaults: UserDefaults) {
        let payload = Payload(schemaVersion: 1, recipes: library.recipes, pending: library.pending)
        guard let data = try? JSONEncoder().encode(payload) else { return }
        defaults.set(data, forKey: defaultsKey)
    }
}
