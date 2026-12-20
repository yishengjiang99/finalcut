import AVFoundation
import XCTest
@testable import FinalCut

private struct StubCaptioner: CaptionTranscribing {
    var words: [TimedWord] = []
    var failure: OnDeviceCaptioner.Failure?

    func transcribe(_ composed: ComposedVideo, language: String?) async throws -> CaptionTranscript {
        if let failure { throw failure }
        return CaptionTranscript(words: words, language: language ?? "en-US")
    }
}

final class OnDeviceCaptionsTests: XCTestCase {
    private let words = [
        TimedWord(text: "Hello", start: 0.2, duration: 0.4),
        TimedWord(text: "world.", start: 0.7, duration: 0.5),
        TimedWord(text: "Second", start: 2.0, duration: 0.4),
        TimedWord(text: "line", start: 2.5, duration: 0.4),
    ]

    func testCuesAndSubtitleFormats() {
        let cues = CaptionFormatter.cues(from: words)
        XCTAssertEqual(cues.map(\.text), ["Hello world.", "Second line"])
        XCTAssertEqual(cues[0].start, 0.2, accuracy: 0.001)
        XCTAssertEqual(cues[0].end, 1.2, accuracy: 0.001)
        XCTAssertEqual(CaptionFormatter.srt(cues), """
        1
        00:00:00,200 --> 00:00:01,200
        Hello world.

        2
        00:00:02,000 --> 00:00:02,900
        Second line

        """)
        XCTAssertTrue(CaptionFormatter.vtt(cues).hasPrefix("WEBVTT\n\n00:00:00.200 --> 00:00:01.200\nHello world.\n"))
        XCTAssertEqual(CaptionFormatter.timestamp(3723.5, separator: ","), "01:02:03,500")
    }

    func testLongSpeechSplitsIntoShortCues() {
        let many = (0..<30).map { TimedWord(text: "word\($0)", start: Double($0) * 0.3, duration: 0.25) }
        let cues = CaptionFormatter.cues(from: many)
        XCTAssertGreaterThan(cues.count, 3)
        for cue in cues {
            XCTAssertLessThanOrEqual(cue.text.count, CaptionFormatter.maxCharacters + 8)
            XCTAssertLessThanOrEqual(cue.end - cue.start, CaptionFormatter.maxCueDuration + 0.5)
        }
        for (a, b) in zip(cues, cues.dropFirst()) { XCTAssertLessThanOrEqual(a.end, b.start + 0.0001) }
    }

    func testCaptionsFollowLaterTrimAndSpeed() throws {
        let clip = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        var stack = EditStack(base: clip, baseCanvas: NativeCanvas(width: 1280, height: 720, duration: 6, isPhoto: false, hasAudio: true))
        stack.push(EditEntry(tool: "generate_captions", op: .captions(CaptionBurn(cues: [
            CaptionCue(start: 0.5, end: 1.5, text: "one"),
            CaptionCue(start: 3, end: 4, text: "two"),
        ]))))
        stack.push(EditEntry(tool: "trim_video", op: .trim(start: 2, end: 6)))
        stack.push(EditEntry(tool: "adjust_speed", op: .speed(2)))
        XCTAssertEqual(stack.captionCues, [CaptionCue(start: 0.5, end: 1, text: "two")])
    }

    func testBurnedInCaptionDrawsAtTheBottomOnlyWhileActive() async throws {
        let clip = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        var stack = EditStack(base: clip, baseCanvas: NativeCanvas(width: 1280, height: 720, duration: 6, isPhoto: false, hasAudio: true))
        stack.push(EditEntry(tool: "generate_captions", op: .captions(CaptionBurn(cues: [CaptionCue(start: 0, end: 3, text: "HELLO FINALCAP")]))))
        let composed = try await NativeComposer.compose(stack)
        let generator = composed.makeImageGenerator()
        let during = try await generator.image(at: CMTime(seconds: 1, preferredTimescale: 600)).image
        let after = try await generator.image(at: CMTime(seconds: 4.5, preferredTimescale: 600)).image
        XCTAssertTrue(hasWhite(during, rows: 560..<700), "caption text near the bottom")
        XCTAssertFalse(hasWhite(after, rows: 560..<700), "no caption after the cue ends")
    }

    private func hasWhite(_ image: CGImage, rows: Range<Int>) -> Bool {
        let w = image.width, h = image.height
        var data = [UInt8](repeating: 0, count: w * h * 4)
        let ctx = CGContext(data: &data, width: w, height: h, bitsPerComponent: 8, bytesPerRow: w * 4,
                            space: CGColorSpace(name: CGColorSpace.sRGB)!,
                            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue)!
        ctx.draw(image, in: CGRect(x: 0, y: 0, width: w, height: h))
        for y in rows where y < h {
            for x in stride(from: 0, to: w, by: 2) {
                let i = (y * w + x) * 4
                if data[i] > 230, data[i + 1] > 230, data[i + 2] > 230 { return true }
            }
        }
        return false
    }

    // MARK: - Tool execution (no network: apiClient is nil)

    @MainActor
    func testGenerateCaptionsToolRunsOnDevice() async throws {
        let model = EditorViewModel()
        model.localVideoURL = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        model.captioner = StubCaptioner(words: words)
        let result = await model.executeToolCall(ClientToolCall(id: "cap1", name: "generate_captions", arguments: [:]))
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.executedOn, .device)
        XCTAssertEqual(result.output?["cues"], .number(2))
        XCTAssertEqual(result.output?["burnedIn"], .bool(true))
        guard case .captions(let burn)? = model.editStack?.entries.last?.op else { return XCTFail("captions entry") }
        XCTAssertEqual(burn.cues.count, 2)
        let chips = try XCTUnwrap(model.messages.last?.downloadChips)
        XCTAssertEqual(chips.map(\.label), ["SRT", "VTT"])
        XCTAssertTrue(chips[0].content.contains("Hello world."))
        XCTAssertEqual(model.editStack?.canUndo, true)
    }

    @MainActor
    func testCaptionsWithoutBurnInOnlyOfferFiles() async throws {
        let model = EditorViewModel()
        model.localVideoURL = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        model.captioner = StubCaptioner(words: words)
        let result = await model.executeToolCall(ClientToolCall(id: "cap2", name: "generate_captions", arguments: ["burn_in": .bool(false)]))
        XCTAssertTrue(result.ok)
        XCTAssertEqual(model.editStack?.entries.count, 0)
        XCTAssertEqual(model.messages.last?.downloadChips.count, 2)
    }

    @MainActor
    func testCaptionsUnavailableAndNoSpeech() async throws {
        let clip = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        let unavailable = EditorViewModel()
        unavailable.localVideoURL = clip
        unavailable.captioner = StubCaptioner(failure: .unavailable)
        let r1 = await unavailable.executeToolCall(ClientToolCall(id: "c", name: "generate_captions", arguments: [:]))
        XCTAssertEqual(r1.error, "unsupported_on_device")
        XCTAssertEqual(r1.content.objectValue?["code"], .string("unsupported_on_device"))
        XCTAssertEqual(unavailable.messages.last?.failureCard?.kind, .unavailable)

        let silent = EditorViewModel()
        silent.localVideoURL = clip
        silent.captioner = StubCaptioner(words: [])
        let r2 = await silent.executeToolCall(ClientToolCall(id: "c", name: "generate_captions", arguments: [:]))
        XCTAssertEqual(r2.error, "no_speech")
        XCTAssertEqual(silent.messages.last?.content, UXCopy.captionsNoSpeech)
        XCTAssertEqual(silent.editStack?.entries.count, 0)
    }

    @MainActor
    func testCaptionsPermissionDeniedAndTooLong() async throws {
        let clip = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        let denied = EditorViewModel()
        denied.localVideoURL = clip
        denied.captioner = StubCaptioner(failure: .notAuthorized)
        let r1 = await denied.executeToolCall(ClientToolCall(id: "c", name: "generate_captions", arguments: [:]))
        XCTAssertEqual(r1.error, "speech_permission_denied")
        XCTAssertEqual(denied.messages.last?.content, UXCopy.captionsPermission)
        XCTAssertEqual(denied.editStack?.entries.count, 0)

        let long = EditorViewModel()
        long.localVideoURL = clip
        long.captioner = StubCaptioner(failure: .tooLong)
        let r2 = await long.executeToolCall(ClientToolCall(id: "c", name: "generate_captions", arguments: [:]))
        XCTAssertEqual(r2.error, "audio_too_long")
        XCTAssertEqual(long.messages.last?.content, UXCopy.captionsTooLong)
        XCTAssertEqual(long.editStack?.entries.count, 0)
    }

    @MainActor
    func testGenerateCaptionsAppliesNamedStyle() async throws {
        let model = EditorViewModel()
        model.localVideoURL = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        model.captioner = StubCaptioner(words: words)
        let result = await model.executeToolCall(ClientToolCall(id: "cap", name: "generate_captions", arguments: [
            "position": .string("top"),
            "size": .string("large"),
        ]))
        XCTAssertTrue(result.ok)
        XCTAssertEqual(model.editStack?.plainCaptionStyle.placement, .top)
        XCTAssertEqual(model.editStack?.plainCaptionStyle.sizeScale, 1.4)
        XCTAssertEqual(result.output?["style"], .string("top, large"))
    }

    @MainActor
    func testRestyleKeepsWordsAndClearRemovesThemInOneUndo() async throws {
        let model = EditorViewModel()
        model.localVideoURL = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        model.captioner = StubCaptioner(words: words)
        _ = await model.executeToolCall(ClientToolCall(id: "cap", name: "generate_captions", arguments: [:]))
        let before = model.editStack?.captionCues

        let restyle = await model.executeToolCall(ClientToolCall(id: "st", name: "style_captions", arguments: [
            "position": .string("middle"),
            "size": .string("xl"),
            "font": .string("Comic Sans"),
        ]))
        XCTAssertTrue(restyle.ok)
        XCTAssertEqual(model.editStack?.captionCues, before)
        XCTAssertEqual(model.editStack?.plainCaptionStyle.placement, .middle)
        XCTAssertEqual(model.editStack?.plainCaptionStyle.sizeScale, 1.8)
        XCTAssertEqual(restyle.output?["ignored"], .array([.string("font")]))
        model.undoLastEdit()
        XCTAssertEqual(model.editStack?.plainCaptionStyle, .standard)
        XCTAssertEqual(model.editStack?.captionCues, before)

        let cleared = await model.executeToolCall(ClientToolCall(id: "cl", name: "clear_captions", arguments: [:]))
        XCTAssertTrue(cleared.ok)
        XCTAssertEqual(cleared.output?["removed"], .number(2))
        XCTAssertEqual(model.editStack?.captionCues, [])
        XCTAssertEqual(model.editStack?.hasVisibleCaptions, false)
        model.undoLastEdit()
        XCTAssertEqual(model.editStack?.captionCues, before)

        let empty = EditorViewModel()
        empty.localVideoURL = model.localVideoURL
        let none = await empty.executeToolCall(ClientToolCall(id: "cl2", name: "clear_captions", arguments: [:]))
        XCTAssertEqual(none.error, "no_captions")
        XCTAssertEqual(empty.messages.last?.content, UXCopy.captionsNoneToClear)
        XCTAssertFalse(StillVideoPromotion.needsStillVideo(tool: "style_captions"))
        XCTAssertFalse(StillVideoPromotion.needsStillVideo(tool: "clear_captions"))
    }

    func testStylePatchAndLayout() {
        let bigger = CaptionStylePatch.parse(["size": .string("bigger"), "position": .string("top")])
        XCTAssertEqual(bigger.sizeScale, 1.4)
        XCTAssertEqual(bigger.placement, .top)
        XCTAssertTrue(bigger.ignored.isEmpty)
        let styled = CaptionOverlayStyle.standard.applying(bigger)
        XCTAssertEqual(styled.summary, "top, large")

        let bad = CaptionStylePatch.parse([
            "size": .string("gigantic"),
            "position_from_bottom_pct": .number(99),
            "font_size": .number(12),
        ])
        XCTAssertEqual(bad.ignored, ["size"])
        XCTAssertNil(bad.fontSize, "a named size, even a bad one, wins over font_size")
        XCTAssertEqual(bad.positionFromBottomPct, 45)

        let pixels = CaptionStylePatch.parse(["font_size": .number(4), "style": .string("yellow")])
        XCTAssertEqual(pixels.ignored, ["font_size"])
        XCTAssertEqual(pixels.textColor, .yellow)

        XCTAssertEqual(CaptionOverlayStyle.boxOriginY(canvasHeight: 720, boxHeight: 40, style: .standard), 720 * 0.06, accuracy: 0.001)
        let top = CaptionOverlayStyle(placement: .top)
        XCTAssertEqual(CaptionOverlayStyle.boxOriginY(canvasHeight: 720, boxHeight: 80, style: top), 720 - 80 - 720 * 0.06, accuracy: 0.001)
        let middle = CaptionOverlayStyle(placement: .middle)
        XCTAssertEqual(CaptionOverlayStyle.boxOriginY(canvasHeight: 720, boxHeight: 80, style: middle), 320, accuracy: 0.001)
        XCTAssertEqual(CaptionOverlayStyle.standard.resolvedFontSize(shortSide: 720), 40, accuracy: 0.001)
        XCTAssertEqual(CaptionOverlayStyle(sizeScale: 1.4).resolvedFontSize(shortSide: 720), 56, accuracy: 0.001)
    }

    func testLongClipChunksAndWordMerge() throws {
        XCTAssertEqual(CaptionChunker.chunks(duration: 0)?.isEmpty, true)
        let twelve = try XCTUnwrap(CaptionChunker.chunks(duration: 12))
        XCTAssertEqual(twelve.count, 1)
        XCTAssertEqual(twelve[0].lowerBound, 0, accuracy: 0.001)
        XCTAssertEqual(twelve[0].upperBound, 12, accuracy: 0.001)
        let fifty = try XCTUnwrap(CaptionChunker.chunks(duration: 50))
        XCTAssertEqual(fifty.count, 1)
        XCTAssertEqual(fifty[0].upperBound, 50, accuracy: 0.001)
        let eighty = try XCTUnwrap(CaptionChunker.chunks(duration: 80))
        XCTAssertEqual(eighty.count, 2)
        XCTAssertEqual(eighty[0].lowerBound, 0, accuracy: 0.001)
        XCTAssertEqual(eighty[0].upperBound, 50, accuracy: 0.001)
        XCTAssertLessThan(eighty[1].lowerBound, 50)
        XCTAssertEqual(eighty[1].upperBound, 80, accuracy: 0.001)
        XCTAssertNil(CaptionChunker.chunks(duration: 601))
        XCTAssertNotNil(CaptionChunker.chunks(duration: 600))

        let merged = CaptionChunker.merge(chunks: [
            (start: 0, words: [TimedWord(text: "Hello", start: 1, duration: 0.4), TimedWord(text: "there", start: 49.7, duration: 0.3)]),
            (start: 49.6, words: [
                TimedWord(text: "there", start: 0.1, duration: 0.3),
                TimedWord(text: "friend", start: 1.2, duration: 0.4),
            ]),
        ])
        XCTAssertEqual(merged.map(\.text), ["Hello", "there", "friend"])
        XCTAssertEqual(merged[1].start, 49.7, accuracy: 0.001)
        XCTAssertEqual(merged[2].start, 50.8, accuracy: 0.001)
    }

    func testRestyleSurvivesALaterTrimAndProjectMirror() throws {
        let clip = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        var stack = EditStack(base: clip, baseCanvas: NativeCanvas(width: 1280, height: 720, duration: 6, isPhoto: false, hasAudio: true))
        stack.push(EditEntry(tool: "generate_captions", op: .captions(CaptionBurn(cues: [
            CaptionCue(start: 0.5, end: 1.5, text: "one"),
            CaptionCue(start: 3, end: 4, text: "two"),
        ], style: CaptionOverlayStyle(placement: .bottom, positionFromBottomPct: 6)))))
        stack.push(EditEntry(tool: "style_captions", op: .captionStyle(CaptionOverlayStyle(placement: .top, sizeScale: 1.4))))
        stack.push(EditEntry(tool: "trim_video", op: .trim(start: 2, end: 6)))
        XCTAssertEqual(stack.captionCues, [CaptionCue(start: 1, end: 2, text: "two")])
        XCTAssertEqual(stack.plainCaptionStyle.placement, .top)
        XCTAssertEqual(stack.plainCaptionStyle.sizeScale, 1.4)

        let project = stack.makeProject(name: "Captions")
        XCTAssertEqual(project.captions.map(\.text), ["two"])
        XCTAssertEqual(project.captionStyle?.placement, .top)
    }

    func testTimelineProjectCaptionsDrivePreviewAndUndo() throws {
        let clip = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        var stack = EditStack(base: clip, baseCanvas: NativeCanvas(width: 1280, height: 720, duration: 6, isPhoto: false, hasAudio: true))
        var project = stack.makeProject(name: "Captions")
        stack.project = project
        stack.projectMirror = nil
        XCTAssertTrue(stack.isTimelineProject)
        XCTAssertFalse(stack.hasVisibleCaptions)

        let cues = [CaptionCue(start: 0.2, end: 1.2, text: "Hello world.")]
        stack.push(EditEntry(tool: "generate_captions", op: .captions(CaptionBurn(cues: cues))))
        stack.commitProjectCaptions(cues: cues, style: .standard)
        XCTAssertEqual(stack.project?.projectCaptions().map(\.text), ["Hello world."])
        XCTAssertEqual(stack.visibleCaptionCues.map(\.text), ["Hello world."])
        XCTAssertTrue(stack.hasVisibleCaptions)

        XCTAssertTrue(stack.undo())
        XCTAssertTrue(stack.project?.projectCaptions().isEmpty ?? false)
        XCTAssertFalse(stack.hasVisibleCaptions)
    }

    @MainActor
    func testGenerateCaptionsBurnsOntoATimelineProject() async throws {
        let model = EditorViewModel()
        model.localVideoURL = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        model.captioner = StubCaptioner(words: words)
        let ensured = await model.ensureTimelineProject()
        let project = try XCTUnwrap(ensured)
        let clipID = try XCTUnwrap(project.videoClips.first?.id)
        _ = await model.performTimelineCommand(.trimVideoClip(clipID: clipID, sourceStart: 0, sourceEnd: 5))
        XCTAssertTrue(try XCTUnwrap(model.editStack).isTimelineProject)

        let result = await model.executeToolCall(ClientToolCall(id: "cap-tl", name: "generate_captions", arguments: [:]))
        XCTAssertTrue(result.ok)
        XCTAssertEqual(model.editStack?.project?.projectCaptions().map(\.text), ["Hello world.", "Second line"])
        XCTAssertTrue(model.editStack?.hasVisibleCaptions ?? false)
    }
}
