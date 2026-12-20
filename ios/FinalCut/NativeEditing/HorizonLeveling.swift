import AVFoundation
import CoreImage
import Foundation
import Vision

/// Measures a horizon and turns it into the same clip effect preview and export
/// already render (`ClipEffect.levelHorizon` → `FrameRenderer` → `CIStraightenFilter`).
/// Masks and angles stay on the device. The server never receives frames.
enum HorizonEditPlan {
    case commands([ProjectCommand], output: [String: JSONValue])
    case skipped(output: [String: JSONValue])
    case failed(output: [String: JSONValue])
    case failure(String)
}

enum HorizonLeveling {
    static func measure(stack: EditStack) async -> HorizonLevel.Outcome {
        if stack.isPhoto {
            // Measure the picture the user sees: crop, rotate, and other frame edits
            // change which horizon is in frame.
            return await measureRenderedPhoto(stack)
        }
        if let composed = try? await NativeComposer.compose(stack) {
            return await measureComposed(composed, start: 0, end: max(0, composed.duration))
        }
        return await measureAsset(
            url: stack.base,
            start: 0,
            end: max(0, stack.baseCanvas.duration),
            geometry: HorizonLevel.geometryOps(stack.ops)
        )
    }

    static func plan(args: [String: JSONValue], project: EditorProject) async -> HorizonEditPlan {
        let resolved: (ids: [UUID], range: EditRange?)
        switch resolve(args: args, project: project) {
        case .failure(let error):
            return .failure(error.code)
        case .success(let value):
            resolved = value
        }
        var windows: [(UUID, Double, Double)] = []
        for id in resolved.ids {
            guard let entry = project.layout(for: id) else { return .failure("clip_not_found") }
            guard let window = sampleWindow(spanStart: entry.start.seconds, spanEnd: entry.end.seconds, range: resolved.range) else {
                continue
            }
            windows.append((id, window.0, window.1))
        }
        if windows.isEmpty { return .failure("invalid_timeline_position") }

        let composed = try? await NativeComposer.compose(project: project)
        var rows: [(UUID, HorizonLevel.Outcome)] = []
        for (id, start, end) in windows {
            guard let clip = project.clip(id), let asset = project.asset(clip.assetID) else {
                rows.append((id, .failed(HorizonLevel.unreadableDetail)))
                continue
            }
            if asset.mediaType == .image {
                let url = NativeComposer.resolveAssetURL(asset, in: project)
                rows.append((id, await measureStill(url: url, geometry: clip.effects.map(\.nativeOp))))
                continue
            }
            if asset.mediaType != .video {
                rows.append((id, .skipped(.noHorizon, measuredDegrees: nil, samples: 0)))
                continue
            }
            if let composed {
                rows.append((id, await measureComposed(composed, start: start, end: end)))
            } else {
                let url = NativeComposer.resolveAssetURL(asset, in: project)
                let source = sourceInterval(clip: clip, project: project, range: resolved.range)
                rows.append((id, await measureAsset(
                    url: url,
                    start: source.start,
                    end: source.end,
                    geometry: HorizonLevel.geometryOps(clip.effects.map(\.nativeOp))
                )))
            }
        }
        let packaged = HorizonLevel.toolOutput(rows: rows.map { ($0.0, $0.1) })
        if !packaged.ok { return .failed(output: packaged.output) }
        var commands: [ProjectCommand] = []
        for (id, outcome) in rows {
            if case .apply(let radians, _, _) = outcome {
                commands.append(.editVideoRange(
                    clipIDs: [id],
                    range: resolved.range,
                    change: .effect(.levelHorizon(radians: radians))
                ))
            }
        }
        if commands.isEmpty { return .skipped(output: packaged.output) }
        return .commands(commands, output: packaged.output)
    }

    // MARK: Sampling

    /// Project-time window the edit will cover. Nil when `range` misses the span.
    static func sampleWindow(spanStart: Double, spanEnd: Double, range: EditRange?) -> (Double, Double)? {
        var start = spanStart
        var end = spanEnd
        if let range {
            start = max(start, range.start)
            end = min(end, range.end)
        }
        guard end.isFinite, start.isFinite, end - start > 0.001 else { return nil }
        return (start, end)
    }

    /// Source-time window matching a project range, for the asset fallback.
    static func sourceInterval(clip: VideoClip, project: EditorProject, range: EditRange?) -> (start: Double, end: Double) {
        let sourceStart = clip.sourceStart.seconds
        let sourceEnd = max(sourceStart, clip.sourceEnd.seconds)
        guard let range, let entry = project.layout(for: clip.id),
              let window = sampleWindow(spanStart: entry.start.seconds, spanEnd: entry.end.seconds, range: range) else {
            return (sourceStart, sourceEnd)
        }
        let speed = clip.speed > 0 ? clip.speed : 1
        let start = sourceStart + (window.0 - entry.start.seconds) * speed
        let end = sourceStart + (window.1 - entry.start.seconds) * speed
        let clampedStart = min(sourceEnd, max(sourceStart, start))
        let clampedEnd = min(sourceEnd, max(clampedStart, end))
        return (clampedStart, clampedEnd)
    }

    private static func measureComposed(_ composed: ComposedVideo, start: Double, end: Double) async -> HorizonLevel.Outcome {
        let count = end - start > 0.05 ? HorizonLevel.sampleCount : 1
        let times = HorizonLevel.sampleTimes(start: start, end: max(start, end), count: count)
        return await Task.detached(priority: .utility) {
            let generator = composed.makeImageGenerator(maxSize: CGSize(width: HorizonLevel.analysisLongSide, height: HorizonLevel.analysisLongSide))
            generator.requestedTimeToleranceBefore = CMTime(seconds: 0.08, preferredTimescale: 600)
            generator.requestedTimeToleranceAfter = CMTime(seconds: 0.08, preferredTimescale: 600)
            return await HorizonLeveling.readAngles(generator: generator, times: times, geometry: [])
        }.value
    }

    private static func measureAsset(url: URL, start: Double, end: Double, geometry: [NativeOp]) async -> HorizonLevel.Outcome {
        let count = end - start > 0.05 ? HorizonLevel.sampleCount : 1
        let times = HorizonLevel.sampleTimes(start: start, end: max(start, end), count: count)
        return await Task.detached(priority: .utility) {
            let asset = AVURLAsset(url: url)
            let generator = AVAssetImageGenerator(asset: asset)
            generator.appliesPreferredTrackTransform = true
            generator.maximumSize = CGSize(width: HorizonLevel.analysisLongSide, height: HorizonLevel.analysisLongSide)
            generator.requestedTimeToleranceBefore = CMTime(seconds: 0.08, preferredTimescale: 600)
            generator.requestedTimeToleranceAfter = CMTime(seconds: 0.08, preferredTimescale: 600)
            return await HorizonLeveling.readAngles(generator: generator, times: times, geometry: geometry)
        }.value
    }

    private static func measureStill(url: URL, geometry: [NativeOp]) async -> HorizonLevel.Outcome {
        await Task.detached(priority: .utility) {
            guard let image = HorizonLeveling.stillImage(url: url, geometry: geometry) else {
                return HorizonLevel.Outcome.failed(HorizonLevel.unreadableDetail)
            }
            guard let angle = HorizonLeveling.horizonRadians(in: image) else {
                return HorizonLevel.decide(radians: [])
            }
            return HorizonLevel.decide(radians: [angle])
        }.value
    }

    /// Photo stack: render every frame edit, then measure that bitmap.
    private static func measureRenderedPhoto(_ stack: EditStack) async -> HorizonLevel.Outcome {
        await Task.detached(priority: .utility) {
            guard var image = try? PhotoRenderer.render(stack) else {
                return HorizonLevel.Outcome.failed(HorizonLevel.unreadableDetail)
            }
            image = image.transformed(by: CGAffineTransform(translationX: -image.extent.origin.x, y: -image.extent.origin.y))
            let longest = max(image.extent.width, image.extent.height)
            if longest > HorizonLevel.analysisLongSide {
                let scale = HorizonLevel.analysisLongSide / longest
                image = image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
            }
            let context = CIContext(options: [.cacheIntermediates: false])
            guard let cgImage = context.createCGImage(image, from: image.extent) else {
                return HorizonLevel.Outcome.failed(HorizonLevel.unreadableDetail)
            }
            guard let angle = HorizonLeveling.horizonRadians(in: cgImage) else {
                return HorizonLevel.decide(radians: [])
            }
            return HorizonLevel.decide(radians: [angle])
        }.value
    }

    private static func readAngles(generator: AVAssetImageGenerator, times: [Double], geometry: [NativeOp]) async -> HorizonLevel.Outcome {
        var loaded = 0
        var angles: [Double] = []
        for time in times {
            let cm = CMTime(seconds: time, preferredTimescale: 600)
            guard let (cgImage, _) = try? await generator.image(at: cm) else { continue }
            loaded += 1
            let prepared = HorizonLeveling.applyingGeometry(cgImage, ops: geometry) ?? cgImage
            if let angle = HorizonLeveling.horizonRadians(in: prepared) { angles.append(angle) }
        }
        if loaded == 0 { return .failed(HorizonLevel.unreadableDetail) }
        return HorizonLevel.decide(radians: angles)
    }

    /// `nil` when the request finds no horizon. A thrown request is the same: not a guess.
    private static func horizonRadians(in image: CGImage) -> Double? {
        let request = VNDetectHorizonRequest()
        let handler = VNImageRequestHandler(cgImage: image, orientation: .up, options: [:])
        do {
            try handler.perform([request])
        } catch {
            return nil
        }
        guard let observation = request.results?.first as? VNHorizonObservation else { return nil }
        let angle = Double(observation.angle)
        return angle.isFinite ? angle : nil
    }

    private static func stillImage(url: URL, geometry: [NativeOp]) -> CGImage? {
        guard var image = CIImage(contentsOf: url, options: [.applyOrientationProperty: true]) else { return nil }
        image = image.transformed(by: CGAffineTransform(translationX: -image.extent.origin.x, y: -image.extent.origin.y))
        image = downscale(image, longSide: HorizonLevel.analysisLongSide)
        if !geometry.isEmpty {
            image = FrameRenderer(ops: geometry, sourceSize: image.extent.size).apply(to: image)
        }
        let context = CIContext(options: [.cacheIntermediates: false])
        return context.createCGImage(image, from: image.extent)
    }

    private static func applyingGeometry(_ image: CGImage, ops: [NativeOp]) -> CGImage? {
        guard !ops.isEmpty else { return image }
        var ci = CIImage(cgImage: image)
        ci = ci.transformed(by: CGAffineTransform(translationX: -ci.extent.origin.x, y: -ci.extent.origin.y))
        let rendered = FrameRenderer(ops: ops, sourceSize: ci.extent.size).apply(to: ci)
        let context = CIContext(options: [.cacheIntermediates: false])
        return context.createCGImage(rendered, from: CGRect(origin: .zero, size: rendered.extent.size))
    }

    private static func downscale(_ image: CIImage, longSide: CGFloat) -> CIImage {
        let longest = max(image.extent.width, image.extent.height)
        guard longest > longSide, longest > 0 else { return image }
        let scale = longSide / longest
        return image.transformed(by: CGAffineTransform(scaleX: scale, y: scale))
    }

    private static func resolve(args: [String: JSONValue], project: EditorProject) -> Result<(ids: [UUID], range: EditRange?), EditScopeFailure> {
        var parsed: ParsedEditScope
        switch EditTargetParsing.parse(args: args, legacyKey: nil) {
        case .failure(let error):
            return .failure(error)
        case .success(let value):
            parsed = value
        }
        if parsed.target == nil {
            guard let fallback = project.selectedClipID ?? project.videoClips.first?.id else {
                return .failure(.code("clip_not_found"))
            }
            parsed.legacyID = fallback
        }
        switch EditTargetResolver.resolve(parsed, domain: .video, project: project, omittedMeansAll: false) {
        case .failure(let error):
            return .failure(error)
        case .success(let resolved):
            if resolved.ids.isEmpty { return .failure(.code("clip_not_found")) }
            return .success((resolved.ids, resolved.range))
        }
    }
}
