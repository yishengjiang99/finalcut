import XCTest
@testable import FinalCut

final class ThumbnailPickerTests: XCTestCase {
    func testAestheticsModeDropsUtilityAndSpacesPicks() {
        let frames: [ThumbnailPicker.FrameScore] = [
            .init(time: 1, aesthetic: 0.9, isUtility: true),
            .init(time: 2, aesthetic: 0.8, isUtility: false),
            .init(time: 2.3, aesthetic: 0.79, isUtility: false),
            .init(time: 5, aesthetic: 0.5, isUtility: false),
            .init(time: 8, aesthetic: -0.2, isUtility: false),
        ]
        let ranked = ThumbnailPicker.rank(frames, minSpacing: 1)
        XCTAssertEqual(ranked.mode, .aesthetics)
        XCTAssertEqual(ranked.picks.map(\.time), [2, 5, 8])
        XCTAssertEqual(ranked.picks.first?.signals["aestheticsOverallScore"], 0.8)
    }

    func testFacesAndSharpnessModeAveragesMeasuredComponents() {
        let frames: [ThumbnailPicker.FrameScore] = [
            .init(time: 0, faceQuality: nil, sharpness: 10),
            .init(time: 2, faceQuality: 0.9, sharpness: 30),
            .init(time: 4, faceQuality: nil, sharpness: 50),
            .init(time: 6, faceQuality: nil, sharpness: nil),
        ]
        let ranked = ThumbnailPicker.rank(frames, minSpacing: 1)
        XCTAssertEqual(ranked.mode, .facesAndSharpness)
        // t=4: sharpest (rank 1.0). t=2: (0.5 + 0.9) / 2 = 0.7. t=0: rank 0. t=6 has nothing measured.
        XCTAssertEqual(ranked.picks.map(\.time), [4, 2, 0])
        XCTAssertEqual(ranked.picks[1].score, 0.7, accuracy: 1e-9)
    }

    func testPercentileRankAndSampleTimes() {
        XCTAssertEqual(ThumbnailPicker.percentileRank(5, in: [1, 5, 9]), 0.5, accuracy: 1e-9)
        XCTAssertEqual(ThumbnailPicker.percentileRank(9, in: [9]), 1)
        XCTAssertEqual(ThumbnailPicker.sampleTimes(start: 0, end: 4, count: 4), [0.5, 1.5, 2.5, 3.5])
    }

    func testLaplacianVarianceIsZeroOnFlatAndPositiveOnEdges() throws {
        let flat = [UInt8](repeating: 128, count: 16 * 16)
        XCTAssertEqual(try XCTUnwrap(ThumbnailPicker.laplacianVariance(flat, width: 16, height: 16)), 0, accuracy: 1e-9)
        let stripes = (0..<(16 * 16)).map { UInt8(($0 % 16) % 2 == 0 ? 0 : 255) }
        XCTAssertGreaterThan(try XCTUnwrap(ThumbnailPicker.laplacianVariance(stripes, width: 16, height: 16)), 1000)
    }
}
