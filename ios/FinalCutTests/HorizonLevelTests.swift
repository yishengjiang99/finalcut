import CoreImage
import XCTest
@testable import FinalCut

/// Median angle, CIStraightenFilter mapping, and the skip path. Vision is not run
/// here — the simulator does not execute it (ON_DEVICE_TOOLS §5).
final class HorizonLevelTests: XCTestCase {
    func testMedianDropsNonFiniteAndPicksTheMiddle() {
        XCTAssertNil(HorizonLevel.median([]))
        XCTAssertNil(HorizonLevel.median([.nan, .infinity]))
        XCTAssertEqual(HorizonLevel.median([3, 1, 2]), 2)
        XCTAssertEqual(HorizonLevel.median([4, 1, 3, 2]), 2.5)
        XCTAssertEqual(HorizonLevel.median([.nan, 1, 9]), 5)
    }

    func testSampleTimesAreInteriorFrames() {
        let times = HorizonLevel.sampleTimes(start: 0, end: 10, count: 5)
        XCTAssertEqual(times.count, HorizonLevel.sampleCount)
        XCTAssertEqual(times[0], 1, accuracy: 0.000_1)
        XCTAssertEqual(times[2], 5, accuracy: 0.000_1)
        XCTAssertEqual(times[4], 9, accuracy: 0.000_1)
        XCTAssertEqual(HorizonLevel.sampleTimes(start: 2, end: 2, count: 5), [2.0])
        XCTAssertEqual(HorizonLevel.analysisLongSide, 512)
        XCTAssertEqual(HorizonLevel.skipBelowDegrees, 0.5)
    }

    func testNoSamplesSkipAsNoHorizon() {
        let outcome = HorizonLevel.decide(radians: [])
        guard case .skipped(let reason, let degrees, let samples) = outcome else {
            return XCTFail("expected skip, got \(outcome)")
        }
        XCTAssertEqual(reason, .noHorizon)
        XCTAssertNil(degrees)
        XCTAssertEqual(samples, 0)
        let output = HorizonLevel.toolOutput(rows: [(nil, outcome)])
        XCTAssertTrue(output.ok)
        XCTAssertEqual(output.output["status"]?.stringValue, "skipped")
        XCTAssertEqual(output.output["reason"]?.stringValue, "no_horizon")
        XCTAssertEqual(output.output["provenance"]?.stringValue, "vision-horizon")
        XCTAssertEqual(
            output.output["detail"]?.stringValue,
            "No horizon was detected in the sampled frames, so nothing was changed."
        )
        XCTAssertNil(output.output["measuredDegrees"])
    }

    func testTiltUnderHalfADegreeSkipsWithTheMeasuredAngle() {
        let tilt = 0.4 * Double.pi / 180
        let outcome = HorizonLevel.decide(radians: [tilt, tilt, .nan])
        guard case .skipped(let reason, let degrees, let samples) = outcome else {
            return XCTFail("expected skip, got \(outcome)")
        }
        XCTAssertEqual(reason, .alreadyLevel)
        XCTAssertEqual(samples, 2)
        XCTAssertEqual(degrees ?? -1, 0.4, accuracy: 0.001)
        let detail = HorizonLevel.fields(outcome)["detail"]?.stringValue ?? ""
        XCTAssertTrue(detail.contains("0.40°"))
        XCTAssertTrue(detail.contains("under 0.5°"))
        XCTAssertTrue(detail.contains("nothing was changed"))
        XCTAssertFalse(detail.lowercased().contains("estimate"))
    }

    func testExactlyHalfADegreeAppliesTheNegatedFilterAngle() {
        let tilt = 0.5 * Double.pi / 180
        let outcome = HorizonLevel.decide(radians: [tilt])
        guard case .apply(let straighten, let degrees, let samples) = outcome else {
            return XCTFail("0.5° is applied, got \(outcome)")
        }
        XCTAssertEqual(samples, 1)
        XCTAssertEqual(degrees, 0.5, accuracy: 0.001)
        let mapping = HorizonLevel.filterMapping(horizonRadians: tilt)
        XCTAssertEqual(mapping.name, "CIStraightenFilter")
        XCTAssertEqual(straighten, mapping.inputAngle, accuracy: 1e-9)
        XCTAssertEqual(straighten, -tilt, accuracy: 1e-9)
    }

    func testMedianOfFiveFramesIsNegatedForTheFilter() {
        // 1°, 2°, 3°, 4°, 9° → median 3°.
        let samples = [1, 9, 3, 2, 4].map { Double($0) * Double.pi / 180 }
        let outcome = HorizonLevel.decide(radians: samples)
        guard case .apply(let straighten, let degrees, let count) = outcome else {
            return XCTFail("expected apply, got \(outcome)")
        }
        XCTAssertEqual(count, 5)
        XCTAssertEqual(degrees, 3, accuracy: 0.001)
        XCTAssertEqual(straighten, -3 * Double.pi / 180, accuracy: 1e-9)
        let output = HorizonLevel.fields(outcome)
        XCTAssertEqual(output["status"]?.stringValue, "applied")
        XCTAssertEqual(output["filter"]?.stringValue, "CIStraightenFilter")
        XCTAssertEqual(output["measuredDegrees"]?.doubleValue ?? 0, 3, accuracy: 0.001)
        XCTAssertEqual(output["straightenDegrees"]?.doubleValue ?? 0, -3, accuracy: 0.001)
        XCTAssertEqual(output["provenance"]?.stringValue, "vision-horizon")
        let detail = output["detail"]?.stringValue ?? ""
        XCTAssertTrue(detail.contains("3.00°"))
        XCTAssertTrue(detail.contains("-3.00°"))
        XCTAssertTrue(detail.contains("CIStraightenFilter"))
        XCTAssertFalse(detail.lowercased().contains("estimate"))
    }

    func testUnreadableIsFailedNotEstimated() {
        let outcome = HorizonLevel.Outcome.failed(HorizonLevel.unreadableDetail)
        let output = HorizonLevel.toolOutput(rows: [(nil, outcome)])
        XCTAssertFalse(output.ok)
        XCTAssertEqual(output.output["status"]?.stringValue, "failed")
        XCTAssertEqual(output.output["reason"]?.stringValue, "unreadable")
        XCTAssertEqual(output.output["detail"]?.stringValue, HorizonLevel.unreadableDetail)
        XCTAssertFalse((output.output["detail"]?.stringValue ?? "").contains("/"))
    }

    func testMixedClipsRollUpToPartial() {
        let applied = HorizonLevel.decide(radians: [2 * Double.pi / 180])
        let skipped = HorizonLevel.decide(radians: [])
        let output = HorizonLevel.toolOutput(rows: [
            (UUID(uuidString: "00000000-0000-0000-0000-000000000001"), applied),
            (UUID(uuidString: "00000000-0000-0000-0000-000000000002"), skipped),
        ])
        XCTAssertTrue(output.ok)
        XCTAssertEqual(output.output["status"]?.stringValue, "partial")
        XCTAssertEqual(output.output["clips"]?.arrayValue?.count, 2)
    }

    func testGeometryOpsKeepOnlyOrientation() {
        let ops: [NativeOp] = [
            .rotate(degrees: 90),
            .colorControls(brightness: 0.2, contrast: 1, saturation: 1),
            .flipHorizontal,
            .levelHorizon(radians: -0.1),
            .crop(x: 0, y: 0, width: 10, height: 10),
        ]
        let kept = HorizonLevel.geometryOps(ops)
        XCTAssertEqual(kept.count, 3)
        guard case .rotate = kept[0], case .flipHorizontal = kept[1], case .levelHorizon = kept[2] else {
            return XCTFail("unexpected \(kept)")
        }
    }

    func testStraightenFilterKeepsTheCanvasAndIsNotANoOp() throws {
        let tilt = 0.2
        let mapping = HorizonLevel.filterMapping(horizonRadians: tilt)
        XCTAssertEqual(mapping.inputAngle, -tilt, accuracy: 1e-12)
        let size = CGSize(width: 80, height: 48)
        let gradient = try XCTUnwrap(CIFilter(name: "CILinearGradient", parameters: [
            "inputPoint0": CIVector(x: 0, y: 24),
            "inputPoint1": CIVector(x: 80, y: 24),
            "inputColor0": CIColor(red: 1, green: 0, blue: 0, alpha: 1),
            "inputColor1": CIColor(red: 0, green: 0, blue: 1, alpha: 1),
        ])?.outputImage?.cropped(to: CGRect(origin: .zero, size: size)))
        let output = FrameRenderer(ops: [.levelHorizon(radians: mapping.inputAngle)], sourceSize: size).apply(to: gradient)
        XCTAssertEqual(output.extent.width, size.width, accuracy: 0.51)
        XCTAssertEqual(output.extent.height, size.height, accuracy: 0.51)
        XCTAssertEqual(FrameRenderer.size(after: .levelHorizon(radians: mapping.inputAngle), from: size), size)
        let context = CIContext(options: nil)
        let before = try XCTUnwrap(context.createCGImage(gradient, from: gradient.extent))
        let after = try XCTUnwrap(context.createCGImage(output, from: CGRect(origin: .zero, size: size)))
        XCTAssertFalse(Self.samePixels(before, after))
    }

    func testLevelHorizonRoundTripsThroughTheClipEffect() throws {
        let effect = ClipEffect.levelHorizon(radians: -0.12)
        XCTAssertEqual(effect.nativeOp, .levelHorizon(radians: -0.12))
        let data = try JSONEncoder().encode(effect)
        let decoded = try JSONDecoder().decode(ClipEffect.self, from: data)
        XCTAssertEqual(decoded, effect)
        let canvas = NativeCanvas(width: 100, height: 80, duration: 1, isPhoto: false, hasAudio: false)
        XCTAssertEqual(canvas.applying(.levelHorizon(radians: -0.12)).width, 100)
        XCTAssertEqual(canvas.applying(.levelHorizon(radians: -0.12)).height, 80)
        XCTAssertTrue(NativeOp.levelHorizon(radians: -0.12).isFrame)
    }

    func testSampleWindowHonorsRangeAndMisses() {
        let hit = HorizonLeveling.sampleWindow(spanStart: 0, spanEnd: 10, range: EditRange(start: 2, end: 4))
        XCTAssertEqual(hit?.0 ?? -1, 2, accuracy: 0.000_1)
        XCTAssertEqual(hit?.1 ?? -1, 4, accuracy: 0.000_1)
        XCTAssertNil(HorizonLeveling.sampleWindow(spanStart: 0, spanEnd: 2, range: EditRange(start: 5, end: 6)))
        let whole = HorizonLeveling.sampleWindow(spanStart: 1, spanEnd: 3, range: nil)
        XCTAssertEqual(whole?.0 ?? -1, 1, accuracy: 0.000_1)
        XCTAssertEqual(whole?.1 ?? -1, 3, accuracy: 0.000_1)
    }

    private static func samePixels(_ a: CGImage, _ b: CGImage) -> Bool {
        guard a.width == b.width, a.height == b.height, a.width > 0, a.height > 0 else { return false }
        guard let da = pixelBytes(a), let db = pixelBytes(b), da.count == db.count else { return false }
        return da == db
    }

    private static func pixelBytes(_ image: CGImage) -> [UInt8]? {
        let width = image.width
        let height = image.height
        var bytes = [UInt8](repeating: 0, count: width * height * 4)
        guard let context = CGContext(
            data: &bytes,
            width: width,
            height: height,
            bitsPerComponent: 8,
            bytesPerRow: width * 4,
            space: CGColorSpaceCreateDeviceRGB(),
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
        ) else { return nil }
        context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
        return bytes
    }
}
