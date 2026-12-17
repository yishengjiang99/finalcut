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

    func testAllUtilityFramesAreNotReportedAsUnavailable() {
        let utility = [
            ThumbnailPicker.FrameScore(time: 1, aesthetic: 0.2, isUtility: true),
            ThumbnailPicker.FrameScore(time: 4, aesthetic: -0.4, isUtility: true),
        ]
        let ranked = ThumbnailPicker.rank(utility, minSpacing: 1)
        XCTAssertEqual(ranked.mode, .aesthetics)
        XCTAssertEqual(ranked.outcome, .allUtility)
        XCTAssertTrue(ranked.picks.isEmpty)

        let none = ThumbnailPicker.rank([.init(time: 1)], minSpacing: 1)
        XCTAssertEqual(none.mode, .facesAndSharpness)
        XCTAssertEqual(none.outcome, .unavailable)
        XCTAssertTrue(none.picks.isEmpty)
    }

    func testPreviewURLsStayAlignedWhenAFrameFails() throws {
        let directory = FileManager.default.temporaryDirectory
        let first = directory.appendingPathComponent("pick-a-\(UUID().uuidString).jpg")
        let third = directory.appendingPathComponent("pick-c-\(UUID().uuidString).jpg")
        FileManager.default.createFile(atPath: first.path, contents: Data([1]))
        FileManager.default.createFile(atPath: third.path, contents: Data([2]))
        defer {
            try? FileManager.default.removeItem(at: first)
            try? FileManager.default.removeItem(at: third)
        }
        let urls = ThumbnailPicker.previewURLs(pickCount: 3, rendered: [0: first, 2: third])
        XCTAssertEqual(urls.count, 3)
        XCTAssertEqual(urls[0], first)
        XCTAssertNotEqual(urls[1], first)
        XCTAssertNotEqual(urls[1], third)
        XCTAssertTrue(FileManager.default.fileExists(atPath: urls[1].path))
        XCTAssertEqual(urls[2], third)
        try? FileManager.default.removeItem(at: urls[1])
    }

    func testCachedAestheticsRequireCoverageOfThePickWindow() {
        let asset = UUID()
        let span = MediaClipSpan(
            clipID: UUID(), assetID: asset, url: URL(fileURLWithPath: "/tmp/thumb.mp4"),
            projectStart: 0, projectEnd: 12, sourceStart: 0, sourceEnd: 12, speed: 1)
        let narrow = Self.aesthetics(range: (0, 2), count: 4)
        XCTAssertNil(ThumbnailIndexReuse.scores(
            spans: [span], indexes: { _ in [narrow] }, pickStart: 0, pickEnd: 12, minimum: 3))
        let full = Self.aesthetics(range: (0, 12), count: 3)
        let reused = ThumbnailIndexReuse.scores(
            spans: [span], indexes: { _ in [full] }, pickStart: 0, pickEnd: 12, minimum: 3)
        XCTAssertEqual(reused?.count, 3)
        XCTAssertNil(ThumbnailIndexReuse.scores(
            spans: [span], indexes: { _ in [Self.aesthetics(range: (0, 12), count: 2)] },
            pickStart: 0, pickEnd: 12, minimum: 3))

        let other = UUID()
        let second = MediaClipSpan(
            clipID: UUID(), assetID: other, url: URL(fileURLWithPath: "/tmp/thumb-b.mp4"),
            projectStart: 12, projectEnd: 20, sourceStart: 0, sourceEnd: 8, speed: 1)
        XCTAssertNil(ThumbnailIndexReuse.scores(
            spans: [span, second], indexes: { id in id == asset ? [full] : [] },
            pickStart: 0, pickEnd: 20, minimum: 3))
        let secondIndex = Self.aesthetics(range: (0, 8), count: 3)
        let both = ThumbnailIndexReuse.scores(
            spans: [span, second], indexes: { id in id == asset ? [full] : [secondIndex] },
            pickStart: 0, pickEnd: 20, minimum: 3)
        XCTAssertEqual(both?.count, 6)
    }

    func testLaplacianVarianceIsZeroOnFlatAndPositiveOnEdges() throws {
        let flat = [UInt8](repeating: 128, count: 16 * 16)
        XCTAssertEqual(try XCTUnwrap(ThumbnailPicker.laplacianVariance(flat, width: 16, height: 16)), 0, accuracy: 1e-9)
        let stripes = (0..<(16 * 16)).map { UInt8(($0 % 16) % 2 == 0 ? 0 : 255) }
        XCTAssertGreaterThan(try XCTUnwrap(ThumbnailPicker.laplacianVariance(stripes, width: 16, height: 16)), 1000)
    }

    private static func aesthetics(range: (Double, Double), count: Int) -> MediaIndex {
        let fp = String(repeating: "d", count: 64)
        var features: [String: MediaFeatureStatus] = [:]
        for name in MediaIndexSchema.features {
            features[name] = MediaFeatureStatus(status: "skipped", detail: MediaIndex.notRequestedDetail)
        }
        features["aesthetic"] = MediaFeatureStatus(status: "complete")
        var index = MediaIndex(
            assetId: "asset_thumb", fingerprint: fp, durationSeconds: 12, hasAudio: false,
            range: range, status: "partial", features: features, createdAt: "2026-12-17T00:00:00.000Z", truncated: false)
        let step = max(0.2, (range.1 - range.0) / Double(max(count, 1)))
        index.aesthetics = (0..<count).map { i in
            let start = range.0 + Double(i) * step
            return MediaEvidenceItem(
                id: "ev_aes\(i)\(Int(range.0))", start: start, end: start + step * 0.9,
                confidence: nil, provenance: "vision-aesthetics", text: nil, speaker: nil, count: nil,
                overallScore: 0.4, isUtility: false, angleDegrees: nil)
        }
        return index
    }
}
