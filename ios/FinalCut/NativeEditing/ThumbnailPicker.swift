import AVFoundation
import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers
import Vision

/// `pick_thumbnail` (src/server/iosVisionTools.js): rank frames for a cover image.
/// iOS 18+: Vision aesthetics `overallScore`, utility shots dropped. Earlier iOS:
/// face capture quality and sharpness (Laplacian variance). Every score is a
/// measurement from the frame; a frame whose signals failed is not ranked.
enum ThumbnailPicker {
    static let toolName = "pick_thumbnail"
    static let sampleCount = 24
    static let suggestionCount = 3
    static let analysisLongSide: CGFloat = 512
    static let thumbnailLongSide: CGFloat = 480

    struct FrameScore: Equatable, Sendable {
        var time: Double
        var aesthetic: Double?
        var isUtility: Bool?
        var faceQuality: Double?
        var sharpness: Double?
    }

    struct Pick: Equatable, Sendable {
        var time: Double
        var score: Double
        var signals: [String: Double]
    }

    enum Mode: String, Equatable, Sendable {
        case aesthetics
        case facesAndSharpness = "faces_and_sharpness"
    }

    /// Top picks, spaced at least `minSpacing` seconds apart so the three are not the same moment.
    /// Aesthetics mode when any frame has an aesthetics score (utility frames dropped). Otherwise
    /// each frame's score is the mean of the components measured on it: sharpness as a percentile
    /// rank among the sampled frames (0...1) and, when a face was found, its capture quality (0...1).
    static func rank(_ frames: [FrameScore], count: Int = suggestionCount, minSpacing: Double) -> (mode: Mode, picks: [Pick]) {
        let scored: [Pick]
        let mode: Mode
        if frames.contains(where: { $0.aesthetic != nil }) {
            mode = .aesthetics
            scored = frames.compactMap { frame in
                guard let score = frame.aesthetic, frame.isUtility != true else { return nil }
                return Pick(time: frame.time, score: score, signals: ["aestheticsOverallScore": score])
            }
        } else {
            mode = .facesAndSharpness
            let sharpValues = frames.compactMap(\.sharpness)
            scored = frames.compactMap { frame in
                var components: [Double] = []
                var signals: [String: Double] = [:]
                if let sharpness = frame.sharpness {
                    let rank = percentileRank(sharpness, in: sharpValues)
                    components.append(rank)
                    signals["sharpnessRank"] = rank
                }
                if let quality = frame.faceQuality {
                    components.append(quality)
                    signals["faceCaptureQuality"] = quality
                }
                guard !components.isEmpty else { return nil }
                return Pick(time: frame.time, score: components.reduce(0, +) / Double(components.count), signals: signals)
            }
        }
        var picks: [Pick] = []
        for candidate in scored.sorted(by: { ($0.score, -$0.time) > ($1.score, -$1.time) }) {
            if picks.allSatisfy({ abs($0.time - candidate.time) >= minSpacing }) { picks.append(candidate) }
            if picks.count == count { break }
        }
        return (mode, picks)
    }

    /// Share of values strictly below `value`, plus half of the ties, in 0...1.
    static func percentileRank(_ value: Double, in values: [Double]) -> Double {
        guard values.count > 1 else { return 1 }
        let below = values.filter { $0 < value }.count
        let equal = values.filter { $0 == value }.count
        return (Double(below) + 0.5 * Double(equal - 1)) / Double(values.count - 1)
    }

    /// Evenly spaced sample times inside `[start, end]`, away from the very edges.
    static func sampleTimes(start: Double, end: Double, count: Int = sampleCount) -> [Double] {
        guard end > start, count > 0 else { return [] }
        let step = (end - start) / Double(count)
        return (0..<count).map { start + step * (Double($0) + 0.5) }
    }

    /// Variance of a 3×3 Laplacian over a 256 px-wide gray copy. Higher = sharper.
    static func sharpness(_ image: CGImage) -> Double? {
        let width = 256
        let height = max(8, Int((Double(image.height) / Double(max(image.width, 1)) * 256).rounded()))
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
        return laplacianVariance(pixels, width: width, height: height)
    }

    static func laplacianVariance(_ pixels: [UInt8], width: Int, height: Int) -> Double? {
        guard width >= 3, height >= 3, pixels.count == width * height else { return nil }
        var sum = 0.0, sumSquares = 0.0, n = 0.0
        for y in 1..<(height - 1) {
            for x in 1..<(width - 1) {
                let i = y * width + x
                let v = 4 * Double(pixels[i]) - Double(pixels[i - 1]) - Double(pixels[i + 1])
                    - Double(pixels[i - width]) - Double(pixels[i + width])
                sum += v
                sumSquares += v * v
                n += 1
            }
        }
        let mean = sum / n
        return sumSquares / n - mean * mean
    }

    /// Vision + sharpness for one frame.
    static func measure(_ image: CGImage, time: Double) -> FrameScore {
        var score = FrameScore(time: time, sharpness: sharpness(image))
        let handler = VNImageRequestHandler(cgImage: image, options: [:])
        if #available(iOS 18, *) {
            let request = VNCalculateImageAestheticsScoresRequest()
            if (try? handler.perform([request])) != nil, let observation = request.results?.first {
                score.aesthetic = Double(observation.overallScore)
                score.isUtility = observation.isUtility
                return score
            }
        }
        let quality = VNDetectFaceCaptureQualityRequest()
        if (try? handler.perform([quality])) != nil {
            score.faceQuality = (quality.results ?? []).compactMap { $0.faceCaptureQuality.map(Double.init) }.max()
        }
        return score
    }

    static func jpeg(_ image: CGImage, to url: URL, quality: Double = 0.9) -> Bool {
        guard let destination = CGImageDestinationCreateWithURL(url as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else { return false }
        CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: quality] as CFDictionary)
        return CGImageDestinationFinalize(destination)
    }

    static func thumbnailDirectory() -> URL {
        let base = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory
        let dir = base.appendingPathComponent("ThumbnailPicks", isDirectory: true)
        try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        return dir
    }
}
