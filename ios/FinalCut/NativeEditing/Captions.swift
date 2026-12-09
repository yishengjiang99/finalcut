import Foundation

/// One caption line on the edited timeline (seconds).
struct CaptionCue: Equatable, Sendable, Codable {
    var start: Double
    var end: Double
    var text: String
}

/// A recognised word with its time on the audio that was transcribed.
struct TimedWord: Equatable, Sendable {
    var text: String
    var start: Double
    var duration: Double
    var end: Double { start + duration }
}

/// Groups words into readable cues and writes SRT / WebVTT.
enum CaptionFormatter {
    static let maxCharacters = 42
    static let maxCueDuration = 5.0
    /// A pause this long starts a new cue.
    static let pauseBreak = 0.8
    static let minCueDuration = 0.7

    static func cues(from words: [TimedWord]) -> [CaptionCue] {
        var cues: [CaptionCue] = []
        var current: [TimedWord] = []

        func flush() {
            guard let first = current.first, let last = current.last else { return }
            let text = current.map(\.text).joined(separator: " ")
                .replacingOccurrences(of: " ,", with: ",")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            if !text.isEmpty {
                cues.append(CaptionCue(start: first.start, end: max(last.end, first.start + minCueDuration), text: text))
            }
            current = []
        }

        for word in words {
            let token = word.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !token.isEmpty else { continue }
            let clean = TimedWord(text: token, start: word.start, duration: max(0, word.duration))
            if let first = current.first, let last = current.last {
                let length = current.map(\.text.count).reduce(0, +) + current.count + token.count
                let pause = clean.start - last.end
                let sentenceEnded = last.text.last.map { ".?!".contains($0) } ?? false
                if length > maxCharacters || clean.end - first.start > maxCueDuration || pause >= pauseBreak || sentenceEnded {
                    flush()
                }
            }
            current.append(clean)
        }
        flush()

        // Never overlap: a cue ends when the next one starts.
        for i in cues.indices.dropLast() where cues[i].end > cues[i + 1].start {
            cues[i].end = max(cues[i].start + 0.05, cues[i + 1].start)
        }
        return cues
    }

    static func srt(_ cues: [CaptionCue]) -> String {
        cues.enumerated().map { index, cue in
            "\(index + 1)\n\(timestamp(cue.start, separator: ",")) --> \(timestamp(cue.end, separator: ","))\n\(cue.text)\n"
        }.joined(separator: "\n")
    }

    static func vtt(_ cues: [CaptionCue]) -> String {
        let body = cues.map { cue in
            "\(timestamp(cue.start, separator: ".")) --> \(timestamp(cue.end, separator: "."))\n\(cue.text)\n"
        }.joined(separator: "\n")
        return "WEBVTT\n\n" + body
    }

    /// `HH:MM:SS,mmm` (SRT) or `HH:MM:SS.mmm` (VTT).
    static func timestamp(_ seconds: Double, separator: String) -> String {
        let totalMs = Int((max(0, seconds) * 1000).rounded())
        let ms = totalMs % 1000
        let s = (totalMs / 1000) % 60
        let m = (totalMs / 60_000) % 60
        let h = totalMs / 3_600_000
        return String(format: "%02d:%02d:%02d%@%03d", h, m, s, separator, ms)
    }

    /// Chat and `.txt` transcript. Times are `m:ss` (or `h:mm:ss`), rounded to the nearest second.
    static func plainText(_ cues: [CaptionCue], timestamps: Bool) -> String {
        cues.map { cue in
            timestamps ? "\(clock(cue.start)) \(cue.text)" : cue.text
        }.joined(separator: "\n")
    }

    /// Short clock for chat and tappable jumps. `0:02`, or `1:02:04` past an hour.
    static func clock(_ seconds: Double) -> String {
        let total = Int((max(0, seconds)).rounded())
        let s = total % 60
        let m = (total / 60) % 60
        let h = total / 3600
        if h > 0 { return String(format: "%d:%02d:%02d", h, m, s) }
        return String(format: "%d:%02d", m, s)
    }

    /// Cues from an SRT body (index, timestamp line, text). Blank blocks are skipped.
    static func cues(fromSRT srt: String) -> [CaptionCue] {
        let blocks = srt.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n\n")
        var cues: [CaptionCue] = []
        for block in blocks {
            let lines = block.split(separator: "\n", omittingEmptySubsequences: false).map(String.init)
            guard let timingIndex = lines.firstIndex(where: { $0.contains("-->") }) else { continue }
            let parts = lines[timingIndex].components(separatedBy: "-->")
            guard parts.count == 2,
                  let start = seconds(fromSRTTime: parts[0]),
                  let end = seconds(fromSRTTime: parts[1]) else { continue }
            let text = lines[(timingIndex + 1)...].joined(separator: " ")
                .trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty, end > start else { continue }
            cues.append(CaptionCue(start: start, end: end, text: text))
        }
        return cues
    }

    private static func seconds(fromSRTTime raw: String) -> Double? {
        let trimmed = raw.trimmingCharacters(in: .whitespaces)
            .replacingOccurrences(of: ",", with: ".")
        let clockAndFraction = trimmed.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)
        let parts = clockAndFraction[0].split(separator: ":").map(String.init)
        guard parts.count == 3,
              let h = Double(parts[0]), let m = Double(parts[1]), let s = Double(parts[2]) else { return nil }
        let fraction = clockAndFraction.count > 1 ? (Double("0." + clockAndFraction[1]) ?? 0) : 0
        return h * 3600 + m * 60 + s + fraction
    }

    /// Cue active at `time`, if any.
    static func cue(at time: Double, in cues: [CaptionCue]) -> Int? {
        cues.firstIndex { time >= $0.start && time < $0.end }
    }

    /// Cues after a later trim (shift + drop outside the range) on the edited timeline.
    static func trimmed(_ cues: [CaptionCue], start: Double, end: Double) -> [CaptionCue] {
        cues.compactMap { cue in
            let s = max(cue.start, start), e = min(cue.end, end)
            guard e - s > 0.05 else { return nil }
            return CaptionCue(start: s - start, end: e - start, text: cue.text)
        }
    }

    /// Cues after a later speed change.
    static func sped(_ cues: [CaptionCue], factor: Double) -> [CaptionCue] {
        guard factor > 0 else { return cues }
        return cues.map { CaptionCue(start: $0.start / factor, end: $0.end / factor, text: $0.text) }
    }
}
