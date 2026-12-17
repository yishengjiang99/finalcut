import AVFoundation
import CoreGraphics
import Foundation
import Vision

/// On-device measurements for a highlight reel: frame-to-frame motion, scene
/// cuts, face counts, and audio RMS. Times are source seconds of `url`.
/// A signal that cannot be read is omitted; nothing here is estimated.
enum HighlightSampler {
    struct Result: Equatable, Sendable {
        var samples: [HighlightReel.Sample] = []
        var sceneCuts: [Double] = []
        /// "motion", "faces", "audio", "scenes".
        var measured: Set<String> = []
        var truncated = false
    }

    static let analysisCap = 30.0 * 60
    static let lumaWidth = 32
    static let lumaHeight = 18

    /// Mean absolute difference of two equal-length luma buffers, 0...1.
    static func meanAbsDelta(_ lhs: [UInt8], _ rhs: [UInt8]) -> Double {
        guard lhs.count == rhs.count, !lhs.isEmpty else { return 0 }
        var sum = 0
        for index in 0..<lhs.count {
            sum += abs(Int(lhs[index]) - Int(rhs[index]))
        }
        return Double(sum) / Double(lhs.count) / 255.0
    }

    /// A cut is a jump well above the clip's typical frame-to-frame change.
    static func isSceneCut(delta: Double, typical: Double) -> Bool {
        if delta >= 0.42 { return true }
        if typical > 0.02, delta >= 0.25, delta >= typical * 2.4 { return true }
        return false
    }

    static func luma32x18(_ image: CGImage) -> [UInt8]? {
        let width = lumaWidth
        let height = lumaHeight
        var pixels = [UInt8](repeating: 0, count: width * height)
        let drew = pixels.withUnsafeMutableBytes { raw -> Bool in
            guard let base = raw.baseAddress,
                  let context = CGContext(
                    data: base, width: width, height: height,
                    bitsPerComponent: 8, bytesPerRow: width,
                    space: CGColorSpaceCreateDeviceGray(),
                    bitmapInfo: CGImageAlphaInfo.none.rawValue) else { return false }
            context.interpolationQuality = .low
            context.draw(image, in: CGRect(x: 0, y: 0, width: width, height: height))
            return true
        }
        return drew ? pixels : nil
    }

    static func analyze(url: URL, sourceStart: Double, sourceEnd: Double) async -> Result {
        var result = Result()
        let span = sourceEnd - sourceStart
        guard span > 0.2, sourceStart >= 0 else { return result }
        let cappedEnd = min(sourceEnd, sourceStart + analysisCap)
        result.truncated = cappedEnd < sourceEnd - 0.5
        let duration = cappedEnd - sourceStart

        let asset = AVURLAsset(url: url)
        let videoTracks = (try? await asset.loadTracks(withMediaType: .video)) ?? []
        if let track = videoTracks.first {
            let visual = await frames(asset: asset, track: track, sourceStart: sourceStart, sourceEnd: cappedEnd, duration: duration)
            result.samples = visual.samples
            result.sceneCuts = visual.cuts
            result.measured.formUnion(visual.measured)
        }

        let audio = await AudioDucking.energyWindows(url: url, sourceStart: sourceStart, duration: duration)
        if !audio.isEmpty {
            result.measured.insert("audio")
            for (index, rms) in audio.enumerated() {
                let time = sourceStart + (Double(index) + 0.5) * AudioDucking.windowSeconds
                guard time < cappedEnd else { break }
                result.samples.append(HighlightReel.Sample(time: time, motion: nil, faces: nil, audio: rms))
            }
            result.samples.sort { $0.time < $1.time }
        }
        return result
    }

    private struct Visual {
        var samples: [HighlightReel.Sample]
        var cuts: [Double]
        var measured: Set<String>
    }

    private static func frames(asset: AVURLAsset, track: AVAssetTrack, sourceStart: Double, sourceEnd: Double, duration: Double) async -> Visual {
        var interval = max(0.5, duration / 200)
        if duration / interval > 220 { interval = duration / 220 }
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: 320, height: 180)
        let tolerance = min(0.2, interval / 2)
        generator.requestedTimeToleranceBefore = CMTime(seconds: tolerance, preferredTimescale: 600)
        generator.requestedTimeToleranceAfter = CMTime(seconds: tolerance, preferredTimescale: 600)
        _ = track

        var times: [Double] = []
        var cursor = sourceStart + min(interval / 2, 0.25)
        while cursor < sourceEnd - 0.05 {
            times.append(cursor)
            cursor += interval
        }
        guard times.count >= 2 else { return Visual(samples: [], cuts: [], measured: []) }

        var frames: [(time: Double, luma: [UInt8], image: CGImage)] = []
        for time in times {
            let at = CMTime(seconds: time, preferredTimescale: 600)
            guard let cg = try? await generator.image(at: at).image,
                  let luma = luma32x18(cg) else { continue }
            frames.append((time, luma, cg))
        }
        guard frames.count >= 2 else { return Visual(samples: [], cuts: [], measured: []) }

        var deltas: [Double] = []
        deltas.reserveCapacity(frames.count - 1)
        for index in 1..<frames.count {
            deltas.append(meanAbsDelta(frames[index - 1].luma, frames[index].luma))
        }
        let typical = HighlightReel.percentile90(deltas) * 0.5
        var samples: [HighlightReel.Sample] = []
        var cuts: [Double] = []
        var faceBudget = 80
        var nextFace = sourceStart
        var firstFaces: Int?
        if faceBudget > 0 {
            firstFaces = faceCount(frames[0].image)
            if firstFaces != nil { faceBudget -= 1 }
            nextFace = frames[0].time + 1
        }
        samples.append(HighlightReel.Sample(time: frames[0].time, motion: nil, faces: firstFaces, audio: nil))
        for index in 1..<frames.count {
            let delta = deltas[index - 1]
            let time = frames[index].time
            var faces: Int?
            if faceBudget > 0, time + 0.01 >= nextFace {
                faces = faceCount(frames[index].image)
                if faces != nil { faceBudget -= 1 }
                nextFace = time + 1
            }
            if isSceneCut(delta: delta, typical: typical) {
                cuts.append(time)
            }
            samples.append(HighlightReel.Sample(time: time, motion: delta, faces: faces, audio: nil))
        }
        var measured: Set<String> = ["motion", "scenes"]
        if samples.contains(where: { $0.faces != nil }) { measured.insert("faces") }
        return Visual(samples: samples, cuts: cuts, measured: measured)
    }

    /// Nil when Vision cannot run. Zero means the frame was read and no face was found.
    private static func faceCount(_ image: CGImage) -> Int? {
        let request = VNDetectFaceRectanglesRequest()
        let handler = VNImageRequestHandler(cgImage: image, options: [:])
        do {
            try handler.perform([request])
            return request.results?.count ?? 0
        } catch {
            return nil
        }
    }
}
