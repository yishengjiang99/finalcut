import XCTest
@testable import FinalCut

final class SmartReframeTests: XCTestCase {
    func testPresetsAndAliases() {
        XCTAssertEqual(SmartReframe.canonicalPreset("TikTok"), "9:16")
        XCTAssertEqual(SmartReframe.canonicalPreset("reels"), "9:16")
        XCTAssertEqual(SmartReframe.canonicalPreset("square"), "1:1")
        XCTAssertEqual(SmartReframe.canonicalPreset("4/5"), "4:5")
        XCTAssertEqual(SmartReframe.canonicalPreset("feed"), "4:5")
        XCTAssertNil(SmartReframe.canonicalPreset("16:9"))
        XCTAssertNil(SmartReframe.canonicalPreset("  "))
        XCTAssertNil(SmartReframe.canonicalPreset(nil))
    }

    func testCenterCropIsTheFallback() throws {
        let plan = try XCTUnwrap(SmartReframe.plan(sourceWidth: 1920, sourceHeight: 1080, duration: 8, preset: "9:16", observations: []))
        XCTAssertFalse(plan.tracked)
        XCTAssertEqual(plan.subject, "center")
        XCTAssertEqual(plan.outputWidth, 1080)
        XCTAssertEqual(plan.outputHeight, 1920)
        XCTAssertEqual(plan.cropWidth, 608)
        XCTAssertEqual(plan.cropHeight, 1080)
        XCTAssertEqual(plan.keyframes, [ReframeKeyframe(time: 0, x: 656, y: 0, width: 608, height: 1080)])
        XCTAssertEqual(Double(plan.cropWidth) / Double(plan.cropHeight), 9.0 / 16.0, accuracy: 0.01)
    }

    func testSquareAndFourByFiveWindows() throws {
        let square = try XCTUnwrap(SmartReframe.plan(sourceWidth: 1920, sourceHeight: 1080, duration: 1, preset: "1:1", observations: []))
        XCTAssertEqual(square.cropWidth, 1080)
        XCTAssertEqual(square.cropHeight, 1080)
        let squareFrame = try XCTUnwrap(square.keyframes.first)
        XCTAssertEqual(squareFrame.x, 420)
        XCTAssertEqual(squareFrame.y, 0)

        let feed = try XCTUnwrap(SmartReframe.plan(sourceWidth: 1920, sourceHeight: 1080, duration: 1, preset: "4:5", observations: []))
        XCTAssertEqual(feed.cropWidth, 864)
        XCTAssertEqual(feed.cropHeight, 1080)
        XCTAssertEqual(feed.outputWidth, 1080)
        XCTAssertEqual(feed.outputHeight, 1350)
    }

    func testPortraitSourceToSquareMovesVertically() throws {
        let plan = try XCTUnwrap(SmartReframe.plan(sourceWidth: 1080, sourceHeight: 1920, duration: 2, preset: "square", observations: []))
        XCTAssertEqual(plan.cropWidth, 1080)
        XCTAssertEqual(plan.cropHeight, 1080)
        let frame = try XCTUnwrap(plan.keyframes.first)
        XCTAssertEqual(frame.x, 0)
        XCTAssertEqual(frame.y, 420)
    }

    func testAlreadyVerticalCoversTheFrame() throws {
        let plan = try XCTUnwrap(SmartReframe.plan(sourceWidth: 1080, sourceHeight: 1920, duration: 3, preset: "9:16", observations: []))
        XCTAssertEqual(plan.cropWidth, 1080)
        XCTAssertEqual(plan.cropHeight, 1920)
        XCTAssertTrue(plan.coversFullFrame(sourceWidth: 1080, sourceHeight: 1920))
    }

    func testFacePullsTheWindowAndStaysInside() throws {
        let face = ReframeObservation(time: 0, centerX: 200, centerY: 540, kind: .face)
        let plan = try XCTUnwrap(SmartReframe.plan(sourceWidth: 1920, sourceHeight: 1080, duration: 4, preset: "vertical", observations: [face]))
        XCTAssertTrue(plan.tracked)
        XCTAssertEqual(plan.subject, "face")
        let frame = try XCTUnwrap(plan.keyframes.first)
        XCTAssertEqual(frame.x, 0)
        XCTAssertLessThan(frame.x, 656)
        assertInside(plan, sourceWidth: 1920, sourceHeight: 1080)
    }

    func testAJumpIsSmoothedInsteadOfSnapping() throws {
        let start = ReframeObservation(time: 0, centerX: 400, centerY: 540, kind: .face)
        let end = ReframeObservation(time: 1, centerX: 1600, centerY: 540, kind: .face)
        let plan = try XCTUnwrap(SmartReframe.plan(sourceWidth: 1920, sourceHeight: 1080, duration: 1, preset: "9:16", observations: [start, end]))
        let frames = plan.keyframes
        XCTAssertGreaterThanOrEqual(frames.count, 2)
        let rawArrival = 1600 - 608 / 2
        XCTAssertGreaterThan(frames.last?.x ?? 0, frames.first?.x ?? 0)
        XCTAssertLessThan(frames.last?.x ?? 9999, rawArrival)
        assertInside(plan, sourceWidth: 1920, sourceHeight: 1080)
        XCTAssertTrue(frames.allSatisfy { $0.width == frames[0].width && $0.height == frames[0].height })
        XCTAssertTrue(frames.allSatisfy { $0.x % 2 == 0 && $0.y % 2 == 0 && $0.width % 2 == 0 })
    }

    func testFaceBeatsBodyAndSaliency() throws {
        let body = ReframeObservation(time: 0, centerX: 1600, centerY: 540, kind: .body)
        let face = ReframeObservation(time: 0, centerX: 200, centerY: 540, kind: .face)
        let salient = ReframeObservation(time: 0, centerX: 960, centerY: 100, kind: .saliency)
        let plan = try XCTUnwrap(SmartReframe.plan(sourceWidth: 1920, sourceHeight: 1080, duration: 1, preset: "9:16", observations: [body, salient, face]))
        XCTAssertEqual(plan.subject, "face")
        XCTAssertEqual(try XCTUnwrap(plan.keyframes.first).x, 0)
    }

    func testBodyUsedWhenThereIsNoFace() throws {
        let body = ReframeObservation(time: 0.2, centerX: 960, centerY: 200, kind: .body)
        let plan = try XCTUnwrap(SmartReframe.plan(sourceWidth: 1920, sourceHeight: 1080, duration: 2, preset: "9:16", observations: [body]))
        XCTAssertEqual(plan.subject, "body")
        XCTAssertTrue(plan.tracked)
    }

    func testVisionBoxConvertsToTopLeftPixels() {
        let box = CGRect(x: 0.25, y: 0.75, width: 0.5, height: 0.25)
        let center = SmartReframe.pixelCenter(visionRect: box, sourceWidth: 1920, sourceHeight: 1080)
        XCTAssertEqual(center.0, 960, accuracy: 0.001)
        XCTAssertEqual(center.1, 135, accuracy: 0.001)
    }

    func testPickSubjectPrefersTheLargestFace() throws {
        let small = CGRect(x: 0, y: 0, width: 0.1, height: 0.1)
        let large = CGRect(x: 0.4, y: 0.4, width: 0.3, height: 0.3)
        let body = CGRect(x: 0, y: 0, width: 0.9, height: 0.9)
        let picked = try XCTUnwrap(SmartReframe.pickSubject(faces: [small, large], bodies: [body], salient: [body]))
        XCTAssertEqual(picked.1, .face)
        XCTAssertEqual(picked.0, large)
        XCTAssertEqual(try XCTUnwrap(SmartReframe.pickSubject(faces: [], bodies: [body], salient: [])).1, .body)
        XCTAssertEqual(try XCTUnwrap(SmartReframe.pickSubject(faces: [], bodies: [], salient: [body])).1, .saliency)
        XCTAssertNil(SmartReframe.pickSubject(faces: [], bodies: [], salient: []))
    }

    func testCornerSubjectIsClamped() throws {
        let corner = ReframeObservation(time: 0, centerX: 0, centerY: 0, kind: .saliency)
        let plan = try XCTUnwrap(SmartReframe.plan(sourceWidth: 1280, sourceHeight: 720, duration: 1, preset: "1:1", observations: [corner]))
        let frame = try XCTUnwrap(plan.keyframes.first)
        XCTAssertEqual(frame.x, 0)
        XCTAssertEqual(frame.y, 0)
        assertInside(plan, sourceWidth: 1280, sourceHeight: 720)
    }

    func testJobArgumentsRoundTripThePath() throws {
        let moving = [
            ReframeObservation(time: 0, centerX: 400, centerY: 540, kind: .face),
            ReframeObservation(time: 1, centerX: 1400, centerY: 540, kind: .face),
        ]
        let plan = try XCTUnwrap(SmartReframe.plan(sourceWidth: 1920, sourceHeight: 1080, duration: 1, preset: "9:16", observations: moving))
        let args = plan.jobArguments()
        XCTAssertEqual(args["preset"], .string("9:16"))
        XCTAssertEqual(args["sourceWidth"], .number(1920))
        XCTAssertGreaterThan(args["keyframes"]?.arrayValue?.count ?? 0, 1)
        let output = plan.resultOutput(rendered: "server")
        XCTAssertEqual(output["width"], .number(1080))
        XCTAssertEqual(output["height"], .number(1920))
        XCTAssertEqual(output["animated"], .bool(true))
        XCTAssertEqual(output["rendered"], .string("server"))
        XCTAssertEqual(plan.resultOutput(rendered: "device")["animated"], .bool(false))
    }

    func testCatalogPlansACenterCropJobForThePreset() {
        guard case .serverJob(let operation, let args) = ToolCatalog.plan(
            tool: "reframe_video", arguments: ["preset": .string("tiktok")]) else {
            return XCTFail("expected a server job")
        }
        XCTAssertEqual(operation, "reframe_video")
        XCTAssertEqual(args["preset"], .string("9:16"))
        XCTAssertEqual(
            ToolCatalog.plan(tool: "reframe_video", arguments: ["preset": .string("16:9")]),
            .reject(error: "invalid_arguments: preset must be 9:16, 1:1, or 4:5")
        )
    }

    func testSampleTimesCoverTheClip() {
        XCTAssertEqual(SmartReframe.sampleTimes(duration: 0), [0])
        let times = SmartReframe.sampleTimes(duration: 10)
        XCTAssertEqual(times.count, 20)
        XCTAssertGreaterThan(times[0], 0)
        XCTAssertLessThan(times.last ?? 0, 10)
        XCTAssertLessThanOrEqual(SmartReframe.sampleTimes(duration: 600).count, 36)
    }

    private func assertInside(_ plan: ReframePlan?, sourceWidth: Int, sourceHeight: Int, file: StaticString = #filePath, line: UInt = #line) {
        guard let plan else { return XCTFail("missing plan", file: file, line: line) }
        for frame in plan.keyframes {
            XCTAssertGreaterThanOrEqual(frame.x, 0, file: file, line: line)
            XCTAssertGreaterThanOrEqual(frame.y, 0, file: file, line: line)
            XCTAssertLessThanOrEqual(frame.x + frame.width, sourceWidth, file: file, line: line)
            XCTAssertLessThanOrEqual(frame.y + frame.height, sourceHeight, file: file, line: line)
        }
    }
}
