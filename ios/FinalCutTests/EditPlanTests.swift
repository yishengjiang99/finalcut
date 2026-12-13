import AVFoundation
import XCTest
@testable import FinalCut

/// `$stepId.field` resolution, one-undo plans, rollback, duration-before-range,
/// and the mutation snapshot a conflict carries.
final class EditPlanTests: XCTestCase {
    private func asset(_ name: String, seconds: Double) -> MediaAsset {
        MediaAsset(id: UUID(), relativePath: "Media/\(name)", name: name, mediaType: .video,
                   duration: .seconds(seconds), naturalSize: CodableSize(width: 1920, height: 1080),
                   preferredTransform: .identity, nominalFrameRate: 30, hasAudio: true)
    }

    private func sessionWithClip(seconds: Double = 10) -> (ProjectSession, MediaAsset) {
        let beach = asset("beach.mp4", seconds: seconds)
        var project = EditorProject(name: "Plan", canvas: MediaProbe.defaultCanvas(for: [beach]))
        project.assets = [beach]
        return (ProjectSession(project: project), beach)
    }

    func testParseRefAndResolveStepFields() throws {
        XCTAssertEqual(EditPlan.parseRef("$s1.rightClipId")?.step, Optional("s1"))
        XCTAssertEqual(EditPlan.parseRef("$s1.rightClipId")?.field, Optional("rightClipId"))
        XCTAssertEqual(EditPlan.parseRef("$s2.clipId")?.field, Optional("clipId"))
        XCTAssertNil(EditPlan.parseRef("clip-2"))
        XCTAssertNil(EditPlan.parseRef("use $s1.clipId later"))

        let outputs: [String: [String: JSONValue]] = [
            "s1": [
                "rightClipId": .string("clip-right"),
                "leftClipId": .string("clip-left"),
                "clipId": .string("clip-right"),
            ],
        ]
        let resolved = try EditPlan.resolveObject(
            ["target": .object(["clipId": .string("$s1.rightClipId")]), "speed": .number(2)],
            outputs: outputs, priorIDs: ["s1"], allIDs: ["s1", "s2"])
        XCTAssertEqual(resolved["target"]?["clipId"], .some(.string("clip-right")))
        XCTAssertEqual(resolved["speed"], .some(.number(2)))

        XCTAssertThrowsError(try EditPlan.resolve(
            .string("$s2.clipId"), outputs: outputs, priorIDs: ["s1"], allIDs: ["s1", "s2"])) { error in
            XCTAssertTrue(((error as? EditPlanError)?.text.contains("has not run yet")) == true)
        }
        XCTAssertThrowsError(try EditPlan.resolve(
            .string("$missing.clipId"), outputs: outputs, priorIDs: ["s1"], allIDs: ["s1"])) { error in
            XCTAssertTrue(((error as? EditPlanError)?.text.contains("unknown step")) == true)
        }
        XCTAssertThrowsError(try EditPlan.resolve(
            .string("$s1.nope"), outputs: outputs, priorIDs: ["s1"], allIDs: ["s1"])) { error in
            XCTAssertTrue(((error as? EditPlanError)?.text.contains("did not produce")) == true)
        }
    }

    func testSplitOutputFieldsExposeRightClipId() throws {
        var (session, beach) = sessionWithClip()
        var tx = session.openPlanTransaction()
        _ = try tx.apply(.appendVideoClip(assetID: beach.id, sourceStart: nil, sourceEnd: nil))
        let original = try XCTUnwrap(tx.working.videoClips.first?.id)
        let split = try tx.apply(.splitVideoClip(clipID: original, atProjectTime: 4))
        let fields = EditPlan.outputFields(
            tool: "split_video_clip",
            arguments: ["clipId": .string(original.uuidString)],
            result: split,
            project: tx.working)
        XCTAssertEqual(fields["leftClipId"]?.stringValue, Optional(original.uuidString))
        XCTAssertEqual(fields["rightClipId"]?.stringValue, split.createdID?.uuidString)
        XCTAssertEqual(fields["clipId"]?.stringValue, split.createdID?.uuidString)
        XCTAssertEqual(fields["first"]?.stringValue, Optional(original.uuidString))
        XCTAssertEqual(fields["second"]?.stringValue, split.createdID?.uuidString)
        let resolved = try EditPlan.resolve(
            .string("$s1.rightClipId"),
            outputs: ["s1": fields],
            priorIDs: ["s1"],
            allIDs: ["s1", "s2"])
        XCTAssertEqual(resolved.stringValue, split.createdID?.uuidString)
    }

    func testPlanIsOneUndoAndAFailedStepRollsBack() throws {
        var (session, beach) = sessionWithClip()
        var tx = session.openPlanTransaction()
        _ = try tx.apply(.appendVideoClip(assetID: beach.id, sourceStart: nil, sourceEnd: nil))
        let clipID = try XCTUnwrap(tx.working.videoClips.first?.id)
        _ = try tx.apply(.splitVideoClip(clipID: clipID, atProjectTime: 4))
        _ = try tx.apply(.setVideoClipSpeed(clipID: clipID, speed: 2))
        let revisionBefore = session.project.revision
        session.commitPlanTransaction(tx)
        XCTAssertEqual(session.project.revision, revisionBefore + 1)
        XCTAssertEqual(session.project.videoClips.count, 2)
        XCTAssertEqual(session.project.videoClips[0].speed, 2, accuracy: 0.001)
        XCTAssertTrue(session.canUndo)
        XCTAssertTrue(session.undo())
        XCTAssertEqual(session.project.videoClips.count, 0)
        XCTAssertFalse(session.canUndo)
        XCTAssertEqual(session.project.revision, revisionBefore)

        var failed = session.openPlanTransaction()
        _ = try failed.apply(.appendVideoClip(assetID: beach.id, sourceStart: nil, sourceEnd: nil))
        XCTAssertThrowsError(try failed.apply(.splitVideoClip(clipID: UUID(), atProjectTime: 1)))
        XCTAssertEqual(session.project.videoClips.count, 0)
        XCTAssertFalse(session.canUndo)
        XCTAssertEqual(session.project.revision, revisionBefore)
    }

    func testDurationChangingStepsMustPrecedeRangeEdits() {
        let ordered = [
            EditPlanStep(id: "cut", tool: "trim_video_clip", arguments: ["clipId": .string("c")]),
            EditPlanStep(id: "look", tool: "apply_effect", arguments: [
                "range": .object(["start": .number(1), "end": .number(3)]),
            ]),
        ]
        XCTAssertNil(EditPlan.durationOrderIssue(ordered))

        let reversed = [ordered[1], ordered[0]]
        let issue = EditPlan.durationOrderIssue(reversed)
        XCTAssertNotNil(issue)
        XCTAssertTrue(issue?.contains("changes duration after range edit") == true)
        XCTAssertTrue(issue?.contains("trim") == true)

        let speedThenRange = [
            EditPlanStep(id: "fast", tool: "set_clip_speed", arguments: [
                "speed": .number(2),
                "range": .object(["start": .number(0), "end": .number(2)]),
            ]),
            EditPlanStep(id: "blur", tool: "apply_effect", arguments: [
                "range": .object(["start": .number(1), "end": .number(2)]),
            ]),
        ]
        XCTAssertNil(EditPlan.durationOrderIssue(speedThenRange))

        let silenceAfterRange = [
            EditPlanStep(id: "look", tool: "apply_effect", arguments: [
                "range": .object(["start": .number(0), "end": .number(4)]),
            ]),
            EditPlanStep(id: "gaps", tool: "remove_silences", arguments: [:]),
        ]
        XCTAssertNotNil(EditPlan.durationOrderIssue(silenceAfterRange))
    }

    func testParseStepsRejectsARangeBeforeATrim() {
        let args: [String: JSONValue] = [
            "steps": .array([
                .object([
                    "id": .string("look"),
                    "tool": .string("apply_effect"),
                    "arguments": .object(["range": .object(["start": .number(1), "end": .number(2)])]),
                ]),
                .object([
                    "id": .string("cut"),
                    "tool": .string("split_video_clip"),
                    "arguments": .object(["clipId": .string("c"), "atProjectTime": .number(3)]),
                ]),
            ]),
        ]
        guard case .failure(let error) = EditPlan.parseSteps(args) else {
            return XCTFail("expected the order error")
        }
        XCTAssertTrue(error.text.contains("changes duration after range edit"))
    }

    func testFreshMutationStateAndConflictSnapshot() throws {
        var (session, beach) = sessionWithClip()
        var tx = session.openPlanTransaction()
        let appended = try tx.apply(.appendVideoClip(assetID: beach.id, sourceStart: nil, sourceEnd: nil))
        session.commitPlanTransaction(tx)
        let project = session.project
        let output = TimelineMutationState.successOutput(
            project: project, affected: appended.affectedIDs, createdClip: appended.createdID)
        XCTAssertEqual(output["revision"]?.doubleValue, Optional(Double(project.revision)))
        XCTAssertEqual(output["projectRevision"]?.doubleValue, Optional(Double(project.revision)))
        XCTAssertEqual(output["duration"]?.doubleValue ?? -1, 10, accuracy: 0.001)
        XCTAssertEqual(output["createdClipId"]?.stringValue, appended.createdID?.uuidString)
        XCTAssertEqual(output["clipDurations"]?.arrayValue?.count, Optional(1))
        XCTAssertEqual(output["clipDurations"]?.arrayValue?.first?["duration"]?.doubleValue ?? -1, 10, accuracy: 0.001)
        XCTAssertEqual(output["project"]?["revision"]?.doubleValue, Optional(Double(project.revision)))
        XCTAssertEqual(output["project"]?["videoClips"]?.arrayValue?.count, Optional(1))

        let conflict = TimelineMutationState.conflictOutput(project: project)
        XCTAssertEqual(conflict["currentRevision"]?.doubleValue, Optional(Double(project.revision)))
        XCTAssertEqual(conflict["project"]?["videoClips"]?.arrayValue?.first?["id"]?.stringValue, Optional(project.videoClips[0].id.uuidString))
        XCTAssertNotNil(conflict["clipDurations"])
        XCTAssertEqual(conflict["duration"]?.doubleValue ?? -1, project.durationSeconds, accuracy: 0.001)
    }

    func testStepFailureNamesTheStep() {
        let detail = EditPlan.failureDetail(index: 1, count: 4, id: "s2", tool: "apply_effect", message: "clip_not_found")
        XCTAssertEqual(detail, "Step 2/4 (s2, apply_effect) failed: clip_not_found. Nothing was applied.")
    }

    func testToolProgressShowsStepCounts() {
        let start = Date(timeIntervalSince1970: 100)
        let step = ToolProgress(label: "Blur", startedAt: start, step: 2, stepCount: 4)
        XCTAssertEqual(step.text(at: start), "Step 2/4… Blur")
        XCTAssertEqual(step.text(at: start.addingTimeInterval(3)), "Step 2/4… Blur 3s")
        let round = ToolProgress(label: "Trim", startedAt: start, step: 2, stepCount: nil)
        XCTAssertEqual(round.text(at: start), "Step 2… Trim")
        let plain = ToolProgress(label: "Rendering audio…", startedAt: start)
        XCTAssertEqual(plain.text(at: start.addingTimeInterval(12.7)), "Rendering audio… 12s")
    }
}
