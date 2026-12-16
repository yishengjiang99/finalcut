import XCTest
@testable import FinalCut

/// Saved looks: strip clip targets and ranges, remember the last edit, and
/// bind a new clip so apply is one plan (one undo).
@MainActor
final class EditRecipeTests: XCTestCase {
    private func step(_ id: String, _ tool: String, _ arguments: [String: JSONValue]) -> EditRecipeStep {
        EditRecipeStep(id: id, tool: tool, arguments: arguments)
    }

    private func grade(target: String, range: (Double, Double)? = nil) -> EditRecipeStep {
        var arguments: [String: JSONValue] = [
            "effect": .string("color_filter"),
            "params": .object(["filter": .string("warm"), "intensity": .number(0.8)]),
            "target": .object(["clipId": .string(target)]),
            "expectedRevision": .number(4),
        ]
        if let range {
            arguments["range"] = .object(["start": .number(range.0), "end": .number(range.1)])
        }
        return step("s1", "apply_effect", arguments)
    }

    func testParameterizeStripsTargetsRangesAndClipIds() {
        let clip = UUID().uuidString
        let steps = EditRecipeLibrary.parameterize([
            grade(target: clip, range: (1, 3)),
            step("s2", "add_text", [
                "text": .string("hello"),
                "clipId": .string(clip),
                "target": .object(["clipId": .string(clip)]),
            ]),
            step("s3", "set_clip_speed", [
                "speed": .number(1.5),
                "clipId": .string(clip),
                "idempotencyKey": .string("retry-1"),
            ]),
            step("s4", "seek_playhead", ["seconds": .number(2)]),
            step("s5", "stabilize_video", [:]),
        ])
        XCTAssertEqual(steps.map(\.tool), ["apply_effect", "add_text", "set_clip_speed"])
        XCTAssertNil(steps[0].arguments["target"])
        XCTAssertNil(steps[0].arguments["range"])
        XCTAssertNil(steps[0].arguments["expectedRevision"])
        XCTAssertEqual(steps[0].arguments["effect"], .some(.string("color_filter")))
        XCTAssertEqual(steps[0].arguments["params"]?["filter"], .some(.string("warm")))
        XCTAssertNil(steps[1].arguments["clipId"])
        XCTAssertEqual(steps[1].arguments["text"], .some(.string("hello")))
        XCTAssertEqual(steps[2].arguments["speed"], .some(.number(1.5)))
        XCTAssertNil(steps[2].arguments["idempotencyKey"])
    }

    func testParameterizeKeepsStepRefsThatAreNotClipTargets() {
        let steps = EditRecipeLibrary.parameterize([
            step("s1", "add_text", [
                "text": .string("intro"),
                "target": .object(["clipId": .string("$s0.clipId")]),
            ]),
            step("s2", "add_text", [
                "text": .string("$s1.text"),
                "target": .object(["clipId": .string("clip-a")]),
            ]),
            step("s3", "add_text", ["text": .string("$missing.note")]),
        ])
        XCTAssertEqual(steps.map(\.id), ["s1", "s2", "s3"])
        XCTAssertNil(steps[0].arguments["target"])
        XCTAssertEqual(steps[1].arguments["text"], .some(.string("$s1.text")))
        XCTAssertNil(steps[2].arguments["text"])
    }

    func testNumericTargetIsNotTreatedAsAClipScope() {
        let steps = EditRecipeLibrary.parameterize([
            step("s1", "normalize_audio", ["target": .number(-14)]),
        ])
        XCTAssertEqual(steps.first?.arguments["target"], .some(.number(-14)))
    }

    func testBindRestoresClipTargetWithoutTheOldRange() {
        let saved = EditRecipeLibrary.parameterize([grade(target: UUID().uuidString, range: (0, 2))])
        let clip = UUID().uuidString
        let bound = EditRecipeLibrary.bind(saved, target: .object(["clipId": .string(clip)]))
        XCTAssertEqual(bound[0].arguments["target"], .some(.object(["clipId": .string(clip)])))
        XCTAssertEqual(bound[0].arguments["clipId"], .some(.string(clip)))
        XCTAssertNil(bound[0].arguments["range"])
        XCTAssertEqual(bound[0].arguments["effect"], .some(.string("color_filter")))
        let parsed = EditPlan.parseSteps(EditRecipeLibrary.planArguments(for: bound))
        guard case .success(let plan) = parsed else {
            return XCTFail("bound look must be one plan")
        }
        XCTAssertEqual(plan.count, 1)
        XCTAssertEqual(plan[0].tool, "apply_effect")
    }

    func testBindProjectTargetDoesNotInventAClipId() {
        let saved = EditRecipeLibrary.parameterize([grade(target: UUID().uuidString)])
        let bound = EditRecipeLibrary.bind(saved, target: .object(["project": .bool(true)]))
        XCTAssertEqual(bound[0].arguments["target"], .some(.object(["project": .bool(true)])))
        XCTAssertNil(bound[0].arguments["clipId"])
        XCTAssertNil(bound[0].arguments["trackId"])
    }

    func testNamesIgnoreCaseAndALeadingMy() {
        var library = EditRecipeLibrary()
        let saved = try? library.save(name: "  Vlog   Look ", steps: [
            step("s1", "apply_effect", ["effect": .string("warm")]),
        ]).get()
        XCTAssertEqual(saved?.name, "Vlog Look")
        XCTAssertEqual(library.recipe(named: "my vlog look")?.id, saved?.id)
        XCTAssertEqual(library.recipe(named: "MY VLOG LOOK")?.id, saved?.id)
        let again = library.save(name: "my vlog look", steps: [
            step("s1", "add_text", ["text": .string("hi")]),
        ])
        guard case .success(let updated) = again else { return XCTFail("update") }
        XCTAssertEqual(updated.id, saved?.id)
        XCTAssertEqual(library.recipes.count, 1)
        XCTAssertEqual(updated.steps.first?.tool, "add_text")
        XCTAssertEqual(updated.name, "my vlog look")
    }

    func testSaveRenameDeleteAndLimits() {
        var library = EditRecipeLibrary()
        XCTAssertEqual(library.save(name: "   ", steps: nil), .failure(.invalidName))
        XCTAssertEqual(library.save(name: "look", steps: nil), .failure(.nothingToSave))
        XCTAssertEqual(library.save(name: String(repeating: "a", count: 49), steps: [
            step("s1", "flip_video_horizontal", [:]),
        ]), .failure(.invalidName))
        _ = library.save(name: "warm", steps: [step("s1", "apply_effect", ["effect": .string("warm")])])
        XCTAssertEqual(library.rename(name: "missing", to: "other"), .failure(.notFound))
        XCTAssertEqual(library.rename(name: "warm", to: "  "), .failure(.invalidName))
        guard case .success(let renamed) = library.rename(name: "my warm", to: "daylight") else {
            return XCTFail("rename")
        }
        XCTAssertEqual(renamed.name, "daylight")
        _ = library.save(name: "night", steps: [step("s1", "add_text", ["text": .string("n")])])
        XCTAssertEqual(library.rename(name: "daylight", to: "night"), .failure(.nameTaken))
        guard case .success(let deleted) = library.delete(named: "my daylight") else { return XCTFail("delete") }
        XCTAssertEqual(deleted.name, "daylight")
        XCTAssertEqual(library.delete(named: "daylight"), .failure(.notFound))
        XCTAssertEqual(library.recipes.map(\.name), ["night"])

        var full = EditRecipeLibrary()
        for index in 0..<EditRecipeLibrary.maxRecipes {
            _ = full.save(name: "look \(index)", steps: [step("s1", "add_text", ["text": .string("\(index)")])])
        }
        XCTAssertEqual(full.save(name: "one more", steps: [step("s1", "add_text", ["text": .string("x")])]), .failure(.tooMany))
        XCTAssertNotNil(try? full.save(name: "look 0", steps: [step("s1", "add_text", ["text": .string("replaced")])]).get())
    }

    func testSaveDropsClipSpecificStepsTheUserPassed() {
        var library = EditRecipeLibrary()
        let saved = try? library.save(name: "vlog", steps: [
            step("s1", "apply_effect", [
                "effect": .string("color_filter"),
                "target": .object(["clipId": .string(UUID().uuidString)]),
                "range": .object(["start": .number(0), "end": .number(2)]),
            ]),
            step("s2", "remove_video_clip", ["clipId": .string(UUID().uuidString)]),
            step("s3", "seek_playhead", ["seconds": .number(1)]),
        ]).get()
        XCTAssertEqual(saved?.steps.map(\.tool), ["apply_effect"])
        XCTAssertNil(saved?.steps.first?.arguments["target"])
        XCTAssertNil(saved?.steps.first?.arguments["range"])
    }

    func testBurstReplacesOnANewTurnAndAppendsWithinTheTurn() {
        var library = EditRecipeLibrary()
        library.beginUserTurn()
        XCTAssertTrue(library.noteSuccessfulEdit(tool: "apply_effect", arguments: [
            "effect": .string("warm"),
            "target": .object(["clipId": .string("clip-a")]),
        ]))
        XCTAssertTrue(library.noteSuccessfulEdit(tool: "add_text", arguments: [
            "text": .string("Hi"),
            "clipId": .string("clip-a"),
        ]))
        XCTAssertEqual(library.pending.map(\.tool), ["apply_effect", "add_text"])
        XCTAssertNil(library.pending[0].arguments["target"])
        XCTAssertEqual(library.pending[1].arguments["text"], .some(.string("Hi")))

        library.beginUserTurn()
        let saved = try? library.save(name: "vlog look", steps: nil).get()
        XCTAssertEqual(saved?.steps.map(\.tool), ["apply_effect", "add_text"])

        XCTAssertTrue(library.noteSuccessfulEdit(tool: "set_clip_speed", arguments: ["speed": .number(2)]))
        XCTAssertEqual(library.pending.map(\.tool), ["set_clip_speed"])
        XCTAssertFalse(library.noteSuccessfulEdit(tool: "edit_recipe", arguments: ["action": .string("save")]))
        XCTAssertFalse(library.noteSuccessfulEdit(tool: "seek_playhead", arguments: ["seconds": .number(1)]))
        XCTAssertEqual(library.pending.map(\.tool), ["set_clip_speed"])
    }

    func testPlanCaptureReplacesTheBurstAndStripsTargets() {
        var library = EditRecipeLibrary()
        library.beginUserTurn()
        _ = library.noteSuccessfulEdit(tool: "add_text", arguments: ["text": .string("old")])
        let clip = UUID().uuidString
        XCTAssertTrue(library.noteSuccessfulEdit(tool: "run_edit_plan", arguments: [
            "steps": .array([
                .object([
                    "id": .string("s1"),
                    "tool": .string("apply_effect"),
                    "arguments": .object([
                        "effect": .string("cool"),
                        "target": .object(["clipId": .string(clip)]),
                        "range": .object(["start": .number(0), "end": .number(4)]),
                    ]),
                ]),
                .object([
                    "id": .string("s2"),
                    "tool": .string("add_text"),
                    "arguments": .object([
                        "text": .string("title"),
                        "target": .object(["clipId": .string("$s1.clipId")]),
                    ]),
                ]),
                .object([
                    "id": .string("s3"),
                    "tool": .string("run_filter_graph"),
                    "arguments": .object(["action": .string("run")]),
                ]),
            ]),
        ]))
        XCTAssertEqual(library.pending.map(\.id), ["s1", "s2"])
        XCTAssertNil(library.pending[0].arguments["range"])
        XCTAssertNil(library.pending[1].arguments["target"])
        XCTAssertEqual(library.pending[1].arguments["text"], .some(.string("title")))
    }

    func testListIsMostRecentFirst() {
        var library = EditRecipeLibrary()
        _ = library.save(name: "first", steps: [step("s1", "add_text", ["text": .string("a")])])
        _ = library.save(name: "second", steps: [step("s1", "add_text", ["text": .string("b")])])
        let names = library.sortedByRecent().map(\.name)
        XCTAssertEqual(names.first, "second")
        let output = library.listOutput()
        XCTAssertEqual(output["count"], .some(.number(2)))
        XCTAssertEqual(output["recipes"]?.arrayValue?.first?["name"], .some(.string("second")))
        XCTAssertTrue(output["message"]?.stringValue?.contains("second") == true)
    }

    func testDiskRoundTripDropsTheOpenBurst() {
        let suite = "EditRecipeTests-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        var library = EditRecipeLibrary()
        _ = library.save(name: "vlog look", steps: [
            step("s1", "apply_effect", ["effect": .string("warm"), "params": .object(["intensity": .number(0.5)])]),
        ])
        library.pending = [step("s1", "add_text", ["text": .string("later")])]
        library.burstOpen = true
        EditRecipeStore.save(library, defaults: defaults)
        let loaded = EditRecipeStore.load(defaults: defaults)
        XCTAssertEqual(loaded.recipes.map(\.name), ["vlog look"])
        XCTAssertEqual(loaded.recipes.first?.steps.first?.arguments["effect"], .some(.string("warm")))
        XCTAssertEqual(loaded.recipes.first?.steps.first?.arguments["params"]?["intensity"], .some(.number(0.5)))
        XCTAssertEqual(loaded.pending.first?.arguments["text"], .some(.string("later")))
        XCTAssertFalse(loaded.burstOpen)
        defaults.removePersistentDomain(forName: suite)
    }

    func testMalformedDiskStartsEmpty() {
        let suite = "EditRecipeTests-bad-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.set(Data("not json".utf8), forKey: EditRecipeStore.defaultsKey)
        XCTAssertTrue(EditRecipeStore.load(defaults: defaults).recipes.isEmpty)
        defaults.removePersistentDomain(forName: suite)
    }

    func testEditRecipeDoesNotPromoteAPhotoByItself() {
        XCTAssertFalse(StillVideoPromotion.needsStillVideo(tool: "edit_recipe"))
        XCTAssertTrue(ToolCatalog.isKnown("edit_recipe"))
        XCTAssertEqual(ToolCatalog.requiredArgs["edit_recipe"], ["action"])
    }

    func testToolSaveListRenameDeleteWithoutMedia() async {
        let suite = "EditRecipeTests-model-\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        let model = EditorViewModel()
        model.editRecipeDefaults = defaults
        model.editRecipesLoaded = true
        var library = EditRecipeLibrary()
        library.beginUserTurn()
        _ = library.noteSuccessfulEdit(tool: "apply_effect", arguments: [
            "effect": .string("warm"),
            "target": .object(["clipId": .string(UUID().uuidString)]),
            "range": .object(["start": .number(0), "end": .number(1)]),
        ])
        model.editRecipes = library

        let saved = await model.executeToolCall(ClientToolCall(
            id: "save", name: "edit_recipe",
            arguments: ["action": .string("save"), "name": .string("my vlog look")]
        ))
        XCTAssertTrue(saved.ok)
        XCTAssertEqual(saved.output?["name"], .some(.string("my vlog look")))
        XCTAssertNil(model.editRecipes.recipes.first?.steps.first?.arguments["target"])
        XCTAssertNil(model.editRecipes.recipes.first?.steps.first?.arguments["range"])

        let listed = await model.executeToolCall(ClientToolCall(
            id: "list", name: "edit_recipe", arguments: ["action": .string("list")]
        ))
        XCTAssertEqual(listed.output?["count"], .some(.number(1)))

        let renamed = await model.executeToolCall(ClientToolCall(
            id: "rename", name: "edit_recipe",
            arguments: ["action": .string("rename"), "name": .string("vlog look"), "newName": .string("travel")]
        ))
        XCTAssertTrue(renamed.ok)
        XCTAssertEqual(model.editRecipes.recipes.first?.name, "travel")

        let missing = await model.executeToolCall(ClientToolCall(
            id: "apply", name: "edit_recipe",
            arguments: ["action": .string("apply"), "name": .string("nope")]
        ))
        XCTAssertEqual(missing.error, "recipe_not_found")

        let noMedia = await model.executeToolCall(ClientToolCall(
            id: "apply2", name: "edit_recipe",
            arguments: ["action": .string("apply"), "name": .string("travel")]
        ))
        XCTAssertEqual(noMedia.error, "no_media")

        let other = EditorViewModel()
        other.editRecipeDefaults = defaults
        other.loadEditRecipes()
        XCTAssertEqual(other.editRecipes.recipes.map(\.name), ["travel"])

        let deleted = await model.executeToolCall(ClientToolCall(
            id: "delete", name: "edit_recipe",
            arguments: ["action": .string("delete"), "name": .string("my travel")]
        ))
        XCTAssertTrue(deleted.ok)
        XCTAssertTrue(model.editRecipes.recipes.isEmpty)
        defaults.removePersistentDomain(forName: suite)
    }
}
