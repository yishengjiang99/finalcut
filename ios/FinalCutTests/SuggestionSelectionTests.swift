import UIKit
import XCTest
@testable import FinalCut

final class SuggestionSelectionTests: XCTestCase {
    private let speechIDs = ["v-captions", "v-captions-zh", "v-transcript", "v-summarize", "v-translate-zh", "v-duck"]

    private func ids(_ context: ClipChipContext, seed: String = "seed", limit: Int = 100) -> [String] {
        SuggestionSelection.select(context: context, seed: seed, limit: limit).map(\.id)
    }

    private func video(duration: Double, width: Int, height: Int, audio: Bool = false,
                       speech: Bool = false, captions: Bool = false, music: Bool = false) -> ClipChipContext {
        ClipChipContext(isPhoto: false, duration: duration, width: width, height: height,
                        hasAudio: audio, hasSpeech: speech, hasCaptions: captions, hasMusic: music)
    }

    // MARK: Heuristics

    func testStabilizeRotatesForAnyVideoAndRemoveSilencesNeedsAudio() {
        let silent = video(duration: 28, width: 1920, height: 1080)
        let talking = video(duration: 40, width: 1920, height: 1080, audio: true, speech: true)
        let audioOnly = video(duration: 12, width: 1080, height: 1920, audio: true)
        let voiceOnly = video(duration: 18, width: 1080, height: 1920, speech: true)
        XCTAssertTrue(ids(silent).contains("v-stabilize"))
        XCTAssertFalse(ids(silent).contains("v-silence"))
        XCTAssertTrue(ids(talking).contains("v-stabilize"))
        XCTAssertTrue(ids(talking).contains("v-silence"))
        XCTAssertTrue(ids(audioOnly).contains("v-silence"))
        XCTAssertTrue(ids(voiceOnly).contains("v-silence"))
        // Not pinned. Captions and Vertical stay first on a long landscape clip with speech.
        XCTAssertEqual(Array(ids(talking, limit: SuggestionSelection.rowLimit).prefix(2)), ["v-captions", "v-vertical"])
        let rows = (0..<32).map { ids(talking, seed: "stab-\($0)", limit: SuggestionSelection.rowLimit) }
        XCTAssertTrue(rows.contains { $0.contains("v-stabilize") })
        XCTAssertTrue(rows.contains { $0.contains("v-silence") })
        let photo = ClipChipContext(isPhoto: true, duration: 0, width: 1920, height: 1080,
                                    hasAudio: false, hasSpeech: false, hasCaptions: false, hasMusic: false)
        XCTAssertFalse(ids(photo).contains("v-stabilize"))
        XCTAssertFalse(ids(photo).contains("v-silence"))
    }

    func testSpeechChipsRequireSpeech() {
        let silent = video(duration: 40, width: 1920, height: 1080)
        let talking = video(duration: 40, width: 1920, height: 1080, audio: true, speech: true)
        for id in speechIDs where id != "v-duck" {
            XCTAssertFalse(ids(silent).contains(id), id)
            XCTAssertTrue(ids(talking).contains(id), id)
        }
    }

    func testTranscriptStaysInTheRowOnceCaptionsExist() {
        let audioOnly = video(duration: 8, width: 1080, height: 1920, audio: true, speech: true)
        let withWords = video(duration: 8, width: 1080, height: 1920, audio: true, speech: true, captions: true)
        // Eligible either way. Until cues exist it is part of the rotated tail (not a pin).
        // With cues it is anchored, so every seed keeps it in the visible row.
        XCTAssertTrue(ids(audioOnly).contains("v-transcript"))
        XCTAssertFalse(ids(audioOnly, limit: SuggestionSelection.rowLimit).prefix(2).contains("v-transcript"))
        for seed in (0..<8).map({ "s\($0)" }) {
            XCTAssertTrue(ids(withWords, seed: seed, limit: SuggestionSelection.rowLimit).contains("v-transcript"), seed)
        }
    }

    func testVerticalChipIsLandscapeOnly() {
        let wide = video(duration: 30, width: 1920, height: 1080, audio: true, speech: true)
        let tall = video(duration: 30, width: 1080, height: 1920, audio: true, speech: true)
        let square = video(duration: 30, width: 1080, height: 1080, audio: true, speech: true)
        XCTAssertTrue(ids(wide).contains("v-vertical"))
        XCTAssertFalse(ids(tall).contains("v-vertical"))
        XCTAssertFalse(ids(square).contains("v-vertical"))
        XCTAssertFalse(ids(square).contains("v-square"))
        XCTAssertTrue(ids(wide).contains("v-square"))
        XCTAssertEqual(Array(ids(wide, limit: SuggestionSelection.rowLimit).prefix(2)), ["v-captions", "v-vertical"])
    }

    func testLongClipsGetTrimAndSpeedUpShortClipsGetSlowMotion() {
        let long = video(duration: 28, width: 1920, height: 1080)
        let short = video(duration: 8, width: 1920, height: 1080, audio: true, speech: true)
        XCTAssertTrue(ids(long).contains("v-trim-15"))
        XCTAssertTrue(ids(long).contains("v-speed-15"))
        XCTAssertFalse(ids(long).contains("v-slowmo"))
        XCTAssertTrue(ids(short).contains("v-slowmo"))
        XCTAssertFalse(ids(short).contains("v-trim-15"))
        XCTAssertFalse(ids(short).contains("v-speed-15"))
    }

    func testDuckMusicNeedsMusicAndSpeech() {
        let both = video(duration: 40, width: 1920, height: 1080, audio: true, speech: true, music: true)
        let musicOnly = video(duration: 40, width: 1920, height: 1080, music: true)
        let speechOnly = video(duration: 40, width: 1920, height: 1080, audio: true, speech: true)
        XCTAssertTrue(ids(both).contains("v-duck"))
        XCTAssertFalse(ids(both).contains("v-music"))
        XCTAssertEqual(Array(ids(both, limit: SuggestionSelection.rowLimit).prefix(2)), ["v-captions", "v-duck"])
        XCTAssertFalse(ids(musicOnly).contains("v-duck"))
        XCTAssertFalse(ids(musicOnly).contains("v-music"))
        XCTAssertFalse(ids(speechOnly).contains("v-duck"))
        XCTAssertTrue(ids(speechOnly).contains("v-music"))
    }

    func testSampleLakeShapeKeepsAnOnDeviceSpeedChip() {
        // public/sample-lake.mp4 is 1920×1080, about 28s, and has no audio track.
        // The no-upload UI test taps Speed up 1.5× on that clip.
        let sample = video(duration: 28, width: 1920, height: 1080)
        let row = ids(sample, seed: "ui", limit: SuggestionSelection.rowLimit)
        XCTAssertTrue(row.contains("v-speed-15"))
        XCTAssertTrue(row.contains("v-trim-15"))
        XCTAssertTrue(row.contains("v-vertical"))
        XCTAssertFalse(row.contains("v-captions"))
    }

    func testPhotoRowSkipsVideoEditsAndOffersVerticalForLandscape() {
        let landscape = ClipChipContext(isPhoto: true, duration: 0, width: 1920, height: 1080,
                                        hasAudio: false, hasSpeech: false, hasCaptions: false, hasMusic: false)
        let square = ClipChipContext(isPhoto: true, duration: 0, width: 1080, height: 1080,
                                     hasAudio: false, hasSpeech: false, hasCaptions: false, hasMusic: false)
        let wideIDs = ids(landscape)
        XCTAssertTrue(wideIDs.contains("p-vertical"))
        XCTAssertTrue(wideIDs.contains("p-brighten"))
        XCTAssertTrue(wideIDs.contains("p-square"))
        XCTAssertFalse(wideIDs.contains { $0.hasPrefix("v-") })
        XCTAssertFalse(ids(square).contains("p-vertical"))
        XCTAssertFalse(ids(square).contains("p-square"))
    }

    func testPromptsMatchToolsTheAssistantAlreadyRuns() {
        let prompts = Dictionary(uniqueKeysWithValues: SuggestionSelection.select(
            context: video(duration: 40, width: 1920, height: 1080, audio: true, speech: true, captions: true),
            seed: "p", limit: 100
        ).map { ($0.id, $0.prompt) })
        XCTAssertEqual(prompts["v-transcript"], "Show the transcript.")
        XCTAssertEqual(prompts["v-summarize"], "Summarize what's said in this video.")
        XCTAssertEqual(prompts["v-translate-zh"], "Translate the speech to Chinese.")
        XCTAssertEqual(prompts["v-speed-15"], "Play the video at 1.5× speed.")
        XCTAssertEqual(prompts["v-vertical"], "Make the video vertical (9:16) for Reels and TikTok.")
        XCTAssertEqual(prompts["v-grade"], "Give the video a cinematic color grade.")
        XCTAssertEqual(prompts["v-reverse"], "Reverse the video, picture and audio.")
        XCTAssertEqual(prompts["v-stabilize"], "Stabilize this video.")
        XCTAssertEqual(prompts["v-silence"], "Remove the silences.")
        XCTAssertEqual(HeavyEditRoute.route(prompts["v-stabilize"] ?? ""), .stabilize)
        XCTAssertEqual(HeavyEditRoute.route(prompts["v-silence"] ?? ""), .removeSilences)
        XCTAssertEqual(HeavyEditRoute.route(prompts["v-stabilize"] ?? "")?.tool, "run_filter_graph")
        XCTAssertEqual(HeavyEditRoute.route(prompts["v-stabilize"] ?? "")?.arguments["recipe"], .string("stabilize"))
        XCTAssertEqual(HeavyEditRoute.route(prompts["v-silence"] ?? "")?.arguments["recipe"], .string("remove_silences"))
        if let stabilize = HeavyEditRoute.route(prompts["v-stabilize"] ?? "") {
            XCTAssertEqual(FilterGraphPlanner.step(stabilize.arguments), .job(needsPlan: true, arguments: stabilize.arguments))
        } else {
            XCTFail("stabilize chip must route to the recipe")
        }
    }

    // MARK: Rotation

    func testSameSeedIsStableAndTheTailRotates() {
        let context = video(duration: 40, width: 1920, height: 1080, audio: true, speech: true)
        let first = ids(context, seed: "session-a|clip", limit: SuggestionSelection.rowLimit)
        XCTAssertEqual(first, ids(context, seed: "session-a|clip", limit: SuggestionSelection.rowLimit))
        let rows = (0..<16).map { ids(context, seed: "session-\($0)|clip", limit: SuggestionSelection.rowLimit) }
        let heads = Set(rows.map { Array($0.prefix(SuggestionSelection.pinnedCount)) })
        XCTAssertEqual(heads.count, 1)
        XCTAssertEqual(heads.first, ["v-captions", "v-vertical"])
        // Trim and 1.5× stay (long clip). The unanchored tail does not.
        for row in rows {
            XCTAssertTrue(row.contains("v-trim-15"))
            XCTAssertTrue(row.contains("v-speed-15"))
        }
        let tails = Set(rows.map { Array($0.dropFirst(4)) })
        XCTAssertGreaterThan(tails.count, 1)
        XCTAssertEqual(rows[0].count, SuggestionSelection.rowLimit)
    }

    func testDifferentClipsGetDifferentSeeds() {
        let session = "editor-session"
        let wide = stack(width: 1920, height: 1080, duration: 30, audio: true)
        var tall = stack(width: 1080, height: 1920, duration: 30, audio: true)
        tall.base = URL(fileURLWithPath: "/tmp/other.mov")
        XCTAssertNotEqual(
            SuggestionSelection.seed(session: session, stack: wide),
            SuggestionSelection.seed(session: session, stack: tall)
        )
        XCTAssertEqual(
            SuggestionSelection.seed(session: session, stack: wide),
            SuggestionSelection.seed(session: session, stack: wide)
        )
    }

    func testEveryShownChipHasAShortLabelAPromptAndARealIcon() {
        let contexts = [
            video(duration: 40, width: 1920, height: 1080, audio: true, speech: true, captions: true, music: true),
            video(duration: 8, width: 1080, height: 1920, audio: true, speech: true),
            video(duration: 28, width: 1920, height: 1080),
            ClipChipContext(isPhoto: true, duration: 0, width: 1920, height: 1080,
                            hasAudio: false, hasSpeech: false, hasCaptions: false, hasMusic: false),
        ]
        var seen = Set<String>()
        for context in contexts {
            for pill in SuggestionSelection.select(context: context, seed: "icons", limit: 100) {
                seen.insert(pill.id)
                XCTAssertLessThanOrEqual(pill.label.count, 24, pill.id)
                XCTAssertFalse(pill.prompt.trimmingCharacters(in: .whitespaces).isEmpty, pill.id)
                XCTAssertNotNil(UIImage(systemName: pill.icon ?? ""), pill.id)
            }
        }
        XCTAssertTrue(seen.isSuperset(of: [
            "v-captions", "v-captions-zh", "v-transcript", "v-summarize", "v-translate-zh",
            "v-trim-15", "v-speed-15", "v-slowmo", "v-vertical", "v-square", "v-music", "v-duck",
            "v-brighten", "v-grade", "v-warm", "v-title", "v-mute", "v-reverse", "v-stabilize", "v-silence",
            "p-bw", "p-brighten", "p-vivid", "p-warm", "p-square", "p-text", "p-vertical",
        ]))
    }

    // MARK: Context from the open stack

    func testCanvasAfterAVerticalPadIsNotOfferedNineSixteen() {
        var stack = stack(width: 1920, height: 1080, duration: 30, audio: true)
        stack.entries = [EditEntry(tool: "resize_video_preset", op: .pad(width: 1080, height: 1920))]
        let context = SuggestionSelection.context(stack: stack)
        XCTAssertEqual(context.width, 1080)
        XCTAssertEqual(context.height, 1920)
        XCTAssertTrue(context.isVertical)
        XCTAssertFalse(context.isLandscape)
        XCTAssertFalse(ids(context).contains("v-vertical"))
        XCTAssertTrue(context.hasSpeech)
        XCTAssertFalse(context.hasMusic)
    }

    func testSoundtrackAndCaptionCuesAreCheapSignals() {
        var stack = stack(width: 1920, height: 1080, duration: 12, audio: false)
        XCTAssertFalse(SuggestionSelection.context(stack: stack).hasSpeech)
        stack.entries = [
            EditEntry(tool: "generate_captions", op: .captions(CaptionBurn(cues: [CaptionCue(start: 0, end: 1, text: "hello")]))),
            EditEntry(tool: "add_soundtrack", op: .soundtrack(
                file: URL(fileURLWithPath: "/tmp/music.wav"), startOffset: 0, originalVolume: 0.3)),
        ]
        let context = SuggestionSelection.context(stack: stack)
        XCTAssertTrue(context.hasCaptions)
        XCTAssertTrue(context.hasSpeech)
        XCTAssertTrue(context.hasMusic)
        XCTAssertTrue(context.isShort)
        XCTAssertTrue(ids(context).contains("v-duck"))
        XCTAssertTrue(ids(context).contains("v-transcript"))
    }

    func testSelectedClipUsesItsOwnFrameNotTheProjectCanvas() {
        let wideID = UUID()
        let tallID = UUID()
        let wideAsset = asset(id: wideID, width: 1920, height: 1080, audio: true)
        let tallAsset = asset(id: tallID, width: 1080, height: 1920, audio: false)
        let wideClip = VideoClip(id: UUID(), assetID: wideID, sourceStart: .zero, sourceEnd: .seconds(10))
        var tallClip = VideoClip(id: UUID(), assetID: tallID, sourceStart: .zero, sourceEnd: .seconds(8))
        tallClip.originalAudioEnabled = false
        var project = EditorProject(canvas: .hd1080Landscape)
        project.assets = [wideAsset, tallAsset]
        project.videoClips = [wideClip, tallClip]
        project.selectedClipID = tallClip.id
        var timeline = stack(width: 1920, height: 1080, duration: 18, audio: true)
        timeline.project = project
        let selected = SuggestionSelection.context(stack: timeline)
        XCTAssertEqual(selected.width, 1080)
        XCTAssertEqual(selected.height, 1920)
        XCTAssertFalse(selected.hasSpeech)
        XCTAssertFalse(selected.hasAudio)

        project.selectedClipID = wideClip.id
        timeline.project = project
        let other = SuggestionSelection.context(stack: timeline)
        XCTAssertEqual(other.width, 1920)
        XCTAssertEqual(other.height, 1080)
        XCTAssertTrue(other.hasSpeech)
    }

    func testPortraitStorageSizeUsesTheOrientedFrame() {
        let id = UUID()
        // 1920×1080 stored pixels, displayed on its side (a typical phone video).
        var stored = asset(id: id, width: 1920, height: 1080, audio: true)
        stored.preferredTransform = CodableTransform(CGAffineTransform(rotationAngle: .pi / 2))
        let clip = VideoClip(id: UUID(), assetID: id, sourceStart: .zero, sourceEnd: .seconds(6))
        let other = VideoClip(id: UUID(), assetID: id, sourceStart: .zero, sourceEnd: .seconds(6))
        var project = EditorProject(canvas: .hd1080Landscape)
        project.assets = [stored]
        project.videoClips = [clip, other]
        project.selectedClipID = clip.id
        var timeline = stack(width: 1920, height: 1080, duration: 12, audio: true)
        timeline.project = project
        let context = SuggestionSelection.context(stack: timeline)
        XCTAssertEqual(context.width, 1080)
        XCTAssertEqual(context.height, 1920)
        XCTAssertTrue(context.isVertical)
    }

    func testMutedMusicAndDisabledOriginalAudioDoNotCount() {
        let id = UUID()
        var project = EditorProject(canvas: .hd1080Landscape)
        project.assets = [asset(id: id, width: 1920, height: 1080, audio: true)]
        var clip = VideoClip(id: UUID(), assetID: id, sourceStart: .zero, sourceEnd: .seconds(30))
        clip.originalAudioEnabled = false
        project.videoClips = [clip]
        project.audioTracks = [AudioTrack(id: UUID(), name: "Music", kind: .music, muted: true, clips: [
            AudioClip(id: UUID(), assetID: id, sourceStart: .zero, sourceDuration: .seconds(30), timelineStart: .zero),
        ])]
        var timeline = stack(width: 1920, height: 1080, duration: 30, audio: true)
        timeline.project = project
        let context = SuggestionSelection.context(stack: timeline)
        XCTAssertFalse(context.hasAudio)
        XCTAssertFalse(context.hasSpeech)
        XCTAssertFalse(context.hasMusic)
    }

    func testVoiceoverCountsAsSpeech() {
        let id = UUID()
        var project = EditorProject(canvas: ProjectCanvas(width: 1080, height: 1920))
        project.assets = [asset(id: id, width: 1080, height: 1920, audio: false)]
        var clip = VideoClip(id: UUID(), assetID: id, sourceStart: .zero, sourceEnd: .seconds(20))
        clip.captions = []
        project.videoClips = [clip]
        project.audioTracks = [AudioTrack(id: UUID(), name: "VO", kind: .voiceover, clips: [
            AudioClip(id: UUID(), assetID: id, sourceStart: .zero, sourceDuration: .seconds(20), timelineStart: .zero),
        ])]
        var timeline = stack(width: 1080, height: 1920, duration: 20, audio: false)
        timeline.project = project
        let context = SuggestionSelection.context(stack: timeline)
        XCTAssertFalse(context.hasAudio)
        XCTAssertTrue(context.hasSpeech)
        XCTAssertFalse(context.hasMusic)
    }

    // MARK: Fixtures

    private func stack(width: Int, height: Int, duration: Double, audio: Bool) -> EditStack {
        EditStack(
            base: URL(fileURLWithPath: "/tmp/clip.mov"),
            baseCanvas: NativeCanvas(width: width, height: height, duration: duration, isPhoto: false, hasAudio: audio)
        )
    }

    private func asset(id: UUID, width: Double, height: Double, audio: Bool) -> MediaAsset {
        MediaAsset(
            id: id, relativePath: "Media/\(id.uuidString).mov", name: "clip.mov", mediaType: .video,
            duration: .seconds(30), naturalSize: CodableSize(width: width, height: height),
            preferredTransform: .identity, nominalFrameRate: 30, hasAudio: audio
        )
    }
}
