import Foundation

/// AI timeline tools — the device executor for the server contract in
/// `src/server/iosTimelineTools.js` (landed on main; gated server-side by
/// TIMELINE_TOOLS_MIN_BUILD, flipped to this build when the executor ships).
///
/// Every tool maps onto the SAME `ProjectCommand` layer the timeline UI uses, is
/// validated against the live project, and answers with the contract result shape:
/// success → output { projectRevision, affectedClipIds?, createdClipId? /
/// createdTrackId?, duration, videoClipCount, audioTrackCount, project }.
/// Mutations honour `expectedRevision` (stale plan → `project_revision_conflict`
/// with the current revision, nothing applied) and `idempotencyKey` (a retried
/// call with the same key returns the original result and applies nothing twice).
/// Error codes are the contract's stable set; never paths or exception text.
enum TimelineTools {
    static let names: Set<String> = [
        "get_project_timeline", "list_project_assets", "get_clip_details",
        "get_audio_track_details", "get_project_info", "get_project_duration",
        "append_video_clips", "insert_video_clip", "reorder_video_clips",
        "split_video_clip", "trim_video_clip", "remove_video_clip",
        "duplicate_video_clip", "set_clip_speed", "set_clip_effect",
        "set_clip_original_audio", "set_clip_transition", "create_audio_track",
        "add_audio_clip", "move_audio_clip", "trim_audio_clip", "remove_audio_clip",
        "set_audio_clip_volume", "set_audio_track_volume", "mute_audio_track",
        "set_audio_clip_fade", "loop_audio_clip", "apply_audio_ducking",
        "set_project_canvas", "batch_timeline_edits", "run_edit_plan", "make_highlight_reel",
        "select_timeline_clip", "seek_playhead", BeatSync.toolName,
    ]

    static let inspectionNames: Set<String> = [
        "get_project_timeline", "list_project_assets", "get_clip_details",
        "get_audio_track_details", "get_project_info", "get_project_duration",
    ]
}

extension EditorViewModel {
    // MARK: Argument helpers (landed contract: camelCase keys)

    private func argID(_ args: [String: JSONValue], _ key: String) -> UUID? {
        args[key]?.stringValue.flatMap(UUID.init(uuidString:))
    }
    private func argNum(_ args: [String: JSONValue], _ key: String) -> Double? { args[key]?.doubleValue }
    private func argInt(_ args: [String: JSONValue], _ key: String) -> Int? { args[key]?.doubleValue.map(Int.init) }

    func failure(_ code: String, output: [String: JSONValue] = [:]) -> ClientToolResult {
        var result = ClientToolResult.failure(code, on: .device)
        if !output.isEmpty { result.output = output }
        return result
    }

    /// Contract-shaped success: revision, created/modified ids, durations, summary.
    func contractSuccess(_ project: EditorProject, affected: [UUID] = [], createdClip: UUID? = nil,
                                 createdTrack: UUID? = nil, extra: [String: JSONValue] = [:]) -> ClientToolResult {
        .success(on: .device, output: TimelineMutationState.successOutput(
            project: project, affected: affected, createdClip: createdClip, createdTrack: createdTrack, extra: extra))
    }

    // MARK: Entry point

    func executeTimelineTool(_ call: ClientToolCall) async -> ClientToolResult {
        let tool = call.name
        let args = call.arguments
        if tool == HighlightReel.toolName, editStack?.isPhoto == true {
            return failure("unsupported_for_photo")
        }
        guard await ensureTimelineProject() != nil, let project = timelineProject else {
            return failure("no_media")
        }

        if TimelineTools.inspectionNames.contains(tool) {
            return inspection(tool, args: args, project: project)
        }
        // View state, not an edit: no revision gate, no idempotency, no undo entry.
        if tool == "seek_playhead" {
            guard let seconds = argNum(args, "seconds"), seconds.isFinite, seconds >= 0 else {
                return failure("invalid_arguments")
            }
            let playhead = seekPlayhead(to: seconds)
            return .success(on: .device, output: [
                "playheadSeconds": .number((playhead * 1000).rounded() / 1000),
                "projectRevision": .number(Double(project.revision)),
            ])
        }

        // Idempotency: a retried mutation with a known key replays its result.
        let idempotencyKey = args["idempotencyKey"]?.stringValue
        if let idempotencyKey, let cached = timelineIdempotencyCache[idempotencyKey] {
            return cached
        }
        // Revision gate: a plan made against an older project changes nothing.
        if let expected = argInt(args, "expectedRevision"), expected != project.revision {
            return failure("project_revision_conflict", output: TimelineMutationState.conflictOutput(project: project))
        }

        let result: ClientToolResult
        if tool == "run_edit_plan" {
            result = await executeEditPlan(args: args)
        } else if tool == BeatSync.toolName {
            result = await executeBeatSync(args: args)
        } else if tool == HighlightReel.toolName {
            result = await executeHighlightReel(args: args)
        } else if tool == "batch_timeline_edits" {
            result = await executeBatch(args: args, project: project)
        } else if tool == "apply_audio_ducking" {
            result = await executeDucking(args: args, project: project)
        } else if tool == "set_audio_clip_fade" {
            // One tool, up to two commands (fade in / fade out are independent).
            if let commands = fadeCommands(args: args) {
                var affected: [UUID] = []
                var failedCode: String?
                for command in commands {
                    if let r = await performTimelineCommand(command) { affected.append(contentsOf: r.affectedIDs) }
                    else { failedCode = lastError ?? "invalid_arguments"; break }
                }
                if let failedCode { result = failure(failedCode) }
                else if let updated = timelineProject { result = contractSuccess(updated, affected: affected) }
                else { result = failure("no_media") }
            } else {
                result = failure("invalid_arguments")
            }
        } else if tool == "add_audio_clip" {
            result = await executeAddAudioClip(args: args, project: project)
        } else if tool == "append_video_clips" {
            result = await executeAppendClips(args: args, project: project)
        } else if let mapping = commandFor(tool: tool, args: args, project: project) {
            switch mapping {
            case .success(let cmd):
                if let performed = await performTimelineCommand(cmd), let updated = timelineProject {
                    let isTrackCreate = tool == "create_audio_track"
                    result = contractSuccess(updated, affected: performed.affectedIDs,
                                             createdClip: isTrackCreate ? nil : performed.createdID,
                                             createdTrack: isTrackCreate ? performed.createdID : nil)
                } else {
                    result = failure(lastError ?? "invalid_arguments")
                }
            case .failure(let code):
                result = failure(code)
            }
        } else {
            result = failure("unsupported_on_device")
        }

        if let idempotencyKey, result.ok {
            if timelineIdempotencyCache.count > 128 { timelineIdempotencyCache.removeAll() }
            timelineIdempotencyCache[idempotencyKey] = result
        }
        return result
    }

    // MARK: Inspection

    private func inspection(_ tool: String, args: [String: JSONValue], project: EditorProject) -> ClientToolResult {
        switch tool {
        case "get_project_duration":
            return contractSuccess(project)
        case "get_project_info":
            return contractSuccess(project, extra: [
                "projectId": .string(project.id.uuidString),
                "canvas": .object(["width": .number(Double(project.canvas.width)), "height": .number(Double(project.canvas.height))]),
                "selectedClipId": project.selectedClipID.map { .string($0.uuidString) } ?? .null,
            ])
        case "list_project_assets":
            let typeFilter = args["type"]?.stringValue
            let assets = project.assets.filter { typeFilter == nil || $0.mediaType.rawValue == typeFilter }
            return contractSuccess(project, extra: [
                "assets": .array(assets.map { asset in
                    .object([
                        "id": .string(asset.id.uuidString),
                        "type": .string(asset.mediaType.rawValue),
                        "label": .string(asset.name),
                        "duration": .number((asset.duration.seconds * 1000).rounded() / 1000),
                        "hasAudio": .bool(asset.hasAudio),
                    ])
                }),
            ])
        case "get_project_timeline":
            let startIndex = max(0, argInt(args, "startIndex") ?? 0)
            let maxClips = min(100, max(1, argInt(args, "maxClips") ?? 40))
            let includeAudio = args["includeAudioClips"]?.boolValue ?? true
            let layout = project.layout
            let page = Array(project.videoClips.dropFirst(startIndex).prefix(maxClips))
            return contractSuccess(project, extra: [
                "totalVideoClips": .number(Double(project.videoClips.count)),
                "truncated": .bool(startIndex + page.count < project.videoClips.count),
                "videoClips": .array(page.map { clip in
                    let entry = layout.first { $0.clipID == clip.id }
                    return .object([
                        "id": .string(clip.id.uuidString),
                        "assetId": .string(clip.assetID.uuidString),
                        "timelineStart": .number(entry?.start.seconds ?? 0),
                        "sourceStart": .number(clip.sourceStart.seconds),
                        "sourceEnd": .number(clip.sourceEnd.seconds),
                        "speed": .number(clip.speed),
                        "originalAudioEnabled": .bool(clip.originalAudioEnabled),
                        "transitionOut": .string(clip.transitionOut.kind.rawValue),
                    ])
                }),
                "audioTracks": .array(project.audioTracks.map { track in
                    var obj: [String: JSONValue] = [
                        "id": .string(track.id.uuidString),
                        "label": .string(track.name),
                        "kind": .string(track.kind.rawValue),
                        "volume": .number(track.gain),
                        "muted": .bool(track.muted),
                        "clipCount": .number(Double(track.clips.count)),
                    ]
                    if includeAudio {
                        obj["clips"] = .array(track.clips.map { clip in
                            .object([
                                "id": .string(clip.id.uuidString),
                                "assetId": .string(clip.assetID.uuidString),
                                "timelineStart": .number(clip.timelineStart.seconds),
                                "sourceStart": .number(clip.sourceStart.seconds),
                                "sourceDuration": .number(clip.sourceDuration.seconds),
                                "gain": .number(clip.gain),
                                "fadeIn": .number(clip.fadeIn),
                                "fadeOut": .number(clip.fadeOut),
                                "loop": .bool(clip.loop),
                            ])
                        })
                    }
                    return .object(obj)
                }),
            ])
        case "get_clip_details":
            guard let id = argID(args, "clipId"), let clip = project.clip(id) else { return failure("clip_not_found") }
            let entry = project.layout(for: id)
            return contractSuccess(project, extra: [
                "clip": .object([
                    "id": .string(clip.id.uuidString),
                    "assetId": .string(clip.assetID.uuidString),
                    "timelineStart": .number(entry?.start.seconds ?? 0),
                    "timelineEnd": .number(entry?.end.seconds ?? 0),
                    "sourceStart": .number(clip.sourceStart.seconds),
                    "sourceEnd": .number(clip.sourceEnd.seconds),
                    "speed": .number(clip.speed),
                    "originalAudioEnabled": .bool(clip.originalAudioEnabled),
                    "originalAudioGain": .number(clip.audioGain),
                    "effectCount": .number(Double(clip.effects.count)),
                    "transitionOut": .string(clip.transitionOut.kind.rawValue),
                    "transitionDuration": .number(clip.transitionOut.duration.seconds),
                ]),
            ])
        case "get_audio_track_details":
            guard let id = argID(args, "trackId"), let track = project.audioTrack(id) else { return failure("audio_track_not_found") }
            return contractSuccess(project, extra: [
                "track": .object([
                    "id": .string(track.id.uuidString),
                    "label": .string(track.name),
                    "kind": .string(track.kind.rawValue),
                    "volume": .number(track.gain),
                    "muted": .bool(track.muted),
                    "clips": .array(track.clips.map { clip in
                        .object([
                            "id": .string(clip.id.uuidString),
                            "assetId": .string(clip.assetID.uuidString),
                            "timelineStart": .number(clip.timelineStart.seconds),
                            "sourceStart": .number(clip.sourceStart.seconds),
                            "sourceDuration": .number(clip.sourceDuration.seconds),
                            "gain": .number(clip.gain),
                            "muted": .bool(clip.muted),
                            "fadeIn": .number(clip.fadeIn),
                            "fadeOut": .number(clip.fadeOut),
                            "loop": .bool(clip.loop),
                        ])
                    }),
                ]),
            ])
        default:
            return failure("unsupported_on_device")
        }
    }

    // MARK: Tool → command mapping (single source for direct calls AND batches)

    enum CommandMapping {
        case success(ProjectCommand)
        case failure(String)
    }

    func commandFor(tool: String, args: [String: JSONValue], project: EditorProject) -> CommandMapping? {
        switch tool {
        case "insert_video_clip":
            guard let asset = argID(args, "assetId"), let index = argInt(args, "atIndex") else { return .failure("invalid_arguments") }
            return .success(.insertVideoClip(assetID: asset, atIndex: index,
                                             sourceStart: argNum(args, "sourceStart"), sourceEnd: argNum(args, "sourceEnd")))
        case "reorder_video_clips":
            let raw = args["orderedClipIds"]?.arrayValue ?? []
            let ids = raw.compactMap { $0.stringValue.flatMap(UUID.init(uuidString:)) }
            guard ids.count == raw.count, !ids.isEmpty else { return .failure("invalid_arguments") }
            return .success(.reorderVideoClips(orderedIDs: ids))
        case "split_video_clip":
            guard let id = argID(args, "clipId"), let at = argNum(args, "atProjectTime") else { return .failure("invalid_arguments") }
            return .success(.splitVideoClip(clipID: id, atProjectTime: at))
        case "trim_video_clip":
            guard let id = argID(args, "clipId"), let start = argNum(args, "sourceStart"), let end = argNum(args, "sourceEnd") else { return .failure("invalid_arguments") }
            return .success(.trimVideoClip(clipID: id, sourceStart: start, sourceEnd: end))
        case "remove_video_clip":
            guard let id = argID(args, "clipId") else { return .failure("invalid_arguments") }
            return .success(.removeVideoClip(clipID: id))
        case "duplicate_video_clip":
            guard let id = argID(args, "clipId") else { return .failure("invalid_arguments") }
            return .success(.duplicateVideoClip(clipID: id))
        case "set_clip_speed":
            guard let speed = argNum(args, "speed") else { return .failure("invalid_arguments") }
            return scopedCommand(args: args, legacyKey: "clipId", domain: .video, project: project, omittedMeansAll: false) { resolved in
                if resolved.range == nil, resolved.ids.count == 1 {
                    return .setVideoClipSpeed(clipID: resolved.ids[0], speed: speed)
                }
                return .editVideoRange(clipIDs: resolved.ids, range: resolved.range, change: .speed(speed))
            }
        case "set_clip_effect":
            guard let effectObject = args["effect"]?.objectValue else { return .failure("invalid_arguments") }
            let clear = effectObject["kind"]?.stringValue == "clear"
            let effect = clear ? nil : clipEffect(from: effectObject)
            if !clear, effect == nil { return .failure("invalid_arguments") }
            return scopedCommand(args: args, legacyKey: "clipId", domain: .video, project: project, omittedMeansAll: true) { resolved in
                if resolved.range == nil, resolved.ids.count == 1 {
                    return clear
                        ? .clearClipEffects(clipID: resolved.ids[0])
                        : .applyClipEffect(clipID: resolved.ids[0], effect: effect!)
                }
                if resolved.range == nil, resolved.ids.count == project.videoClips.count {
                    return clear
                        ? .clearClipEffects(clipID: nil)
                        : .applyClipEffect(clipID: nil, effect: effect!)
                }
                return clear
                    ? .editVideoRange(clipIDs: resolved.ids, range: resolved.range, change: .clearEffects)
                    : .editVideoRange(clipIDs: resolved.ids, range: resolved.range, change: .effect(effect!))
            }
        case "set_clip_original_audio":
            return scopedCommand(args: args, legacyKey: "clipId", domain: .video, project: project, omittedMeansAll: false) { resolved in
                if resolved.range == nil, resolved.ids.count == 1 {
                    let id = resolved.ids[0]
                    let current = project.clip(id)
                    return .setVideoClipOriginalAudio(
                        clipID: id,
                        enabled: args["enabled"]?.boolValue ?? current?.originalAudioEnabled ?? true,
                        gain: argNum(args, "gain"))
                }
                return .editVideoRange(
                    clipIDs: resolved.ids, range: resolved.range,
                    change: .originalAudio(enabled: args["enabled"]?.boolValue, gain: argNum(args, "gain")))
            }
        case "set_clip_transition":
            guard let id = argID(args, "clipId"), let kindName = args["kind"]?.stringValue else { return .failure("invalid_arguments") }
            let kind: TransitionKind = switch kindName {
            case "cross_dissolve": .crossDissolve
            case "fade_through_black": .fadeThroughBlack
            default: .cut
            }
            return .success(.setVideoClipTransition(clipID: id, transition: TransitionSpec(kind: kind, duration: .seconds(argNum(args, "duration") ?? 0))))
        case "create_audio_track":
            let kind: AudioTrackKind = switch args["kind"]?.stringValue {
            case "music": .music
            case "voiceover": .voiceover
            case "effects": .effects
            default: .other
            }
            return .success(.createAudioTrack(name: args["label"]?.stringValue ?? "Audio", kind: kind))
        case "move_audio_clip":
            guard let id = argID(args, "clipId"), let start = argNum(args, "timelineStart") else { return .failure("invalid_arguments") }
            return .success(.moveAudioClip(clipID: id, toTrackID: argID(args, "toTrackId"), timelineStart: start))
        case "trim_audio_clip":
            guard let id = argID(args, "clipId"), let start = argNum(args, "sourceStart"), let length = argNum(args, "sourceDuration") else { return .failure("invalid_arguments") }
            return .success(.trimAudioClip(clipID: id, sourceStart: start, sourceDuration: length))
        case "remove_audio_clip":
            guard let id = argID(args, "clipId") else { return .failure("invalid_arguments") }
            return .success(.removeAudioClip(clipID: id))
        case "set_audio_clip_volume":
            guard let volume = argNum(args, "volume") else { return .failure("invalid_arguments") }
            return scopedCommand(args: args, legacyKey: "clipId", domain: .audioClip, project: project, omittedMeansAll: false) { resolved in
                if resolved.range == nil, resolved.ids.count == 1 {
                    return .setAudioClipVolume(clipID: resolved.ids[0], gain: volume)
                }
                return .editAudioClipRange(clipIDs: resolved.ids, range: resolved.range, change: .gain(volume))
            }
        case "set_audio_track_volume":
            guard let volume = argNum(args, "volume") else { return .failure("invalid_arguments") }
            return scopedCommand(args: args, legacyKey: "trackId", domain: .audioTrack, project: project, omittedMeansAll: false) { resolved in
                if resolved.range == nil, resolved.ids.count == 1 {
                    return .setAudioTrackVolume(trackID: resolved.ids[0], gain: volume)
                }
                return .editAudioTrackRange(trackIDs: resolved.ids, range: resolved.range, change: .gain(volume))
            }
        case "mute_audio_track":
            return scopedCommand(args: args, legacyKey: "trackId", domain: .audioTrack, project: project, omittedMeansAll: false) { resolved in
                let muted = args["muted"]?.boolValue ?? true
                if resolved.range == nil, resolved.ids.count == 1 {
                    return .setAudioTrackMuted(trackID: resolved.ids[0], muted: muted)
                }
                return .editAudioTrackRange(trackIDs: resolved.ids, range: resolved.range, change: .muted(muted))
            }
        case "loop_audio_clip":
            guard let id = argID(args, "clipId") else { return .failure("invalid_arguments") }
            return .success(.loopAudioClip(clipID: id, repeatUntil: argNum(args, "repeatUntil")))
        case "select_timeline_clip":
            // Omitted clipId clears both selections (the same command a deselect uses).
            guard args["clipId"] != nil else { return .success(.selectClip(clipID: nil)) }
            guard let id = argID(args, "clipId") else { return .failure("invalid_arguments") }
            return .success(.selectClip(clipID: id))
        case "set_project_canvas":
            guard let width = argNum(args, "width"), let height = argNum(args, "height") else { return .failure("invalid_arguments") }
            return .success(.setCanvas(width: Int(width), height: Int(height), fit: nil))
        default:
            return nil
        }
    }

    private func clipEffect(from effect: [String: JSONValue]) -> ClipEffect? {
        switch effect["kind"]?.stringValue {
        case "color_controls":
            return .colorControls(brightness: effect["brightness"]?.doubleValue ?? 0,
                                  contrast: effect["contrast"]?.doubleValue ?? 1,
                                  saturation: effect["saturation"]?.doubleValue ?? 1)
        case "hue":
            return (effect["degrees"]?.doubleValue).map { .hue(degrees: $0) }
        case "color_filter":
            guard let filter = effect["filter"]?.stringValue else { return nil }
            return .colorFilter(filter: filter, intensity: effect["intensity"]?.doubleValue ?? 1)
        case "crop":
            guard let x = effect["x"]?.doubleValue, let y = effect["y"]?.doubleValue,
                  let w = effect["width"]?.doubleValue, let h = effect["height"]?.doubleValue else { return nil }
            return .crop(x: Int(x), y: Int(y), width: Int(w), height: Int(h))
        case "rotate":
            return (effect["degrees"]?.doubleValue).map { .rotate(degrees: $0) }
        case "level_horizon":
            guard let radians = effect["radians"]?.doubleValue, radians.isFinite else { return nil }
            return .levelHorizon(radians: radians)
        case "flip_horizontal": return .flipHorizontal
        case "flip_vertical": return .flipVertical
        default: return nil
        }
    }

    /// Resolve target/range (or the legacy id) and build one command. A missing
    /// scope is `invalid_arguments` unless `omittedMeansAll` (set_clip_effect).
    private func scopedCommand(
        args: [String: JSONValue], legacyKey: String, domain: EditDomain, project: EditorProject,
        omittedMeansAll: Bool, make: (ResolvedEditScope) -> ProjectCommand
    ) -> CommandMapping {
        switch EditTargetParsing.parse(args: args, legacyKey: legacyKey) {
        case .failure(let error): return .failure(error.code)
        case .success(let parsed):
            switch EditTargetResolver.resolve(parsed, domain: domain, project: project, omittedMeansAll: omittedMeansAll) {
            case .failure(let error): return .failure(error.code)
            case .success(let resolved): return .success(make(resolved))
            }
        }
    }

    private func fadeCommands(args: [String: JSONValue]) -> [ProjectCommand]? {
        guard let id = argID(args, "clipId") else { return nil }
        var commands: [ProjectCommand] = []
        if let fadeIn = argNum(args, "fadeIn") { commands.append(.setAudioFade(clipID: id, isIn: true, duration: fadeIn)) }
        if let fadeOut = argNum(args, "fadeOut") { commands.append(.setAudioFade(clipID: id, isIn: false, duration: fadeOut)) }
        return commands.isEmpty ? nil : commands
    }

    // MARK: Multi-step tools

    private func executeAppendClips(args: [String: JSONValue], project: EditorProject) async -> ClientToolResult {
        guard let items = args["clips"]?.arrayValue, !items.isEmpty, items.count <= 20 else {
            return failure("invalid_arguments")
        }
        var last: ProjectCommandResult?
        for item in items {
            guard let obj = item.objectValue, let asset = obj["assetId"]?.stringValue.flatMap(UUID.init(uuidString:)) else {
                return failure("invalid_arguments")
            }
            guard let r = await performTimelineCommand(.appendVideoClip(
                assetID: asset, sourceStart: obj["sourceStart"]?.doubleValue, sourceEnd: obj["sourceEnd"]?.doubleValue)) else {
                return failure(lastError ?? "invalid_source_range")
            }
            last = r
        }
        guard let updated = timelineProject else { return failure("no_media") }
        return contractSuccess(updated, affected: last?.affectedIDs ?? [], createdClip: last?.createdID)
    }

    private func executeAddAudioClip(args: [String: JSONValue], project: EditorProject) async -> ClientToolResult {
        guard let asset = argID(args, "assetId"), let start = argNum(args, "timelineStart") else {
            return failure("invalid_arguments")
        }
        var trackID = argID(args, "trackId")
        if trackID == nil {
            trackID = timelineProject?.audioTracks.first(where: { $0.kind == .music })?.id
            if trackID == nil {
                trackID = await performTimelineCommand(.createAudioTrack(name: "Music", kind: .music))?.createdID
            }
        }
        guard let trackID else { return failure("audio_track_not_found") }
        guard let r = await performTimelineCommand(.insertAudioClip(
            trackID: trackID, assetID: asset, timelineStart: start,
            sourceStart: argNum(args, "sourceStart"), sourceDuration: argNum(args, "sourceDuration"),
            gain: argNum(args, "gain"), loop: args["loop"]?.boolValue ?? false,
            repeatUntil: argNum(args, "repeatUntil"))) else {
            return failure(lastError ?? "invalid_arguments")
        }
        guard let updated = timelineProject else { return failure("no_media") }
        return contractSuccess(updated, affected: r.affectedIDs, createdClip: r.createdID)
    }

    /// Beat sync is one undo: analysis plus every snap commits together, or not at all.
    private func executeBeatSync(args: [String: JSONValue]) async -> ClientToolResult {
        guard var stack = editStack else { return failure("no_media") }
        let transaction: PlanTransaction
        do {
            transaction = try stack.openPlanTransaction()
        } catch {
            return failure("no_media")
        }
        var working = transaction.working
        switch await BeatSyncSession.apply(arguments: args, project: &working) {
        case .failure(let code, let message):
            return failure(code, output: ["message": .string(message), "changed": .bool(false)])
        case .success(let info):
            if info["changed"]?.boolValue == true {
                var committed = transaction
                committed.working = working
                stack.commitPlanTransaction(committed)
                commitEdit(stack)
                saveTimelineProject()
                await refreshPreview()
            }
            guard let updated = timelineProject else { return failure("no_media") }
            return contractSuccess(updated, extra: info)
        }
    }

    /// Ordered plan: resolve `$stepId.field`, apply every step on one working
    /// copy, then commit a single undo. A failure drops the copy.
    func executeEditPlan(args: [String: JSONValue]) async -> ClientToolResult {
        let parsed = EditPlan.parseSteps(args)
        let steps: [EditPlanStep]
        switch parsed {
        case .failure(let error):
            return failure("invalid_arguments", output: ["message": .string(error.text)])
        case .success(let value):
            steps = value
        }
        guard var stack = editStack else { return failure("no_media") }
        let transaction: PlanTransaction
        do {
            transaction = try stack.openPlanTransaction()
        } catch {
            return failure("no_media")
        }
        var workspace = transaction
        var outputs: [String: [String: JSONValue]] = [:]
        let allIDs = Set(steps.map(\.id))
        var prior: Set<String> = []
        var stepRows: [JSONValue] = []
        var blurChecks: [JSONValue] = []
        for (index, step) in steps.enumerated() {
            toolProgress = ToolProgress(
                label: Self.label(for: step.tool),
                startedAt: toolProgress?.startedAt ?? Date(),
                step: index + 1,
                stepCount: steps.count
            )
            let resolved: [String: JSONValue]
            do {
                resolved = try EditPlan.resolveObject(step.arguments, outputs: outputs, priorIDs: prior, allIDs: allIDs)
            } catch let error as EditPlanError {
                return planStepFailure(index: index, count: steps.count, step: step, code: "invalid_arguments", message: error.text)
            } catch {
                return planStepFailure(index: index, count: steps.count, step: step, code: "invalid_arguments", message: "bad step reference")
            }
            if step.tool == HorizonLevel.toolName {
                switch await HorizonLeveling.plan(args: resolved, project: workspace.working) {
                case .failure(let code):
                    return planStepFailure(index: index, count: steps.count, step: step, code: code, message: code)
                case .failed(let output):
                    let detail = output["detail"]?.stringValue ?? "failed"
                    return planStepFailure(index: index, count: steps.count, step: step, code: "failed", message: detail)
                case .skipped(let output):
                    outputs[step.id] = output
                    prior.insert(step.id)
                    stepRows.append(.object([
                        "id": .string(step.id),
                        "tool": .string(step.tool),
                        "ok": .bool(true),
                        "output": .object(output),
                    ]))
                    continue
                case .commands(let commands, let output):
                    var affected: [UUID] = []
                    do {
                        for command in commands {
                            let applied = try workspace.apply(command)
                            affected.append(contentsOf: applied.affectedIDs)
                        }
                    } catch let error as ProjectCommandError {
                        return planStepFailure(index: index, count: steps.count, step: step, code: error.code, message: error.code)
                    } catch {
                        return planStepFailure(index: index, count: steps.count, step: step, code: "invalid_arguments", message: "invalid_arguments")
                    }
                    var recorded = output
                    recorded["affectedClipIds"] = .array(affected.map { .string($0.uuidString) })
                    outputs[step.id] = recorded
                    prior.insert(step.id)
                    stepRows.append(.object([
                        "id": .string(step.id),
                        "tool": .string(step.tool),
                        "ok": .bool(true),
                        "output": .object(recorded),
                    ]))
                    continue
                }
            }
            if step.tool == BeatSync.toolName {
                var working = workspace.working
                switch await BeatSyncSession.apply(arguments: resolved, project: &working) {
                case .failure(let code, let message):
                    return planStepFailure(index: index, count: steps.count, step: step, code: code, message: message)
                case .success(let info):
                    workspace.working = working
                    outputs[step.id] = info
                    prior.insert(step.id)
                    stepRows.append(.object([
                        "id": .string(step.id),
                        "tool": .string(step.tool),
                        "ok": .bool(true),
                        "output": .object(info),
                    ]))
                    continue
                }
            }
            let built = await planCommands(tool: step.tool, args: resolved, project: workspace.working)
            let commands: [ProjectCommand]
            switch built {
            case .success(let value):
                if value.isEmpty {
                    return planStepFailure(index: index, count: steps.count, step: step, code: "invalid_arguments", message: "nothing to apply")
                }
                commands = value
            case .failure(let code):
                return planStepFailure(index: index, count: steps.count, step: step, code: code, message: code)
            }
            var faceCheck: JSONValue?
            if let blur = FaceBlurScope.resolve(
                tool: step.tool, args: resolved, project: workspace.working, canvas: projectCanvasForParser(workspace.working)
            ) {
                faceCheck = await measureFaceBlur(project: workspace.working, windows: blur.windows, keep: blur.keep)
            }
            var affected: [UUID] = []
            var created: [UUID] = []
            var last = ProjectCommandResult()
            do {
                for command in commands {
                    last = try workspace.apply(command)
                    affected.append(contentsOf: last.affectedIDs)
                    if let id = last.createdID { created.append(id) }
                }
            } catch let error as ProjectCommandError {
                return planStepFailure(index: index, count: steps.count, step: step, code: error.code, message: error.code)
            } catch let error as EditorProject.ValidationError {
                let code = error.codes.first ?? "invalid_arguments"
                return planStepFailure(index: index, count: steps.count, step: step, code: code, message: code)
            } catch {
                return planStepFailure(index: index, count: steps.count, step: step, code: "invalid_arguments", message: "invalid_arguments")
            }
            last.affectedIDs = affected
            if let id = created.last { last.createdID = id }
            var fields = EditPlan.outputFields(
                tool: step.tool, arguments: resolved, result: last, project: workspace.working, createdIDs: created)
            if let faceCheck {
                fields["faceCheck"] = faceCheck
                if let note = faceCheck["note"] { fields["note"] = note }
                blurChecks.append(faceCheck)
            }
            outputs[step.id] = fields
            prior.insert(step.id)
            stepRows.append(.object([
                "id": .string(step.id),
                "tool": .string(step.tool),
                "ok": .bool(true),
                "output": .object(fields),
            ]))
        }
        stack.commitPlanTransaction(workspace)
        commitEdit(stack)
        saveTimelineProject()
        await refreshPreview()
        guard let updated = timelineProject else { return failure("no_media") }
        let createdIDs = outputs.values.compactMap { $0["createdClipId"]?.stringValue.flatMap(UUID.init(uuidString:)) }
        let affectedIDs = outputs.values.flatMap { row -> [UUID] in
            row["affectedClipIds"]?.arrayValue?.compactMap { $0.stringValue.flatMap(UUID.init(uuidString:)) } ?? []
        }
        var extra: [String: JSONValue] = ["steps": .array(stepRows)]
        if blurChecks.count == 1 {
            extra["faceCheck"] = blurChecks[0]
            if let note = blurChecks[0]["note"] { extra["note"] = note }
        } else if !blurChecks.isEmpty {
            extra["faceChecks"] = .array(blurChecks)
            let notes = blurChecks.compactMap { $0["note"]?.stringValue }
            if !notes.isEmpty { extra["note"] = .string(notes.joined(separator: " ")) }
        }
        return contractSuccess(updated, affected: affectedIDs, createdClip: createdIDs.last, extra: extra)
    }

    private func planStepFailure(index: Int, count: Int, step: EditPlanStep, code: String, message: String) -> ClientToolResult {
        let reported = code == "unsupported_on_device" ? "invalid_arguments" : code
        return failure(reported, output: [
            "message": .string(EditPlan.failureDetail(index: index, count: count, id: step.id, tool: step.tool, message: message)),
            "failedStepIndex": .number(Double(index)),
            "failedStepId": .string(step.id),
            "failedStepTool": .string(step.tool),
            "stepError": .string(code),
        ])
    }

    private enum PlanBuild {
        case success([ProjectCommand])
        case failure(String)
    }

    /// Commands for one plan step, resolved against the project as earlier steps left it.
    private func planCommands(tool: String, args: [String: JSONValue], project: EditorProject) async -> PlanBuild {
        if tool == "apply_effect" || tool == "clear_effect" {
            guard let planned = RegistryEffectPlanner.plan(tool: tool, arguments: args, isPhoto: false) else {
                return .failure("unsupported_on_device")
            }
            switch planned {
            case .command(let command): return .success([command])
            case .failure(let code): return .failure(code)
            case .unsupported, .list, .native: return .failure("unsupported_on_device")
            }
        }
        if tool == "apply_audio_ducking" {
            guard let commands = await duckingCommands(args: args, project: project), !commands.isEmpty else {
                return .failure("invalid_arguments")
            }
            return .success(commands)
        }
        if tool == "set_audio_clip_fade" {
            guard let commands = fadeCommands(args: args) else { return .failure("invalid_arguments") }
            return .success(commands)
        }
        if tool == "append_video_clips" { return appendPlanCommands(args: args) }
        if tool == "add_audio_clip" { return addAudioPlanCommands(args: args, project: project) }
        if tool == "trim_video" { return trimVideoPlanCommands(args: args, project: project) }
        if let legacy = legacyPlanCommands(tool: tool, args: args, project: project) { return legacy }
        if let mapping = commandFor(tool: tool, args: args, project: project) {
            switch mapping {
            case .success(let command): return .success([command])
            case .failure(let code): return .failure(code)
            }
        }
        return .failure("unsupported_on_device")
    }

    private func appendPlanCommands(args: [String: JSONValue]) -> PlanBuild {
        guard let items = args["clips"]?.arrayValue, !items.isEmpty, items.count <= 20 else {
            return .failure("invalid_arguments")
        }
        var commands: [ProjectCommand] = []
        for item in items {
            guard let object = item.objectValue,
                  let asset = object["assetId"]?.stringValue.flatMap(UUID.init(uuidString:)) else {
                return .failure("invalid_arguments")
            }
            commands.append(.appendVideoClip(
                assetID: asset,
                sourceStart: object["sourceStart"]?.doubleValue,
                sourceEnd: object["sourceEnd"]?.doubleValue))
        }
        return .success(commands)
    }

    private func addAudioPlanCommands(args: [String: JSONValue], project: EditorProject) -> PlanBuild {
        guard let asset = argID(args, "assetId"), let start = argNum(args, "timelineStart") else {
            return .failure("invalid_arguments")
        }
        guard let trackID = argID(args, "trackId") ?? project.audioTracks.first(where: { $0.kind == .music })?.id else {
            return .failure("audio_track_not_found")
        }
        return .success([.insertAudioClip(
            trackID: trackID, assetID: asset, timelineStart: start,
            sourceStart: argNum(args, "sourceStart"), sourceDuration: argNum(args, "sourceDuration"),
            gain: argNum(args, "gain"), loop: args["loop"]?.boolValue ?? false,
            repeatUntil: argNum(args, "repeatUntil"))])
    }

    private func trimVideoPlanCommands(args: [String: JSONValue], project: EditorProject) -> PlanBuild {
        guard let start = argNum(args, "start"), let end = argNum(args, "end") else {
            return .failure("invalid_arguments")
        }
        if project.videoClips.count == 1, let clip = project.videoClips.first {
            return .success([.trimVideoClip(clipID: clip.id, sourceStart: start, sourceEnd: end)])
        }
        guard let commands = ProjectCommandExecutor.projectTrimCommands(project: project, start: start, end: end) else {
            return .failure("invalid_arguments")
        }
        return .success(commands)
    }

    /// Picture, text, and grouped audio tools, as project commands instead of a live apply.
    private func legacyPlanCommands(tool: String, args: [String: JSONValue], project: EditorProject) -> PlanBuild? {
        switch tool {
        case "crop_video", "rotate_video", "flip_video_horizontal", "flip_video_vertical", "add_text",
             "channel_mixer", "color_adjust", "apply_filter", "stylize", "blur_sharpen", "lut",
             "vignette_grain", "segment", "audio_effect":
            switch NativeToolParser.plan(tool: tool, arguments: args, canvas: projectCanvasForParser(project)) {
            case .success(.apply(let op)):
                guard let effect = ClipEffect(nativeOp: op) else { return .failure("invalid_arguments") }
                let change: VideoRangeChange
                if case .audioEffect(let audio) = op { change = .audioEffect(audio) }
                else { change = .effect(effect) }
                return scopedPlanCommand(args: args, project: project, change: change)
            default:
                return .failure("invalid_arguments")
            }
        case "resize_video":
            guard let width = argNum(args, "width"), let height = argNum(args, "height") else {
                return .failure("invalid_arguments")
            }
            return .success([.setCanvas(width: Int(width), height: Int(height), fit: nil)])
        case "adjust_speed":
            guard project.videoClips.count == 1, let clip = project.videoClips.first,
                  let speed = argNum(args, "speed") ?? argNum(args, "factor") else {
                return .failure("invalid_arguments")
            }
            return .success([.setVideoClipSpeed(clipID: clip.id, speed: speed)])
        default:
            return nil
        }
    }

    private func scopedPlanCommand(args: [String: JSONValue], project: EditorProject, change: VideoRangeChange) -> PlanBuild {
        var parsed: ParsedEditScope
        switch EditTargetParsing.parse(args: args, legacyKey: nil) {
        case .failure(let error): return .failure(error.code)
        case .success(let value): parsed = value
        }
        if parsed.target == nil {
            guard let fallback = project.selectedClipID ?? project.videoClips.first?.id else {
                return .failure("clip_not_found")
            }
            parsed.legacyID = fallback
        }
        switch EditTargetResolver.resolve(parsed, domain: .video, project: project, omittedMeansAll: false) {
        case .failure(let error): return .failure(error.code)
        case .success(let resolved):
            return .success([.editVideoRange(clipIDs: resolved.ids, range: resolved.range, change: change)])
        }
    }

    private func executeBatch(args: [String: JSONValue], project: EditorProject) async -> ClientToolResult {
        guard let operations = args["operations"]?.arrayValue, !operations.isEmpty, operations.count <= 20 else {
            return failure("invalid_arguments")
        }
        guard var stack = editStack else { return failure("no_media") }
        var commands: [ProjectCommand] = []
        for (index, operation) in operations.enumerated() {
            guard let obj = operation.objectValue, let type = obj["type"]?.stringValue,
                  let opArgs = obj["arguments"]?.objectValue else {
                return failure("invalid_arguments", output: ["failedOperationIndex": .number(Double(index))])
            }
            if type == "apply_audio_ducking" {
                guard let duckCommands = await duckingCommands(args: opArgs, project: project) else {
                    return failure("invalid_arguments", output: ["failedOperationIndex": .number(Double(index))])
                }
                commands.append(contentsOf: duckCommands)
                continue
            }
            if type == "set_audio_clip_fade", let expanded = fadeCommands(args: opArgs) {
                commands.append(contentsOf: expanded)
                continue
            }
            // add_audio_clip / append_video_clips can depend on IDs created inside the
            // same batch, which the contract forbids relying on — refuse them in batch.
            guard let mapping = commandFor(tool: type, args: opArgs, project: project) else {
                return failure("invalid_arguments", output: ["failedOperationIndex": .number(Double(index))])
            }
            switch mapping {
            case .success(let command): commands.append(command)
            case .failure(let code): return failure(code, output: ["failedOperationIndex": .number(Double(index))])
            }
        }
        do {
            let (results, failedIndex) = try stack.performProjectBatch(commands)
            if let failedIndex {
                return failure("invalid_arguments", output: ["failedOperationIndex": .number(Double(failedIndex))])
            }
            commitEdit(stack)
            saveTimelineProject()
            await refreshPreview()
            guard let updated = timelineProject else { return failure("no_media") }
            return contractSuccess(updated, affected: results.flatMap(\.affectedIDs))
        } catch {
            return failure("invalid_arguments")
        }
    }

    // MARK: Ducking (apply_audio_ducking)

    /// Dialogue spans: the video clips' original audio, plus clips of the tracks in
    /// againstTrackIds (voiceover tracks when omitted).
    private func dialogueSpans(args: [String: JSONValue], project: EditorProject) -> [AudioDucking.DialogueSpan] {
        var spans: [AudioDucking.DialogueSpan] = []
        for entry in project.layout {
            guard let clip = project.clip(entry.clipID), clip.originalAudioEnabled,
                  let asset = project.asset(clip.assetID), asset.hasAudio else { continue }
            spans.append(.init(url: NativeComposer.resolveAssetURL(asset, in: project),
                               timelineStart: entry.start.seconds,
                               sourceStart: clip.sourceStart.seconds,
                               duration: clip.sourceDuration.seconds,
                               speed: clip.speed))
        }
        let against = args["againstTrackIds"]?.arrayValue?.compactMap { $0.stringValue.flatMap(UUID.init(uuidString:)) }
        let dialogueTracks = project.audioTracks.filter { track in
            against.map { $0.contains(track.id) } ?? (track.kind == .voiceover)
        }
        for track in dialogueTracks {
            for clip in track.clips {
                guard let asset = project.asset(clip.assetID) else { continue }
                spans.append(.init(url: NativeComposer.resolveAssetURL(asset, in: project),
                                   timelineStart: clip.timelineStart.seconds,
                                   sourceStart: clip.sourceStart.seconds,
                                   duration: clip.sourceDuration.seconds,
                                   speed: 1))
            }
        }
        return spans
    }

    /// Automation commands for every clip on the target track (amount = fraction to
    /// lower BY, per the contract; the analyzer works with the remaining level).
    private func duckingCommands(args: [String: JSONValue], project: EditorProject) async -> [ProjectCommand]? {
        guard let trackID = argID(args, "trackId"), let track = project.audioTrack(trackID), !track.clips.isEmpty else { return nil }
        let amount = min(1, max(0, argNum(args, "amount") ?? 0.75))
        let spans = dialogueSpans(args: args, project: project)
        guard !spans.isEmpty else { return nil }
        var commands: [ProjectCommand] = []
        for clip in track.clips {
            let duration = clip.outputDuration(projectEnd: project.duration)
            let points = await AudioDucking.automation(
                spans: spans, musicClip: clip, musicDuration: duration.seconds, attenuation: 1 - amount)
            commands.append(.setAudioClipAutomation(clipID: clip.id, points: points))
        }
        return commands
    }

    private func executeDucking(args: [String: JSONValue], project: EditorProject) async -> ClientToolResult {
        guard let trackID = argID(args, "trackId") else { return failure("invalid_arguments") }
        guard project.audioTrack(trackID) != nil else { return failure("audio_track_not_found") }
        guard let commands = await duckingCommands(args: args, project: project), !commands.isEmpty else {
            return failure("invalid_arguments")
        }
        var affected: [UUID] = []
        for command in commands {
            guard let r = await performTimelineCommand(command) else { return failure(lastError ?? "invalid_arguments") }
            affected.append(contentsOf: r.affectedIDs)
        }
        guard let updated = timelineProject else { return failure("no_media") }
        return contractSuccess(updated, affected: affected)
    }

    /// The fetched YouTube soundtrack, placed into the timeline project as a normal
    /// audio clip on a "Soundtrack" lane (called from the soundtrack flow when a
    /// project is active — the legacy `.soundtrack` op is not used there).
    func insertSoundtrackIntoTimeline(file: URL, startOffset: Double, originalVolume: Double) async -> Bool {
        guard let project = timelineProject else { return false }
        let assetID = UUID()
        guard let relative = try? ProjectStore.copyIntoProject(source: file, projectID: project.id, assetID: assetID),
              let asset = try? await MediaProbe.probe(
                url: ProjectStore.projectDirectory(project.id).appendingPathComponent(relative),
                relativePath: relative, id: assetID, name: file.lastPathComponent)
        else { return false }
        _ = await performTimelineCommand(.addAsset(asset))
        var trackID = timelineProject?.audioTracks.first(where: { $0.name == "Soundtrack" })?.id
        if trackID == nil {
            trackID = await performTimelineCommand(.createAudioTrack(name: "Soundtrack", kind: .music))?.createdID
        }
        guard let trackID else { return false }
        let length = max(1, min(asset.duration.seconds - startOffset, timelineProject?.durationSeconds ?? asset.duration.seconds))
        guard await performTimelineCommand(.insertAudioClip(
            trackID: trackID, assetID: assetID, timelineStart: 0,
            sourceStart: startOffset, sourceDuration: length, gain: 1, loop: false, repeatUntil: nil)) != nil else { return false }
        if let updated = timelineProject {
            for clip in updated.videoClips {
                let mix = SoundtrackMix.originalAudio(
                    enabled: clip.originalAudioEnabled, gain: clip.audioGain, originalVolume: originalVolume)
                _ = await performTimelineCommand(.setVideoClipOriginalAudio(
                    clipID: clip.id, enabled: mix.enabled, gain: mix.gain))
            }
        }
        return true
    }

    // MARK: Legacy single-clip tools on a timeline project

    /// Legacy single-clip tools, translated onto a timeline project. Returns nil when
    /// the tool has no project translation (the caller falls through to the legacy
    /// path). Frame/colour tools target the SELECTED clip; `resize_video` sets the
    /// canvas. Speed translates only for a ONE-clip project, where its
    /// timeline-seconds semantics are unambiguous (per-clip speed on a multi-clip
    /// project goes through `set_clip_speed`). Trim keeps its whole-project
    /// meaning on any project: `trim_video` [start, end] are PROJECT seconds and
    /// are translated by `ProjectCommandExecutor.projectTrimCommands`.
    func executeLegacyToolOnProject(_ call: ClientToolCall) async -> ClientToolResult? {
        let wantsScope = EditTargetParsing.hasScope(call.arguments)
        // A single imported clip is still an EditStack mirror (`isTimelineProject`
        // is false). A grouped edit with target or range cannot live on that flat
        // stack, so materialize the project first. The command then clears the
        // mirror, the same handoff every other timeline mutation uses. Calls
        // without an edit scope stay on the selected-clip path.
        if wantsScope { _ = await ensureTimelineProject() }
        guard let project = timelineProject else { return nil }
        guard editStack?.isTimelineProject == true || wantsScope else { return nil }
        let args = call.arguments
        let selected = project.selectedClipID.flatMap { project.clip($0) } ?? project.videoClips.first
        func done(_ command: ProjectCommand) async -> ClientToolResult {
            guard let result = await performTimelineCommand(command) else {
                return failure(lastError ?? "invalid_arguments")
            }
            guard let updated = timelineProject else { return failure("no_media") }
            return contractSuccess(updated, affected: result.affectedIDs, createdClip: result.createdID)
        }
        switch call.name {
        case "crop_video", "rotate_video", "flip_video_horizontal", "flip_video_vertical",
             "adjust_brightness", "adjust_contrast", "adjust_saturation", "adjust_hue",
             "apply_color_filter", "add_text",
             "channel_mixer", "color_adjust", "apply_filter", "stylize",
             "blur_sharpen", "lut", "vignette_grain", "segment":
            switch NativeToolParser.plan(tool: call.name, arguments: args, canvas: projectCanvasForParser(project)) {
            case .success(.apply(let op)):
                guard let effect = ClipEffect(nativeOp: op) else { return nil }
                let faceCheck: JSONValue?
                if let blur = FaceBlurScope.resolve(tool: call.name, args: args, project: project, canvas: projectCanvasForParser(project)) {
                    faceCheck = await measureFaceBlur(project: project, windows: blur.windows, keep: blur.keep)
                } else {
                    faceCheck = nil
                }
                let result: ClientToolResult
                if wantsScope {
                    result = await scopedLegacyVideo(args: args, project: project, change: .effect(effect), fallback: selected?.id)
                } else {
                    guard let target = selected else { return nil }
                    result = await done(.applyClipEffect(clipID: target.id, effect: effect))
                }
                return attachingFaceCheck(faceCheck, to: result)
            default:
                return nil
            }
        case "resize_video":
            guard let width = args["width"]?.doubleValue, let height = args["height"]?.doubleValue else { return nil }
            return await done(.setCanvas(width: Int(width), height: Int(height), fit: nil))
        case "trim_video":
            guard let start = args["start"]?.doubleValue, let end = args["end"]?.doubleValue else {
                return failure("invalid_arguments")
            }
            if project.videoClips.count == 1, let clip = selected {
                return await done(.trimVideoClip(clipID: clip.id, sourceStart: start, sourceEnd: end))
            }
            // Whole-project trim on a multi-clip project: keep only the
            // [start, end] project-time window — boundary clips trimmed, clips
            // outside the window removed — as ONE atomic batch (one undo step,
            // nothing applied if any step is invalid).
            guard let commands = ProjectCommandExecutor.projectTrimCommands(project: project, start: start, end: end) else {
                return failure("invalid_arguments")
            }
            if commands.isEmpty { return contractSuccess(project) }
            guard var stack = editStack else { return failure("no_media") }
            do {
                let (results, failedIndex) = try stack.performProjectBatch(commands)
                if failedIndex != nil { return failure("invalid_arguments") }
                commitEdit(stack)
                saveTimelineProject()
                await refreshPreview()
                guard let updated = timelineProject else { return failure("no_media") }
                return contractSuccess(updated, affected: results.flatMap(\.affectedIDs))
            } catch {
                return failure("invalid_arguments")
            }
        case "adjust_speed":
            guard project.videoClips.count == 1, let clip = selected,
                  let speed = args["speed"]?.doubleValue ?? args["factor"]?.doubleValue else {
                return failure("invalid_arguments")
            }
            return await done(.setVideoClipSpeed(clipID: clip.id, speed: speed))
        case "adjust_audio_volume":
            guard let clip = selected, let volume = args["volume"]?.doubleValue else { return nil }
            return await done(.setVideoClipOriginalAudio(clipID: clip.id, enabled: volume > 0, gain: volume))
        case "audio_effect":
            switch NativeToolParser.plan(tool: call.name, arguments: args, canvas: projectCanvasForParser(project)) {
            case .success(.apply(let op)):
                guard case .audioEffect(let effect) = op else { return nil }
                if wantsScope {
                    return await scopedLegacyVideo(args: args, project: project, change: .audioEffect(effect), fallback: selected?.id)
                }
                guard let target = selected else { return nil }
                return await done(.applyAudioEffect(clipID: target.id, effect: effect))
            default:
                return nil
            }
        case "audio_fade":
            guard let clip = selected,
                  let fadeIn = args["fade_in"]?.doubleValue, let fadeOut = args["fade_out"]?.doubleValue else { return nil }
            return await done(.setVideoClipFades(clipID: clip.id, fadeIn: fadeIn, fadeOut: fadeOut))
        default:
            return nil
        }
    }

    /// Grouped and legacy picture/audio tools: target or range replaces "the selected clip".
    private func scopedLegacyVideo(args: [String: JSONValue], project: EditorProject, change: VideoRangeChange, fallback: UUID?) async -> ClientToolResult {
        var parsed: ParsedEditScope
        switch EditTargetParsing.parse(args: args, legacyKey: nil) {
        case .failure(let error): return failure(error.code)
        case .success(let value): parsed = value
        }
        if parsed.target == nil {
            guard let fallback else { return failure("clip_not_found") }
            parsed.legacyID = fallback
        }
        switch EditTargetResolver.resolve(parsed, domain: .video, project: project, omittedMeansAll: false) {
        case .failure(let error): return failure(error.code)
        case .success(let resolved):
            guard let result = await performTimelineCommand(.editVideoRange(clipIDs: resolved.ids, range: resolved.range, change: change)),
                  let updated = timelineProject else {
                return failure(lastError ?? "invalid_arguments")
            }
            return contractSuccess(updated, affected: result.affectedIDs, createdClip: result.createdID)
        }
    }

    /// Samples the unblurred project on `windows` (project seconds). Compose and Vision run off the main actor.
    func measureFaceBlur(project: EditorProject, windows: [(start: Double, end: Double)], keep: String?) async -> JSONValue {
        let composed = await Task.detached(priority: .userInitiated) {
            try? await NativeComposer.compose(project: project)
        }.value
        let check: FacePresence.Check
        if let composed {
            check = await FacePresence.check(composed, windows: windows)
        } else {
            check = FacePresence.tally([nil])
        }
        return FacePresence.output(check, keep: keep)
    }

    /// Single-clip picture, before the blur is pushed. A fallback compose runs off the main actor.
    func measureFaceBlur(stack: EditStack, keep: String?) async -> JSONValue {
        if stack.canvas.isPhoto {
            return FacePresence.output(await FacePresence.check(imageAt: stack.base), keep: keep)
        }
        let composed: ComposedVideo?
        if let current = composedVideo, editStack == stack {
            composed = current
        } else {
            composed = await Task.detached(priority: .userInitiated) {
                try? await NativeComposer.compose(stack)
            }.value
        }
        guard let composed else {
            return FacePresence.output(FacePresence.tally([nil]), keep: keep)
        }
        return FacePresence.output(await FacePresence.check(composed), keep: keep)
    }

    func attachingFaceCheck(_ faceCheck: JSONValue?, to result: ClientToolResult) -> ClientToolResult {
        guard result.ok, let faceCheck else { return result }
        var result = result
        var output = result.output ?? [:]
        output["faceCheck"] = faceCheck
        if let note = faceCheck["note"] { output["note"] = note }
        result.output = output
        return result
    }

    private func projectCanvasForParser(_ project: EditorProject) -> NativeCanvas {
        let first = project.videoClips.first
        let asset = first.flatMap { project.asset($0.assetID) }
        return NativeCanvas(
            width: asset.map { Int($0.naturalSize.width) } ?? project.canvas.width,
            height: asset.map { Int($0.naturalSize.height) } ?? project.canvas.height,
            duration: first?.sourceDuration.seconds ?? project.durationSeconds,
            isPhoto: false,
            hasAudio: asset?.hasAudio ?? false)
    }
}

/// How a soundtrack mix should treat each clip's original camera audio.
enum SoundtrackMix {
    /// `originalVolume` 0 replaces the original. A positive volume keeps (or
    /// restores) the original at `gain * originalVolume`, even if the user had
    /// muted the camera audio before adding the song.
    static func originalAudio(enabled: Bool, gain: Double, originalVolume: Double) -> (enabled: Bool, gain: Double?) {
        guard originalVolume > 0 else { return (false, nil) }
        let base = enabled ? gain : 1
        return (true, base * originalVolume)
    }
}
