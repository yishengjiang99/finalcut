import CoreMedia
import Foundation

/// The single mutation layer for timeline edits. The SwiftUI timeline, the AI tool
/// executor and tests ALL go through `ProjectCommand.apply` — there is no second editing
/// engine for manual actions. Every command is validated against a copy first; a failed
/// command leaves the project untouched (atomic), and a successful one returns the IDs it
/// affected plus the new project duration for the tool result / UI.
enum NamedAudioChange: Equatable, Sendable {
    case volume(Double)
    case fade(isIn: Bool, duration: Double)
}

/// Registry apply/clear. `target` and `range` are the shared edit-scope types.
struct ApplyNamedEffect: Equatable, Sendable {
    var target: EditTarget
    var effectID: String
    var clipEffect: ClipEffect?
    var audio: NamedAudioChange?
    var range: EditRange?
}

struct ClearNamedEffect: Equatable, Sendable {
    var target: EditTarget
    var effectID: String?
    var range: EditRange?
}

enum ProjectCommand: Equatable, Sendable {
    // Assets / import
    case addAsset(MediaAsset)
    case appendVideoClip(assetID: UUID, sourceStart: Double?, sourceEnd: Double?)
    case insertVideoClip(assetID: UUID, atIndex: Int, sourceStart: Double?, sourceEnd: Double?)
    case clearClipEffects(clipID: UUID?) // nil = every clip
    // Video timeline
    case reorderVideoClips(orderedIDs: [UUID])
    case splitVideoClip(clipID: UUID, atProjectTime: Double)
    case trimVideoClip(clipID: UUID, sourceStart: Double, sourceEnd: Double)
    case removeVideoClip(clipID: UUID)
    case duplicateVideoClip(clipID: UUID)
    case setVideoClipSpeed(clipID: UUID, speed: Double)
    case setVideoClipOriginalAudio(clipID: UUID, enabled: Bool, gain: Double?)
    case applyClipEffect(clipID: UUID?, effect: ClipEffect) // nil clipID = every clip
    case applyNamedEffect(ApplyNamedEffect)
    case clearNamedEffect(ClearNamedEffect)
    case applyAudioEffect(clipID: UUID, effect: AudioEffectOp)
    case setVideoClipTransition(clipID: UUID, transition: TransitionSpec)
    case setVideoClipFades(clipID: UUID, fadeIn: Double?, fadeOut: Double?)
    // Audio lanes
    case createAudioTrack(name: String, kind: AudioTrackKind)
    case insertAudioClip(trackID: UUID, assetID: UUID, timelineStart: Double, sourceStart: Double?, sourceDuration: Double?, gain: Double?, loop: Bool, repeatUntil: Double?)
    case moveAudioClip(clipID: UUID, toTrackID: UUID?, timelineStart: Double)
    case trimAudioClip(clipID: UUID, sourceStart: Double, sourceDuration: Double)
    case removeAudioClip(clipID: UUID)
    case setAudioClipVolume(clipID: UUID, gain: Double)
    case setAudioClipMuted(clipID: UUID, muted: Bool)
    case setAudioTrackVolume(trackID: UUID, gain: Double)
    case setAudioTrackMuted(trackID: UUID, muted: Bool)
    case setAudioFade(clipID: UUID, isIn: Bool, duration: Double)
    case loopAudioClip(clipID: UUID, repeatUntil: Double?)
    case setAudioClipAutomation(clipID: UUID, points: [GainPoint])
    /// One undo step: split `clipIDs` at `range` (project seconds) when the window
    /// cuts them, then apply `change` to the in-window pieces. Nil range edits each
    /// clip whole. Empty `clipIDs` with a nil range is a no-op.
    case editVideoRange(clipIDs: [UUID], range: EditRange?, change: VideoRangeChange)
    case editAudioClipRange(clipIDs: [UUID], range: EditRange?, change: AudioClipRangeChange)
    /// Nil range sets the track multiplier or mute flag. A range leaves those alone
    /// and edits the in-window portions of the tracks' clips.
    case editAudioTrackRange(trackIDs: [UUID], range: EditRange?, change: AudioTrackRangeChange)
    // Project
    case setCanvas(width: Int, height: Int, fit: CanvasFit?)
    case selectClip(clipID: UUID?)

    /// Selection changes what the timeline highlights, never what renders.
    var isSelectionOnly: Bool {
        if case .selectClip = self { return true }
        return false
    }
}

struct ProjectCommandResult: Equatable, Sendable {
    var affectedIDs: [UUID] = []
    var createdID: UUID?
    var projectDurationSeconds: Double = 0
    var message: String = ""
}

enum ProjectCommandError: Error, Equatable {
    case invalid(String)
    var code: String {
        switch self { case .invalid(let code): return code }
    }
}

enum ProjectCommandExecutor {
    static func apply(_ command: ProjectCommand, to project: inout EditorProject) throws -> ProjectCommandResult {
        var copy = project
        let result = try applyMutating(command, to: &copy)
        try copy.validateOrThrow()
        project = copy
        var out = result
        out.projectDurationSeconds = (project.durationSeconds * 1000).rounded() / 1000
        return out
    }

    /// Commands that keep only the project-time window [start, end] of a project
    /// (the legacy `trim_video` whole-project semantics, translated onto a timeline
    /// project): clips entirely outside the window are removed, boundary clips are
    /// trimmed in SOURCE seconds (accounting for each clip's speed and its position
    /// in the layout, transitions included). Returns nil when the window is invalid
    /// (negative, empty, or starting at/after the project end), an empty array when
    /// the window already covers the whole project, and never a plan that would
    /// remove every clip.
    static func projectTrimCommands(project: EditorProject, start: Double, end: Double) -> [ProjectCommand]? {
        let minPiece = 0.05 // a kept sliver shorter than this is not a usable clip (cf. split guard)
        guard start >= 0, end - start > minPiece, !project.videoClips.isEmpty else { return nil }
        let duration = project.durationSeconds
        guard start < duration else { return nil }
        let clampedEnd = min(end, duration)
        if start == 0, clampedEnd >= duration { return [] }
        var commands: [ProjectCommand] = []
        var keptClips = 0
        for entry in project.layout {
            guard let clip = project.clip(entry.clipID) else { continue }
            let clipStart = entry.start.seconds
            let clipEnd = entry.end.seconds
            let keepStart = max(clipStart, start)
            let keepEnd = min(clipEnd, clampedEnd)
            guard keepEnd - keepStart > minPiece else {
                commands.append(.removeVideoClip(clipID: clip.id))
                continue
            }
            keptClips += 1
            var newStart = clip.sourceStart.seconds
            var newEnd = clip.sourceEnd.seconds
            if keepStart > clipStart { newStart += (keepStart - clipStart) * clip.speed }
            if keepEnd < clipEnd { newEnd -= (clipEnd - keepEnd) * clip.speed }
            if newStart > clip.sourceStart.seconds + 0.001 || newEnd < clip.sourceEnd.seconds - 0.001 {
                commands.append(.trimVideoClip(clipID: clip.id, sourceStart: newStart, sourceEnd: newEnd))
            }
        }
        guard keptClips > 0 else { return nil }
        return commands
    }

    private static func bad(_ code: String) -> ProjectCommandError { .invalid(code) }

    private static func applyMutating(_ command: ProjectCommand, to p: inout EditorProject) throws -> ProjectCommandResult {
        var result = ProjectCommandResult()
        switch command {
        case .addAsset(let asset):
            if p.asset(asset.id) == nil { p.assets.append(asset) }
            result.affectedIDs = [asset.id]
            result.message = "asset added"

        case .appendVideoClip(let assetID, let sourceStart, let sourceEnd):
            guard let asset = p.asset(assetID) else { throw bad("asset_not_found") }
            guard asset.mediaType == .video else { throw bad("asset_not_video") }
            let start = sourceStart ?? 0
            let end = sourceEnd ?? asset.duration.seconds
            guard start >= 0, end > start, end <= asset.duration.seconds + 0.05 else { throw bad("invalid_source_range") }
            let clip = VideoClip(id: UUID(), assetID: assetID,
                                 sourceStart: .seconds(start), sourceEnd: .seconds(min(end, asset.duration.seconds)),
                                 originalAudioEnabled: asset.hasAudio)
            p.videoClips.append(clip)
            p.selectedClipID = clip.id
            result.affectedIDs = [clip.id]; result.createdID = clip.id
            result.message = "clip appended"

        case .insertVideoClip(let assetID, let atIndex, let sourceStart, let sourceEnd):
            guard let asset = p.asset(assetID) else { throw bad("asset_not_found") }
            guard asset.mediaType == .video else { throw bad("asset_not_video") }
            let start = sourceStart ?? 0
            let end = sourceEnd ?? asset.duration.seconds
            guard start >= 0, end > start, end <= asset.duration.seconds + 0.05 else { throw bad("invalid_source_range") }
            let clip = VideoClip(id: UUID(), assetID: assetID,
                                 sourceStart: .seconds(start), sourceEnd: .seconds(min(end, asset.duration.seconds)),
                                 originalAudioEnabled: asset.hasAudio)
            let index = min(max(0, atIndex), p.videoClips.count)
            p.videoClips.insert(clip, at: index)
            p.selectedClipID = clip.id
            result.affectedIDs = [clip.id]; result.createdID = clip.id
            result.message = "clip inserted"

        case .clearClipEffects(let clipID):
            if let clipID {
                guard let index = p.clipIndex(clipID) else { throw bad("clip_not_found") }
                p.videoClips[index].effects.removeAll()
                p.videoClips[index].effectTags = []
                result.affectedIDs = [clipID]
            } else {
                for i in p.videoClips.indices {
                    p.videoClips[i].effects.removeAll()
                    p.videoClips[i].effectTags = []
                }
                result.affectedIDs = p.videoClips.map(\.id)
            }
            result.message = "effects cleared"

        case .applyNamedEffect(let request):
            result = try applyNamedEffect(request, to: &p)
        case .clearNamedEffect(let request):
            result = try clearNamedEffect(request, to: &p)

        case .reorderVideoClips(let orderedIDs):
            guard orderedIDs.count == p.videoClips.count, Set(orderedIDs) == Set(p.videoClips.map(\.id)) else {
                throw bad("reorder_ids_mismatch")
            }
            let byID = Dictionary(uniqueKeysWithValues: p.videoClips.map { ($0.id, $0) })
            p.videoClips = orderedIDs.compactMap { byID[$0] }
            result.affectedIDs = orderedIDs
            result.message = "clips reordered"

        case .splitVideoClip(let clipID, let atProjectTime):
            let created = try splitVideoClip(&p, clipID: clipID, atProjectTime: atProjectTime)
            result.affectedIDs = [clipID, created]
            result.createdID = created
            result.message = "clip split"

        case .trimVideoClip(let clipID, let sourceStart, let sourceEnd):
            guard let index = p.clipIndex(clipID) else { throw bad("clip_not_found") }
            p.videoClips[index].sourceStart = .seconds(sourceStart)
            p.videoClips[index].sourceEnd = .seconds(sourceEnd)
            result.affectedIDs = [clipID]
            result.message = "clip trimmed"

        case .removeVideoClip(let clipID):
            guard p.clipIndex(clipID) != nil else { throw bad("clip_not_found") }
            p.videoClips.removeAll { $0.id == clipID }
            if p.selectedClipID == clipID { p.selectedClipID = p.videoClips.first?.id }
            result.affectedIDs = [clipID]
            result.message = "clip removed"

        case .duplicateVideoClip(let clipID):
            guard let index = p.clipIndex(clipID) else { throw bad("clip_not_found") }
            var copy = p.videoClips[index]
            copy.id = UUID()
            p.videoClips.insert(copy, at: index + 1)
            p.selectedClipID = copy.id
            result.affectedIDs = [copy.id]; result.createdID = copy.id
            result.message = "clip duplicated"

        case .setVideoClipSpeed(let clipID, let speed):
            guard let index = p.clipIndex(clipID) else { throw bad("clip_not_found") }
            guard (0.05...16).contains(speed) else { throw bad("speed 0.05-16") }
            p.videoClips[index].speed = speed
            result.affectedIDs = [clipID]
            result.message = "clip speed set"

        case .setVideoClipOriginalAudio(let clipID, let enabled, let gain):
            guard let index = p.clipIndex(clipID) else { throw bad("clip_not_found") }
            p.videoClips[index].originalAudioEnabled = enabled
            if let gain {
                guard (0...4).contains(gain) else { throw bad("gain 0-4") }
                p.videoClips[index].audioGain = gain
            }
            result.affectedIDs = [clipID]
            result.message = "clip original audio updated"

        case .applyClipEffect(let clipID, let effect):
            if let clipID {
                guard let index = p.clipIndex(clipID) else { throw bad("clip_not_found") }
                p.videoClips[index].effects.append(effect)
                result.affectedIDs = [clipID]
            } else {
                for i in p.videoClips.indices { p.videoClips[i].effects.append(effect) }
                result.affectedIDs = p.videoClips.map(\.id)
            }
            result.message = "effect applied"

        case .applyAudioEffect(let clipID, let effect):
            guard let index = p.clipIndex(clipID) else { throw bad("clip_not_found") }
            var list = p.videoClips[index].audioEffects ?? []
            list.append(effect)
            p.videoClips[index].audioEffects = list
            result.affectedIDs = [clipID]
            result.message = "audio effect applied"

        case .setVideoClipTransition(let clipID, let transition):
            guard let index = p.clipIndex(clipID) else { throw bad("clip_not_found") }
            guard transition.duration.cmTime >= .zero else { throw bad("transition_negative_duration") }
            p.videoClips[index].transitionOut = transition
            result.affectedIDs = [clipID]
            result.message = "transition set"

        case .setVideoClipFades(let clipID, let fadeIn, let fadeOut):
            guard let index = p.clipIndex(clipID) else { throw bad("clip_not_found") }
            if let fadeIn { guard fadeIn >= 0 else { throw bad("fade_negative") }; p.videoClips[index].audioFadeIn = fadeIn }
            if let fadeOut { guard fadeOut >= 0 else { throw bad("fade_negative") }; p.videoClips[index].audioFadeOut = fadeOut }
            result.affectedIDs = [clipID]
            result.message = "clip fades set"

        case .createAudioTrack(let name, let kind):
            let track = AudioTrack(id: UUID(), name: name.isEmpty ? "Audio" : name, kind: kind)
            p.audioTracks.append(track)
            result.affectedIDs = [track.id]; result.createdID = track.id
            result.message = "audio track created"

        case .insertAudioClip(let trackID, let assetID, let timelineStart, let sourceStart, let sourceDuration, let gain, let loop, let repeatUntil):
            guard let trackIndex = p.audioTracks.firstIndex(where: { $0.id == trackID }) else { throw bad("audio_track_not_found") }
            guard let asset = p.asset(assetID) else { throw bad("asset_not_found") }
            guard asset.mediaType == .audio || asset.mediaType == .video else { throw bad("asset_has_no_audio") }
            let start = sourceStart ?? 0
            let length = sourceDuration ?? min(asset.duration.seconds - start, max(0, asset.duration.seconds))
            guard timelineStart >= 0, start >= 0, length > 0, start + length <= asset.duration.seconds + 0.05 else { throw bad("invalid_source_range") }
            if let gain, !(0...4).contains(gain) { throw bad("gain 0-4") }
            let clip = AudioClip(id: UUID(), assetID: assetID,
                                 sourceStart: .seconds(start), sourceDuration: .seconds(min(length, asset.duration.seconds)),
                                 timelineStart: .seconds(timelineStart), gain: gain ?? 1,
                                 loop: loop, repeatUntil: repeatUntil.map { CodableTime.seconds($0) })
            p.audioTracks[trackIndex].clips.append(clip)
            p.selectedAudioClipID = clip.id
            result.affectedIDs = [clip.id]; result.createdID = clip.id
            result.message = "audio clip inserted"

        case .moveAudioClip(let clipID, let toTrackID, let timelineStart):
            guard timelineStart >= 0 else { throw bad("negative_start") }
            guard let found = p.audioClip(clipID) else { throw bad("audio_clip_not_found") }
            let destinationID = toTrackID ?? found.track.id
            guard p.audioTrack(destinationID) != nil else { throw bad("audio_track_not_found") }
            for t in p.audioTracks.indices { p.audioTracks[t].clips.removeAll { $0.id == clipID } }
            var clip = found.clip
            clip.timelineStart = .seconds(timelineStart)
            if let dest = p.audioTracks.firstIndex(where: { $0.id == destinationID }) {
                p.audioTracks[dest].clips.append(clip)
            }
            result.affectedIDs = [clipID]
            result.message = "audio clip moved"

        case .trimAudioClip(let clipID, let sourceStart, let sourceDuration):
            guard let (track, _) = p.audioClip(clipID),
                  let t = p.audioTracks.firstIndex(where: { $0.id == track.id }),
                  let c = p.audioTracks[t].clips.firstIndex(where: { $0.id == clipID }) else { throw bad("audio_clip_not_found") }
            p.audioTracks[t].clips[c].sourceStart = .seconds(sourceStart)
            p.audioTracks[t].clips[c].sourceDuration = .seconds(sourceDuration)
            result.affectedIDs = [clipID]
            result.message = "audio clip trimmed"

        case .removeAudioClip(let clipID):
            guard p.audioClip(clipID) != nil else { throw bad("audio_clip_not_found") }
            for t in p.audioTracks.indices { p.audioTracks[t].clips.removeAll { $0.id == clipID } }
            if p.selectedAudioClipID == clipID { p.selectedAudioClipID = nil }
            result.affectedIDs = [clipID]
            result.message = "audio clip removed"

        case .setAudioClipVolume(let clipID, let gain):
            guard (0...4).contains(gain) else { throw bad("gain 0-4") }
            try mutateAudioClip(&p, clipID) { $0.gain = gain }
            result.affectedIDs = [clipID]; result.message = "audio clip volume set"

        case .setAudioClipMuted(let clipID, let muted):
            try mutateAudioClip(&p, clipID) { $0.muted = muted }
            result.affectedIDs = [clipID]; result.message = "audio clip mute set"

        case .setAudioTrackVolume(let trackID, let gain):
            guard (0...4).contains(gain) else { throw bad("gain 0-4") }
            guard let t = p.audioTracks.firstIndex(where: { $0.id == trackID }) else { throw bad("audio_track_not_found") }
            p.audioTracks[t].gain = gain
            result.affectedIDs = [trackID]; result.message = "track volume set"

        case .setAudioTrackMuted(let trackID, let muted):
            guard let t = p.audioTracks.firstIndex(where: { $0.id == trackID }) else { throw bad("audio_track_not_found") }
            p.audioTracks[t].muted = muted
            result.affectedIDs = [trackID]; result.message = "track mute set"

        case .setAudioFade(let clipID, let isIn, let duration):
            guard duration >= 0 else { throw bad("fade_negative") }
            if p.clip(clipID) != nil {
                try ProjectCommandExecutor.applyMutating(.setVideoClipFades(clipID: clipID, fadeIn: isIn ? duration : nil, fadeOut: isIn ? nil : duration), to: &p)
            } else {
                try mutateAudioClip(&p, clipID) { if isIn { $0.fadeIn = duration } else { $0.fadeOut = duration } }
            }
            result.affectedIDs = [clipID]; result.message = "fade set"

        case .loopAudioClip(let clipID, let repeatUntil):
            try mutateAudioClip(&p, clipID) {
                $0.loop = true
                if let repeatUntil { $0.repeatUntil = .seconds(repeatUntil) }
            }
            result.affectedIDs = [clipID]; result.message = "audio clip looping"

        case .setAudioClipAutomation(let clipID, let points):
            try mutateAudioClip(&p, clipID) { $0.automation = points.sorted { $0.time.seconds < $1.time.seconds } }
            result.affectedIDs = [clipID]; result.message = "automation set"

        case .editVideoRange(let clipIDs, let range, let change):
            result.affectedIDs = try RangeEdit.applyVideo(clipIDs: clipIDs, range: range, change: change, to: &p)
            result.message = "ranged edit applied"

        case .editAudioClipRange(let clipIDs, let range, let change):
            result.affectedIDs = try RangeEdit.applyAudioClips(clipIDs: clipIDs, range: range, change: change, to: &p)
            result.message = "ranged edit applied"

        case .editAudioTrackRange(let trackIDs, let range, let change):
            result.affectedIDs = try RangeEdit.applyAudioTracks(trackIDs: trackIDs, range: range, change: change, to: &p)
            result.message = "ranged edit applied"

        case .setCanvas(let width, let height, let fit):
            guard width >= 2, height >= 2, width <= 8192, height <= 8192 else { throw bad("canvas_size") }
            p.canvas.width = width; p.canvas.height = height
            if let fit { p.canvas.fit = fit }
            result.message = "canvas set"

        case .selectClip(let clipID):
            if let clipID {
                if p.clip(clipID) != nil {
                    p.selectedClipID = clipID
                } else if p.audioClip(clipID) != nil {
                    p.selectedAudioClipID = clipID
                } else {
                    throw bad("clip_not_found")
                }
            } else {
                p.selectedClipID = nil
                p.selectedAudioClipID = nil
            }
            result.affectedIDs = clipID.map { [$0] } ?? []
            result.message = "selection changed"
        }
        return result
    }

    /// Split one video clip. Returns the new right-hand clip id; the original id
    /// stays on the left piece. `strictInset` is the public split tool (the cut
    /// must fall strictly inside both sides). Range edits pass false so a window
    /// that lands exactly on the minimum piece still splits.
    @discardableResult
    static func splitVideoClip(_ p: inout EditorProject, clipID: UUID, atProjectTime: Double, strictInset: Bool = true) throws -> UUID {
        guard let index = p.clipIndex(clipID), let entry = p.layout(for: clipID) else { throw bad("clip_not_found") }
        let clip = p.videoClips[index]
        let time = CMTime(seconds: atProjectTime, preferredTimescale: 600)
        let local = CMTimeSubtract(time, entry.start)
        let inset = CMTime(seconds: RangeEdit.minPiece, preferredTimescale: 600)
        let inside = strictInset
            ? (local > inset && local < CMTimeSubtract(entry.duration, inset))
            : (local >= inset && local <= CMTimeSubtract(entry.duration, inset))
        guard inside else { throw bad("split_outside_clip") }
        let splitSource = CMTimeAdd(clip.sourceStart.cmTime, CMTimeMultiplyByFloat64(local, multiplier: clip.speed))
        var first = clip
        var second = clip
        second.id = UUID()
        first.sourceEnd = CodableTime(splitSource)
        second.sourceStart = CodableTime(splitSource)
        // Captions split with the range they fall in; the transition out belongs to the
        // second half (it is the edge that meets the next clip).
        first.captions = clip.captions.filter { $0.end <= splitSource.seconds + 0.001 }
        second.captions = clip.captions.filter { $0.start >= splitSource.seconds - 0.001 }
        second.transitionOut = clip.transitionOut
        first.transitionOut = .cut
        // Audio fades: the first half keeps the fade-in, the second the fade-out.
        second.audioFadeIn = 0
        first.audioFadeOut = 0
        p.videoClips[index] = first
        p.videoClips.insert(second, at: index + 1)
        p.selectedClipID = second.id
        return second.id
    }

    /// Split one non-looping audio clip at a project time. Returns the new right-hand id.
    @discardableResult
    static func splitAudioClip(_ p: inout EditorProject, clipID: UUID, atProjectTime: Double, strictInset: Bool = true) throws -> UUID {
        guard let found = p.audioClip(clipID) else { throw bad("audio_clip_not_found") }
        let clip = found.clip
        guard !clip.loop else { throw bad("invalid_arguments") }
        let span = clip.sourceDuration.seconds
        let local = atProjectTime - clip.timelineStart.seconds
        let inset = RangeEdit.minPiece
        let inside = strictInset ? (local > inset && local < span - inset) : (local >= inset && local <= span - inset)
        guard inside else { throw bad("split_outside_clip") }
        guard let trackIndex = p.audioTracks.firstIndex(where: { $0.id == found.track.id }),
              let clipIndex = p.audioTracks[trackIndex].clips.firstIndex(where: { $0.id == clipID }) else {
            throw bad("audio_clip_not_found")
        }
        var first = clip
        var second = clip
        second.id = UUID()
        first.sourceDuration = .seconds(local)
        first.fadeOut = 0
        second.sourceStart = .seconds(clip.sourceStart.seconds + local)
        second.sourceDuration = .seconds(span - local)
        second.timelineStart = .seconds(atProjectTime)
        second.fadeIn = 0
        first.automation = clip.automation.filter { $0.time.seconds < local - 0.0001 }
        second.automation = clip.automation.filter { $0.time.seconds >= local - 0.0001 }.map {
            GainPoint(time: .seconds(max(0, $0.time.seconds - local)), gain: $0.gain)
        }
        p.audioTracks[trackIndex].clips[clipIndex] = first
        p.audioTracks[trackIndex].clips.insert(second, at: clipIndex + 1)
        p.selectedAudioClipID = second.id
        return second.id
    }

    private static func audioClipLocation(_ clipID: UUID, in project: EditorProject) -> (track: Int, clip: Int)? {
        for track in project.audioTracks.indices {
            if let clip = project.audioTracks[track].clips.firstIndex(where: { $0.id == clipID }) {
                return (track, clip)
            }
        }
        return nil
    }

    static func mutateAudioClip(_ p: inout EditorProject, _ clipID: UUID, _ mutate: (inout AudioClip) -> Void) throws {
        for t in p.audioTracks.indices {
            if let c = p.audioTracks[t].clips.firstIndex(where: { $0.id == clipID }) {
                mutate(&p.audioTracks[t].clips[c])
                return
            }
        }
        throw bad("audio_clip_not_found")
    }

    private static func applyNamedEffect(_ request: ApplyNamedEffect, to p: inout EditorProject) throws -> ProjectCommandResult {
        var result = ProjectCommandResult()
        switch request.target.kind {
        case .track(let trackID):
            guard case .volume(let gain) = request.audio else { throw bad("invalid_arguments") }
            guard (0...4).contains(gain) else { throw bad("gain 0-4") }
            guard let index = p.audioTracks.firstIndex(where: { $0.id == trackID }) else { throw bad("audio_track_not_found") }
            p.audioTracks[index].gain = gain
            result.affectedIDs = [trackID]
            result.message = "effect applied"
        case .clip(let clipID):
            if p.clip(clipID) != nil, let effect = request.clipEffect, request.range != nil {
                let ids = try RangeEdit.applyVideo(clipIDs: [clipID], range: request.range, change: .effect(effect), to: &p)
                tagEffects(ids, id: request.effectID, in: &p)
                result.affectedIDs = ids
            } else if p.clip(clipID) != nil, case .volume(let gain) = request.audio, request.range != nil {
                result.affectedIDs = try RangeEdit.applyVideo(
                    clipIDs: [clipID], range: request.range,
                    change: .originalAudio(enabled: gain > 0, gain: gain), to: &p)
            } else if let index = p.clipIndex(clipID) {
                try applyNamedToVideo(&p.videoClips[index], request)
                result.affectedIDs = [clipID]
            } else if let located = audioClipLocation(clipID, in: p) {
                try applyNamedAudio(&p.audioTracks[located.track].clips[located.clip], request)
                result.affectedIDs = [clipID]
            } else {
                throw bad("clip_not_found")
            }
            result.message = "effect applied"
        case .project:
            if p.videoClips.isEmpty && p.audioTracks.allSatisfy(\.clips.isEmpty) { throw bad("invalid_arguments") }
            for index in p.videoClips.indices { try applyNamedToVideo(&p.videoClips[index], request) }
            // A project-wide VOLUME change is the camera audio's gain — that is
            // what "mute audio" / "set the volume" mean with no track named,
            // and it is how the legacy composer already treats a .volume op.
            // Sweeping it across independent audio tracks zeroes a soundtrack
            // bed's clip AND track gains, and the zeroed track gain outlives
            // every clip inserted into that track afterwards, so re-adding
            // the soundtrack stays silent. Audio tracks have their own
            // volume/mute commands; fades still apply project-wide.
            if request.audio != nil, request.effectID != "volume" {
                for track in p.audioTracks.indices {
                    for clip in p.audioTracks[track].clips.indices {
                        try applyNamedAudio(&p.audioTracks[track].clips[clip], request)
                    }
                }
            }
            result.affectedIDs = p.videoClips.map(\.id)
            result.message = "effect applied"
        }
        return result
    }

    /// The shared range splitter appends the effect. Record the registry id on that last effect.
    private static func tagEffects(_ ids: [UUID], id: String, in project: inout EditorProject) {
        for clipID in ids {
            guard let index = project.clipIndex(clipID) else { continue }
            var clip = project.videoClips[index]
            if clip.effectTags == nil {
                clip.effectTags = Array(repeating: EffectTag(id: ""), count: max(0, clip.effects.count - 1))
            }
            if (clip.effectTags?.count ?? 0) < clip.effects.count {
                clip.effectTags?.append(EffectTag(id: id, start: nil, end: nil))
            }
            project.videoClips[index] = clip
        }
    }

    private static func applyNamedToVideo(_ clip: inout VideoClip, _ request: ApplyNamedEffect) throws {
        if let audio = request.audio {
            switch audio {
            case .volume(let gain):
                guard (0...4).contains(gain) else { throw bad("gain 0-4") }
                clip.audioGain = gain
                clip.originalAudioEnabled = gain > 0
            case .fade(let isIn, let duration):
                guard duration >= 0 else { throw bad("fade_negative") }
                if isIn { clip.audioFadeIn = duration } else { clip.audioFadeOut = duration }
            }
        }
        if let effect = request.clipEffect {
            if clip.effectTags == nil {
                clip.effectTags = Array(repeating: EffectTag(id: ""), count: clip.effects.count)
            }
            clip.effects.append(effect)
            clip.effectTags?.append(EffectTag(id: request.effectID, start: request.range?.start, end: request.range?.end))
        }
    }

    private static func applyNamedAudio(_ clip: inout AudioClip, _ request: ApplyNamedEffect) throws {
        switch request.audio {
        case .volume(let gain):
            guard (0...4).contains(gain) else { throw bad("gain 0-4") }
            clip.gain = gain
        case .fade(let isIn, let duration):
            guard duration >= 0 else { throw bad("fade_negative") }
            if isIn { clip.fadeIn = duration } else { clip.fadeOut = duration }
        case nil:
            throw bad("invalid_arguments")
        }
    }

    private static func clearNamedEffect(_ request: ClearNamedEffect, to p: inout EditorProject) throws -> ProjectCommandResult {
        var result = ProjectCommandResult()
        switch request.target.kind {
        case .track(let trackID):
            guard let index = p.audioTracks.firstIndex(where: { $0.id == trackID }) else { throw bad("audio_track_not_found") }
            if request.effectID == nil || request.effectID == "volume" { p.audioTracks[index].gain = 1 }
            result.affectedIDs = [trackID]
        case .clip(let clipID):
            if let index = p.clipIndex(clipID) {
                clearNamedVideo(&p.videoClips[index], request)
            } else {
                try mutateAudioClip(&p, clipID) { clip in
                    if request.range == nil && (request.effectID == nil || request.effectID == "volume") { clip.gain = 1 }
                    if request.range == nil && (request.effectID == nil || request.effectID == "fade") {
                        clip.fadeIn = 0
                        clip.fadeOut = 0
                    }
                }
            }
            result.affectedIDs = [clipID]
        case .project:
            for index in p.videoClips.indices { clearNamedVideo(&p.videoClips[index], request) }
            if request.range == nil && (request.effectID == nil || request.effectID == "volume") {
                for track in p.audioTracks.indices {
                    p.audioTracks[track].gain = 1
                    for clip in p.audioTracks[track].clips.indices { p.audioTracks[track].clips[clip].gain = 1 }
                }
            }
            result.affectedIDs = p.videoClips.map(\.id)
        }
        result.message = "effects cleared"
        return result
    }

    private static func clearNamedVideo(_ clip: inout VideoClip, _ request: ClearNamedEffect) {
        let tags = clip.effectTags ?? clip.effects.map { _ in EffectTag(id: "") }
        var effects: [ClipEffect] = []
        var kept: [EffectTag] = []
        for (index, effect) in clip.effects.enumerated() {
            let tag = index < tags.count ? tags[index] : EffectTag(id: "")
            if shouldClear(tag: tag, effect: effect, request: request) { continue }
            effects.append(effect)
            kept.append(tag)
        }
        clip.effects = effects
        clip.effectTags = kept
        if request.range == nil && (request.effectID == nil || request.effectID == "volume") {
            clip.audioGain = 1
        }
        if request.range == nil && (request.effectID == nil || request.effectID == "fade") {
            clip.audioFadeIn = 0
            clip.audioFadeOut = 0
        }
    }

    private static func shouldClear(tag: EffectTag, effect: ClipEffect, request: ClearNamedEffect) -> Bool {
        if let range = request.range {
            guard let start = tag.start, let end = tag.end, start < range.end, range.start < end else { return false }
        }
        guard let id = request.effectID else { return request.range == nil || tag.start != nil }
        if tag.id == id { return true }
        if !tag.id.isEmpty { return false }
        switch (id, effect) {
        case ("brightness", .colorControls), ("contrast", .colorControls), ("saturation", .colorControls), ("color_controls", .colorControls):
            return true
        case ("hue", .hue), ("color_filter", .colorFilter), ("crop", .crop), ("rotate", .rotate),
             ("level_horizon", .levelHorizon):
            return true
        case ("flip_horizontal", .flipHorizontal), ("flip_vertical", .flipVertical):
            return true
        default:
            return false
        }
    }
}
