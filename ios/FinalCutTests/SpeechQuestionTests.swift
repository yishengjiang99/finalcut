import XCTest
@testable import FinalCut

final class SpeechQuestionTests: XCTestCase {
    private let cues = [
        CaptionCue(start: 0.2, end: 1.2, text: "Hello world."),
        CaptionCue(start: 2, end: 2.9, text: "Second line"),
    ]

    // MARK: Intent routing

    func testTranscriptQuestionsTakeTheAnswerPath() {
        let questions = [
            "Print the words spoken on this video",
            "Show the transcript",
            "What did they say?",
            "what are they saying",
            "transcribe this",
        ]
        for question in questions {
            guard case .answer(.transcript(_)) = SpeechQuestion.route(question) else {
                return XCTFail("\(question) should be a transcript answer, not a caption edit")
            }
        }
        guard case .answer(.transcript(true)) = SpeechQuestion.route("Show the transcript with timestamps") else {
            return XCTFail("explicit timestamps")
        }
    }

    func testSummarizeFindTranslateExportAndSpeakers() {
        XCTAssertEqual(SpeechQuestion.route("Summarize what's said"), .answer(.summarize))
        XCTAssertEqual(SpeechQuestion.route("Summarize the speech"), .answer(.summarize))
        XCTAssertEqual(SpeechQuestion.route("When does someone say hello"), .answer(.find("hello")))
        XCTAssertEqual(SpeechQuestion.route("When do they say \"good morning\"?"), .answer(.find("good morning")))
        XCTAssertEqual(SpeechQuestion.route("Find when they say the budget"), .answer(.find("the budget")))
        XCTAssertEqual(SpeechQuestion.route("Jump to when they say goodbye"), .answer(.find("goodbye")))
        XCTAssertEqual(SpeechQuestion.route("Translate the speech to Chinese"), .answer(.translate(language: "Chinese")))
        XCTAssertEqual(SpeechQuestion.route("What does this video say in Spanish?"), .answer(.translate(language: "Spanish")))
        XCTAssertEqual(SpeechQuestion.route("Copy the transcript"), .answer(.export(.share, copy: true)))
        XCTAssertEqual(SpeechQuestion.route("Share the transcript"), .answer(.export(.share, copy: false)))
        XCTAssertEqual(SpeechQuestion.route("Export the transcript as .srt"), .answer(.export(.srt, copy: false)))
        XCTAssertEqual(SpeechQuestion.route("Export the transcript as a text file"), .answer(.export(.txt, copy: false)))
        XCTAssertEqual(SpeechQuestion.route("Who is speaking?"), .answer(.speakers))
    }

    func testCaptionRequestsStayOnTheBurnPath() {
        let burns = [
            "Add captions from what's said in the video.",
            "Add Chinese captions translated from what's said in the video.",
            "Generate captions",
            "add captions in Chinese",
            "Chinese subtitles",
            "translate the video into Chinese and burn the captions",
            "Burn in",
        ]
        for prompt in burns {
            XCTAssertEqual(SpeechQuestion.route(prompt), .captionEdit, prompt)
        }
        XCTAssertEqual(SpeechQuestion.route("Make it red"), .other)
        XCTAssertEqual(SpeechQuestion.route("Trim the video to the first 15 seconds."), .other)
        XCTAssertEqual(SpeechQuestion.route("translate the video into Chinese"), .other)
    }

    // MARK: .txt and .srt

    func testPlainTextAndSRTFormatting() {
        XCTAssertEqual(CaptionFormatter.clock(0.2), "0:00")
        XCTAssertEqual(CaptionFormatter.clock(65.4), "1:05")
        XCTAssertEqual(CaptionFormatter.clock(3723.5), "1:02:04")

        let txt = CaptionFormatter.plainText(cues, timestamps: true)
        XCTAssertEqual(txt, """
        0:00 Hello world.
        0:02 Second line
        """)
        XCTAssertEqual(CaptionFormatter.plainText(cues, timestamps: false), "Hello world.\nSecond line")

        let srt = CaptionFormatter.srt(cues)
        XCTAssertEqual(srt, """
        1
        00:00:00,200 --> 00:00:01,200
        Hello world.

        2
        00:00:02,000 --> 00:00:02,900
        Second line

        """)
        XCTAssertEqual(CaptionFormatter.cues(fromSRT: srt), cues)

        let files = SpeechQuestion.files(cues, formats: [.txt, .srt])
        XCTAssertEqual(files.map(\.filename), ["transcript.txt", "transcript.srt"])
        XCTAssertEqual(files[0].content, txt + "\n")
        XCTAssertEqual(files[1].content, srt)
    }

    func testAnswerDraftDoesNotInventSpeakersAndFindsATime() {
        let shown = SpeechQuestion.compose(task: .transcript(timestamps: false), cues: cues)
        XCTAssertTrue(shown.text.contains("0:00 Hello world."))
        XCTAssertTrue(shown.files.contains { $0.filename == "transcript.srt" })

        let found = SpeechQuestion.compose(task: .find("second"), cues: cues)
        XCTAssertEqual(found.seek, 2)
        XCTAssertEqual(found.jumps.map(\.label), ["0:02"])
        XCTAssertTrue(found.text.contains("0:02"))

        let missing = SpeechQuestion.compose(task: .find("zebra"), cues: cues)
        XCTAssertNil(missing.seek)
        XCTAssertTrue(missing.text.contains("didn't hear"))

        let speakers = SpeechQuestion.compose(task: .speakers, cues: cues)
        XCTAssertTrue(speakers.text.contains("Speaker labels aren't available"))
        XCTAssertFalse(speakers.text.contains("Speaker 1"))

        XCTAssertEqual(SpeechQuestion.summary(of: cues), "Hello world. Second line")
    }

    // MARK: Execution reuses the caption recognizer and does not burn

    @MainActor
    func testSpeechAnswerTranscribesOnceAndDoesNotBurnCaptions() async throws {
        let clip = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        let counter = CallCounter()
        let model = EditorViewModel()
        model.localVideoURL = clip
        model.editStack = EditStack(base: clip, baseCanvas: NativeCanvas(width: 1280, height: 720, duration: 6, isPhoto: false, hasAudio: true))
        model.captioner = CountingCaptioner(counter: counter, words: words)
        var copied: String?
        model.pasteTranscript = { copied = $0 }

        await model.runSpeechAnswer(.transcript(timestamps: false))
        XCTAssertEqual(counter.calls, 1)
        XCTAssertEqual(model.editStack?.entries.count, 0, "a transcript question must not burn captions")
        let first = try XCTUnwrap(model.messages.last)
        XCTAssertTrue(first.content.contains("Hello world."))
        XCTAssertEqual(first.downloadChips.map(\.label), ["TXT", "SRT"])
        XCTAssertTrue(first.downloadChips[1].content.contains("00:00:00,200"))

        await model.runSpeechAnswer(.summarize)
        XCTAssertEqual(counter.calls, 1, "a follow-up must reuse the cached transcript")
        XCTAssertEqual(model.editStack?.entries.count, 0)
        XCTAssertTrue(model.messages.last?.content.contains("Hello world.") == true)

        let result = await model.executeToolCall(ClientToolCall(
            id: "read1", name: "read_speech",
            arguments: ["task": .string("find"), "query": .string("second")]
        ))
        XCTAssertTrue(result.ok)
        XCTAssertEqual(result.output?["changedVideo"], .bool(false))
        XCTAssertEqual(result.output?["speakers"], .bool(false))
        XCTAssertEqual(counter.calls, 1)
        XCTAssertEqual(model.editStack?.entries.count, 0)
        XCTAssertEqual(model.playhead.seconds, 2, accuracy: 0.05)

        await model.runSpeechAnswer(.export(.txt, copy: true))
        XCTAssertEqual(copied, "0:00 Hello world.\n0:02 Second line")
        XCTAssertEqual(model.messages.last?.downloadChips.map(\.filename), ["transcript.txt"])
        XCTAssertEqual(model.editStack?.entries.count, 0)
    }

    @MainActor
    func testTranslateSpeechIsTextNotCaptions() async throws {
        let clip = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        let model = EditorViewModel()
        model.localVideoURL = clip
        model.editStack = EditStack(base: clip, baseCanvas: NativeCanvas(width: 1280, height: 720, duration: 6, isPhoto: false, hasAudio: true))
        model.captioner = CountingCaptioner(counter: CallCounter(), words: words)
        model.speechTranslate = { srt, language in
            XCTAssertEqual(language, "Chinese")
            XCTAssertTrue(srt.contains("Hello world."))
            return """
            1
            00:00:00,200 --> 00:00:01,200
            你好世界

            2
            00:00:02,000 --> 00:00:02,900
            第二行

            """
        }
        await model.runSpeechAnswer(.translate(language: "Chinese"))
        let message = try XCTUnwrap(model.messages.last)
        XCTAssertTrue(message.content.contains("你好世界"))
        XCTAssertTrue(message.content.contains("In Chinese"))
        XCTAssertEqual(model.editStack?.entries.count, 0)
        XCTAssertTrue(message.downloadChips.contains { $0.filename == "translation.srt" && $0.content.contains("你好世界") })
    }

    private let words = [
        TimedWord(text: "Hello", start: 0.2, duration: 0.4),
        TimedWord(text: "world.", start: 0.7, duration: 0.5),
        TimedWord(text: "Second", start: 2.0, duration: 0.4),
        TimedWord(text: "line", start: 2.5, duration: 0.4),
    ]
}

private final class CallCounter: @unchecked Sendable {
    var calls = 0
}

private struct CountingCaptioner: CaptionTranscribing {
    var counter: CallCounter
    var words: [TimedWord]

    func transcribe(_ composed: ComposedVideo, language: String?) async throws -> CaptionTranscript {
        counter.calls += 1
        return CaptionTranscript(words: words, language: "en-US")
    }
}
