import CoreMedia
import Foundation

// MARK: - Target and range
//
// Shared by every ranged edit and by the next `apply_effect` tool. `target`
// names one clip, one audio track, or the whole project. `range` is an optional
// project-timeline window in seconds. Applying a window is one project command:
// clips are split at the window edges only when the per-clip model needs a
// boundary, then the edit lands on the in-window piece. Undo restores the
// pre-split project.

enum EditTargetKind: Equatable, Sendable {
    case clip(UUID)
    case track(UUID)
    case project
}

struct EditTarget: Equatable, Sendable {
    var kind: EditTargetKind
}

struct EditRange: Equatable, Sendable {
    var start: Double
    var end: Double
}

/// Which ids a tool can name. A video edit has no track id; a track edit has no clip id.
enum EditDomain: Equatable, Sendable {
    case video
    case audioClip
    case audioTrack
}

struct ParsedEditScope: Equatable, Sendable {
    var target: EditTarget?
    var range: EditRange?
    /// The tool's own clipId or trackId when `target` is absent (or agrees with it).
    var legacyID: UUID?
}

struct ResolvedEditScope: Equatable, Sendable {
    var ids: [UUID]
    var range: EditRange?
}

/// Failure for `Result`s in the parser and resolver. `String` is not an `Error`.
enum EditScopeFailure: Error, Equatable, Sendable {
    case code(String)
    var code: String {
        switch self { case .code(let code): return code }
    }
}

enum VideoRangeChange: Equatable, Sendable {
    case speed(Double)
    case effect(ClipEffect)
    case clearEffects
    case originalAudio(enabled: Bool?, gain: Double?)
    case audioEffect(AudioEffectOp)
}

enum AudioClipRangeChange: Equatable, Sendable {
    case gain(Double)
    case muted(Bool)
}

enum AudioTrackRangeChange: Equatable, Sendable {
    case gain(Double)
    case muted(Bool)
}

// MARK: - Parsing

enum EditTargetParsing {
    /// True when the call carries this edit scope. `normalize_audio.target` is a
    /// loudness number and does not count; only the `{clipId|trackId|project}` object does.
    static func hasScope(_ args: [String: JSONValue]) -> Bool {
        if args["range"]?.objectValue?["start"] != nil || args["range"]?.objectValue?["end"] != nil { return true }
        guard let target = args["target"]?.objectValue else { return false }
        return target["clipId"] != nil || target["trackId"] != nil || target["project"] != nil
    }

    /// Read `target` and `range` off a tool call. `legacyKey` is `clipId` or
    /// `trackId`. A legacy id that disagrees with `target` is `invalid_arguments`.
    static func parse(args: [String: JSONValue], legacyKey: String?) -> Result<ParsedEditScope, EditScopeFailure> {
        var parsed = ParsedEditScope()
        if let raw = args["target"] {
            guard let object = raw.objectValue else { return .failure(.code("invalid_arguments")) }
            let selectors = ["clipId", "trackId", "project"].filter { object[$0] != nil }
            guard selectors.count == 1 else { return .failure(.code("invalid_arguments")) }
            switch selectors[0] {
            case "clipId":
                guard let id = uuid(object["clipId"]) else { return .failure(.code("invalid_arguments")) }
                parsed.target = EditTarget(kind: .clip(id))
            case "trackId":
                guard let id = uuid(object["trackId"]) else { return .failure(.code("invalid_arguments")) }
                parsed.target = EditTarget(kind: .track(id))
            default:
                guard let flag = object["project"], case .bool(true) = flag else {
                    return .failure(.code("invalid_arguments"))
                }
                parsed.target = EditTarget(kind: .project)
            }
        }
        if let legacyKey, args[legacyKey] != nil {
            guard let id = uuid(args[legacyKey]) else { return .failure(.code("invalid_arguments")) }
            if let target = parsed.target {
                switch target.kind {
                case .clip(let targetID), .track(let targetID):
                    guard targetID == id else { return .failure(.code("invalid_arguments")) }
                case .project:
                    return .failure(.code("invalid_arguments"))
                }
            }
            parsed.legacyID = id
        }
        if args["range"] != nil {
            guard let object = args["range"]?.objectValue,
                  let start = object["start"]?.doubleValue, let end = object["end"]?.doubleValue,
                  start.isFinite, end.isFinite, start >= 0, end > start else {
                return .failure(.code("invalid_arguments"))
            }
            parsed.range = EditRange(start: start, end: end)
        }
        return .success(parsed)
    }

    private static func uuid(_ value: JSONValue?) -> UUID? {
        guard let raw = value?.stringValue?.trimmingCharacters(in: .whitespaces), !raw.isEmpty else { return nil }
        return UUID(uuidString: raw)
    }
}

// MARK: - Resolution

enum EditTargetResolver {
    /// Turn a parsed scope into the ids the edit should touch. Missing ids use
    /// the contract's not-found codes. An empty id list means "every clip, and
    /// there are none" — the applier treats that as a no-op when there is no range.
    static func resolve(_ parsed: ParsedEditScope, domain: EditDomain, project: EditorProject, omittedMeansAll: Bool) -> Result<ResolvedEditScope, EditScopeFailure> {
        let kind: EditTargetKind?
        if let target = parsed.target {
            kind = target.kind
        } else if let legacyID = parsed.legacyID {
            kind = domain == .audioTrack ? .track(legacyID) : .clip(legacyID)
        } else if omittedMeansAll {
            kind = .project
        } else {
            return .failure(.code("invalid_arguments"))
        }
        guard let kind else { return .failure(.code("invalid_arguments")) }
        switch domain {
        case .video:
            switch kind {
            case .track:
                return .failure(.code("invalid_arguments"))
            case .clip(let id):
                guard project.clip(id) != nil else { return .failure(.code("clip_not_found")) }
                return .success(ResolvedEditScope(ids: [id], range: parsed.range))
            case .project:
                return .success(ResolvedEditScope(ids: project.videoClips.map(\.id), range: parsed.range))
            }
        case .audioClip:
            switch kind {
            case .clip(let id):
                guard project.audioClip(id) != nil else { return .failure(.code("audio_clip_not_found")) }
                return .success(ResolvedEditScope(ids: [id], range: parsed.range))
            case .track(let id):
                guard let track = project.audioTrack(id) else { return .failure(.code("audio_track_not_found")) }
                return .success(ResolvedEditScope(ids: track.clips.map(\.id), range: parsed.range))
            case .project:
                let ids = project.audioTracks.flatMap { $0.clips.map(\.id) }
                return .success(ResolvedEditScope(ids: ids, range: parsed.range))
            }
        case .audioTrack:
            switch kind {
            case .clip:
                return .failure(.code("invalid_arguments"))
            case .track(let id):
                guard project.audioTrack(id) != nil else { return .failure(.code("audio_track_not_found")) }
                return .success(ResolvedEditScope(ids: [id], range: parsed.range))
            case .project:
                return .success(ResolvedEditScope(ids: project.audioTracks.map(\.id), range: parsed.range))
            }
        }
    }
}

// MARK: - Range application

enum RangeEdit {
    /// Smallest piece a split will keep. Matches the split guard in `ProjectCommand`.
    static let minPiece = 0.05

    /// Clamp `range` to `[0, extent)`. Nil when the window misses that extent or is shorter than `minPiece`.
    static func clamp(_ range: EditRange, extent: Double) -> EditRange? {
        guard range.start.isFinite, range.end.isFinite, range.end > range.start, range.start >= 0 else { return nil }
        guard extent > 0, range.start < extent - 0.0001 else { return nil }
        let end = min(range.end, extent)
        guard end - range.start >= minPiece - 0.0001 else { return nil }
        return EditRange(start: range.start, end: end)
    }

    /// Intersection of a clip span with a range. A leftover shorter than `minPiece`
    /// is absorbed into the edit so the split never creates an unusable sliver.
    static func editWindow(spanStart: Double, spanEnd: Double, range: EditRange) -> (start: Double, end: Double)? {
        guard spanEnd - spanStart > 0.001 else { return nil }
        var start = max(spanStart, range.start)
        var end = min(spanEnd, range.end)
        guard end - start > 0.001 else { return nil }
        if start - spanStart <= minPiece { start = spanStart }
        if spanEnd - end <= minPiece { end = spanEnd }
        guard end - start >= minPiece - 0.0001 else { return nil }
        return (start, end)
    }

    static func applyVideo(clipIDs: [UUID], range: EditRange?, change: VideoRangeChange, to project: inout EditorProject) throws -> [UUID] {
        if clipIDs.isEmpty {
            if range != nil { throw ProjectCommandError.invalid("invalid_timeline_position") }
            return []
        }
        let active = try activeRange(range, extent: project.durationSeconds)
        // Layout is snapshotted first: splits preserve each clip's project span
        // until a speed change, and speed is applied only after every split.
        let layout = project.layout
        var pieces: [UUID] = []
        for id in clipIDs {
            guard let entry = layout.first(where: { $0.clipID == id }) else { throw ProjectCommandError.invalid("clip_not_found") }
            if let active {
                guard let window = editWindow(spanStart: entry.start.seconds, spanEnd: entry.end.seconds, range: active) else { continue }
                pieces.append(try isolateVideo(id, spanStart: entry.start.seconds, spanEnd: entry.end.seconds, window: window, in: &project))
            } else {
                pieces.append(id)
            }
        }
        if pieces.isEmpty { throw ProjectCommandError.invalid("invalid_timeline_position") }
        for id in pieces { try apply(change, toVideo: id, in: &project) }
        if let first = pieces.first { project.selectedClipID = first }
        return pieces
    }

    static func applyAudioClips(clipIDs: [UUID], range: EditRange?, change: AudioClipRangeChange, to project: inout EditorProject) throws -> [UUID] {
        try validate(change)
        if clipIDs.isEmpty {
            if range != nil { throw ProjectCommandError.invalid("invalid_timeline_position") }
            return []
        }
        let extent = audioExtent(clipIDs, project: project)
        let active = try activeRange(range, extent: extent)
        var pieces: [UUID] = []
        for id in clipIDs {
            guard let found = project.audioClip(id) else { throw ProjectCommandError.invalid("audio_clip_not_found") }
            let spanStart = found.clip.timelineStart.seconds
            let spanEnd = spanStart + placedLength(found.clip, project: project)
            if let active {
                guard let window = editWindow(spanStart: spanStart, spanEnd: spanEnd, range: active) else { continue }
                if found.clip.loop {
                    try applyLooping(id, window: window, placed: spanEnd - spanStart, change: change, to: &project)
                    pieces.append(id)
                } else {
                    let piece = try isolateAudio(id, spanStart: spanStart, spanEnd: spanEnd, window: window, in: &project)
                    try apply(change, toAudio: piece, in: &project)
                    pieces.append(piece)
                }
            } else {
                try apply(change, toAudio: id, in: &project)
                pieces.append(id)
            }
        }
        if pieces.isEmpty { throw ProjectCommandError.invalid("invalid_timeline_position") }
        if let first = pieces.first { project.selectedAudioClipID = first }
        return pieces
    }

    static func applyAudioTracks(trackIDs: [UUID], range: EditRange?, change: AudioTrackRangeChange, to project: inout EditorProject) throws -> [UUID] {
        if trackIDs.isEmpty {
            if range != nil { throw ProjectCommandError.invalid("invalid_timeline_position") }
            return []
        }
        if range == nil {
            var affected: [UUID] = []
            for id in trackIDs {
                guard let index = project.audioTracks.firstIndex(where: { $0.id == id }) else {
                    throw ProjectCommandError.invalid("audio_track_not_found")
                }
                switch change {
                case .gain(let gain):
                    guard (0...4).contains(gain) else { throw ProjectCommandError.invalid("gain 0-4") }
                    project.audioTracks[index].gain = gain
                case .muted(let muted):
                    project.audioTracks[index].muted = muted
                }
                affected.append(id)
            }
            return affected
        }
        let clipIDs = trackIDs.flatMap { project.audioTrack($0)?.clips.map(\.id) ?? [] }
        let clipChange: AudioClipRangeChange = switch change {
        case .gain(let gain): .gain(gain)
        case .muted(let muted): .muted(muted)
        }
        // A ranged track edit changes the in-window pieces. The track multiplier
        // and the track mute flag stay as they were.
        return try applyAudioClips(clipIDs: clipIDs, range: range, change: clipChange, to: &project)
    }

    // MARK: Pieces

    private static func activeRange(_ range: EditRange?, extent: Double) throws -> EditRange? {
        guard let range else { return nil }
        guard let clamped = clamp(range, extent: extent) else { throw ProjectCommandError.invalid("invalid_timeline_position") }
        return clamped
    }

    private static func isolateVideo(_ id: UUID, spanStart: Double, spanEnd: Double, window: (start: Double, end: Double), in project: inout EditorProject) throws -> UUID {
        var current = id
        if window.start - spanStart > minPiece {
            current = try ProjectCommandExecutor.splitVideoClip(&project, clipID: current, atProjectTime: window.start, strictInset: false)
        }
        if spanEnd - window.end > minPiece {
            _ = try ProjectCommandExecutor.splitVideoClip(&project, clipID: current, atProjectTime: window.end, strictInset: false)
        }
        return current
    }

    private static func isolateAudio(_ id: UUID, spanStart: Double, spanEnd: Double, window: (start: Double, end: Double), in project: inout EditorProject) throws -> UUID {
        var current = id
        if window.start - spanStart > minPiece {
            current = try ProjectCommandExecutor.splitAudioClip(&project, clipID: current, atProjectTime: window.start, strictInset: false)
        }
        if spanEnd - window.end > minPiece {
            _ = try ProjectCommandExecutor.splitAudioClip(&project, clipID: current, atProjectTime: window.end, strictInset: false)
        }
        return current
    }

    private static func apply(_ change: VideoRangeChange, toVideo id: UUID, in project: inout EditorProject) throws {
        guard let index = project.clipIndex(id) else { throw ProjectCommandError.invalid("clip_not_found") }
        switch change {
        case .speed(let speed):
            guard (0.05...16).contains(speed) else { throw ProjectCommandError.invalid("speed 0.05-16") }
            project.videoClips[index].speed = speed
        case .effect(let effect):
            project.videoClips[index].effects.append(effect)
        case .clearEffects:
            project.videoClips[index].effects.removeAll()
        case .originalAudio(let enabled, let gain):
            if let enabled { project.videoClips[index].originalAudioEnabled = enabled }
            if let gain {
                guard (0...4).contains(gain) else { throw ProjectCommandError.invalid("gain 0-4") }
                project.videoClips[index].audioGain = gain
            }
        case .audioEffect(let effect):
            var list = project.videoClips[index].audioEffects ?? []
            list.append(effect)
            project.videoClips[index].audioEffects = list
        }
    }

    private static func apply(_ change: AudioClipRangeChange, toAudio id: UUID, in project: inout EditorProject) throws {
        guard project.audioClip(id) != nil else { throw ProjectCommandError.invalid("audio_clip_not_found") }
        switch change {
        case .gain(let gain):
            guard (0...4).contains(gain) else { throw ProjectCommandError.invalid("gain 0-4") }
            try ProjectCommandExecutor.mutateAudioClip(&project, id) { $0.gain = gain }
        case .muted(let muted):
            try ProjectCommandExecutor.mutateAudioClip(&project, id) { $0.muted = muted }
        }
    }

    private static func validate(_ change: AudioClipRangeChange) throws {
        if case .gain(let gain) = change, !(0...4).contains(gain) {
            throw ProjectCommandError.invalid("gain 0-4")
        }
    }

    private static func placedLength(_ clip: AudioClip, project: EditorProject) -> Double {
        if clip.loop { return clip.outputDuration(projectEnd: project.duration).seconds }
        return clip.sourceDuration.seconds
    }

    private static func audioExtent(_ ids: [UUID], project: EditorProject) -> Double {
        var extent = project.durationSeconds
        for id in ids {
            guard let found = project.audioClip(id) else { continue }
            extent = max(extent, found.clip.timelineStart.seconds + placedLength(found.clip, project: project))
        }
        return extent
    }

    /// A looping clip is one placed span, so a window is an automation hold
    /// instead of a split. Each window is written on top of the current envelope:
    /// points outside it stay, and the hold inside it replaces whatever was there
    /// (including an earlier mute stored as a zero hold while `muted` is still false).
    private static func applyLooping(_ id: UUID, window: (start: Double, end: Double), placed: Double, change: AudioClipRangeChange, to project: inout EditorProject) throws {
        guard let found = project.audioClip(id) else { throw ProjectCommandError.invalid("audio_clip_not_found") }
        let coversAll = abs(window.start - found.clip.timelineStart.seconds) < 0.001
            && abs(window.end - (found.clip.timelineStart.seconds + placed)) < 0.001
        if coversAll {
            try apply(change, toAudio: id, in: &project)
            return
        }
        let localStart = max(0, window.start - found.clip.timelineStart.seconds)
        let localEnd = min(placed, window.end - found.clip.timelineStart.seconds)
        try ProjectCommandExecutor.mutateAudioClip(&project, id) { clip in
            switch change {
            case .gain(let gain):
                let inside: Double
                let base: [GainPoint]
                if clip.gain == 0 {
                    // A zero base makes every multiplier silent. Raise the base to the
                    // requested gain and treat the previous audible shape as silence.
                    guard gain > 0 else { return }
                    clip.gain = gain
                    inside = 1
                    base = [GainPoint(time: .seconds(0), gain: 0)]
                } else {
                    inside = gain / clip.gain
                    base = clip.automation
                }
                clip.automation = RangeEdit.overlay(existing: base, localStart: localStart, localEnd: localEnd, placed: placed, inside: inside)
            case .muted(let muted):
                if muted {
                    guard !clip.muted else { return }
                    clip.automation = RangeEdit.overlay(existing: clip.automation, localStart: localStart, localEnd: localEnd, placed: placed, inside: 0)
                } else if clip.muted {
                    // The boolean mute silenced the whole clip. Clearing it would
                    // bring every region back, so the outside of this window stays at 0.
                    clip.muted = false
                    clip.automation = RangeEdit.overlay(
                        existing: [GainPoint(time: .seconds(0), gain: 0)],
                        localStart: localStart, localEnd: localEnd, placed: placed, inside: 1)
                } else {
                    // The mute was an automation hold. Restore full clip gain in the
                    // window and leave every other hold alone.
                    clip.automation = RangeEdit.overlay(existing: clip.automation, localStart: localStart, localEnd: localEnd, placed: placed, inside: 1)
                }
            }
        }
    }

    /// Multiplier at `time` (clip-local seconds). Empty automation is a flat 1,
    /// which is what the mixer plays before the first point. Between points the
    /// value ramps, matching `ProjectComposer`. At and after the last point it holds.
    static func multiplier(at time: Double, automation: [GainPoint]) -> Double {
        let points = automation.sorted { $0.time.seconds < $1.time.seconds }
        guard let first = points.first else { return 1 }
        if time < first.time.seconds - 1e-6 { return 1 }
        var previous = first
        if time <= first.time.seconds + 1e-9 { return first.gain }
        for point in points.dropFirst() {
            if time < point.time.seconds - 1e-9 {
                let span = point.time.seconds - previous.time.seconds
                if span <= 1e-9 { return point.gain }
                let u = (time - previous.time.seconds) / span
                return previous.gain + (point.gain - previous.gain) * u
            }
            previous = point
        }
        return previous.gain
    }

    /// Write a flat hold of `inside` on `[localStart, localEnd)` over `existing`.
    /// Keyframes outside the window are kept. The value just outside each edge is
    /// sampled from the old curve so a later edit does not erase an earlier one.
    static func overlay(existing: [GainPoint], localStart: Double, localEnd: Double, placed: Double, inside: Double) -> [GainPoint] {
        let eps = 0.001
        guard localEnd > localStart + 1e-4 else { return existing }
        let before = multiplier(at: max(0, localStart - eps), automation: existing)
        let after = multiplier(at: min(placed, localEnd), automation: existing)
        var points = existing.filter { point in
            let t = point.time.seconds
            return t < localStart - eps || t >= localEnd
        }
        var written: [GainPoint] = []
        if localStart > eps {
            written.append(GainPoint(time: .seconds(localStart - eps), gain: before))
        }
        written.append(GainPoint(time: .seconds(localStart), gain: inside))
        let holdEnd = max(localStart, localEnd - eps)
        if holdEnd > localStart + 1e-6 {
            written.append(GainPoint(time: .seconds(holdEnd), gain: inside))
        }
        if localEnd < placed - eps {
            written.append(GainPoint(time: .seconds(localEnd), gain: after))
        }
        points.removeAll { point in
            written.contains { abs($0.time.seconds - point.time.seconds) < 0.0008 }
        }
        return dedupe(points + written)
    }

    private static func dedupe(_ points: [GainPoint]) -> [GainPoint] {
        var out: [GainPoint] = []
        for point in points.sorted(by: { $0.time.seconds < $1.time.seconds }) {
            if let last = out.last, abs(last.time.seconds - point.time.seconds) < 0.0008 {
                out[out.count - 1] = point
            } else {
                out.append(point)
            }
        }
        return out
    }
}
