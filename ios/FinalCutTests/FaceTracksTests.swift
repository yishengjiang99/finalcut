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
}
