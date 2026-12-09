import Foundation

/// What a chat message wants done with the spoken words.
///
/// Caption burns ("add captions", "Chinese captions") stay on the edit path.
/// Questions about the speech take the transcribe-and-answer path and do not
/// change the video.
enum SpeechTask: Equatable {
    /// Print or show the words. `timestamps` is true when the user asked for times.
    case transcript(timestamps: Bool)
    case summarize
    /// Phrase to locate. The preview seeks to the first hit.
    case find(String)
    /// Translate the speech as chat text. Empty language means ask which one.
    case translate(language: String)
    /// Copy, share, or export. `copy` also puts the text on the pasteboard.
    case export(SpeechExportFormat, copy: Bool)
    /// The user asked who is speaking. The pipeline has no speaker labels.
    case speakers
}

enum SpeechExportFormat: Equatable {
    case txt
    case srt
    /// Both files, via the share sheet.
    case share
}

enum SpeechRoute: Equatable {
    case answer(SpeechTask)
    case captionEdit
    case other
}

struct SpeechFile: Equatable {
    var label: String
    var filename: String
    var content: String
}

struct SpeechJump: Equatable {
    var label: String
    var seconds: Double
}

struct SpeechAnswerDraft: Equatable {
    var text: String
    var files: [SpeechFile]
    var jumps: [SpeechJump]
    /// Cue time to seek the preview to, when the answer is a location.
    var seek: Double?
    /// Text to put on the pasteboard, when the user asked to copy.
    var copyText: String?
}

/// Classifies speech questions and formats a transcript for chat, .txt, and .srt.
enum SpeechQuestion {
    static func route(_ text: String) -> SpeechRoute {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return .other }
        let lower = trimmed.lowercased()
        if isCaptionEdit(lower) { return .captionEdit }
        if let export = exportRequest(lower) { return .answer(.export(export.format, copy: export.copy)) }
        if let query = findQuery(in: trimmed) { return .answer(.find(query)) }
        if asksForSpeakers(lower) { return .answer(.speakers) }
        if isTranslate(lower) { return .answer(.translate(language: languageName(in: lower) ?? "")) }
        if isSummary(lower) { return .answer(.summarize) }
        if isTranscript(lower) { return .answer(.transcript(timestamps: wantsTimestamps(lower))) }
        return .other
    }

    /// Tool-call arguments (`read_speech`) → the same task the router uses.
    static func task(from arguments: [String: JSONValue]) -> SpeechTask {
        let name = arguments["task"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? "transcript"
        switch name {
        case "summary", "summarize":
            return .summarize
        case "find":
            let query = arguments["query"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return .find(query)
        case "translate":
            let language = arguments["target_language"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            return .translate(language: language)
        case "export":
            let format = arguments["format"]?.stringValue?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
            let kind: SpeechExportFormat = format == "srt" ? .srt : format == "txt" ? .txt : .share
            return .export(kind, copy: arguments["copy"]?.boolValue ?? (format == nil || format == "share"))
        case "speakers":
            return .speakers
        default:
            return .transcript(timestamps: arguments["timestamps"]?.boolValue ?? false)
        }
    }

    static func compose(task: SpeechTask, cues: [CaptionCue], translationSRT: String? = nil) -> SpeechAnswerDraft {
        switch task {
        case .transcript(let asked):
            let timed = asked || cues.count > 1
            return SpeechAnswerDraft(
                text: "Here's what's said:\n\n" + plain(cues, timestamps: timed),
                files: files(cues, formats: [.txt, .srt]),
                jumps: [],
                seek: nil,
                copyText: nil
            )
        case .summarize:
            return SpeechAnswerDraft(
                text: "Here's a short version of what's said:\n\n" + summary(of: cues),
                files: files(cues, formats: [.txt, .srt]),
                jumps: [],
                seek: nil,
                copyText: nil
            )
        case .find(let query):
            let hits = matches(query: query, in: cues)
            guard let first = hits.first else {
                return SpeechAnswerDraft(
                    text: "I didn't hear \"\(query)\" in this clip.",
                    files: [],
                    jumps: [],
                    seek: nil,
                    copyText: nil
                )
            }
            let jumps = hits.map { SpeechJump(label: CaptionFormatter.clock($0.start), seconds: $0.start) }
            let lines = hits.map { "\(CaptionFormatter.clock($0.start))  \($0.text)" }.joined(separator: "\n")
            let lead = hits.count == 1
                ? "\"\(query)\" is spoken at \(jumps[0].label)."
                : "\"\(query)\" is spoken \(hits.count) times. The first is at \(jumps[0].label)."
            return SpeechAnswerDraft(
                text: lead + "\n\n" + lines,
                files: [],
                jumps: jumps,
                seek: first.start,
                copyText: nil
            )
        case .translate(let language):
            let translated = translationSRT.flatMap { CaptionFormatter.cues(fromSRT: $0) } ?? []
            let body: String
            if translated.isEmpty, let raw = translationSRT?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty {
                body = raw
            } else if !translated.isEmpty {
                body = plain(translated, timestamps: translated.count > 1)
            } else {
                body = plain(cues, timestamps: cues.count > 1)
            }
            let name = language.isEmpty ? "another language" : language
            let source = translated.isEmpty ? cues : translated
            return SpeechAnswerDraft(
                text: "In \(name):\n\n" + body,
                files: files(source, formats: [.txt, .srt], namePrefix: "translation"),
                jumps: [],
                seek: nil,
                copyText: nil
            )
        case .export(let format, let copy):
            let chosen: [SpeechExportFormat]
            switch format {
            case .txt: chosen = [.txt]
            case .srt: chosen = [.srt]
            case .share: chosen = [.txt, .srt]
            }
            let made = files(cues, formats: chosen)
            let label: String
            switch format {
            case .txt: label = "Transcript as a text file — use the share sheet to save or send it."
            case .srt: label = "Transcript as an .srt file — use the share sheet to save or send it."
            case .share: label = "Transcript ready to copy or share."
            }
            return SpeechAnswerDraft(
                text: label,
                files: made,
                jumps: [],
                seek: nil,
                copyText: copy ? (format == .srt ? made.first?.content : plain(cues, timestamps: true)) : nil
            )
        case .speakers:
            return SpeechAnswerDraft(
                text: "Speaker labels aren't available for this clip — the transcription doesn't identify who is talking.\n\n"
                    + plain(cues, timestamps: true),
                files: files(cues, formats: [.txt, .srt]),
                jumps: [],
                seek: nil,
                copyText: nil
            )
        }
    }

    static func matches(query: String, in cues: [CaptionCue]) -> [CaptionCue] {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !needle.isEmpty else { return [] }
        let direct = cues.filter { $0.text.lowercased().contains(needle) }
        if !direct.isEmpty { return direct }
        // A phrase split across two cues ("hello" / "world").
        guard cues.count > 1 else { return [] }
        var hits: [CaptionCue] = []
        for index in cues.indices.dropLast() {
            let joined = (cues[index].text + " " + cues[index + 1].text).lowercased()
            if joined.contains(needle) { hits.append(cues[index]) }
        }
        return hits
    }

    static func summary(of cues: [CaptionCue]) -> String {
        let sentences = cues.map { $0.text.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
        guard sentences.count > 2 else { return sentences.joined(separator: " ") }
        var picks = [sentences[0]]
        picks.append(sentences[sentences.count / 2])
        picks.append(sentences[sentences.count - 1])
        var seen = Set<String>()
        return picks.filter { seen.insert($0).inserted }.joined(separator: " ")
    }

    static func plain(_ cues: [CaptionCue], timestamps: Bool) -> String {
        CaptionFormatter.plainText(cues, timestamps: timestamps)
    }

    static func files(_ cues: [CaptionCue], formats: [SpeechExportFormat], namePrefix: String = "transcript") -> [SpeechFile] {
        formats.compactMap { format in
            switch format {
            case .txt:
                return SpeechFile(label: "TXT", filename: "\(namePrefix).txt",
                                  content: CaptionFormatter.plainText(cues, timestamps: true) + "\n")
            case .srt:
                return SpeechFile(label: "SRT", filename: "\(namePrefix).srt",
                                  content: CaptionFormatter.srt(cues))
            case .share:
                return nil
            }
        }
    }

    // MARK: - Routing details

    /// Adding captions or subtitles onto the video, including the Captions and Chinese captions chips.
    static func isCaptionEdit(_ lower: String) -> Bool {
        if lower == "burn in" || lower.hasPrefix("burn in ") { return true }
        let mentions = lower.contains("caption") || lower.contains("subtitl")
        guard mentions else { return false }
        let exporting = lower.contains("export") || lower.contains("download") || lower.contains("share")
            || lower.contains("copy") || lower.contains(".srt") || lower.contains(".txt") || lower.contains("text file")
        let adding = lower.contains("add ") || lower.contains("generate") || lower.contains("burn")
            || lower.contains("put ") || lower.contains("caption the") || lower.contains("subtitle the")
        if exporting && !adding { return false }
        if adding { return true }
        // "what do the captions say" is a question about the words, not a burn.
        let asking = lower.contains("what") || lower.contains("transcript") || lower.contains("print ")
            || lower.contains("show the words") || lower.contains("summar")
        if asking { return false }
        // "Chinese subtitles", "captions", and the same without a verb still burn.
        return true
    }

    private static func exportRequest(_ lower: String) -> (format: SpeechExportFormat, copy: Bool)? {
        let wantsFile = lower.contains("export") || lower.contains("download") || lower.contains("save ")
            || lower.contains("share") || lower.contains("copy") || lower.contains(".srt") || lower.contains(".txt")
            || lower.contains("text file") || lower.contains("subtitle file")
        guard wantsFile else { return nil }
        let aboutSpeech = lower.contains("transcript") || lower.contains("speech") || lower.contains("spoken")
            || lower.contains("what") || lower.contains("word") || lower.contains("caption") || lower.contains("subtitl")
        guard aboutSpeech else { return nil }
        let copy = lower.contains("copy")
        if lower.contains("srt") || lower.contains("subtitle file") { return (.srt, copy) }
        if lower.contains(".txt") || lower.contains(" txt") || lower.contains("text file") { return (.txt, copy) }
        return (.share, copy)
    }

    private static func findQuery(in text: String) -> String? {
        let patterns = [
            #"(?i)(?:when|where)\s+(?:does|do|did)\s+(?:someone|somebody|they|he|she|anyone|anybody)\s+say\s+["“']?(.+?)["”']?\s*(?:on this video|in this video|in the video)?\s*\??$"#,
            #"(?i)find\s+when\s+(?:someone\s+|they\s+|he\s+|she\s+)?(?:says?|said|mentions?|mentioned)\s+["“']?(.+?)["”']?\s*\??$"#,
            #"(?i)(?:jump|go|seek)\s+to\s+(?:when|where|the part where)\s+(?:they\s+|someone\s+|he\s+|she\s+)?(?:says?|said)\s+["“']?(.+?)["”']?\s*\??$"#,
            #"(?i)who\s+said\s+["“']?(.+?)["”']?\s*\??$"#,
        ]
        for pattern in patterns {
            if let query = firstCapture(pattern, in: text) { return query }
        }
        return nil
    }

    private static func asksForSpeakers(_ lower: String) -> Bool {
        if lower.contains("speaker") { return true }
        if lower.contains("who is speaking") || lower.contains("who's speaking") || lower.contains("who was speaking") { return true }
        if lower.contains("who said") && findQuery(in: lower) == nil { return true }
        return false
    }

    private static func isTranslate(_ lower: String) -> Bool {
        if lower.contains("caption") || lower.contains("subtitl") { return false }
        if lower.contains("translate the video") || lower.contains("translate this video") { return false }
        if lower.contains("translat") { return true }
        let asksWhat = lower.contains("what does") || lower.contains("what's") || lower.contains("what is")
        return asksWhat && lower.contains("say") && languageName(in: lower) != nil
    }

    private static func isSummary(_ lower: String) -> Bool {
        let summary = lower.contains("summar") || lower.contains("tl;dr") || lower.contains("tldr") || lower.contains("recap")
        guard summary else { return false }
        return lower.contains("said") || lower.contains("say") || lower.contains("speech") || lower.contains("talk")
            || lower.contains("transcript") || lower.contains("dialogue") || lower.contains("spoken")
            || lower.contains("audio") || lower.contains("word")
    }

    private static func isTranscript(_ lower: String) -> Bool {
        let phrases = [
            "words spoken", "what's said", "whats said", "what is said", "what was said",
            "what did they say", "what did he say", "what did she say", "what do they say",
            "what are they saying", "what is being said", "what's being said", "what are they talking",
            "transcript", "transcribe", "speech to text", "spoken words", "print the words",
            "show the words", "words on this video", "words in this video", "words in the video",
            "what they said", "what she said", "what he said", "what does it say", "what does this say",
            "what does the video say", "write out what", "write down what", "read the words",
        ]
        return phrases.contains { lower.contains($0) }
    }

    private static func wantsTimestamps(_ lower: String) -> Bool {
        lower.contains("timestamp") || lower.contains("time stamp") || lower.contains("with times")
    }

    /// Longest known language name in the text, as a name the translate API accepts.
    static func languageName(in lower: String) -> String? {
        let table: [(String, String)] = [
            ("traditional chinese", "Traditional Chinese"),
            ("chinese", "Chinese"),
            ("mandarin", "Chinese"),
            ("spanish", "Spanish"),
            ("español", "Spanish"),
            ("french", "French"),
            ("german", "German"),
            ("japanese", "Japanese"),
            ("korean", "Korean"),
            ("portuguese", "Portuguese"),
            ("italian", "Italian"),
            ("english", "English"),
            ("arabic", "Arabic"),
            ("hindi", "Hindi"),
            ("russian", "Russian"),
            ("vietnamese", "Vietnamese"),
        ]
        for (needle, name) in table where lower.contains(needle) { return name }
        return nil
    }

    private static func firstCapture(_ pattern: String, in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return nil }
        let range = NSRange(text.startIndex..., in: text)
        guard let match = regex.firstMatch(in: text, range: range), match.numberOfRanges > 1,
              let capture = Range(match.range(at: 1), in: text) else { return nil }
        let value = text[capture]
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .trimmingCharacters(in: CharacterSet(charactersIn: "\"“”'?"))
            .trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }
}
