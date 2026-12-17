import AVFoundation
import CoreGraphics
import Foundation
import Vision

/// The on-device `analyze_media` pass (docs/api/MEDIA_ANALYSIS.md, ON_DEVICE_TOOLS.md §5).
/// One offline pass per asset: frames sampled at `sampleRate`, every Vision
/// request run on one 512 px copy of each frame, audio RMS read once. Produces
/// the same MediaIndex JSON as `src/server/mediaIndex.js`. Nothing leaves the
/// phone. A signal that cannot be measured is `failed` or `skipped`, never
/// estimated. The pass stops when the device reaches `.serious` thermal state.
enum MediaAnalyzer {
    /// Frames per second the pass samples. ON_DEVICE_TOOLS.md §5.0 explains the choice.
    static let sampleRate = 2.0
    static let longSide: CGFloat = 512
    static let analysisCap = 30.0 * 60
    /// `VNGenerateImageFeaturePrintRequest` revision 2 distance between consecutive
    /// samples at or above which a new shot starts. Revision-2 prints are unit
    /// vectors, so distances fall in 0...2. ON_DEVICE_TOOLS.md §5.0 records the
    /// calibration.
    static let sceneCutDistance: Float = 0.62
    /// `blackdetect` rule used by the server: ≥ 98% of pixels at or below 0.10 luma, for ≥ 0.5 s.
    static let blackPixelLuma: UInt8 = 25
    static let blackPixelRatio = 0.98
    static let blackMinimumSeconds = 0.5
    /// `silencedetect` rule used by the server: below −35 dB for ≥ 0.5 s (here: 100 ms RMS windows).
    static let silenceDb = -35.0
    static let silenceMinimumSeconds = 0.5
    static let labelsPerSample = 3

    static let simulatorDetail = "Vision did not run: the Simulator does not execute Vision requests. Run on an iPhone."
    static let aestheticsDetail = "Needs iOS 18 or newer. Not measured on this iPhone."
    static let loudnessDetail = "Not measured on device: RMS is not LUFS, so no loudness number is reported."
    static let thermalDetail = "Stopped early because the iPhone got hot."
    static let cancelledDetail = "Stopped early: the analysis was cancelled."

    struct Request: Sendable {
        var url: URL
        /// Source-time window. nil = the whole asset.
        var range: (start: Double, end: Double)?
        /// Signals to measure. nil = all of them.
        var features: Set<String>?
        /// Caption segments for this asset in source seconds (already available; never transcribed here).
        var transcript: [MediaEvidenceDraft]?
        var now: Date = Date()
    }

    /// One frame's measurements. nil = that request failed on this frame.
    struct FrameSample: Sendable {
        var time: Double
        var blackRatio: Double?
        var featurePrint: VNFeaturePrintObservation?
        var faces: (count: Int, confidence: Double?)?
        var people: (count: Int, confidence: Double?)?
        var animals: [String: Double]?
        var labels: [String: Double]?
        var aesthetic: (score: Double, isUtility: Bool)??
        var horizon: (degrees: Double, confidence: Double)??
    }

    static func analyze(_ request: Request, progress: @escaping @Sendable (Double) -> Void = { _ in }) async -> MediaIndex? {
        guard let fingerprint = MediaIndexBuilder.fingerprint(fileAt: request.url) else { return nil }
        let asset = AVURLAsset(url: request.url)
        let duration = (try? await asset.load(.duration).seconds).flatMap { $0.isFinite && $0 > 0 ? $0 : nil }
        let videoTrack = try? await asset.loadTracks(withMediaType: .video).first
        let hasAudio = !((try? await asset.loadTracks(withMediaType: .audio)) ?? []).isEmpty

        let wanted = request.features ?? Set(MediaIndexSchema.features)
        var windowStart = max(0, request.range?.start ?? 0)
        var windowEnd = request.range?.end ?? duration ?? 0
        if let duration { windowEnd = min(windowEnd, duration) }
        windowStart = min(windowStart, windowEnd)
        let truncated = windowEnd - windowStart > analysisCap + 0.5
        let cappedEnd = min(windowEnd, windowStart + analysisCap)

        var features: [String: MediaFeatureStatus] = [:]
        for name in MediaIndexSchema.features where !wanted.contains(name) {
            features[name] = MediaFeatureStatus(status: "skipped", detail: MediaIndex.notRequestedDetail)
        }
        features["loudness"] = MediaFeatureStatus(status: "skipped", detail: loudnessDetail)

        var index = MediaIndex(
            assetId: MediaIndexBuilder.assetID(fingerprint: fingerprint),
            fingerprint: fingerprint,
            durationSeconds: duration.map(JSNumber.round3),
            hasAudio: hasAudio,
            range: request.range == nil ? nil : (JSNumber.round3(windowStart), JSNumber.round3(windowEnd)),
            status: "complete",
            features: [:],
            createdAt: isoDate(request.now),
            truncated: truncated)

        let visualNames = Set(["scenes", "black"] + MediaIndexSchema.visionFeatures)
        if cappedEnd - windowStart < 0.05 {
            for name in wanted where name != "loudness" && name != "transcript" && name != "silence" {
                features[name] = MediaFeatureStatus(status: "failed", detail: "The analyzed range has no footage.")
            }
        } else if !wanted.isDisjoint(with: visualNames) {
            if let videoTrack {
                _ = videoTrack
                let frames = await sampleFrames(
                    asset: asset, start: windowStart, end: cappedEnd, wanted: wanted, progress: progress)
                apply(frames, to: &index, features: &features, wanted: wanted,
                      windowStart: windowStart, windowEnd: cappedEnd)
            } else {
                for name in wanted where visualNames.contains(name) {
                    features[name] = MediaFeatureStatus(status: "skipped", detail: "No video track.")
                }
            }
        }

        if wanted.contains("silence") {
            if !hasAudio {
                features["silence"] = MediaFeatureStatus(status: "skipped", detail: "No audio track.")
            } else {
                let windows = await AudioDucking.energyWindows(url: request.url, sourceStart: windowStart, duration: cappedEnd - windowStart)
                if windows.isEmpty {
                    features["silence"] = MediaFeatureStatus(status: "failed", detail: "Could not read the audio track.")
                } else {
                    index.silences = MediaIndexBuilder.items(
                        silenceDrafts(windows: windows, start: windowStart, end: cappedEnd),
                        kind: "silence", fingerprint: fingerprint)
                    features["silence"] = MediaFeatureStatus(status: "complete")
                }
            }
        }

        if wanted.contains("transcript") {
            if let transcript = request.transcript, !transcript.isEmpty {
                let inWindow = transcript.filter { $0.end > windowStart && $0.start < cappedEnd }
                index.transcript = MediaIndexBuilder.items(inWindow, kind: "transcript", fingerprint: fingerprint)
                features["transcript"] = MediaFeatureStatus(status: "complete")
            } else {
                features["transcript"] = MediaFeatureStatus(
                    status: "skipped",
                    detail: "No transcript yet. analyze_media does not transcribe; call read_speech or generate_captions first, then analyze again.")
            }
        }

        index.features = features
        index.status = MediaIndexBuilder.indexStatus(features)
        return index
    }

    // MARK: Signals → evidence

    static func silenceDrafts(windows: [Double], start: Double, end: Double) -> [MediaEvidenceDraft] {
        let period = AudioDucking.windowSeconds
        let samples = windows.enumerated().compactMap { i, rms -> (time: Double, flag: Bool)? in
            let time = start + Double(i) * period
            guard time < end else { return nil }
            let db = rms > 0 ? 20 * log10(rms) : -.infinity
            return (time, db < silenceDb)
        }
        return MediaRuns.flagRuns(samples, period: period, windowEnd: end, minimum: silenceMinimumSeconds, provenance: "ios-rms")
    }

    /// Shot cut times from consecutive feature-print distances.
    static func sceneCuts(times: [Double], distances: [Float?]) -> [Double] {
        var cuts: [Double] = []
        for (i, distance) in distances.enumerated() {
            if let distance, distance >= sceneCutDistance, i + 1 < times.count { cuts.append(times[i + 1]) }
        }
        return cuts
    }

    /// Feature status from attempted / failed frame counts for one request.
    static func status(attempted: Int, failed: Int, stoppedEarly: String?) -> MediaFeatureStatus {
        if attempted == 0 { return MediaFeatureStatus(status: "failed", detail: stoppedEarly ?? "No frames could be read.") }
        if failed == attempted {
            #if targetEnvironment(simulator)
            return MediaFeatureStatus(status: "failed", detail: simulatorDetail)
            #else
            return MediaFeatureStatus(status: "failed", detail: "Vision failed on every sampled frame.")
            #endif
        }
        if failed > 0 {
            return MediaFeatureStatus(status: "partial", detail: "Vision failed on \(failed) of \(attempted) sampled frames; those frames are not counted.")
        }
        if let stoppedEarly { return MediaFeatureStatus(status: "partial", detail: stoppedEarly) }
        return MediaFeatureStatus(status: "complete")
    }

    private static func apply(
        _ pass: FramePass, to index: inout MediaIndex, features: inout [String: MediaFeatureStatus],
        wanted: Set<String>, windowStart: Double, windowEnd: Double
    ) {
        let fp = index.fingerprint
        let period = 1 / sampleRate
        let frames = pass.frames
        let end = pass.stoppedEarly == nil ? windowEnd : min(windowEnd, (frames.last?.time ?? windowStart) + period)
        let attempted = frames.count
        func failures(_ isFailed: (FrameSample) -> Bool) -> Int { frames.filter(isFailed).count }

        if wanted.contains("scenes") {
            var distances: [Float?] = []
            for i in frames.indices.dropFirst() {
                if let a = frames[i - 1].featurePrint, let b = frames[i].featurePrint {
                    var d: Float = 0
                    distances.append((try? a.computeDistance(&d, to: b)) != nil ? d : nil)
                } else {
                    distances.append(nil)
                }
            }
            let failed = failures { $0.featurePrint == nil }
            features["scenes"] = status(attempted: attempted, failed: failed, stoppedEarly: pass.stoppedEarly)
            if failed < attempted, attempted > 0 {
                let cuts = sceneCuts(times: frames.map(\.time), distances: distances)
                index.shots = MediaIndexBuilder.items(
                    MediaRuns.shots(cuts: cuts, windowStart: windowStart, windowEnd: end, provenance: "vision-featureprint"),
                    kind: "scene", fingerprint: fp)
            }
        }
        if wanted.contains("black") {
            let failed = failures { $0.blackRatio == nil }
            features["black"] = status(attempted: attempted, failed: failed, stoppedEarly: pass.stoppedEarly)
            let flags = frames.compactMap { f in f.blackRatio.map { (time: f.time, flag: $0 >= blackPixelRatio) } }
            index.blackSegments = MediaIndexBuilder.items(
                MediaRuns.flagRuns(flags, period: period, windowEnd: end, minimum: blackMinimumSeconds, provenance: "ios-mean-luma"),
                kind: "black", fingerprint: fp)
            // A black-luma read never needs Vision, so the simulator detail does not apply.
            if failed == attempted, attempted > 0 { features["black"] = MediaFeatureStatus(status: "failed", detail: "Could not read frame pixels.") }
        }
        if wanted.contains("faces") {
            features["faces"] = status(attempted: attempted, failed: failures { $0.faces == nil }, stoppedEarly: pass.stoppedEarly)
            index.faces = MediaIndexBuilder.items(
                MediaRuns.countRuns(frames.map { ($0.time, $0.faces?.count, $0.faces?.confidence) },
                                    period: period, windowEnd: end, provenance: "vision-face-rectangles"),
                kind: "faces", fingerprint: fp)
        }
        if wanted.contains("people") {
            features["people"] = status(attempted: attempted, failed: failures { $0.people == nil }, stoppedEarly: pass.stoppedEarly)
            index.people = MediaIndexBuilder.items(
                MediaRuns.countRuns(frames.map { ($0.time, $0.people?.count, $0.people?.confidence) },
                                    period: period, windowEnd: end, provenance: "vision-human-rectangles"),
                kind: "people", fingerprint: fp)
        }
        if wanted.contains("animals") {
            features["animals"] = status(attempted: attempted, failed: failures { $0.animals == nil }, stoppedEarly: pass.stoppedEarly)
            index.animals = MediaIndexBuilder.items(
                MediaRuns.textRuns(frames.map { ($0.time, $0.animals) }, period: period, windowEnd: end, provenance: "vision-animals"),
                kind: "animals", fingerprint: fp)
        }
        if wanted.contains("label") {
            features["label"] = status(attempted: attempted, failed: failures { $0.labels == nil }, stoppedEarly: pass.stoppedEarly)
            index.labels = MediaIndexBuilder.items(
                MediaRuns.textRuns(frames.map { ($0.time, $0.labels) }, period: period, windowEnd: end, provenance: "vision-classify"),
                kind: "label", fingerprint: fp)
        }
        if wanted.contains("aesthetic") {
            if pass.aestheticsAvailable {
                features["aesthetic"] = status(attempted: attempted, failed: failures { $0.aesthetic == nil }, stoppedEarly: pass.stoppedEarly)
                let drafts = frames.compactMap { f -> MediaEvidenceDraft? in
                    guard let measured = f.aesthetic, let value = measured,
                          let span = MediaRuns.perSample(f.time, period: period, windowEnd: end) else { return nil }
                    return MediaEvidenceDraft(start: span.start, end: span.end, confidence: nil, provenance: "vision-aesthetics",
                                              overallScore: value.score, isUtility: value.isUtility)
                }
                index.aesthetics = MediaIndexBuilder.items(drafts, kind: "aesthetic", fingerprint: fp)
            } else {
                features["aesthetic"] = MediaFeatureStatus(status: "skipped", detail: aestheticsDetail)
            }
        }
        if wanted.contains("horizon") {
            features["horizon"] = status(attempted: attempted, failed: failures { $0.horizon == nil }, stoppedEarly: pass.stoppedEarly)
            let drafts = frames.compactMap { f -> MediaEvidenceDraft? in
                guard let measured = f.horizon, let value = measured,
                      let span = MediaRuns.perSample(f.time, period: period, windowEnd: end) else { return nil }
                return MediaEvidenceDraft(start: span.start, end: span.end, confidence: value.confidence,
                                          provenance: "vision-horizon", angleDegrees: value.degrees)
            }
            index.horizons = MediaIndexBuilder.items(drafts, kind: "horizon", fingerprint: fp)
        }
    }

    // MARK: Frame pass

    struct FramePass {
        var frames: [FrameSample]
        var stoppedEarly: String?
        var aestheticsAvailable: Bool
    }

    static func sampleTimes(start: Double, end: Double, rate: Double = sampleRate) -> [Double] {
        guard end > start, rate > 0 else { return [] }
        var times: [Double] = []
        var k = 0
        while true {
            let t = start + Double(k) / rate
            if t >= end - 0.01 { break }
            times.append(t)
            k += 1
        }
        return times
    }

    private static func sampleFrames(
        asset: AVURLAsset, start: Double, end: Double, wanted: Set<String>,
        progress: @escaping @Sendable (Double) -> Void
    ) async -> FramePass {
        let times = sampleTimes(start: start, end: end)
        var aestheticsAvailable = false
        if #available(iOS 18, *) { aestheticsAvailable = true }
        guard !times.isEmpty else { return FramePass(frames: [], stoppedEarly: nil, aestheticsAvailable: aestheticsAvailable) }
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: longSide, height: longSide)
        let tolerance = CMTime(seconds: 0.5 / sampleRate, preferredTimescale: 600)
        generator.requestedTimeToleranceBefore = tolerance
        generator.requestedTimeToleranceAfter = tolerance
        let vision = VisionFrameRequests(wanted: wanted)

        var frames: [FrameSample] = []
        var stopped: String?
        let span = max(end - start, 0.001)
        let cmTimes = times.map { CMTime(seconds: $0, preferredTimescale: 600) }
        var index = 0
        for await result in generator.images(for: cmTimes) {
            defer { index += 1 }
            if Task.isCancelled { stopped = cancelledDetail; break }
            if ProcessInfo.processInfo.thermalState.rawValue >= ProcessInfo.ThermalState.serious.rawValue {
                stopped = thermalDetail
                break
            }
            let time = index < times.count ? times[index] : result.requestedTime.seconds
            guard let image = try? result.image else {
                frames.append(FrameSample(time: time))
                continue
            }
            frames.append(vision.measure(image, time: time))
            progress(min(1, (time - start) / span))
        }
        if stopped != nil { generator.cancelAllCGImageGeneration() }
        return FramePass(frames: frames, stoppedEarly: stopped, aestheticsAvailable: aestheticsAvailable)
    }

    static func isoDate(_ date: Date) -> String {
        let formatter = ISO8601DateFormatter()
        formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        return formatter.string(from: date)
    }

    /// Fraction of pixels at or below `blackPixelLuma` on a 64×36 gray copy.
    static func blackRatio(_ image: CGImage) -> Double? {
        let width = 64, height = 36
        var pixels = [UInt8](repeating: 0, count: width * height)
        let drew = pixels.withUnsafeMutableBytes { raw -> Bool in
            guard let base = raw.baseAddress,
                  let context = CGContext(data: base, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width,
                                          space: CGColorSpaceCreateDeviceGray(), bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
            context.interpolationQuality = .medium
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        guard drew else { return nil }
        let dark = pixels.reduce(0) { $0 + ($1 <= blackPixelLuma ? 1 : 0) }
        return Double(dark) / Double(pixels.count)
    }
}

/// Reused Vision requests for one pass. Not thread-safe; one pass uses one instance.
final class VisionFrameRequests {
    private let wanted: Set<String>
    private let featurePrint: VNGenerateImageFeaturePrintRequest = {
        let r = VNGenerateImageFeaturePrintRequest()
        r.revision = VNGenerateImageFeaturePrintRequestRevision2
        r.imageCropAndScaleOption = .scaleFill
        return r
    }()
    private let faces = VNDetectFaceRectanglesRequest()
    private let people: VNDetectHumanRectanglesRequest = {
        let r = VNDetectHumanRectanglesRequest()
        r.upperBodyOnly = false
        return r
    }()
    private let animals = VNRecognizeAnimalsRequest()
    private let classify = VNClassifyImageRequest()
    private let horizon = VNDetectHorizonRequest()
    private var aesthetics: VNRequest?

    init(wanted: Set<String>) {
        self.wanted = wanted
        if #available(iOS 18, *), wanted.contains("aesthetic") {
            aesthetics = VNCalculateImageAestheticsScoresRequest()
        }
    }

    func measure(_ image: CGImage, time: Double) -> MediaAnalyzer.FrameSample {
        var sample = MediaAnalyzer.FrameSample(time: time)
        if wanted.contains("black") { sample.blackRatio = MediaAnalyzer.blackRatio(image) }
        let handler = VNImageRequestHandler(cgImage: image, options: [:])
        func run(_ request: VNRequest) -> Bool {
            do { try handler.perform([request]); return true } catch { return false }
        }
        if wanted.contains("scenes"), run(featurePrint) {
            sample.featurePrint = featurePrint.results?.first
        }
        if wanted.contains("faces"), run(faces) {
            let results = faces.results ?? []
            sample.faces = (results.count, results.map { Double($0.confidence) }.max())
        }
        if wanted.contains("people"), run(people) {
            let results = people.results ?? []
            sample.people = (results.count, results.map { Double($0.confidence) }.max())
        }
        if wanted.contains("animals"), run(animals) {
            var names: [String: Double] = [:]
            for observation in animals.results ?? [] {
                for label in observation.labels where Double(label.confidence) >= MediaIndexSchema.labelConfidenceFloor {
                    names[label.identifier] = max(names[label.identifier] ?? 0, Double(label.confidence))
                }
            }
            sample.animals = names
        }
        if wanted.contains("label"), run(classify) {
            let top = (classify.results ?? [])
                .filter { Double($0.confidence) >= MediaIndexSchema.labelConfidenceFloor }
                .sorted { $0.confidence > $1.confidence }
                .prefix(MediaAnalyzer.labelsPerSample)
            sample.labels = Dictionary(top.map { ($0.identifier, Double($0.confidence)) }, uniquingKeysWith: max)
        }
        if wanted.contains("horizon"), run(horizon) {
            if let observation = horizon.results?.first {
                sample.horizon = .some((Double(observation.angle) * 180 / .pi, Double(observation.confidence)))
            } else {
                sample.horizon = .some(nil)
            }
        }
        if #available(iOS 18, *), let request = aesthetics as? VNCalculateImageAestheticsScoresRequest, run(request) {
            if let observation = request.results?.first {
                sample.aesthetic = .some((Double(observation.overallScore), observation.isUtility))
            } else {
                sample.aesthetic = .some(nil)
            }
        }
        return sample
    }
}
