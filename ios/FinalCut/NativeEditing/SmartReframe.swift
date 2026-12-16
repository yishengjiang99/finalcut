import AVFoundation
import CoreGraphics
import Foundation
import UIKit
import Vision

/// One subject sighting in source pixels, top-left origin (the same space as
/// an FFmpeg crop). Vision boxes are converted before they reach the planner.
struct ReframeObservation: Equatable, Sendable {
    var time: Double
    var centerX: Double
    var centerY: Double
    var kind: ReframeSubjectKind
}

enum ReframeSubjectKind: String, Equatable, Sendable {
    case face
    case body
    case saliency
}

struct ReframeKeyframe: Equatable, Sendable {
    var time: Double
    var x: Int
    var y: Int
    var width: Int
    var height: Int
}

/// A crop path for one preset. `tracked` is false when no subject was found
/// and every keyframe is the center window.
struct ReframePlan: Equatable, Sendable {
    var preset: String
    var sourceWidth: Int
    var sourceHeight: Int
    var outputWidth: Int
    var outputHeight: Int
    var cropWidth: Int
    var cropHeight: Int
    var keyframes: [ReframeKeyframe]
    var tracked: Bool
    var subject: String

    /// Still crop used when the timeline, or a phone with Cloud processing off,
    /// can hold only one rectangle. The middle of the smoothed path.
    var representative: ReframeKeyframe {
        keyframes[keyframes.count / 2]
    }

    func coversFullFrame(sourceWidth: Int, sourceHeight: Int) -> Bool {
        guard let frame = keyframes.first else { return false }
        return frame.x == 0 && frame.y == 0 && frame.width == sourceWidth && frame.height == sourceHeight
            && keyframes.allSatisfy { $0.x == 0 && $0.y == 0 && $0.width == frame.width && $0.height == frame.height }
    }

    func jobArguments() -> [String: JSONValue] {
        [
            "preset": .string(preset),
            "sourceWidth": .number(Double(sourceWidth)),
            "sourceHeight": .number(Double(sourceHeight)),
            "keyframes": .array(keyframes.map { frame in
                .object([
                    "t": .number((frame.time * 1000).rounded() / 1000),
                    "x": .number(Double(frame.x)),
                    "y": .number(Double(frame.y)),
                    "w": .number(Double(frame.width)),
                    "h": .number(Double(frame.height)),
                ])
            }),
        ]
    }

    func resultOutput(rendered: String) -> [String: JSONValue] {
        let size = rendered == "device" ? representative : ReframeKeyframe(time: 0, x: 0, y: 0, width: outputWidth, height: outputHeight)
        let width = rendered == "unchanged" ? sourceWidth : size.width
        let height = rendered == "unchanged" ? sourceHeight : size.height
        return [
            "preset": .string(preset),
            "width": .number(Double(width)),
            "height": .number(Double(height)),
            "tracked": .bool(tracked),
            "subject": .string(subject),
            "keyframes": .number(Double(keyframes.count)),
            "rendered": .string(rendered),
            "animated": .bool(rendered == "server" && keyframes.count > 1),
        ]
    }
}

/// Pure crop-path math for smart reframe. Vision and FFmpeg stay outside this
/// type so the path, the clamp, and the center fallback can be unit-tested.
enum SmartReframe {
    static let toolName = "reframe_video"
    static let smoothingTau = 0.45
    /// Fastest the window may travel, as a fraction of the frame width per second.
    static let maxSpeedFraction = 0.5
    static let maxKeyframes = 32

    static let outputSizes: [String: (Int, Int)] = [
        "9:16": (1080, 1920),
        "1:1": (1080, 1080),
        "4:5": (1080, 1350),
    ]

    /// Model wording and a few plain aliases. Unknown shapes return nil.
    static func canonicalPreset(_ raw: String?) -> String? {
        guard let raw else { return nil }
        let token = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
            .replacingOccurrences(of: " ", with: "")
        switch token {
        case "9:16", "9/16", "vertical", "tiktok", "reels", "reel", "shorts", "short":
            return "9:16"
        case "1:1", "square":
            return "1:1"
        case "4:5", "4/5", "feed":
            return "4:5"
        default:
            return outputSizes[token] == nil ? nil : token
        }
    }

    static func even(_ value: Double) -> Int {
        let rounded = Int(value.rounded())
        return max(2, rounded - (rounded % 2))
    }

    /// Largest window of `aspect` (width/height) that fits in the source.
    static func cropSize(sourceWidth: Int, sourceHeight: Int, aspect: Double) -> (Int, Int)? {
        guard sourceWidth >= 2, sourceHeight >= 2, aspect > 0, aspect.isFinite else { return nil }
        let sourceAspect = Double(sourceWidth) / Double(sourceHeight)
        let width: Int
        let height: Int
        if sourceAspect > aspect {
            height = even(Double(sourceHeight))
            width = even(Double(height) * aspect)
        } else {
            width = even(Double(sourceWidth))
            height = even(Double(width) / aspect)
        }
        guard width >= 2, height >= 2, width <= sourceWidth, height <= sourceHeight else { return nil }
        return (width, height)
    }

    /// Top-left origin of a window centered on a point, clamped inside the frame.
    static func origin(centerX: Double, centerY: Double, cropWidth: Int, cropHeight: Int, sourceWidth: Int, sourceHeight: Int) -> (Int, Int) {
        var x = Int((centerX - Double(cropWidth) / 2).rounded())
        var y = Int((centerY - Double(cropHeight) / 2).rounded())
        x = min(max(0, x), max(0, sourceWidth - cropWidth))
        y = min(max(0, y), max(0, sourceHeight - cropHeight))
        if x % 2 != 0 { x = max(0, x - 1) }
        if y % 2 != 0 { y = max(0, y - 1) }
        if x + cropWidth > sourceWidth { x = max(0, sourceWidth - cropWidth) }
        if y + cropHeight > sourceHeight { y = max(0, sourceHeight - cropHeight) }
        if x % 2 != 0 { x = max(0, x - 1) }
        if y % 2 != 0 { y = max(0, y - 1) }
        return (x, y)
    }

    /// Vision's normalized box uses a bottom-left origin. Crop math uses top-left pixels.
    static func pixelCenter(visionRect: CGRect, sourceWidth: Int, sourceHeight: Int) -> (Double, Double) {
        let cx = (visionRect.origin.x + visionRect.width / 2) * Double(sourceWidth)
        let cy = (1 - (visionRect.origin.y + visionRect.height / 2)) * Double(sourceHeight)
        return (cx, cy)
    }

    /// Face wins over a body, a body over saliency. Within a kind, the largest box.
    static func pickSubject(faces: [CGRect], bodies: [CGRect], salient: [CGRect]) -> (CGRect, ReframeSubjectKind)? {
        if let box = largest(faces) { return (box, .face) }
        if let box = largest(bodies) { return (box, .body) }
        if let box = largest(salient) { return (box, .saliency) }
        return nil
    }

    static func plan(sourceWidth: Int, sourceHeight: Int, duration: Double, preset rawPreset: String, observations: [ReframeObservation]) -> ReframePlan? {
        guard let preset = canonicalPreset(rawPreset), let output = outputSizes[preset] else { return nil }
        let aspect = Double(output.0) / Double(output.1)
        guard let window = cropSize(sourceWidth: sourceWidth, sourceHeight: sourceHeight, aspect: aspect) else { return nil }
        let chosen = preferred(observations)
        let tracked = chosen != nil
        let subject = chosen?.kind.rawValue ?? "center"
        let samples = chosen?.samples ?? []
        let smoothed = smooth(samples, sourceWidth: sourceWidth)
        var frames: [ReframeKeyframe] = []
        for sample in smoothed {
            let (x, y) = origin(centerX: sample.centerX, centerY: sample.centerY,
                                cropWidth: window.0, cropHeight: window.1,
                                sourceWidth: sourceWidth, sourceHeight: sourceHeight)
            if let last = frames.last, last.x == x, last.y == y { continue }
            frames.append(ReframeKeyframe(time: sample.time, x: x, y: y, width: window.0, height: window.1))
        }
        if frames.isEmpty {
            let (x, y) = origin(centerX: Double(sourceWidth) / 2, centerY: Double(sourceHeight) / 2,
                                cropWidth: window.0, cropHeight: window.1,
                                sourceWidth: sourceWidth, sourceHeight: sourceHeight)
            frames = [ReframeKeyframe(time: 0, x: x, y: y, width: window.0, height: window.1)]
        }
        if frames[0].time > 0 {
            var hold = frames[0]
            hold.time = 0
            frames.insert(hold, at: 0)
            if frames.count >= 2, frames[0].x == frames[1].x, frames[0].y == frames[1].y {
                frames.remove(at: 1)
            }
        }
        if frames.count > maxKeyframes {
            frames = downsample(frames, limit: maxKeyframes)
        }
        let span = duration.isFinite && duration > 0 ? duration : 0
        if span > 0, let last = frames.last, last.time > span {
            frames[frames.count - 1].time = span
        }
        return ReframePlan(
            preset: preset,
            sourceWidth: sourceWidth,
            sourceHeight: sourceHeight,
            outputWidth: output.0,
            outputHeight: output.1,
            cropWidth: window.0,
            cropHeight: window.1,
            keyframes: frames,
            tracked: tracked,
            subject: subject
        )
    }

    /// Times to sample a clip. Short clips are sampled about twice a second.
    /// Longer clips stay at `maxCount` samples spread across the duration.
    static func sampleTimes(duration: Double, interval: Double = 0.5, maxCount: Int = 36) -> [Double] {
        guard duration.isFinite, duration > 0.05 else { return [0] }
        let count = min(maxCount, max(1, Int((duration / interval).rounded(.up))))
        if count == 1 { return [min(duration / 2, max(0, duration - 0.001))] }
        return (0..<count).map { index in
            let t = duration * (Double(index) + 0.5) / Double(count)
            return min(max(0, t), max(0, duration - 0.001))
        }
    }

    private struct Preferred {
        var kind: ReframeSubjectKind
        var samples: [ReframeObservation]
    }

    private static func preferred(_ observations: [ReframeObservation]) -> Preferred? {
        let usable = observations.filter { $0.time.isFinite && $0.centerX.isFinite && $0.centerY.isFinite }
        for kind in [ReframeSubjectKind.face, .body, .saliency] {
            let rows = usable.filter { $0.kind == kind }.sorted { $0.time < $1.time }
            if !rows.isEmpty { return Preferred(kind: kind, samples: rows) }
        }
        return nil
    }

    private static func smooth(_ samples: [ReframeObservation], sourceWidth: Int) -> [ReframeObservation] {
        guard let first = samples.first else { return [] }
        var sx = first.centerX
        var sy = first.centerY
        var prevT = first.time
        var out: [ReframeObservation] = []
        for sample in samples {
            let dt = max(0, sample.time - prevT)
            let alpha = dt == 0 ? 1 : 1 - exp(-dt / smoothingTau)
            var nx = sx + alpha * (sample.centerX - sx)
            var ny = sy + alpha * (sample.centerY - sy)
            let cap = Double(max(sourceWidth, 1)) * maxSpeedFraction * max(dt, 0)
            nx = sx + min(max(nx - sx, -cap), cap)
            ny = sy + min(max(ny - sy, -cap), cap)
            sx = nx
            sy = ny
            prevT = sample.time
            out.append(ReframeObservation(time: sample.time, centerX: sx, centerY: sy, kind: sample.kind))
        }
        return out
    }

    private static func downsample(_ frames: [ReframeKeyframe], limit: Int) -> [ReframeKeyframe] {
        guard frames.count > limit, limit >= 2 else { return frames }
        var kept: [ReframeKeyframe] = []
        let last = frames.count - 1
        for index in 0..<limit {
            let source = Int((Double(index) * Double(last) / Double(limit - 1)).rounded())
            let frame = frames[min(last, source)]
            if kept.last != frame { kept.append(frame) }
        }
        if let tail = frames.last, kept.last != tail { kept.append(tail) }
        return kept
    }

    private static func largest(_ rects: [CGRect]) -> CGRect? {
        rects.filter { $0.width > 0.02 && $0.height > 0.02 }
            .max { $0.width * $0.height < $1.width * $1.height }
    }
}

/// Samples frames and runs Vision. A failure, or a frame with no subject,
/// contributes nothing; the planner then center-crops.
enum ReframeSampler {
    nonisolated static func observations(url: URL, duration: Double, width: Int, height: Int, isPhoto: Bool) async -> [ReframeObservation] {
        if isPhoto {
            return await Task.detached(priority: .userInitiated) {
                guard let image = upright(UIImage(contentsOfFile: url.path)),
                      let box = subject(in: image) else { return [] }
                let center = SmartReframe.pixelCenter(visionRect: box.0, sourceWidth: width, sourceHeight: height)
                return [ReframeObservation(time: 0, centerX: center.0, centerY: center.1, kind: box.1)]
            }.value
        }
        let times = SmartReframe.sampleTimes(duration: duration)
        let asset = AVURLAsset(url: url)
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 480, height: 480)
        generator.requestedTimeToleranceBefore = CMTime(seconds: 0.2, preferredTimescale: 600)
        generator.requestedTimeToleranceAfter = CMTime(seconds: 0.2, preferredTimescale: 600)
        var found: [ReframeObservation] = []
        for time in times {
            let stamp = CMTime(seconds: time, preferredTimescale: 600)
            guard let generated = try? await generator.image(at: stamp),
                  let box = subject(in: generated.image) else { continue }
            let center = SmartReframe.pixelCenter(visionRect: box.0, sourceWidth: width, sourceHeight: height)
            found.append(ReframeObservation(time: time, centerX: center.0, centerY: center.1, kind: box.1))
        }
        return found
    }

    private nonisolated static func upright(_ image: UIImage?) -> CGImage? {
        guard let image else { return nil }
        if image.imageOrientation == .up, let cg = image.cgImage { return cg }
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let renderer = UIGraphicsImageRenderer(size: image.size, format: format)
        return renderer.image { _ in image.draw(in: CGRect(origin: .zero, size: image.size)) }.cgImage
    }

    private nonisolated static func subject(in image: CGImage) -> (CGRect, ReframeSubjectKind)? {
        let face = VNDetectFaceRectanglesRequest()
        let body = VNDetectHumanRectanglesRequest()
        let saliency = VNGenerateAttentionBasedSaliencyImageRequest()
        let handler = VNImageRequestHandler(cgImage: image, orientation: .up, options: [:])
        if (try? handler.perform([face, body, saliency])) == nil {
            let facesOnly = VNImageRequestHandler(cgImage: image, orientation: .up, options: [:])
            _ = try? facesOnly.perform([face])
        }
        let faces = (face.results as? [VNFaceObservation])?.map(\.boundingBox) ?? []
        let bodies = (body.results as? [VNHumanObservation])?.map(\.boundingBox) ?? []
        let salient = (saliency.results as? [VNSaliencyImageObservation])?
            .flatMap { $0.salientObjects ?? [] }
            .map(\.boundingBox) ?? []
        return SmartReframe.pickSubject(faces: faces, bodies: bodies, salient: salient)
    }
}
