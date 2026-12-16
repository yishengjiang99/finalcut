import Foundation

extension EditorViewModel {
    func loadEditRecipes() {
        guard !editRecipesLoaded else { return }
        editRecipesLoaded = true
        editRecipes = EditRecipeStore.load(defaults: editRecipeDefaults)
    }

    func persistEditRecipes() {
        EditRecipeStore.save(editRecipes, defaults: editRecipeDefaults)
    }

    /// `edit_recipe`: save, apply, list, rename, delete. Apply runs the bound
    /// steps through `executeEditPlan`, so the whole look is one undo.
    func executeEditRecipe(_ call: ClientToolCall) async -> ClientToolResult {
        loadEditRecipes()
        let action = call.arguments["action"]?.stringValue?
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased() ?? ""
        switch action {
        case "list":
            return .success(on: .device, output: editRecipes.listOutput())
        case "save":
            return saveEditRecipe(call.arguments)
        case "rename":
            return renameEditRecipe(call.arguments)
        case "delete":
            return deleteEditRecipe(call.arguments)
        case "apply":
            return await applyEditRecipe(call.arguments)
        default:
            return recipeFailure(message: "action must be save, apply, list, rename, or delete.")
        }
    }

    func applySavedRecipe(_ recipe: EditRecipe) async -> String {
        let result = await executeToolCall(ClientToolCall(
            id: "recipe-\(recipe.id.uuidString)",
            name: "edit_recipe",
            arguments: ["action": .string("apply"), "name": .string(recipe.name)]
        ))
        let message = result.output?["message"]?.stringValue
            ?? (result.ok ? "Applied \(recipe.name)." : "Couldn't apply \(recipe.name).")
        messages.append(ChatMessage(role: .system, content: message))
        return message
    }

    func renameSavedRecipe(id: UUID, to name: String) -> String? {
        loadEditRecipes()
        guard let recipe = editRecipes.recipes.first(where: { $0.id == id }) else {
            return EditRecipeError.notFound.message
        }
        var library = editRecipes
        switch library.rename(name: recipe.name, to: name) {
        case .failure(let error):
            return error.message
        case .success:
            editRecipes = library
            persistEditRecipes()
            return nil
        }
    }

    func deleteSavedRecipe(id: UUID) {
        loadEditRecipes()
        var library = editRecipes
        library.recipes.removeAll { $0.id == id }
        editRecipes = library
        persistEditRecipes()
    }

    private func saveEditRecipe(_ args: [String: JSONValue]) -> ClientToolResult {
        guard let rawName = args["name"]?.stringValue else { return recipeFailure(.invalidName) }
        let explicit: [EditRecipeStep]?
        if args["steps"] == nil || args["steps"] == .null {
            explicit = nil
        } else if let raw = args["steps"]?.arrayValue, let parsed = EditRecipeLibrary.parseSteps(raw) {
            explicit = parsed
        } else {
            return recipeFailure(.invalidSteps)
        }
        var library = editRecipes
        let replaced = library.recipe(named: rawName) != nil
        switch library.save(name: rawName, steps: explicit) {
        case .failure(let error):
            return recipeFailure(error, available: library.recipes.map(\.name))
        case .success(let recipe):
            editRecipes = library
            persistEditRecipes()
            let tools = recipe.steps.map(\.tool).joined(separator: ", ")
            let verb = replaced ? "Updated" : "Saved"
            return .success(on: .device, output: [
                "id": .string(recipe.id.uuidString),
                "name": .string(recipe.name),
                "stepCount": .number(Double(recipe.steps.count)),
                "tools": .array(recipe.steps.map { .string($0.tool) }),
                "replaced": .bool(replaced),
                "message": .string("\(verb) “\(recipe.name)” (\(recipe.steps.count) steps: \(tools)). It applies to any clip as one undo."),
            ])
        }
    }

    private func renameEditRecipe(_ args: [String: JSONValue]) -> ClientToolResult {
        guard let name = args["name"]?.stringValue, let newName = args["newName"]?.stringValue else {
            return recipeFailure(.invalidName)
        }
        var library = editRecipes
        switch library.rename(name: name, to: newName) {
        case .failure(let error):
            return recipeFailure(error, available: library.recipes.map(\.name))
        case .success(let recipe):
            editRecipes = library
            persistEditRecipes()
            return .success(on: .device, output: [
                "id": .string(recipe.id.uuidString),
                "name": .string(recipe.name),
                "message": .string("Renamed the look to “\(recipe.name)”."),
            ])
        }
    }

    private func deleteEditRecipe(_ args: [String: JSONValue]) -> ClientToolResult {
        guard let name = args["name"]?.stringValue else { return recipeFailure(.invalidName) }
        var library = editRecipes
        switch library.delete(named: name) {
        case .failure(let error):
            return recipeFailure(error, available: library.recipes.map(\.name))
        case .success(let recipe):
            editRecipes = library
            persistEditRecipes()
            return .success(on: .device, output: [
                "id": .string(recipe.id.uuidString),
                "name": .string(recipe.name),
                "message": .string("Deleted “\(recipe.name)”."),
            ])
        }
    }

    private func applyEditRecipe(_ args: [String: JSONValue]) async -> ClientToolResult {
        guard let rawName = args["name"]?.stringValue else { return recipeFailure(.invalidName) }
        guard let recipe = editRecipes.recipe(named: rawName) else {
            return recipeFailure(.notFound, available: editRecipes.recipes.map(\.name))
        }
        let idempotencyKey = args["idempotencyKey"]?.stringValue
        if let idempotencyKey, let cached = timelineIdempotencyCache[idempotencyKey] {
            return cached
        }
        // Duration checks use the saved steps, before a clip target is filled in.
        let preview = EditRecipeLibrary.planArguments(for: recipe.steps)
        if isPhoto, StillVideoPromotion.planNeedsStillVideo(preview) {
            let requested = StillVideoPromotion.planStillVideoDuration(preview)
            do {
                try await promotePhotoToStillVideo(duration: StillVideoPromotion.duration(requested: requested))
            } catch {
                return ClientToolResult.failure("still_video_failed", on: .device)
            }
        }
        guard await ensureTimelineProject() != nil, let project = timelineProject else {
            return ClientToolResult.failure("no_media", on: .device)
        }
        if let expected = args["expectedRevision"]?.doubleValue.map({ Int($0) }), expected != project.revision {
            var conflict = ClientToolResult.failure("project_revision_conflict", on: .device)
            conflict.output = TimelineMutationState.conflictOutput(project: project)
            return conflict
        }
        let target: JSONValue
        if let explicit = args["target"] {
            guard Self.editRecipeTargetExists(explicit, in: project) else {
                var missing = ClientToolResult.failure("clip_not_found", on: .device)
                missing.output = ["message": .string("That clip is not in the project.")]
                return missing
            }
            target = explicit
        } else {
            target = Self.defaultEditRecipeTarget(in: project)
        }
        let bound = EditRecipeLibrary.bind(recipe.steps, target: target)
        var result = await executeEditPlan(args: EditRecipeLibrary.planArguments(for: bound))
        if result.ok {
            var output = result.output ?? [:]
            output["recipeName"] = .string(recipe.name)
            output["message"] = .string("Applied “\(recipe.name)” as one undo.")
            result.output = output
            if let idempotencyKey {
                if timelineIdempotencyCache.count > 128 { timelineIdempotencyCache.removeAll() }
                timelineIdempotencyCache[idempotencyKey] = result
            }
        }
        return result
    }

    static func defaultEditRecipeTarget(in project: EditorProject) -> JSONValue {
        if let id = project.selectedClipID ?? project.videoClips.first?.id {
            return .object(["clipId": .string(id.uuidString)])
        }
        return .object(["project": .bool(true)])
    }

    static func editRecipeTargetExists(_ target: JSONValue, in project: EditorProject) -> Bool {
        guard let object = target.objectValue else { return false }
        let keys = ["clipId", "trackId", "project"].filter { object[$0] != nil }
        guard keys.count == 1 else { return false }
        switch keys[0] {
        case "project":
            return object["project"]?.boolValue == true
        case "clipId":
            guard let id = object["clipId"]?.stringValue.flatMap(UUID.init(uuidString:)) else { return false }
            if project.clip(id) != nil { return true }
            return project.audioTracks.contains { $0.clips.contains { $0.id == id } }
        case "trackId":
            guard let id = object["trackId"]?.stringValue.flatMap(UUID.init(uuidString:)) else { return false }
            return project.audioTracks.contains { $0.id == id }
        default:
            return false
        }
    }

    private func recipeFailure(_ error: EditRecipeError, available: [String] = []) -> ClientToolResult {
        var output: [String: JSONValue] = ["message": .string(error.message)]
        if !available.isEmpty { output["available"] = .array(available.map(JSONValue.string)) }
        var result = ClientToolResult.failure(error.code, on: .device)
        result.output = output
        return result
    }

    private func recipeFailure(message: String) -> ClientToolResult {
        var result = ClientToolResult.failure("invalid_arguments", on: .device)
        result.output = ["message": .string(message)]
        return result
    }
}
