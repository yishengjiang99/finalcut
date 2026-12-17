import CoreGraphics
import XCTest
@testable import FinalCut

final class FaceTracksTests: XCTestCase {
    private let me = CGRect(x: 0.4, y: 0.3, width: 0.3, height: 0.4)
    private let bystander = CGRect(x: 0.05, y: 0.5, width: 0.1, height: 0.12)

    func testDetectsEveryTenthOfASecondAndTracksBetween() {
        var tracks = FaceTracks()
        XCTAssertTrue(tracks.begin(time: 0))
        tracks.ingest(detections: [me], time: 0)
        XCTAssertFalse(tracks.begin(time: 1.0 / 30))
        XCTAssertFalse(tracks.begin(time: 2.0 / 30))
        XCTAssertTrue(tracks.begin(time: 3.0 / 30))
    }

    func testLowConfidenceKeepsLastBoxAndHoldsHalfASecond() {
        var tracks = FaceTracks()
        _ = tracks.begin(time: 0)
        tracks.ingest(detections: [bystander], time: 0)
        let id = tracks.tracks[0].id
        _ = tracks.begin(time: 0.033)
        tracks.ingest(trackID: id, box: bystander.offsetBy(dx: 0.3, dy: 0), confidence: 0.1, time: 0.033)
        XCTAssertEqual(tracks.boxesToHide(time: 0.033, keep: nil), [bystander], "low confidence keeps blurring the last box")
        // Detections miss the face from here on: it stays hidden until 0.5 s after it was last confirmed.
        _ = tracks.begin(time: 0.1)
        tracks.ingest(detections: [], time: 0.1)
        XCTAssertEqual(tracks.boxesToHide(time: 0.49, keep: nil).count, 1)
        XCTAssertEqual(tracks.boxesToHide(time: 0.51, keep: nil).count, 0)
    }

    func testRedetectionUpdatesMatchedTrackInsteadOfAddingOne() {
        var tracks = FaceTracks()
        _ = tracks.begin(time: 0)
        tracks.ingest(detections: [me, bystander], time: 0)
        let moved = me.offsetBy(dx: 0.02, dy: 0)
        _ = tracks.begin(time: 0.1)
        tracks.ingest(detections: [moved], time: 0.1)
        XCTAssertEqual(tracks.tracks.count, 2)
        XCTAssertEqual(tracks.tracks.first { $0.box == moved }?.needsSeed, true)
    }

    func testKeepLargestFaceHidesOnlyTheOthers() {
        var tracks = FaceTracks()
        _ = tracks.begin(time: 0)
        tracks.ingest(detections: [bystander, me], time: 0)
        XCTAssertEqual(tracks.boxesToHide(time: 0, keep: "largest_face"), [bystander])
        XCTAssertEqual(Set(tracks.boxesToHide(time: 0, keep: nil)), Set([bystander, me]))
    }

    func testKeptFaceDoesNotFlickerBetweenSimilarFaces() {
        var tracks = FaceTracks()
        let a = CGRect(x: 0.1, y: 0.1, width: 0.20, height: 0.20)
        let b = CGRect(x: 0.6, y: 0.1, width: 0.19, height: 0.19)
        _ = tracks.begin(time: 0)
        tracks.ingest(detections: [a, b], time: 0)
        XCTAssertEqual(tracks.boxesToHide(time: 0, keep: "largest_face"), [b])
        // b grows slightly larger than a, but not 1.3x: a stays the kept face.
        let bBigger = CGRect(x: 0.6, y: 0.1, width: 0.21, height: 0.21)
        _ = tracks.begin(time: 0.1)
        tracks.ingest(detections: [a, bBigger], time: 0.1)
        XCTAssertEqual(tracks.boxesToHide(time: 0.1, keep: "largest_face"), [bBigger])
    }

    func testSeekStartsOver() {
        var tracks = FaceTracks()
        _ = tracks.begin(time: 5)
        tracks.ingest(detections: [me], time: 5)
        XCTAssertTrue(tracks.begin(time: 2))
        XCTAssertTrue(tracks.tracks.isEmpty)
    }

    func testIoU() {
        XCTAssertEqual(FaceTracks.iou(me, me), 1, accuracy: 1e-9)
        XCTAssertEqual(FaceTracks.iou(me, bystander), 0)
    }

    func testSegmentKeepParsing() {
        let canvas = NativeCanvas(width: 1920, height: 1080, duration: 5, isPhoto: false, hasAudio: true)
        func plan(_ args: [String: JSONValue]) -> Result<NativePlan, NativeToolError> {
            NativeToolParser.plan(tool: "segment", arguments: args, canvas: canvas)
        }
        guard case .success(.apply(.segment(let op))) = plan(["action": .string("blur_faces"), "keep": .string("largest_face")]) else {
            return XCTFail("blur_faces with keep should plan")
        }
        XCTAssertEqual(op.keep, "largest_face")
        guard case .success(.apply(.segment(let none))) = plan(["action": .string("blur_faces"), "keep": .string("none")]) else {
            return XCTFail("keep none should plan")
        }
        XCTAssertNil(none.keep)
        if case .success = plan(["action": .string("blur_background"), "keep": .string("largest_face")]) {
            XCTFail("keep largest_face only applies to face actions")
        }
    }

    func testOldSegmentOpsDecodeWithoutKeep() throws {
        let json = Data(#"{"action":"blur_faces","subject":"person","intensity":0.5}"#.utf8)
        let op = try JSONDecoder().decode(SegmentOp.self, from: json)
        XCTAssertNil(op.keep)
    }

    // MARK: - Face check in the segment result

    func testFaceCheckTallyAndNotes() {
        let none = FacePresence.tally([0, 0, 0, 0])
        XCTAssertEqual(none, FacePresence.Check(framesSampled: 4, framesChecked: 4, framesWithFaces: 0, maxFacesInAFrame: 0))
        let noneOut = FacePresence.output(none, keep: nil)
        XCTAssertEqual(noneOut["status"], .string("measured"))
        XCTAssertTrue(noneOut["note"]?.stringValue?.contains("No faces were found in 4 sampled frames") == true)

        // keep largest_face with only one face ever seen: nothing would be blurred.
        let one = FacePresence.tally([1, 0, 1, nil])
        XCTAssertEqual(one.framesChecked, 3)
        let oneOut = FacePresence.output(one, keep: "largest_face")
        XCTAssertEqual(oneOut["status"], .string("partial"))
        XCTAssertTrue(oneOut["note"]?.stringValue?.contains("keep largest_face leaves that face sharp") == true)
        XCTAssertNil(FacePresence.output(one, keep: nil)["note"])

        let two = FacePresence.output(FacePresence.tally([2, 1]), keep: "largest_face")
        XCTAssertEqual(two["maxFacesInAFrame"], .number(2))
        XCTAssertNil(two["note"])

        // Vision did not run on any frame: say so, never report 0 faces.
        let failed = FacePresence.output(FacePresence.tally([nil, nil]), keep: nil)
        XCTAssertEqual(failed["status"], .string("not_measured"))
        XCTAssertNil(failed["framesWithFaces"])
    }

    func testSampleTimesStayInsideTheBlurredWindows() {
        XCTAssertEqual(FacePresence.sampleTimes(in: [(2, 6)], count: 4), [2.5, 3.5, 4.5, 5.5])
        let split = FacePresence.sampleTimes(in: [(0, 2), (10, 12)], count: 4)
        XCTAssertEqual(split, [0.5, 1.5, 10.5, 11.5])
        XCTAssertTrue(split.allSatisfy { (0..<2).contains($0) || (10..<12).contains($0) })
        XCTAssertTrue(FacePresence.sampleTimes(in: [], count: 8).isEmpty)
        XCTAssertTrue(FacePresence.sampleTimes(in: [(1, 1)], count: 8).isEmpty)
    }

    func testProjectWindowsClipToTheBlurredRange() {
        let windows = FacePresence.projectWindows(spans: [(0, 10), (10, 20)], range: EditRange(start: 8, end: 12))
        XCTAssertEqual(windows.map(\.start), [8, 10])
        XCTAssertEqual(windows.map(\.end), [10, 12])
        let full = FacePresence.projectWindows(spans: [(4, 9)], range: nil)
        XCTAssertEqual(full.map(\.start), [4])
        XCTAssertEqual(full.map(\.end), [9])
        XCTAssertTrue(FacePresence.projectWindows(spans: [(0, 5)], range: EditRange(start: 6, end: 8)).isEmpty)
    }

    func testFaceBlurScopeFollowsTheClipAndRange() throws {
        let beach = MediaAsset(
            id: UUID(), relativePath: "Media/beach.mp4", name: "beach.mp4", mediaType: .video,
            duration: .seconds(10), naturalSize: CodableSize(width: 1920, height: 1080),
            preferredTransform: .identity, nominalFrameRate: 30, hasAudio: true)
        var project = EditorProject(name: "Blur", canvas: MediaProbe.defaultCanvas(for: [beach]))
        project.assets = [beach]
        var session = ProjectSession(project: project)
        _ = try session.perform(.appendVideoClip(assetID: beach.id, sourceStart: nil, sourceEnd: nil))
        _ = try session.perform(.appendVideoClip(assetID: beach.id, sourceStart: nil, sourceEnd: nil))
        project = session.project
        let clips = project.videoClips
        XCTAssertEqual(clips.count, 2)
        let canvas = NativeCanvas(width: 1920, height: 1080, duration: 10, isPhoto: false, hasAudio: true)

        let ranged = FaceBlurScope.resolve(tool: "segment", args: [
            "action": .string("blur_faces"),
            "target": .object(["project": .bool(true)]),
            "range": .object(["start": .number(8), "end": .number(12)]),
        ], project: project, canvas: canvas)
        XCTAssertEqual(ranged?.windows.map(\.start), [8, 10])
        XCTAssertEqual(ranged?.windows.map(\.end), [10, 12])
        XCTAssertNil(ranged?.keep)

        project.selectedClipID = clips[1].id
        let selected = FaceBlurScope.resolve(tool: "segment", args: [
            "action": .string("pixelate_faces"),
            "keep": .string("largest_face"),
        ], project: project, canvas: canvas)
        XCTAssertEqual(selected?.keep, "largest_face")
        let selectedWindow = try XCTUnwrap(selected?.windows.first)
        XCTAssertEqual(selectedWindow.start, 10, accuracy: 0.01)
        XCTAssertEqual(selectedWindow.end, 20, accuracy: 0.01)

        let oneClip = FaceBlurScope.resolve(tool: "segment", args: [
            "action": .string("blur_faces"),
            "target": .object(["clipId": .string(clips[0].id.uuidString)]),
        ], project: project, canvas: canvas)
        XCTAssertEqual(oneClip?.windows.map(\.start), [0])
        XCTAssertEqual(oneClip?.windows.map(\.end), [10])

        XCTAssertNil(FaceBlurScope.resolve(
            tool: "adjust_brightness", args: ["brightness": .number(0.1)], project: project, canvas: canvas))
        XCTAssertNil(FaceBlurScope.resolve(
            tool: "segment", args: ["action": .string("color_pop")], project: project, canvas: canvas))
    }

    @MainActor
    func testTimelineAndPlanFaceBlurIncludeFaceCheck() async throws {
        let url = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        let model = EditorViewModel()
        model.localVideoURL = url
        var stack = EditStack(base: url, baseCanvas: NativeCanvas(width: 1280, height: 720, duration: 2, isPhoto: false, hasAudio: true))
        stack.project = stack.makeProject()
        stack.projectMirror = nil
        _ = try stack.performProjectCommand(.createAudioTrack(name: "Music", kind: .music))
        model.editStack = stack
        XCTAssertEqual(model.timelineProject?.audioTracks.count, 1)
        XCTAssertTrue(model.editStack?.isTimelineProject == true)

        let blurred = await model.executeToolCall(ClientToolCall(id: "blur-range", name: "segment", arguments: [
            "action": .string("blur_faces"),
            "range": .object(["start": .number(0.2), "end": .number(1.2)]),
        ]))
        XCTAssertTrue(blurred.ok, blurred.error ?? "")
        Self.assertFaceCheck(blurred.output)

        let plain = await model.executeToolCall(ClientToolCall(
            id: "bright", name: "adjust_brightness", arguments: ["brightness": .number(0.1)]))
        XCTAssertTrue(plain.ok, plain.error ?? "")
        XCTAssertNil(plain.output?["faceCheck"])

        let planner = EditorViewModel()
        planner.localVideoURL = url
        var planStack = EditStack(base: url, baseCanvas: NativeCanvas(width: 1280, height: 720, duration: 2, isPhoto: false, hasAudio: true))
        planStack.project = planStack.makeProject()
        planStack.projectMirror = nil
        _ = try planStack.performProjectCommand(.createAudioTrack(name: "Music", kind: .music))
        planner.editStack = planStack
        let plan = await planner.executeToolCall(ClientToolCall(id: "plan-blur", name: "run_edit_plan", arguments: [
            "steps": .array([.object([
                "id": .string("faces"),
                "tool": .string("segment"),
                "arguments": .object(["action": .string("pixelate_faces")]),
            ])]),
        ]))
        XCTAssertTrue(plan.ok, plan.error ?? "")
        Self.assertFaceCheck(plan.output)
        let stepOutput = plan.output?["steps"]?.arrayValue?.first?["output"]
        XCTAssertNotNil(stepOutput?["faceCheck"])
        XCTAssertEqual(stepOutput?["note"], stepOutput?["faceCheck"]?["note"])
    }

    private static func assertFaceCheck(_ output: [String: JSONValue]?) {
        let face = output?["faceCheck"]
        XCTAssertNotNil(face)
        let status = face?["status"]?.stringValue
        XCTAssertTrue(["measured", "partial", "not_measured"].contains(status ?? ""))
        if status == "not_measured" || face?["framesWithFaces"] == .number(0) {
            XCTAssertNotNil(face?["note"]?.stringValue)
            XCTAssertEqual(output?["note"], face?["note"])
        }
    }
}
