import AVFoundation
import Foundation

extension EditorViewModel {
    /// `pick_thumbnail`: suggest ranks frames of the edited video; save writes the chosen one to Photos.
    /// Neither action edits the video.
    func executePickThumbnail(_ call: ClientToolCall) async -> ClientToolResult {
        guard let stack = await ensureStack() else { return failure("no_media") }
        if stack.isPhoto { return failure("unsupported_for_photo") }
        let action = call.arguments["action"]?.stringValue ?? "suggest"
        guard action == "suggest" || action == "save" else { return failure("invalid_arguments") }

        let composed: ComposedVideo
        if let current = composedVideo, editStack == stack {
            composed = current
        } else if let fresh = try? await NativeComposer.compose(stack) {
            composed = fresh
        } else {
            return failure("thumbnail_unreadable", output: ["message": .string("Couldn't read the video to pick a frame.")])
        }

        if action == "save" {
            guard let time = call.arguments["time"]?.doubleValue, time.isFinite, time >= 0, time <= composed.duration + 0.05 else {
                return failure("invalid_arguments", output: ["message": .string("save needs time, in project seconds inside the video.")])
            }
            return await saveThumbnail(composed: composed, time: min(time, max(0, composed.duration - 0.01)))
        }

        // Window: the target clip and/or range, in project seconds.
        var start = 0.0, end = composed.duration
        var spans: [MediaClipSpan] = []
        if let project = timelineProject, case .success(let all) = mediaClipSpans(project: project, target: nil) { spans = all }
        switch EditTargetParsing.parse(args: call.arguments, legacyKey: nil) {
        case .failure:
            return failure("invalid_arguments")
        case .success(let parsed):
            if case .clip(let id)? = parsed.target?.kind {
                guard let span = spans.first(where: { $0.clipID == id }) else { return failure("clip_not_found") }
                start = span.projectStart; end = span.projectEnd
            } else if case .track? = parsed.target?.kind {
                return failure("invalid_arguments")
            }
            if let range = parsed.range { start = max(start, range.start); end = min(end, range.end) }
        }
        guard end - start >= 0.2 else {
            return failure("invalid_arguments", output: ["message": .string("That range does not cover any footage.")])
        }

        toolProgress = ToolProgress(label: "Picking thumbnails", startedAt: Date())
        defer { toolProgress = nil }

        // Reuse aesthetics only when the stored index covers the requested window.
        var frames: [ThumbnailPicker.FrameScore] = []
        var usedIndex = false
        if let cached = ThumbnailIndexReuse.scores(
            spans: spans,
            indexes: { MediaIndexStore.indexes(for: $0) },
            pickStart: start,
            pickEnd: end,
            minimum: ThumbnailPicker.suggestionCount
        ) {
            frames = cached
            usedIndex = true
        } else {
            let generator = composed.makeImageGenerator(maxSize: CGSize(width: ThumbnailPicker.analysisLongSide, height: ThumbnailPicker.analysisLongSide))
            let tolerance = CMTime(seconds: 0.1, preferredTimescale: 600)
            generator.requestedTimeToleranceBefore = tolerance
            generator.requestedTimeToleranceAfter = tolerance
            for time in ThumbnailPicker.sampleTimes(start: start, end: end) {
                guard let image = try? await generator.image(at: CMTime(seconds: time, preferredTimescale: 600)).image else { continue }
                let measured = await Task.detached(priority: .userInitiated) { ThumbnailPicker.measure(image, time: time) }.value
                frames.append(measured)
            }
        }
        let ranked = ThumbnailPicker.rank(frames, minSpacing: max(1, (end - start) / 10))
        guard !ranked.picks.isEmpty else {
            if ranked.outcome == .allUtility {
                return failure("thumbnail_all_utility", output: [
                    "message": .string("Aesthetics ran on every sampled frame, and each one was a utility shot (a screen, document, or similar), so none was picked as a cover."),
                    "reason": .string("all_utility"),
                ])
            }
            return failure("thumbnail_no_signal", output: [
                "message": .string("Couldn't score any frame: aesthetics, face quality, and sharpness were all unavailable."),
            ])
        }

        // Inline previews from the edited video, so they match what save writes.
        // A failed frame keeps its slot so the row stays aligned with picks.
        let preview = composed.makeImageGenerator(maxSize: CGSize(width: ThumbnailPicker.thumbnailLongSide, height: ThumbnailPicker.thumbnailLongSide))
        var rendered: [Int: URL] = [:]
        var rows: [JSONValue] = []
        for (n, pick) in ranked.picks.enumerated() {
            if let image = try? await preview.image(at: CMTime(seconds: pick.time, preferredTimescale: 600)).image {
                let url = ThumbnailPicker.thumbnailDirectory().appendingPathComponent("\(UUID().uuidString).jpg")
                if ThumbnailPicker.jpeg(image, to: url) { rendered[n] = url }
            }
            rows.append(.object([
                "rank": .number(Double(n + 1)),
                "time": .number(JSNumber.round3(pick.time)),
                "score": .number(JSNumber.round3(pick.score)),
                "signals": .object(pick.signals.mapValues { .number(JSNumber.round3($0)) }),
            ]))
        }
        let urls = ThumbnailPicker.previewURLs(pickCount: ranked.picks.count, rendered: rendered)
        let jumps = ranked.picks.enumerated().map { n, pick in
            TranscriptJump(label: "#\(n + 1) \(Self.clock(pick.time))", seconds: pick.time)
        }
        messages.append(ChatMessage(role: .system, content: "Thumbnail picks · \(UXCopy.onDevice)", resultThumbnailURLs: urls, jumps: jumps))
        return .success(on: .device, output: [
            "changedVideo": .bool(false),
            "mode": .string(ranked.mode.rawValue),
            "usedMediaIndex": .bool(usedIndex),
            "framesScored": .number(Double(frames.count)),
            "picks": .array(rows),
            "note": .string(ranked.mode == .aesthetics
                ? "Scores are Apple aesthetics overallScore (-1 to 1); utility shots were dropped."
                : "Aesthetics scores need iOS 18. Scores are the mean of face capture quality (when a face was found) and sharpness rank among the sampled frames, 0 to 1."),
        ])
    }

    private func saveThumbnail(composed: ComposedVideo, time: Double) async -> ClientToolResult {
        let generator = composed.makeImageGenerator()
        guard let image = try? await generator.image(at: CMTime(seconds: time, preferredTimescale: 600)).image else {
            return failure("thumbnail_unreadable", output: ["message": .string("Couldn't read that frame.")])
        }
        let url = ThumbnailPicker.thumbnailDirectory().appendingPathComponent("FinalCap-thumbnail-\(Int(time * 1000)).jpg")
        guard ThumbnailPicker.jpeg(image, to: url, quality: 0.95) else { return failure("thumbnail_save_failed") }
        do {
            try await PhotoLibrarySaver.savePhoto(at: url)
        } catch PhotoLibrarySaver.SaveError.notAuthorized {
            return failure("photos_permission_denied", output: ["message": .string("Allow FinalCap to add photos in Settings to save the thumbnail.")])
        } catch {
            return failure("thumbnail_save_failed")
        }
        messages.append(ChatMessage(role: .system, content: "Thumbnail saved to Photos · \(UXCopy.onDevice)", resultThumbnailURLs: [url]))
        return .success(on: .device, output: [
            "changedVideo": .bool(false),
            "saved": .bool(true),
            "time": .number(JSNumber.round3(time)),
            "width": .number(Double(image.width)),
            "height": .number(Double(image.height)),
        ])
    }
}
