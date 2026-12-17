import XCTest
@testable import FinalCut

final class VisionBenchmarkTests: XCTestCase {
    func testMedianAndNearestRankP95() {
        XCTAssertNil(VisionBenchmark.median([]))
        XCTAssertNil(VisionBenchmark.percentile95([]))
        XCTAssertEqual(VisionBenchmark.median([3, 1, 2]), 2)
        XCTAssertEqual(VisionBenchmark.median([1, 2, 3, 4]), 2.5)
        XCTAssertEqual(VisionBenchmark.percentile95([5]), 5)
        XCTAssertEqual(VisionBenchmark.p95Index(count: 1), 0)
        XCTAssertEqual(VisionBenchmark.p95Index(count: 8), 7)
        XCTAssertEqual(VisionBenchmark.percentile95([1, 2, 3, 4, 5, 6, 7, 8]), 8)
        XCTAssertEqual(VisionBenchmark.p95Index(count: 20), 18)
        XCTAssertGreaterThanOrEqual(VisionBenchmark.frameCount, 20, "n < 20 makes nearest-rank p95 the maximum")
        let samples = (1...VisionBenchmark.frameCount).map(Double.init)
        let p95 = VisionBenchmark.percentile95(samples)
        XCTAssertEqual(p95, samples[VisionBenchmark.p95Index(count: samples.count)])
        XCTAssertNotEqual(p95, samples.last)
    }

    func testScaledSizeUses512LongSide() {
        XCTAssertEqual(VisionBenchmark.scaledSize(width: 1920, height: 1080).width, 512)
        XCTAssertEqual(VisionBenchmark.scaledSize(width: 1920, height: 1080).height, 288)
        XCTAssertEqual(VisionBenchmark.scaledSize(width: 1080, height: 1920).width, 288)
        XCTAssertEqual(VisionBenchmark.scaledSize(width: 1080, height: 1920).height, 512)
        XCTAssertEqual(VisionBenchmark.scaledSize(width: 320, height: 240).width, 320)
        XCTAssertEqual(VisionBenchmark.scaledSize(width: 320, height: 240).height, 240)
        XCTAssertEqual(VisionBenchmark.longSidePx, 512)
        XCTAssertEqual(VisionBenchmark.sourceWidth, 1920)
        XCTAssertEqual(VisionBenchmark.sourceHeight, 1080)
    }

    func testReachableOnlyForDebugOrTestFlightReceipt() {
        XCTAssertTrue(VisionBenchmarkAccess.isReachable(debugBuild: true, receiptLastPathComponent: nil))
        XCTAssertTrue(VisionBenchmarkAccess.isReachable(debugBuild: true, receiptLastPathComponent: "receipt"))
        XCTAssertTrue(VisionBenchmarkAccess.isReachable(debugBuild: false, receiptLastPathComponent: "sandboxReceipt"))
        XCTAssertFalse(VisionBenchmarkAccess.isReachable(debugBuild: false, receiptLastPathComponent: "receipt"))
        XCTAssertFalse(VisionBenchmarkAccess.isReachable(debugBuild: false, receiptLastPathComponent: nil))
        XCTAssertFalse(VisionBenchmarkAccess.isReachable(debugBuild: false, receiptLastPathComponent: "sandboxReceipt.txt"))
        XCTAssertEqual(
            VisionBenchmarkAccess.entryInstructions,
            "Open Settings (tap the FinalCap title), then long-press the Privacy paragraph for one second."
        )
    }

    func testThermalOrderAndNames() {
        XCTAssertLessThan(VisionBenchmark.thermalRank(.nominal), VisionBenchmark.thermalRank(.fair))
        XCTAssertLessThan(VisionBenchmark.thermalRank(.fair), VisionBenchmark.thermalRank(.serious))
        XCTAssertLessThan(VisionBenchmark.thermalRank(.serious), VisionBenchmark.thermalRank(.critical))
        XCTAssertEqual(VisionBenchmark.thermalStateName(.nominal), "nominal")
        XCTAssertEqual(VisionBenchmark.thermalStateName(.fair), "fair")
        XCTAssertEqual(VisionBenchmark.thermalStateName(.serious), "serious")
        XCTAssertEqual(VisionBenchmark.thermalStateName(.critical), "critical")
    }

    func testRequestListMatchesPhase0() {
        XCTAssertEqual(VisionBenchmark.requestIDs, [
            "VNGeneratePersonSegmentationRequest",
            "VNGenerateForegroundInstanceMaskRequest",
            "VNDetectFaceRectanglesRequest",
            "VNTrackObjectRequest",
            "VNClassifyImageRequest",
            "VNGenerateImageFeaturePrintRequest",
            "VNDetectHorizonRequest",
            "VNRecognizeAnimalsRequest",
            "VNCalculateImageAestheticsScoresRequest",
        ])
        XCTAssertEqual(VisionBenchmark.title(for: "VNGeneratePersonSegmentationRequest"), "VNGeneratePersonSegmentationRequest (.balanced)")
        XCTAssertTrue(VisionBenchmark.sampleRateLine.contains("\(Int(MediaAnalyzer.sampleRate)) fps"))
        XCTAssertTrue(VisionBenchmark.sampleRateLine.contains("§5.0"))
    }

    func testSanitizeDetailDropsPaths() {
        XCTAssertEqual(VisionBenchmark.sanitizeDetail("failed /var/mobile/tmp/clip.mp4 now"), "failed now")
        XCTAssertEqual(VisionBenchmark.sanitizeDetail("/private/var/only"), "request failed")
        XCTAssertFalse(VisionBenchmark.sanitizeDetail("a|b").contains("|"))
    }

    func testTableFormatsMeasuredAndSkippedWithoutInventingNumbers() {
        let rows = VisionBenchmark.requestIDs.map { id -> VisionBenchmarkRow in
            if id == "VNCalculateImageAestheticsScoresRequest" {
                return VisionBenchmarkRow(id: id, title: VisionBenchmark.title(for: id), frames: 0, medianMs: nil, p95Ms: nil, status: .skipped(VisionBenchmark.aestheticsDetail))
            }
            return VisionBenchmarkRow(id: id, title: VisionBenchmark.title(for: id), frames: 20, medianMs: 12.5, p95Ms: 40, status: .measured)
        }
        let report = VisionBenchmarkReport(
            outcome: .measured,
            sourceWidth: 1920,
            sourceHeight: 1080,
            decodedWidth: 1920,
            decodedHeight: 1080,
            longSidePx: 512,
            analysisWidth: 512,
            analysisHeight: 288,
            frames: 20,
            deviceModel: "iPhone17,2",
            iosVersion: "18.5",
            appVersion: "1.3",
            bundleVersion: "14",
            thermalAtStart: "nominal",
            peakThermalState: "fair",
            rows: rows
        )
        let text = report.tableText
        XCTAssertTrue(text.contains("benchmark: measured"))
        XCTAssertTrue(text.contains("device: iPhone17,2"))
        XCTAssertTrue(text.contains("ios: 18.5"))
        XCTAssertTrue(text.contains("peakThermalState: fair"))
        XCTAssertTrue(text.contains("analysisSize: 512x288"))
        XCTAssertTrue(text.contains(VisionBenchmark.sampleRateLine))
        XCTAssertTrue(text.contains("| VNGeneratePersonSegmentationRequest (.balanced) | 20 | 12.5 | 40.0 | measured |"))
        XCTAssertTrue(text.contains("| VNCalculateImageAestheticsScoresRequest | 0 | — | — | skipped: requires iOS 18 |"))
        XCTAssertFalse(text.contains("pending device run"))
        XCTAssertTrue(text.contains(".balanced"))
        let aesthetics = text.split(separator: "\n").first { $0.contains("VNCalculateImageAestheticsScoresRequest |") }
        XCTAssertFalse(aesthetics?.contains("12.5") ?? true)
    }

    func testSimulatorRunDoesNotReportTimings() async throws {
        #if targetEnvironment(simulator)
        let report = await VisionBenchmark.run()
        guard case .skipped(let detail) = report.outcome else {
            return XCTFail("simulator run should skip, got \(report.outcome.label)")
        }
        XCTAssertEqual(detail, VisionBenchmark.simulatorDetail)
        XCTAssertEqual(report.frames, 0)
        XCTAssertEqual(report.peakThermalState, "n/a")
        XCTAssertNil(report.decodedWidth)
        XCTAssertEqual(report.rows.map(\.id), VisionBenchmark.requestIDs)
        for row in report.rows {
            guard case .skipped(let rowDetail) = row.status else {
                return XCTFail("\(row.id) should be skipped")
            }
            XCTAssertEqual(rowDetail, VisionBenchmark.simulatorDetail)
            XCTAssertNil(row.medianMs)
            XCTAssertNil(row.p95Ms)
            XCTAssertEqual(row.frames, 0)
        }
        XCTAssertTrue(report.tableText.contains("benchmark: skipped: \(VisionBenchmark.simulatorDetail)"))
        XCTAssertTrue(report.tableText.contains(VisionBenchmark.sampleRateLine))
        XCTAssertFalse(report.tableText.contains("| measured |"))
        #else
        throw XCTSkip("Simulator check. The device test covers the measured path.")
        #endif
    }

    func testDeviceRunMeasuresRequests() async throws {
        #if targetEnvironment(simulator)
        throw XCTSkip("Vision is not executed in the simulator (docs/ios/ON_DEVICE_TOOLS.md §5). Run this test on a device.")
        #else
        let report = await VisionBenchmark.run()
        // Printed so a device run's table can be copied into ON_DEVICE_TOOLS.md §5.0.
        print("VISION_BENCHMARK_TABLE_BEGIN\n\(report.tableText)\nVISION_BENCHMARK_TABLE_END")
        XCTAssertEqual(report.outcome, .measured, report.tableText)
        XCTAssertEqual(report.sourceWidth, 1920)
        XCTAssertEqual(report.sourceHeight, 1080)
        XCTAssertEqual(report.decodedWidth, 1920)
        XCTAssertEqual(report.decodedHeight, 1080)
        XCTAssertEqual(report.longSidePx, 512)
        XCTAssertEqual(report.frames, VisionBenchmark.frameCount)
        let expected = VisionBenchmark.scaledSize(width: 1920, height: 1080)
        XCTAssertEqual(report.analysisWidth, expected.width)
        XCTAssertEqual(report.analysisHeight, expected.height)
        XCTAssertFalse(report.deviceModel.isEmpty)
        XCTAssertFalse(report.iosVersion.isEmpty)
        XCTAssertTrue(["nominal", "fair", "serious", "critical", "unknown"].contains(report.peakThermalState))
        XCTAssertEqual(report.rows.map(\.id), VisionBenchmark.requestIDs)
        for row in report.rows {
            switch row.status {
            case .measured:
                XCTAssertEqual(row.frames, VisionBenchmark.frameCount, row.id)
                let median = try XCTUnwrap(row.medianMs, row.id)
                let p95 = try XCTUnwrap(row.p95Ms, row.id)
                XCTAssertGreaterThan(median, 0, row.id)
                XCTAssertGreaterThanOrEqual(p95, median, row.id)
            case .skipped(let detail):
                XCTAssertEqual(row.id, "VNCalculateImageAestheticsScoresRequest")
                if #available(iOS 18, *) {
                    XCTFail("aesthetics skipped on iOS 18+: \(detail)")
                } else {
                    XCTAssertEqual(detail, VisionBenchmark.aestheticsDetail)
                }
                XCTAssertNil(row.medianMs)
                XCTAssertNil(row.p95Ms)
            case .failed(let detail):
                XCTFail("\(row.id) failed: \(detail)")
            }
        }
        XCTAssertTrue(report.tableText.contains("device: \(report.deviceModel)"))
        XCTAssertTrue(report.tableText.contains("ios: \(report.iosVersion)"))
        XCTAssertTrue(report.tableText.contains("peakThermalState: \(report.peakThermalState)"))
        XCTAssertTrue(report.tableText.contains(VisionBenchmark.sampleRateLine))
        #endif
    }
}
