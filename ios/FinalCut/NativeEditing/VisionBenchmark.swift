import AVFoundation
import CoreImage
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import ImageIO
import UIKit
import Vision

/// Who can open the hidden Phase 0 benchmark screen.
///
/// The screen is compiled into Debug and Release. TestFlight archives are Release,
/// and the App Store build is that same archive, so a compile-time TestFlight flag
/// would also ship to the store. The gesture is a no-op unless this is a DEBUG
/// build or the embedded receipt is the TestFlight sandbox receipt
/// (`sandboxReceipt`). An App Store receipt is named `receipt`.
enum VisionBenchmarkAccess {
    /// Kept identical in `ios/README.md` and `docs/ios/ON_DEVICE_TOOLS.md` §5.0.
    static let entryInstructions = "Open Settings (tap the FinalCap title), then long-press the Privacy paragraph for one second."

    static func isReachable(debugBuild: Bool, receiptLastPathComponent: String?) -> Bool {
        if debugBuild { return true }
        return receiptLastPathComponent == "sandboxReceipt"
    }

    static var isReachable: Bool {
        #if DEBUG
        let debugBuild = true
        #else
        let debugBuild = false
        #endif
        let receipt = Bundle.main.appStoreReceiptURL?.lastPathComponent
        return isReachable(debugBuild: debugBuild, receiptLastPathComponent: receipt)
    }
}

/// A measured value, or an explicit skip/failure. Never an estimate.
enum VisionBenchmarkMark: Equatable {
    case measured
    case skipped(String)
    case failed(String)

    var label: String {
        switch self {
        case .measured: return "measured"
        case .skipped(let detail): return "skipped: \(detail)"
        case .failed(let detail): return "failed: \(detail)"
        }
    }
}

struct VisionBenchmarkRow: Equatable {
    var id: String
    var title: String
    var frames: Int
    var medianMs: Double?
    var p95Ms: Double?
    var status: VisionBenchmarkMark
}

struct VisionBenchmarkReport: Equatable {
    var outcome: VisionBenchmarkMark
    var sourceWidth: Int
    var sourceHeight: Int
    var decodedWidth: Int?
    var decodedHeight: Int?
    var longSidePx: Int
    var analysisWidth: Int?
    var analysisHeight: Int?
    var frames: Int
    var deviceModel: String
    var iosVersion: String
    var appVersion: String
    var bundleVersion: String
    var thermalAtStart: String
    var peakThermalState: String
    var rows: [VisionBenchmarkRow]

    var tableText: String { VisionBenchmark.render(self) }
}

/// Times built-in Vision requests on a generated 1080p clip, scaled to a 512 px long side.
///
/// The simulator returns a skipped report and does not call Vision
/// (`docs/ios/ON_DEVICE_TOOLS.md` §5). Timings cover `perform` only.
/// The analysis sample rate is not chosen here.
enum VisionBenchmark {
    static let sourceWidth = 1920
    static let sourceHeight = 1080
    static let longSidePx = 512
    /// 20 frames so nearest-rank p95 is not the same sample as the maximum (that happens for n < 20).
    static let frameCount = 20
    static let framesPerSecond: Int32 = 30

    static let simulatorDetail = "simulator: Vision is not executed (ON_DEVICE_TOOLS §5)"
    static let aestheticsDetail = "requires iOS 18"
    static let cancelledDetail = "cancelled"
    static let missingCell = "—"
    static let sampleRateLine = "sampleRate: 2 fps in analyze_media (MediaAnalyzer.sampleRate; docs/ios/ON_DEVICE_TOOLS.md §5.0)"

    static let requestIDs = [
        "VNGeneratePersonSegmentationRequest",
        "VNGenerateForegroundInstanceMaskRequest",
        "VNDetectFaceRectanglesRequest",
        "VNTrackObjectRequest",
        "VNClassifyImageRequest",
        "VNGenerateImageFeaturePrintRequest",
        "VNDetectHorizonRequest",
        "VNRecognizeAnimalsRequest",
        "VNCalculateImageAestheticsScoresRequest",
    ]

    static let methodNotes = """
    notes:
    - VNGeneratePersonSegmentationRequest: qualityLevel .balanced; one instance reused across frames
    - VNGenerateForegroundInstanceMaskRequest: one instance reused
    - VNDetectFaceRectanglesRequest: one instance reused
    - VNTrackObjectRequest: seeded with a center box, trackingLevel .accurate, then the previous observation
    - VNClassifyImageRequest: built-in classifier; one instance reused
    - VNGenerateImageFeaturePrintRequest: one instance reused
    - VNDetectHorizonRequest: one instance reused
    - VNRecognizeAnimalsRequest: built-in cat/dog classifier; one instance reused
    - VNCalculateImageAestheticsScoresRequest: iOS 18+ only; skipped on earlier iOS
    - Times include the first frame, so a one-time model load stays in the sample
    """

    static func title(for id: String) -> String {
        if id == "VNGeneratePersonSegmentationRequest" { return "\(id) (.balanced)" }
        return id
    }

    /// Long side becomes `longSide` px. Smaller images stay unchanged. Sides round to the nearest pixel.
    static func scaledSize(width: Int, height: Int, longSide: Int = longSidePx) -> (width: Int, height: Int) {
        let w = max(width, 1)
        let h = max(height, 1)
        let long = max(w, h)
        guard long > longSide else { return (w, h) }
        let scale = Double(longSide) / Double(long)
        return (max(1, Int((Double(w) * scale).rounded())), max(1, Int((Double(h) * scale).rounded())))
    }

    static func median(_ values: [Double]) -> Double? {
        guard !values.isEmpty else { return nil }
        let sorted = values.sorted()
        let mid = sorted.count / 2
        if sorted.count % 2 == 1 { return sorted[mid] }
        return (sorted[mid - 1] + sorted[mid]) / 2
    }

    /// Index of the nearest-rank 95th percentile. `ceil(0.95 * n) - 1`, with integer arithmetic.
    static func p95Index(count: Int) -> Int {
        let rank = (95 * count + 99) / 100
        return min(max(rank, 1), count) - 1
    }

    static func percentile95(_ values: [Double]) -> Double? {
        guard !values.isEmpty else { return nil }
        let sorted = values.sorted()
        return sorted[p95Index(count: sorted.count)]
    }

    static func thermalRank(_ state: ProcessInfo.ThermalState) -> Int {
        switch state {
        case .nominal: return 0
        case .fair: return 1
        case .serious: return 2
        case .critical: return 3
        @unknown default: return 4
        }
    }

    static func thermalStateName(_ state: ProcessInfo.ThermalState) -> String {
        switch state {
        case .nominal: return "nominal"
        case .fair: return "fair"
        case .serious: return "serious"
        case .critical: return "critical"
        @unknown default: return "unknown"
        }
    }

    static func hardwareModel() -> String {
        var system = utsname()
        uname(&system)
        let chars = Mirror(reflecting: system.machine).children.compactMap { $0.value as? Int8 }
        let bytes = chars.prefix { $0 != 0 }.map { UInt8(bitPattern: $0) }
        let text = String(bytes: bytes, encoding: .utf8) ?? ""
        return text.isEmpty ? "unknown" : text
    }

    static func formatMilliseconds(_ value: Double?) -> String {
        guard let value else { return missingCell }
        return String(format: "%.1f", locale: Locale(identifier: "en_US_POSIX"), value)
    }

    static func sanitizeDetail(_ text: String) -> String {
        let tokens = text.split { $0.isWhitespace || $0 == "|" }.map(String.init)
        let kept = tokens.filter { !$0.contains("/") && !$0.contains("~") && !$0.contains("\\") }
        let joined = kept.joined(separator: " ")
        let result = joined.isEmpty ? "request failed" : joined
        return String(result.prefix(160))
    }

    static func run(onProgress: (@Sendable (String) -> Void)? = nil) async -> VisionBenchmarkReport {
        let flag = CancelFlag()
        let work = Task.detached(priority: .userInitiated) {
            await execute(flag: flag, onProgress: onProgress)
        }
        return await withTaskCancellationHandler {
            await work.value
        } onCancel: {
            flag.cancel()
            work.cancel()
        }
    }

    static func render(_ report: VisionBenchmarkReport) -> String {
        var lines = [
            "benchmark: \(report.outcome.label)",
            "source: \(report.sourceWidth)x\(report.sourceHeight) H.264 generated",
            "decoded: \(sizeText(report.decodedWidth, report.decodedHeight))",
            "analysisLongSidePx: \(report.longSidePx)",
            "analysisSize: \(sizeText(report.analysisWidth, report.analysisHeight))",
            "frames: \(report.frames)",
            "device: \(report.deviceModel)",
            "ios: \(report.iosVersion)",
            "app: \(report.appVersion) (\(report.bundleVersion))",
            "thermalAtStart: \(report.thermalAtStart)",
            "peakThermalState: \(report.peakThermalState)",
            sampleRateLine,
            "p95: nearest-rank, index = (95 * n + 99) / 100 - 1",
            "timed: VNImageRequestHandler.perform only (decode and scale are not included)",
            "",
            "| Request | frames | median ms/frame | p95 ms/frame | status |",
            "|---|---:|---:|---:|---|",
        ]
        for row in report.rows {
            lines.append("| \(row.title) | \(row.frames) | \(formatMilliseconds(row.medianMs)) | \(formatMilliseconds(row.p95Ms)) | \(row.status.label) |")
        }
        lines.append("")
        lines.append(methodNotes)
        if case .skipped(let detail) = report.outcome, detail == cancelledDetail {
            lines.append("")
            lines.append("Run was cancelled. Measured rows are real; other rows were not run.")
        }
        return lines.joined(separator: "\n")
    }

    // MARK: - Run

    private struct Env {
        var deviceModel: String
        var iosVersion: String
        var appVersion: String
        var bundleVersion: String
    }

    private struct Prepared {
        var images: [CGImage]
        var decodedWidth: Int
        var decodedHeight: Int
    }

    /// Not `Result`: its failure type must conform to `Error`, and these details are plain strings.
    private enum ClipLoad {
        case ready(Prepared)
        case failed(String)
    }

    private final class CancelFlag: @unchecked Sendable {
        private let lock = NSLock()
        private var value = false
        func cancel() {
            lock.lock()
            value = true
            lock.unlock()
        }
        var isCancelled: Bool {
            lock.lock()
            defer { lock.unlock() }
            return value
        }
    }

    private static func execute(flag: CancelFlag, onProgress: (@Sendable (String) -> Void)?) async -> VisionBenchmarkReport {
        let iosVersion = await MainActor.run { UIDevice.current.systemVersion }
        let env = Env(
            deviceModel: hardwareModel(),
            iosVersion: iosVersion,
            appVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "unknown",
            bundleVersion: Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String ?? "unknown"
        )
        let notify = makeNotifier(onProgress)
        // Compile-time per platform, but kept as a branch (not `#if` around the call)
        // so the device path stays referenced in simulator builds.
        if isSimulator {
            return uniformReport(env: env, outcome: .skipped(simulatorDetail), thermalAtStart: "n/a", peak: "n/a", frames: 0)
        }
        return await runOnDevice(env: env, flag: flag, notify: notify)
    }

    static var isSimulator: Bool {
        #if targetEnvironment(simulator)
        return true
        #else
        return false
        #endif
    }

    private static func makeNotifier(_ onProgress: (@Sendable (String) -> Void)?) -> @Sendable (String) -> Void {
        { message in
            guard let onProgress else { return }
            if Thread.isMainThread {
                onProgress(message)
            } else {
                DispatchQueue.main.async { onProgress(message) }
            }
        }
    }

    private static func runOnDevice(env: Env, flag: CancelFlag, notify: @Sendable (String) -> Void) async -> VisionBenchmarkReport {
        let startThermal = ProcessInfo.processInfo.thermalState
        var peak = startThermal
        notify("Preparing 1080p clip")
        let prepared = await loadFrames(flag: flag, notify: notify)
        switch prepared {
        case .failed(let message) where message == cancelledDetail:
            return uniformReport(env: env, outcome: .skipped(cancelledDetail), thermalAtStart: thermalStateName(startThermal), peak: thermalStateName(peak), frames: 0)
        case .failed(let message):
            return uniformReport(env: env, outcome: .failed(message), thermalAtStart: thermalStateName(startThermal), peak: thermalStateName(peak), frames: 0)
        case .ready(let frames):
            var rows: [VisionBenchmarkRow] = []
            var cancelled = false
            for id in requestIDs {
                if cancelled || flag.isCancelled || Task.isCancelled {
                    rows.append(blankRow(id, .skipped(cancelledDetail)))
                    cancelled = true
                    continue
                }
                let row = measure(id: id, frames: frames.images, flag: flag, peak: &peak, notify: notify)
                if case .skipped(let detail) = row.status, detail == cancelledDetail {
                    cancelled = true
                }
                rows.append(row)
            }
            let outcome: VisionBenchmarkMark = cancelled ? .skipped(cancelledDetail) : .measured
            return VisionBenchmarkReport(
                outcome: outcome,
                sourceWidth: sourceWidth,
                sourceHeight: sourceHeight,
                decodedWidth: frames.decodedWidth,
                decodedHeight: frames.decodedHeight,
                longSidePx: longSidePx,
                analysisWidth: frames.images.first?.width,
                analysisHeight: frames.images.first?.height,
                frames: frames.images.count,
                deviceModel: env.deviceModel,
                iosVersion: env.iosVersion,
                appVersion: env.appVersion,
                bundleVersion: env.bundleVersion,
                thermalAtStart: thermalStateName(startThermal),
                peakThermalState: thermalStateName(peak),
                rows: rows
            )
        }
    }

    private static func uniformReport(env: Env, outcome: VisionBenchmarkMark, thermalAtStart: String, peak: String, frames: Int) -> VisionBenchmarkReport {
        let status: VisionBenchmarkMark
        switch outcome {
        case .measured: status = .failed("request failed")
        case .skipped, .failed: status = outcome
        }
        return VisionBenchmarkReport(
            outcome: outcome,
            sourceWidth: sourceWidth,
            sourceHeight: sourceHeight,
            decodedWidth: nil,
            decodedHeight: nil,
            longSidePx: longSidePx,
            analysisWidth: nil,
            analysisHeight: nil,
            frames: frames,
            deviceModel: env.deviceModel,
            iosVersion: env.iosVersion,
            appVersion: env.appVersion,
            bundleVersion: env.bundleVersion,
            thermalAtStart: thermalAtStart,
            peakThermalState: peak,
            rows: requestIDs.map { blankRow($0, status) }
        )
    }

    private static func blankRow(_ id: String, _ status: VisionBenchmarkMark) -> VisionBenchmarkRow {
        VisionBenchmarkRow(id: id, title: title(for: id), frames: 0, medianMs: nil, p95Ms: nil, status: status)
    }

    private static func measuredRow(_ id: String, times: [Double]) -> VisionBenchmarkRow {
        VisionBenchmarkRow(
            id: id,
            title: title(for: id),
            frames: times.count,
            medianMs: median(times),
            p95Ms: percentile95(times),
            status: .measured
        )
    }

    private static func maxThermal(_ a: ProcessInfo.ThermalState, _ b: ProcessInfo.ThermalState) -> ProcessInfo.ThermalState {
        thermalRank(a) >= thermalRank(b) ? a : b
    }

    private static func measure(
        id: String,
        frames: [CGImage],
        flag: CancelFlag,
        peak: inout ProcessInfo.ThermalState,
        notify: @Sendable (String) -> Void
    ) -> VisionBenchmarkRow {
        switch id {
        case "VNGeneratePersonSegmentationRequest":
            let request = VNGeneratePersonSegmentationRequest()
            request.qualityLevel = .balanced
            request.outputPixelFormat = kCVPixelFormatType_OneComponent8
            return timeRequest(id: id, frames: frames, flag: flag, peak: &peak, notify: notify) { frame in
                try perform(request, on: frame)
            }
        case "VNGenerateForegroundInstanceMaskRequest":
            let request = VNGenerateForegroundInstanceMaskRequest()
            return timeRequest(id: id, frames: frames, flag: flag, peak: &peak, notify: notify) { frame in
                try perform(request, on: frame)
            }
        case "VNDetectFaceRectanglesRequest":
            let request = VNDetectFaceRectanglesRequest()
            return timeRequest(id: id, frames: frames, flag: flag, peak: &peak, notify: notify) { frame in
                try perform(request, on: frame)
            }
        case "VNTrackObjectRequest":
            return timeTracking(frames: frames, flag: flag, peak: &peak, notify: notify)
        case "VNClassifyImageRequest":
            let request = VNClassifyImageRequest()
            return timeRequest(id: id, frames: frames, flag: flag, peak: &peak, notify: notify) { frame in
                try perform(request, on: frame)
            }
        case "VNGenerateImageFeaturePrintRequest":
            let request = VNGenerateImageFeaturePrintRequest()
            return timeRequest(id: id, frames: frames, flag: flag, peak: &peak, notify: notify) { frame in
                try perform(request, on: frame)
            }
        case "VNDetectHorizonRequest":
            let request = VNDetectHorizonRequest()
            return timeRequest(id: id, frames: frames, flag: flag, peak: &peak, notify: notify) { frame in
                try perform(request, on: frame)
            }
        case "VNRecognizeAnimalsRequest":
            let request = VNRecognizeAnimalsRequest()
            return timeRequest(id: id, frames: frames, flag: flag, peak: &peak, notify: notify) { frame in
                try perform(request, on: frame)
            }
        case "VNCalculateImageAestheticsScoresRequest":
            if #available(iOS 18, *) {
                return measureAesthetics(frames: frames, flag: flag, peak: &peak, notify: notify)
            }
            return blankRow(id, .skipped(aestheticsDetail))
        default:
            return blankRow(id, .failed("unknown request"))
        }
    }

    @available(iOS 18, *)
    private static func measureAesthetics(
        frames: [CGImage],
        flag: CancelFlag,
        peak: inout ProcessInfo.ThermalState,
        notify: @Sendable (String) -> Void
    ) -> VisionBenchmarkRow {
        let request = VNCalculateImageAestheticsScoresRequest()
        return timeRequest(id: "VNCalculateImageAestheticsScoresRequest", frames: frames, flag: flag, peak: &peak, notify: notify) { frame in
            try perform(request, on: frame)
        }
    }

    private static func perform(_ request: VNRequest, on frame: CGImage) throws {
        let handler = VNImageRequestHandler(cgImage: frame, orientation: CGImagePropertyOrientation.up, options: [:])
        try handler.perform([request])
    }

    private static func timeRequest(
        id: String,
        frames: [CGImage],
        flag: CancelFlag,
        peak: inout ProcessInfo.ThermalState,
        notify: @Sendable (String) -> Void,
        body: (CGImage) throws -> Void
    ) -> VisionBenchmarkRow {
        var times: [Double] = []
        times.reserveCapacity(frames.count)
        do {
            for (index, frame) in frames.enumerated() {
                if flag.isCancelled || Task.isCancelled {
                    return blankRow(id, .skipped(cancelledDetail))
                }
                let thermal = thermalStateName(ProcessInfo.processInfo.thermalState)
                notify("\(title(for: id)) \(index + 1)/\(frames.count) thermal \(thermal)")
                let start = CFAbsoluteTimeGetCurrent()
                try body(frame)
                times.append((CFAbsoluteTimeGetCurrent() - start) * 1000)
                peak = maxThermal(peak, ProcessInfo.processInfo.thermalState)
            }
        } catch {
            return blankRow(id, .failed(sanitizeDetail(error.localizedDescription)))
        }
        guard !times.isEmpty else { return blankRow(id, .failed("no frames")) }
        return measuredRow(id, times: times)
    }

    private static func timeTracking(
        frames: [CGImage],
        flag: CancelFlag,
        peak: inout ProcessInfo.ThermalState,
        notify: @Sendable (String) -> Void
    ) -> VisionBenchmarkRow {
        let id = "VNTrackObjectRequest"
        var observation = VNDetectedObjectObservation(boundingBox: CGRect(x: 0.25, y: 0.25, width: 0.5, height: 0.5))
        return timeRequest(id: id, frames: frames, flag: flag, peak: &peak, notify: notify) { frame in
            let request = VNTrackObjectRequest(detectedObjectObservation: observation)
            request.trackingLevel = .accurate
            try perform(request, on: frame)
            if let next = request.results?.compactMap({ $0 as? VNDetectedObjectObservation }).first {
                observation = next
            }
        }
    }

    // MARK: - Clip

    private static func loadFrames(flag: CancelFlag, notify: @Sendable (String) -> Void) async -> ClipLoad {
        let url = FileManager.default.temporaryDirectory
            .appendingPathComponent("vision-benchmark-\(UUID().uuidString).mp4")
        defer { try? FileManager.default.removeItem(at: url) }
        if let failure = await writeClip(to: url, flag: flag, notify: notify) {
            return .failed(failure)
        }
        notify("Reading frames")
        return await readFrames(from: url, notify: notify)
    }

    private static func writeClip(to url: URL, flag: CancelFlag, notify: @Sendable (String) -> Void) async -> String? {
        let size = CGSize(width: sourceWidth, height: sourceHeight)
        do {
            let writer = try AVAssetWriter(outputURL: url, fileType: .mp4)
            let video = AVAssetWriterInput(mediaType: .video, outputSettings: [
                AVVideoCodecKey: AVVideoCodecType.h264,
                AVVideoWidthKey: sourceWidth,
                AVVideoHeightKey: sourceHeight,
                AVVideoCompressionPropertiesKey: [
                    AVVideoAverageBitRateKey: 12_000_000,
                    AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
                ],
            ])
            video.expectsMediaDataInRealTime = false
            let adaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: video, sourcePixelBufferAttributes: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
                kCVPixelBufferWidthKey as String: sourceWidth,
                kCVPixelBufferHeightKey as String: sourceHeight,
            ])
            writer.add(video)
            guard writer.startWriting() else { return "writer did not start" }
            writer.startSession(atSourceTime: .zero)
            let context = CIContext(options: [.cacheIntermediates: false])
            guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) else { return "no sRGB color space" }
            for frame in 0..<frameCount {
                if flag.isCancelled || Task.isCancelled { return cancelledDetail }
                notify("Writing frame \(frame + 1)/\(frameCount)")
                let readyDeadline = Date().addingTimeInterval(10)
                while !video.isReadyForMoreMediaData {
                    if flag.isCancelled || Task.isCancelled { return cancelledDetail }
                    if Date() > readyDeadline { return "writer stalled" }
                    try await Task.sleep(nanoseconds: 2_000_000)
                }
                guard let pool = adaptor.pixelBufferPool else { return "writer produced no pixel buffer pool" }
                var buffer: CVPixelBuffer?
                CVPixelBufferPoolCreatePixelBuffer(nil, pool, &buffer)
                guard let buffer else { return "writer produced no pixel buffer" }
                let image = syntheticFrame(index: frame, size: size)
                context.render(image, to: buffer, bounds: CGRect(origin: .zero, size: size), colorSpace: colorSpace)
                let time = CMTime(value: CMTimeValue(frame), timescale: framesPerSecond)
                guard adaptor.append(buffer, withPresentationTime: time) else { return "writer did not append a frame" }
            }
            video.markAsFinished()
            await writer.finishWriting()
            guard writer.status == .completed else { return "writer did not finish" }
            return nil
        } catch is CancellationError {
            return cancelledDetail
        } catch {
            return sanitizeDetail(error.localizedDescription)
        }
    }

    private static func syntheticFrame(index: Int, size: CGSize) -> CIImage {
        let canvas = CGRect(origin: .zero, size: size)
        let t = Double(index) / Double(max(frameCount - 1, 1))
        let sky = CIImage(color: CIColor(red: 0.45 + 0.2 * t, green: 0.62, blue: 0.85 - 0.15 * t)).cropped(to: canvas)
        let ground = CIImage(color: CIColor(red: 0.08, green: 0.28, blue: 0.1))
            .cropped(to: CGRect(x: 0, y: 0, width: size.width, height: size.height * 0.42))
        let boxW = size.width * 0.22
        let boxH = size.height * 0.28
        let box = CIImage(color: CIColor(red: 0.95, green: 0.82, blue: 0.15))
            .cropped(to: CGRect(x: size.width * (0.12 + 0.45 * t), y: size.height * 0.38, width: boxW, height: boxH))
        return box.composited(over: ground.composited(over: sky)).cropped(to: canvas)
    }

    private static func readFrames(from url: URL, notify: @Sendable (String) -> Void) async -> ClipLoad {
        let asset = AVURLAsset(url: url)
        do {
            guard let track = try await asset.loadTracks(withMediaType: .video).first else {
                return .failed("clip has no video track")
            }
            let reader = try AVAssetReader(asset: asset)
            let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
                kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
            ])
            output.alwaysCopiesSampleData = true
            reader.add(output)
            guard reader.startReading() else { return .failed("could not read the clip") }
            let context = CIContext(options: [.cacheIntermediates: false])
            var images: [CGImage] = []
            var decodedWidth = 0
            var decodedHeight = 0
            while images.count < frameCount, let sample = output.copyNextSampleBuffer() {
                guard let buffer = CMSampleBufferGetImageBuffer(sample) else { continue }
                let width = CVPixelBufferGetWidth(buffer)
                let height = CVPixelBufferGetHeight(buffer)
                if images.isEmpty {
                    decodedWidth = width
                    decodedHeight = height
                } else if width != decodedWidth || height != decodedHeight {
                    return .failed("decoded frame size changed")
                }
                guard let image = analysisImage(from: buffer, context: context) else {
                    return .failed("could not scale a frame")
                }
                images.append(image)
                notify("Scaled frame \(images.count)/\(frameCount)")
            }
            guard reader.status == .completed || reader.status == .reading || images.count == frameCount else {
                return .failed("could not read the clip")
            }
            guard images.count == frameCount else {
                return .failed("decoded \(images.count) of \(frameCount) frames")
            }
            return .ready(Prepared(images: images, decodedWidth: decodedWidth, decodedHeight: decodedHeight))
        } catch {
            return .failed(sanitizeDetail(error.localizedDescription))
        }
    }

    private static func analysisImage(from buffer: CVPixelBuffer, context: CIContext) -> CGImage? {
        let srcW = CVPixelBufferGetWidth(buffer)
        let srcH = CVPixelBufferGetHeight(buffer)
        guard srcW > 0, srcH > 0 else { return nil }
        let target = scaledSize(width: srcW, height: srcH)
        var source = CIImage(cvPixelBuffer: buffer)
        source = source.transformed(by: CGAffineTransform(translationX: -source.extent.minX, y: -source.extent.minY))
        let scale = CGFloat(target.width) / CGFloat(srcW)
        let scaled = source.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
        guard let cg = context.createCGImage(scaled, from: scaled.extent.integral) else { return nil }
        if cg.width == target.width && cg.height == target.height { return cg }
        guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
              let ctx = CGContext(
                data: nil,
                width: target.width,
                height: target.height,
                bitsPerComponent: 8,
                bytesPerRow: 0,
                space: colorSpace,
                bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
              ) else { return nil }
        ctx.interpolationQuality = .high
        ctx.draw(cg, in: CGRect(x: 0, y: 0, width: target.width, height: target.height))
        return ctx.makeImage()
    }

    private static func sizeText(_ width: Int?, _ height: Int?) -> String {
        guard let width, let height else { return "n/a" }
        return "\(width)x\(height)"
    }
}
