import Foundation

extension EditorViewModel {
    /// Scores the open video and applies one `run_edit_plan` (a single undo).
    /// Photos are rejected by the caller before a project is created from them.
    func executeHighlightReel(args: [String: JSONValue]) async -> ClientToolResult {
        guard let project = timelineProject, !project.videoClips.isEmpty else {
            return failure("no_media")
        }
        if editStack?.isPhoto == true {
            return failure("unsupported_for_photo")
        }
        let request: HighlightReel.Request
        switch HighlightReel.request(from: args) {
        case .failure(.invalid(let message)):
            return failure("invalid_arguments", output: ["message": .string(message)])
        case .failure:
            return failure("invalid_arguments")
        case .success(let value):
            request = value
        }
        let parsed: ParsedEditScope
        switch EditTargetParsing.parse(args: args, legacyKey: nil) {
        case .failure:
            return failure("invalid_arguments")
        case .success(let value):
            parsed = value
        }

        let all = sources(in: project)
        guard !all.isEmpty else { return failure("no_media") }
        let scoped: [HighlightReel.Source]
        switch parsed.target?.kind {
        case .track:
            return failure("invalid_arguments", output: [
                "message": .string("A highlight reel scores video clips or the whole project, not an audio track."),
            ])
        case .clip(let id):
            guard let match = all.first(where: { $0.clipID == id }) else {
                return failure("clip_not_found")
            }
            scoped = [match]
        case .project, nil:
            scoped = all
        }

        let scopeStart = scoped.map(\.projectStart).min() ?? 0
        let scopeEnd = scoped.map(\.projectEnd).max() ?? project.durationSeconds
        var windowStart = scopeStart
        var windowEnd = scopeEnd
        if let range = parsed.range {
            windowStart = max(windowStart, range.start)
            windowEnd = min(windowEnd, range.end, project.durationSeconds)
        }
        guard windowEnd - windowStart >= 0.4 else {
            return failure("invalid_arguments", output: [
                "message": .string("That range does not cover any footage."),
            ])
        }
        let window = HighlightReel.Interval(start: windowStart, end: windowEnd)

        toolProgress = ToolProgress(label: "Scoring highlights", startedAt: Date())
        defer { toolProgress = nil }

        var sampled = HighlightReel.Signals()
        var filesFound = false
        var truncated = false
        for source in scoped {
            let overlapStart = max(source.projectStart, window.start)
            let overlapEnd = min(source.projectEnd, window.end)
            guard overlapEnd - overlapStart > 0.2, source.speed > 0 else { continue }
            let sourceStart = source.sourceStart + (overlapStart - source.projectStart) * source.speed
            let sourceEnd = source.sourceStart + (overlapEnd - source.projectStart) * source.speed
            guard let asset = project.asset(source.assetID) else { continue }
            let url = NativeComposer.resolveAssetURL(asset, in: project)
            guard FileManager.default.fileExists(atPath: url.path) else { continue }
            filesFound = true
            let visual = await Task.detached(priority: .userInitiated) {
                await HighlightSampler.analyze(url: url, sourceStart: sourceStart, sourceEnd: sourceEnd)
            }.value
            func map(_ time: Double) -> Double {
                source.projectStart + (time - source.sourceStart) / source.speed
            }
            for sample in visual.samples {
                var copy = sample
                copy.time = map(sample.time)
                if copy.time >= window.start - 0.05, copy.time <= window.end + 0.05 {
                    sampled.samples.append(copy)
                }
            }
            if visual.measured.contains("scenes") {
                sampled.measured.insert("motion")
                sampled.measured.insert("scenes")
                sampled.sceneChanges.append(contentsOf: visual.sceneCuts.map(map).filter {
                    $0 > window.start + 0.05 && $0 < window.end - 0.05
                })
            }
            if visual.measured.contains("faces") { sampled.measured.insert("faces") }
            if visual.measured.contains("audio") { sampled.measured.insert("audio") }
            if visual.truncated { truncated = true }
        }
        if sampled.measured.contains("scenes") {
            sampled.shots = HighlightReel.shots(from: sampled.sceneChanges, covering: window)
        }

        var indexSignals: HighlightReel.Signals?
        for source in scoped {
            guard let raw = MediaIndexCache.index(for: source.assetID),
                  let parsedIndex = HighlightReel.readIndex(raw) else { continue }
            let mapped = HighlightReel.mapIndex(parsedIndex, through: [source], window: window)
            if var combined = indexSignals {
                combined.shots.append(contentsOf: mapped.shots)
                combined.silences.append(contentsOf: mapped.silences)
                combined.blackouts.append(contentsOf: mapped.blackouts)
                combined.measured.formUnion(mapped.measured)
                if mapped.loudnessLufs != nil { combined.loudnessLufs = mapped.loudnessLufs }
                combined.usedMediaIndex = true
                indexSignals = combined
            } else {
                indexSignals = mapped
            }
        }
        if var combined = indexSignals {
            combined.shots.sort { $0.start < $1.start }
            combined.sceneChanges = combined.shots.map(\.start).filter { $0 > window.start + 0.05 }
            indexSignals = combined
        }
        let merged = HighlightReel.merge(sampled: sampled, index: indexSignals)
        if merged.measured.isEmpty {
            if !filesFound && indexSignals == nil {
                return failure("highlight_unreadable", output: [
                    "message": .string("Couldn't read the footage to score a highlight reel."),
                ])
            }
            return failure("highlight_no_signal", output: [
                "message": .string("Couldn't score highlights: motion, faces, audio energy, and scene changes were unavailable."),
            ])
        }

        let boundaries = scoped.map(\.projectStart).filter { $0 > window.start + 0.05 && $0 < window.end - 0.05 }
        let selection: HighlightReel.Selection
        switch HighlightReel.select(merged, window: window, request: request, boundaries: boundaries) {
        case .failure(.noSignal):
            return failure("highlight_no_signal", output: [
                "message": .string("Couldn't score highlights: motion, faces, audio energy, and scene changes were unavailable."),
            ])
        case .failure(.invalid(let message)):
            return failure("invalid_arguments", output: ["message": .string(message)])
        case .failure:
            return failure("highlight_no_signal")
        case .success(let value):
            selection = value
        }

        let assembly: HighlightReel.Assembly
        switch HighlightReel.assemble(
            selection, scoped: scoped, all: all, window: window,
            fullDuration: project.durationSeconds, targetSeconds: request.targetSeconds,
            measured: merged.measured, indexUsed: merged.usedMediaIndex,
            loudness: merged.loudnessLufs, truncated: truncated, hasAudioTracks: !project.audioTracks.isEmpty) {
        case .failure(.tooManyClips):
            return failure("highlight_too_many_clips", output: [
                "message": .string("This timeline has too many clips to rebuild as one undo. Ask for one clip."),
            ])
        case .failure(.noSignal):
            return failure("highlight_no_signal", output: [
                "message": .string("Couldn't turn the scored moments into cuts."),
            ])
        case .failure(.invalid(let message)):
            return failure("invalid_arguments", output: ["message": .string(message)])
        case .success(let value):
            assembly = value
        }

        if !assembly.edited {
            return .success(on: .device, output: reelOutput(assembly: assembly, measured: merged.measured, indexUsed: merged.usedMediaIndex))
        }

        var planned = await executeEditPlan(args: assembly.planArguments)
        guard planned.ok else { return planned }
        var output = planned.output ?? [:]
        for (key, value) in reelOutput(assembly: assembly, measured: merged.measured, indexUsed: merged.usedMediaIndex) {
            output[key] = value
        }
        planned.output = output
        return planned
    }

    private func sources(in project: EditorProject) -> [HighlightReel.Source] {
        let layout = project.layout
        return project.videoClips.compactMap { clip in
            guard let asset = project.asset(clip.assetID),
                  let entry = layout.first(where: { $0.clipID == clip.id }) else { return nil }
            return HighlightReel.Source(
                clipID: clip.id, assetID: clip.assetID,
                projectStart: entry.start.seconds, projectEnd: entry.end.seconds,
                sourceStart: clip.sourceStart.seconds, sourceEnd: clip.sourceEnd.seconds,
                speed: clip.speed, assetDuration: asset.duration.seconds)
        }
    }

    private func reelOutput(assembly: HighlightReel.Assembly, measured: Set<String>, indexUsed: Bool) -> [String: JSONValue] {
        let moments: [JSONValue] = assembly.moments.map { moment in
            .object([
                "start": .number(HighlightReel.round3(moment.start)),
                "end": .number(HighlightReel.round3(moment.end)),
                "score": .number(HighlightReel.round3(moment.score)),
                "reasons": .array(moment.reasons.map { .string($0) }),
            ])
        }
        return [
            "summary": .string(assembly.summary),
            "moments": .array(moments),
            "edited": .bool(assembly.edited),
            "outputSeconds": .number(HighlightReel.round3(assembly.outputSeconds)),
            "crossfadeSeconds": .number(HighlightReel.round3(assembly.crossfade)),
            "order": .string(assembly.order.rawValue),
            "signals": .array(measured.sorted().map { .string($0) }),
            "usedMediaIndex": .bool(indexUsed),
        ]
    }
}
