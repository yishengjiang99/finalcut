import CoreGraphics
import CoreMedia
import Foundation

/// Cheap signals for the suggestion row. Built from the open clip without decoding audio:
/// duration and the frame the user sees, whether an audio track is on, caption cues already
/// on the clip, and a music track or soundtrack. Speech is not measured. An enabled audio
/// track, a voiceover, or existing captions count as speech; a silent clip does not.
struct ClipChipContext: Equatable, Sendable {
    var isPhoto: Bool
    var duration: Double
    var width: Int
    var height: Int
    var hasAudio: Bool
    /// Original audio, a voiceover, or caption cues. Not a waveform scan.
    var hasSpeech: Bool
    /// Caption cues already exist, so a transcript can be shown.
    var hasCaptions: Bool
    var hasMusic: Bool

    /// Width / height. Zero when the frame size is unknown.
    var aspectRatio: Double {
        guard width > 0, height > 0 else { return 0 }
        return Double(width) / Double(height)
    }

    /// Clearly landscape (about 4:3 and wider). Square frames are neither landscape nor vertical.
    var isLandscape: Bool { aspectRatio >= 1.15 }
    var isVertical: Bool { width > 0 && height > 0 && Double(height) / Double(width) >= 1.15 }
    var isSquare: Bool { aspectRatio >= 0.9 && aspectRatio <= 1.1 && aspectRatio > 0 }
    /// Long enough that trimming to 15s or a 1.5× speed-up changes the clip.
    var isLong: Bool { duration >= 20 }
    /// Short enough that half speed stays a short clip.
    var isShort: Bool { duration > 0 && duration <= 15 }
}

/// Picks the suggestion chips under the timeline.
///
/// `select` is pure: the same context and seed always return the same row. The one or two
/// highest-scoring chips stay first. Chips that match a strong signal (speech, landscape,
/// a long or short duration, ducking, an existing transcript) stay in the row. The rest
/// rotate with the seed so the tail is not identical for every clip and session.
///
/// Stabilize and Remove silences sit in that rotating tail. Stabilize is offered for
/// any video (a longer clip scores a little higher, so it is nearer the front of the
/// pool before the shuffle). Remove silences is offered only when the clip has speech
/// or an enabled audio track. Neither is pinned. Tapping either chip still sends the
/// same prompt; HeavyEditRoute turns it into a run_filter_graph recipe.
enum SuggestionSelection {
    /// How many chips the row holds. More than fit on a phone, so the row scrolls.
    static let rowLimit = 8
    /// Highest-scoring chips kept at the front, ahead of the rotated tail.
    static let pinnedCount = 2

    static func select(context: ClipChipContext, seed: String, limit: Int = rowLimit) -> [SuggestionPill] {
        let ranked = catalog
            .filter { $0.include(context) }
            .sorted { lhs, rhs in
                let left = lhs.score(context)
                let right = rhs.score(context)
                if left != right { return left > right }
                return lhs.pill.id < rhs.pill.id
            }
        let pin = min(pinnedCount, ranked.count)
        let prefix = Array(ranked.prefix(pin))
        let pinnedIDs = Set(prefix.map(\.pill.id))
        let anchored = ranked.filter { !pinnedIDs.contains($0.pill.id) && $0.anchor(context) }
        let fillers = ranked.filter { !pinnedIDs.contains($0.pill.id) && !$0.anchor(context) }
        let ordered = prefix + anchored + SeededOrder.shuffle(fillers, seed: seed)
        return Array(ordered.prefix(max(0, limit))).map(\.pill)
    }

    /// Signals from the open stack. A single clip uses the canvas after edits (so a clip
    /// already padded to 9:16 is vertical). One clip among several uses that clip's
    /// oriented size, or its crop if it has one.
    static func context(stack: EditStack?, isPhoto: Bool = false) -> ClipChipContext {
        guard let stack else {
            return ClipChipContext(isPhoto: isPhoto, duration: 0, width: 0, height: 0,
                                   hasAudio: false, hasSpeech: false, hasCaptions: false, hasMusic: false)
        }
        let canvas = stack.canvas
        let photo = canvas.isPhoto || isPhoto
        let project = stack.project
        let clip = selectedClip(in: project)
        let many = (project?.videoClips.count ?? 0) > 1
        let size = many ? frameSize(clip: clip, project: project) : (canvas.width, canvas.height)
        let duration = many ? (clip.map { CMTimeGetSeconds($0.outputDuration) } ?? canvas.duration) : canvas.duration
        let captions = hasCaptionCues(stack: stack, clip: clip, many: many)
        let audio = clipHasAudio(stack: stack, clip: clip, many: many)
        let voiceover = hasVoiceover(project)
        let speech = !photo && (captions || audio || voiceover)
        return ClipChipContext(
            isPhoto: photo,
            duration: duration.isFinite && duration > 0 ? duration : 0,
            width: max(0, size.0),
            height: max(0, size.1),
            hasAudio: audio,
            hasSpeech: speech,
            hasCaptions: captions,
            hasMusic: hasMusic(stack)
        )
    }

    /// Same clip in one editor session stays put. Another clip, or the next launch, rotates the tail.
    static func seed(session: String, stack: EditStack?) -> String {
        let identity: String
        if let project = stack?.project {
            if let id = project.selectedClipID, project.clip(id) != nil {
                identity = id.uuidString
            } else if project.videoClips.count == 1, let only = project.videoClips.first {
                identity = only.id.uuidString
            } else {
                identity = project.id.uuidString
            }
        } else if let base = stack?.base {
            identity = base.path
        } else {
            identity = "none"
        }
        return "\(session)|\(identity)"
    }

    // MARK: - Catalog

    private struct Chip {
        var pill: SuggestionPill
        var score: (ClipChipContext) -> Int
        var include: (ClipChipContext) -> Bool
        var anchor: (ClipChipContext) -> Bool
    }

    private static func chip(
        _ id: String, _ label: String, _ prompt: String, _ icon: String,
        score: @escaping (ClipChipContext) -> Int,
        anchor: @escaping (ClipChipContext) -> Bool = { _ in false },
        when: @escaping (ClipChipContext) -> Bool
    ) -> Chip {
        Chip(
            pill: SuggestionPill(id: id, label: label, prompt: prompt, icon: icon),
            score: score, include: when, anchor: anchor
        )
    }

    private static func video(_ id: String, _ label: String, _ prompt: String, _ icon: String,
                              score: Int, anchor: Bool = false,
                              when: @escaping (ClipChipContext) -> Bool = { _ in true }) -> Chip {
        chip(id, label, prompt, icon, score: { _ in score }, anchor: { _ in anchor }) {
            !$0.isPhoto && when($0)
        }
    }

    /// Every chip maps to a tool the iOS assistant already has, or is a prompt the chat
    /// answers without a new edit operation (transcript, summarize, translate speech).
    private static let catalog: [Chip] = [
        video("v-captions", "Captions",
              "Add captions from what's said in the video.", "captions.bubble",
              score: 100, anchor: true, when: { $0.hasSpeech }),
        video("v-captions-zh", "Chinese captions",
              "Add Chinese captions translated from what's said in the video.", "character.bubble",
              score: 76, when: { $0.hasSpeech }),
        chip("v-transcript", "Transcript",
             "Show the transcript.", "text.quote",
             score: { $0.hasCaptions ? 94 : 68 },
             anchor: { $0.hasCaptions },
             when: { !$0.isPhoto && $0.hasSpeech }),
        video("v-summarize", "Summarize",
              "Summarize what's said in this video.", "list.bullet",
              score: 62, when: { $0.hasSpeech }),
        video("v-translate-zh", "Translate speech",
              "Translate the speech to Chinese.", "arrow.left.arrow.right",
              score: 66, when: { $0.hasSpeech }),
        video("v-trim-15", "Trim to 15s",
              "Trim the video to the first 15 seconds.", "scissors",
              score: 92, anchor: true, when: { $0.isLong }),
        video("v-speed-15", "Speed up 1.5×",
              "Play the video at 1.5× speed.", "hare",
              score: 86, anchor: true, when: { $0.isLong }),
        video("v-slowmo", "Slow motion",
              "Play the video at half speed.", "tortoise",
              score: 90, anchor: true, when: { $0.isShort }),
        video("v-vertical", "Vertical 9:16",
              "Make the video vertical (9:16) for Reels and TikTok.", "rectangle.portrait",
              score: 96, anchor: true, when: { $0.isLandscape }),
        video("v-square", "Square",
              "Make the video square (1:1).", "square",
              score: 48, when: { $0.width > 0 && $0.height > 0 && !$0.isSquare }),
        video("v-music", "Add music",
              "Add background music that fits this video.", "music.note",
              score: 70, when: { !$0.hasMusic }),
        video("v-duck", "Duck music",
              "Lower the background music whenever somebody is speaking, but keep voices loud.", "waveform",
              score: 98, anchor: true, when: { $0.hasMusic && $0.hasSpeech }),
        video("v-brighten", "Brighten",
              "Make the video a little brighter.", "sun.max",
              score: 44),
        video("v-grade", "Color grade",
              "Give the video a cinematic color grade.", "paintpalette",
              score: 46),
        video("v-warm", "Warmer look",
              "Give the video warmer tones.", "thermometer.sun",
              score: 40),
        video("v-title", "Add a title",
              "Add a title at the top of the video in large white text. Ask me what it should say first.", "textformat",
              score: 58),
        video("v-mute", "Mute audio",
              "Mute the audio.", "speaker.slash",
              score: 36, when: { $0.hasAudio }),
        video("v-reverse", "Reverse",
              "Reverse the video, picture and audio.", "gobackward",
              score: 32),
        chip("v-stabilize", "Stabilize",
             "Stabilize this video.", "viewfinder",
             score: { $0.isLong ? 52 : 34 },
             when: { !$0.isPhoto }),
        chip("v-silence", "Remove silences",
             "Remove the silences.", "waveform.slash",
             score: { _ in 38 },
             when: { !$0.isPhoto && ($0.hasSpeech || $0.hasAudio) }),

        chip("p-vertical", "Vertical 9:16",
             "Make the photo vertical (9:16).", "rectangle.portrait",
             score: { _ in 96 }, anchor: { _ in true },
             when: { $0.isPhoto && $0.isLandscape }),
        chip("p-brighten", "Brighten",
             "Make the photo a little brighter.", "sun.max",
             score: { _ in 72 }, when: { $0.isPhoto }),
        chip("p-bw", "Black and white",
             "Make the photo black and white.", "circle.lefthalf.filled",
             score: { _ in 64 }, when: { $0.isPhoto }),
        chip("p-vivid", "More vivid",
             "Make the colors a little more vivid.", "paintpalette",
             score: { _ in 60 }, when: { $0.isPhoto }),
        chip("p-warm", "Warmer look",
             "Give the photo warmer tones.", "thermometer.sun",
             score: { _ in 56 }, when: { $0.isPhoto }),
        chip("p-text", "Add text",
             "Add text to the photo. Ask me what it should say first.", "textformat",
             score: { _ in 54 }, when: { $0.isPhoto }),
        chip("p-square", "Square 1:1",
             "Make the photo square (1:1) for Instagram.", "square",
             score: { _ in 50 },
             when: { $0.isPhoto && $0.width > 0 && $0.height > 0 && !$0.isSquare }),
    ]

    // MARK: - Stack signals

    private static func selectedClip(in project: EditorProject?) -> VideoClip? {
        guard let project else { return nil }
        if let id = project.selectedClipID, let clip = project.clip(id) { return clip }
        if project.videoClips.count == 1 { return project.videoClips[0] }
        return nil
    }

    private static func frameSize(clip: VideoClip?, project: EditorProject?) -> (Int, Int) {
        guard let clip, let project, let asset = project.assets.first(where: { $0.id == clip.assetID }) else {
            let canvas = project?.canvas
            return (canvas?.width ?? 0, canvas?.height ?? 0)
        }
        if let crop = clip.effects.reversed().compactMap({ effect -> (Int, Int)? in
            if case .crop(_, _, let width, let height) = effect { return (width, height) }
            return nil
        }).first {
            return crop
        }
        let rect = CGRect(origin: .zero, size: asset.naturalSize.cgSize).applying(asset.preferredTransform.cgTransform)
        let width = Int(abs(rect.width).rounded())
        let height = Int(abs(rect.height).rounded())
        if width > 0, height > 0 { return (width, height) }
        return (project.canvas.width, project.canvas.height)
    }

    private static func clipHasAudio(stack: EditStack, clip: VideoClip?, many: Bool) -> Bool {
        if let clip, let project = stack.project, let asset = project.assets.first(where: { $0.id == clip.assetID }) {
            return asset.hasAudio && clip.originalAudioEnabled && clip.audioGain > 0
        }
        if many, let project = stack.project {
            return project.videoClips.contains { item in
                guard let asset = project.assets.first(where: { $0.id == item.assetID }) else { return false }
                return asset.hasAudio && item.originalAudioEnabled && item.audioGain > 0
            }
        }
        return stack.canvas.hasAudio
    }

    private static func hasCaptionCues(stack: EditStack, clip: VideoClip?, many: Bool) -> Bool {
        if let clip, !clip.captions.isEmpty { return true }
        if clip == nil, let project = stack.project {
            if !project.captions.isEmpty || project.videoClips.contains(where: { !$0.captions.isEmpty }) { return true }
        }
        if many { return false }
        return stack.entries.contains { entry in
            switch entry.op {
            case .captions(let burn): return !burn.cues.isEmpty
            case .lyricCaptions: return true
            default: return false
            }
        }
    }

    private static func hasVoiceover(_ project: EditorProject?) -> Bool {
        guard let project else { return false }
        return project.audioTracks.contains { track in
            track.kind == .voiceover && !track.muted && track.clips.contains { !$0.muted }
        }
    }

    private static func hasMusic(_ stack: EditStack) -> Bool {
        if stack.soundtrack != nil { return true }
        guard let project = stack.project else { return false }
        return project.audioTracks.contains { track in
            track.kind == .music && !track.muted && track.clips.contains { !$0.muted }
        }
    }
}

/// Deterministic shuffle. Swift's `Hasher` is salted per process, so it cannot seed a row.
private enum SeededOrder {
    struct SplitMix64: RandomNumberGenerator {
        var state: UInt64
        mutating func next() -> UInt64 {
            state &+= 0x9E3779B97F4A7C15
            var z = state
            z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9
            z = (z ^ (z >> 27)) &* 0x94D049BB133111EB
            return z ^ (z >> 31)
        }
    }

    static func fnv64(_ string: String) -> UInt64 {
        var hash: UInt64 = 14_695_981_039_346_656_037
        for byte in string.utf8 {
            hash ^= UInt64(byte)
            hash &*= 1_099_511_628_211
        }
        return hash == 0 ? 1 : hash
    }

    static func shuffle<T>(_ items: [T], seed: String) -> [T] {
        var rng = SplitMix64(state: fnv64(seed))
        var copy = items
        guard copy.count > 1 else { return copy }
        for index in stride(from: copy.count - 1, through: 1, by: -1) {
            let swap = Int(rng.next() % UInt64(index + 1))
            copy.swapAt(index, swap)
        }
        return copy
    }
}
