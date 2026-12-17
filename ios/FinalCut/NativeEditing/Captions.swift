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

/// How burned-in captions are drawn. The default matches the historical look
/// (white, bottom, 6% up) so an unstyled track does not move.
struct CaptionOverlayStyle: Equatable, Sendable, Codable {
    enum Placement: String, Codable, Equatable, Sendable {
        case bottom, middle, top
    }

    enum TextColor: String, Codable, Equatable, Sendable {
        case white, yellow
    }

    var placement: Placement = .bottom
    /// Multiplier on the default caption size. Ignored when `fontSize` is set.
    var sizeScale: Double = 1
    /// Baseline height above the bottom edge, as a percentage of the frame (0–45).
    var positionFromBottomPct: Double = 6
    /// Explicit size in video pixels. Nil uses `sizeScale`.
    var fontSize: Int? = nil
    /// "Noto Sans CJK SC" or "Inter" when the user named one. Nil keeps the system font.
    var font: String? = nil
    var textColor: TextColor = .white

    static let standard = CaptionOverlayStyle()
    static let maxPositionPct = 45.0

    static func sizeScale(for raw: String) -> Double? {
        switch raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "small", "smaller", "tiny": return 0.75
        case "default", "normal", "medium", "regular": return 1
        case "large", "big", "bigger": return 1.4
        case "xl", "extra large", "extra-large", "xlarge", "huge": return 1.8
        default: return nil
        }
    }

    static func placement(for raw: String?) -> Placement? {
        switch raw?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() {
        case "bottom", "low": return .bottom
        case "middle", "center", "centre": return .middle
        case "top": return .top
        default: return nil
        }
    }

    static func canonicalFont(_ raw: String?) -> String? {
        guard var name = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !name.isEmpty else { return nil }
        name = name.replacingOccurrences(of: "bold", with: "", options: .caseInsensitive)
            .trimmingCharacters(in: .whitespacesAndNewlines)
        switch name.lowercased() {
        case "inter": return "Inter"
        case "noto sans cjk sc", "noto sans cjk", "noto sans": return "Noto Sans CJK SC"
        default: return nil
        }
    }

    /// Point size for a canvas. `shortSide` is the shorter frame edge.
    func resolvedFontSize(shortSide: Double) -> Double {
        if let fontSize, fontSize > 0 { return Double(fontSize) }
        let base = max(14, (shortSide / 18).rounded())
        return max(14, base * (sizeScale > 0 ? sizeScale : 1))
    }

    /// Core Image y of the caption box's bottom edge. Bottom placement ignores the
    /// box height so the default (6%) stays where the unstyled burn-in was.
    static func boxOriginY(canvasHeight: Double, boxHeight: Double, style: CaptionOverlayStyle) -> Double {
        let height = max(0, canvasHeight)
        switch style.placement {
        case .bottom:
            let pct = min(maxPositionPct, max(0, style.positionFromBottomPct))
            return height * pct / 100
        case .middle:
            return max(0, (height - boxHeight) / 2)
        case .top:
            return max(0, height - boxHeight - height * 0.06)
        }
    }

    func applying(_ patch: CaptionStylePatch) -> CaptionOverlayStyle {
        var next = self
        if let placement = patch.placement { next.placement = placement }
        if let scale = patch.sizeScale {
            next.sizeScale = scale
            next.fontSize = nil
        }
        if let pct = patch.positionFromBottomPct { next.positionFromBottomPct = pct }
        if let px = patch.fontSize { next.fontSize = px }
        if let font = patch.font { next.font = font }
        if let color = patch.textColor { next.textColor = color }
        return next
    }

    /// What the model is told about the current look.
    var summary: String {
        let sizeName: String
        if let fontSize {
            sizeName = "\(fontSize)px"
        } else if abs(sizeScale - 0.75) < 0.001 {
            sizeName = "small"
        } else if abs(sizeScale - 1) < 0.001 {
            sizeName = "default"
        } else if abs(sizeScale - 1.4) < 0.001 {
            sizeName = "large"
        } else if abs(sizeScale - 1.8) < 0.001 {
            sizeName = "xl"
        } else {
            sizeName = String(format: "x%.2f", sizeScale)
        }
        if placement == .bottom {
            return "\(placement.rawValue), \(sizeName), \(Int(positionFromBottomPct.rounded()))% up"
        }
        return "\(placement.rawValue), \(sizeName)"
    }

    static func fromLyric(_ track: LyricCaptionTrack) -> CaptionOverlayStyle {
        CaptionOverlayStyle(
            placement: track.placement,
            sizeScale: 1,
            positionFromBottomPct: track.positionFromBottomPct,
            fontSize: track.fontSize
        )
    }
}

/// The parts of a caption style the user named. A bad value is listed in `ignored` and dropped.
struct CaptionStylePatch: Equatable, Sendable {
    var placement: CaptionOverlayStyle.Placement? = nil
    var sizeScale: Double? = nil
    var positionFromBottomPct: Double? = nil
    var fontSize: Int? = nil
    var font: String? = nil
    var textColor: CaptionOverlayStyle.TextColor? = nil
    var ignored: [String] = []

    var changesStyle: Bool {
        placement != nil || sizeScale != nil || positionFromBottomPct != nil || fontSize != nil || font != nil || textColor != nil
    }

    static func parse(_ args: [String: JSONValue]) -> CaptionStylePatch {
        var patch = CaptionStylePatch()
        func text(_ key: String) -> String? {
            guard let raw = args[key], raw != .null else { return nil }
            let value = (raw.stringValue ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            return value.isEmpty ? nil : value
        }
        func given(_ key: String) -> Bool { args[key] != nil && args[key] != .null }

        if given("font") {
            if let name = CaptionOverlayStyle.canonicalFont(text("font")) { patch.font = name }
            else { patch.ignored.append("font") }
        }
        if given("size") {
            if let scale = CaptionOverlayStyle.sizeScale(for: text("size") ?? "") { patch.sizeScale = scale }
            else { patch.ignored.append("size") }
        } else if given("font_size") {
            if let px = args["font_size"]?.doubleValue, px >= 8, px <= 400 { patch.fontSize = Int(px.rounded()) }
            else { patch.ignored.append("font_size") }
        }
        if given("position") {
            if let placement = CaptionOverlayStyle.placement(for: text("position")) { patch.placement = placement }
            else { patch.ignored.append("position") }
        }
        if given("position_from_bottom_pct") {
            if let pct = args["position_from_bottom_pct"]?.doubleValue, pct.isFinite {
                patch.positionFromBottomPct = min(CaptionOverlayStyle.maxPositionPct, max(0, pct.rounded()))
            } else {
                patch.ignored.append("position_from_bottom_pct")
            }
        }
        if given("style") {
            switch (text("style") ?? "").lowercased() {
            case "yellow": patch.textColor = .yellow
            case "default", "white_on_black", "white": patch.textColor = .white
            default: patch.ignored.append("style")
            }
        }
        return patch
    }
}

/// Cues plus the look they were burned with. One undo removes both.
struct CaptionBurn: Equatable, Sendable {
    var cues: [CaptionCue]
    var style: CaptionOverlayStyle

    init(cues: [CaptionCue], style: CaptionOverlayStyle = .standard) {
        self.cues = cues
        self.style = style
    }
}

/// Splits long clips into windows the on-device recognizer can finish.
/// A single request is reliable under a minute; past ten minutes we stop instead of hanging.
enum CaptionChunker {
    static let maxChunkSeconds = 50.0
    static let maxDurationSeconds = 600.0
    /// Repeated at each boundary so a word that straddles the cut is not lost.
    static let chunkOverlap = 0.4

    /// nil when the clip is too long. Empty when there is nothing to hear.
    static func chunks(
        duration: Double,
        maxChunk: Double = maxChunkSeconds,
        maxDuration: Double = maxDurationSeconds,
        overlap: Double = chunkOverlap
    ) -> [Range<Double>]? {
        guard duration.isFinite, duration > 0.05 else { return [] }
        if duration > maxDuration + 0.05 { return nil }
        if duration <= maxChunk { return [0..<duration] }
        let step = max(1, maxChunk - max(0, overlap))
        var ranges: [Range<Double>] = []
        var start = 0.0
        while start < duration - 0.05 {
            let end = min(duration, start + maxChunk)
            ranges.append(start..<end)
            if end >= duration - 0.001 { break }
            start += step
        }
        return ranges
    }

    /// Drops words that fall in the overlap already covered by the previous chunk, then
    /// shifts the rest onto the timeline (`chunkStart` is the window's start).
    static func wordsByAdding(_ words: [TimedWord], chunkStart: Double, dropBefore: Double) -> [TimedWord] {
        words.compactMap { word in
            guard word.start >= dropBefore - 0.001 else { return nil }
            let text = word.text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !text.isEmpty else { return nil }
            return TimedWord(text: text, start: word.start + chunkStart, duration: max(0, word.duration))
        }
    }

    static func merge(chunks: [(start: Double, words: [TimedWord])], overlap: Double = chunkOverlap) -> [TimedWord] {
        var all: [TimedWord] = []
        for (index, chunk) in chunks.enumerated() {
            let drop = index == 0 ? 0.0 : overlap
            all.append(contentsOf: wordsByAdding(chunk.words, chunkStart: chunk.start, dropBefore: drop))
        }
        return all
    }
}
