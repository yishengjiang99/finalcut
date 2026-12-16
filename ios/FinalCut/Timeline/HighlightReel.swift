import Foundation

/// Scores a long clip into a highlight reel and turns the chosen moments into
/// one `run_edit_plan` (trims, order, optional crossfades) so Undo is a single step.
///
/// Signals are measurements, never guesses. Motion, faces, and audio energy come
/// from the on-device sampler. Scene cuts, silences, and black frames come from
/// that sampler or from a media index `analyze_media` already stored. A signal
/// that was not measured is left out of the score and out of the reasons.
enum HighlightReel {
    static let toolName = "make_highlight_reel"
    static let defaultTargetSeconds = 30.0
    static let minTargetSeconds = 2.0
    static let maxTargetSeconds = 180.0
    static let maxCrossfade = 2.0
    /// Shortest stretch that can stand as its own moment.
    static let minMoment = 1.5
    /// Longest stretch taken from one shot before it is sliced.
    static let maxMoment = 6.0
    static let maxMoments = 10
    static let shortestPiece = 1.2

    struct Interval: Equatable, Sendable {
        var start: Double
        var end: Double
        var length: Double { end - start }
    }

    struct Sample: Equatable, Sendable {
        var time: Double
        var motion: Double?
        var faces: Int?
        var audio: Double?
    }

    struct Signals: Equatable, Sendable {
        var shots: [Interval] = []
        var sceneChanges: [Double] = []
        var silences: [Interval] = []
        var blackouts: [Interval] = []
        var samples: [Sample] = []
        /// "motion", "faces", "audio", "scenes", "silence", "black".
        var measured: Set<String> = []
        var usedMediaIndex = false
        var loudnessLufs: Double?
    }

    struct Moment: Equatable, Sendable {
        var start: Double
        var end: Double
        var score: Double
        var reasons: [String]
        /// 0 is the highest-scoring candidate before ordering.
        var rank: Int
        var length: Double { end - start }
    }

    enum Order: String, Equatable, Sendable {
        case chronological, score
    }

    struct Request: Equatable, Sendable {
        var targetSeconds: Double
        var crossfadeSeconds: Double
        var order: Order
    }

    struct Source: Equatable, Sendable {
        var clipID: UUID
        var assetID: UUID
        var projectStart: Double
        var projectEnd: Double
        var sourceStart: Double
        var sourceEnd: Double
        var speed: Double
        var assetDuration: Double
    }

    struct Piece: Equatable, Sendable {
        var assetID: UUID
        var clipID: UUID
        var sourceStart: Double
        var sourceEnd: Double
        var speed: Double
        var projectStart: Double
        var projectEnd: Double
    }

    struct Selection: Equatable, Sendable {
        var moments: [Moment]
        var crossfade: Double
        var order: Order
        var outputSeconds: Double
        var coveredEntireWindow: Bool
    }

    struct Assembly: Equatable, Sendable {
        var steps: [EditPlanStep]
        var moments: [Moment]
        var summary: String
        var edited: Bool
        var crossfade: Double
        var outputSeconds: Double
        var order: Order

        var planArguments: [String: JSONValue] {
            ["steps": .array(steps.map { step in
                .object([
                    "id": .string(step.id),
                    "tool": .string(step.tool),
                    "arguments": .object(step.arguments),
                ])
            })]
        }
    }

    enum Failure: Error, Equatable {
        case noSignal
        case tooManyClips
        case invalid(String)
    }

    // MARK: Request

    static func request(from args: [String: JSONValue]) -> Result<Request, Failure> {
        let duration = args["durationSeconds"]?.doubleValue ?? args["duration"]?.doubleValue ?? defaultTargetSeconds
        guard duration.isFinite, duration >= minTargetSeconds, duration <= maxTargetSeconds else {
            return .failure(.invalid("durationSeconds must be between \(Int(minTargetSeconds)) and \(Int(maxTargetSeconds))"))
        }
        let fade = args["crossfadeSeconds"]?.doubleValue ?? 0
        guard fade.isFinite, fade >= 0, fade <= maxCrossfade else {
            return .failure(.invalid("crossfadeSeconds must be between 0 and \(Int(maxCrossfade))"))
        }
        let order: Order
        if let raw = args["order"]?.stringValue, !raw.isEmpty {
            guard let parsed = Order(rawValue: raw) else {
                return .failure(.invalid("order must be chronological or score"))
            }
            order = parsed
        } else {
            order = .chronological
        }
        return .success(Request(targetSeconds: duration, crossfadeSeconds: fade, order: order))
    }

    // MARK: Media index

    /// Source-time signals from a MediaIndex JSON object. Failed or skipped
    /// features are ignored. Returns nil when the value is not an index.
    static func readIndex(_ json: JSONValue) -> Signals? {
        guard let object = json.objectValue else { return nil }
        let features = object["features"]?.objectValue ?? [:]
        func status(_ name: String) -> String? {
            features[name]?.objectValue?["status"]?.stringValue
        }
        func usable(_ name: String) -> Bool {
            status(name) == "complete" || status(name) == "partial"
        }
        var signals = Signals()
        if usable("scenes") {
            signals.shots = intervals(object["shots"])
            signals.sceneChanges = signals.shots.map(\.start).filter { $0 > 0.05 }
            if !signals.shots.isEmpty { signals.measured.insert("scenes") }
        }
        if usable("silence") {
            signals.silences = intervals(object["silences"])
            signals.measured.insert("silence")
        }
        if usable("black") {
            signals.blackouts = intervals(object["blackSegments"])
            signals.measured.insert("black")
        }
        if usable("loudness"), let lufs = object["loudness"]?.objectValue?["integratedLufs"]?.doubleValue {
            signals.loudnessLufs = lufs
        }
        guard !signals.measured.isEmpty || signals.loudnessLufs != nil else { return nil }
        return signals
    }

    /// Map source-time index intervals through the clips that use that asset.
    static func mapIndex(_ index: Signals, through sources: [Source], window: Interval) -> Signals {
        func project(_ interval: Interval, _ source: Source) -> Interval? {
            let overlapStart = max(interval.start, source.sourceStart)
            let overlapEnd = min(interval.end, source.sourceEnd)
            guard overlapEnd - overlapStart > 0.05, source.speed > 0 else { return nil }
            let start = source.projectStart + (overlapStart - source.sourceStart) / source.speed
            let end = source.projectStart + (overlapEnd - source.sourceStart) / source.speed
            let clipped = Interval(start: max(start, window.start), end: min(end, window.end))
            return clipped.length > 0.05 ? clipped : nil
        }
        var mapped = Signals()
        mapped.usedMediaIndex = true
        mapped.loudnessLufs = index.loudnessLufs
        for source in sources {
            if index.measured.contains("scenes") {
                mapped.shots.append(contentsOf: index.shots.compactMap { project($0, source) })
                mapped.measured.insert("scenes")
            }
            if index.measured.contains("silence") {
                mapped.silences.append(contentsOf: index.silences.compactMap { project($0, source) })
                mapped.measured.insert("silence")
            }
            if index.measured.contains("black") {
                mapped.blackouts.append(contentsOf: index.blackouts.compactMap { project($0, source) })
                mapped.measured.insert("black")
            }
        }
        mapped.shots.sort { $0.start < $1.start }
        mapped.sceneChanges = mapped.shots.map(\.start).filter { $0 > window.start + 0.05 }
        mapped.silences.sort { $0.start < $1.start }
        mapped.blackouts.sort { $0.start < $1.start }
        return mapped
    }

    static func merge(sampled: Signals, index: Signals?) -> Signals {
        guard let index else { return sampled }
        var out = sampled
        out.usedMediaIndex = true
        if index.loudnessLufs != nil { out.loudnessLufs = index.loudnessLufs }
        if index.measured.contains("scenes"), !index.shots.isEmpty {
            out.shots = index.shots
            out.sceneChanges = index.sceneChanges
            out.measured.insert("scenes")
        }
        if index.measured.contains("silence") {
            out.silences = index.silences
            out.measured.insert("silence")
        }
        if index.measured.contains("black") {
            out.blackouts = index.blackouts
            out.measured.insert("black")
        }
        return out
    }

    // MARK: Selection

    static func select(_ signals: Signals, window: Interval, request: Request, boundaries: [Double] = []) -> Result<Selection, Failure> {
        guard window.length > 0.2 else { return .failure(.invalid("range does not cover any footage")) }
        guard !signals.measured.isEmpty else { return .failure(.noSignal) }
        if window.length <= request.targetSeconds + 0.25 {
            let moment = Moment(
                start: window.start, end: window.end, score: 1,
                reasons: ["the footage is already within the target length"], rank: 0)
            return .success(Selection(
                moments: [moment], crossfade: 0, order: .chronological,
                outputSeconds: window.length, coveredEntireWindow: true))
        }

        let windows = candidates(signals: signals, window: window, boundaries: boundaries)
        guard !windows.isEmpty else { return .failure(.noSignal) }
        let motionValues = signals.samples.compactMap(\.motion)
        let audioValues = signals.samples.compactMap(\.audio)
        let motionP90 = percentile90(motionValues)
        let audioP90 = percentile90(audioValues)
        var ranked: [Moment] = windows.enumerated().map { index, candidate in
            let (score, reasons) = score(
                candidate, signals: signals, motionP90: motionP90, audioP90: audioP90)
            return Moment(start: candidate.start, end: candidate.end, score: score, reasons: reasons, rank: index)
        }
        ranked.sort { lhs, rhs in
            if abs(lhs.score - rhs.score) > 0.0001 { return lhs.score > rhs.score }
            return lhs.start < rhs.start
        }
        for index in ranked.indices { ranked[index].rank = index }

        var picked: [Moment] = []
        var used = 0.0
        for var moment in ranked {
            if picked.count >= maxMoments { break }
            if overlaps(moment, picked, slack: 0.2) { continue }
            if used + moment.length > request.targetSeconds + 0.05 {
                let room = request.targetSeconds - used
                guard room >= shortestPiece - 0.05 else { continue }
                moment.end = moment.start + room
                let rescored = score(Interval(start: moment.start, end: moment.end), signals: signals, motionP90: motionP90, audioP90: audioP90)
                moment.score = rescored.0
                moment.reasons = rescored.1
            }
            if moment.reasons.isEmpty {
                moment.reasons = moment.score < 0.02
                    ? ["no standout motion, faces, or audio"]
                    : ["clearest measured stretch"]
            }
            picked.append(moment)
            used += moment.length
            if used >= request.targetSeconds - 0.05 { break }
        }
        guard !picked.isEmpty else { return .failure(.noSignal) }

        var ordered = picked
        if request.order == .chronological {
            ordered.sort { $0.start < $1.start }
        }
        var fade = request.crossfadeSeconds
        if fade > 0, let short = ordered.map(\.length).min() {
            fade = min(fade, short * 0.45)
        }
        let output = outputSeconds(ordered, fade: fade)
        return .success(Selection(
            moments: ordered, crossfade: fade, order: request.order,
            outputSeconds: output, coveredEntireWindow: false))
    }

    static func shots(from cuts: [Double], covering window: Interval) -> [Interval] {
        var points = [window.start, window.end]
        for cut in cuts where cut > window.start + 0.05 && cut < window.end - 0.05 {
            points.append(cut)
        }
        points.sort()
        var shots: [Interval] = []
        for index in 0..<(points.count - 1) {
            let shot = Interval(start: points[index], end: points[index + 1])
            if shot.length >= 0.3 { shots.append(shot) }
        }
        return shots
    }

    // MARK: Assembly

    static func assemble(
        _ selection: Selection,
        scoped: [Source],
        all: [Source],
        window: Interval,
        fullDuration: Double,
        targetSeconds: Double,
        measured: Set<String>,
        indexUsed: Bool,
        loudness: Double?,
        truncated: Bool,
        hasAudioTracks: Bool
    ) -> Result<Assembly, Failure> {
        if selection.coveredEntireWindow {
            let plain = "The scored footage is \(clock(window.length)) long, already within a \(clock(targetSeconds)) highlight, so nothing was cut."
            return .success(Assembly(
                steps: [], moments: selection.moments, summary: plain, edited: false,
                crossfade: 0, outputSeconds: window.length, order: .chronological))
        }

        let inPlace = scoped.count == 1 && all.count > 1
        var moments = selection.moments
        var order = selection.order
        var orderNote: String?
        if inPlace, order == .score {
            moments.sort { $0.start < $1.start }
            order = .chronological
            orderNote = "Moments stay in timeline order so the other clips stay put."
        }
        var fade = selection.crossfade
        var droppedFade = false
        var kept = moments
        var steps: [EditPlanStep] = []
        while true {
            let built = buildSteps(moments: kept, scoped: scoped, all: all, fade: fade, inPlace: inPlace)
            if built.count <= EditPlan.maxSteps {
                steps = built
                break
            }
            if fade > 0.04 {
                fade = 0
                droppedFade = true
                continue
            }
            guard kept.count > 1 else { return .failure(.tooManyClips) }
            if let worst = kept.map(\.rank).max() {
                kept.removeAll { $0.rank == worst }
            } else {
                kept.removeLast()
            }
            if order == .chronological { kept.sort { $0.start < $1.start } }
        }
        guard !steps.isEmpty else {
            let plain = "The scored footage is \(clock(window.length)) long, already within a \(clock(targetSeconds)) highlight, so nothing was cut."
            return .success(Assembly(
                steps: [], moments: kept, summary: plain, edited: false,
                crossfade: 0, outputSeconds: window.length, order: .chronological))
        }
        let output = outputSeconds(kept, fade: fade)
        let summary = summarize(
            moments: kept, window: window, fullDuration: fullDuration, output: output,
            fade: fade, droppedFade: droppedFade, order: order, orderNote: orderNote,
            indexUsed: indexUsed, loudness: measured.contains("audio") ? nil : loudness,
            truncated: truncated, hasAudioTracks: hasAudioTracks)
        return .success(Assembly(
            steps: steps, moments: kept, summary: summary, edited: true,
            crossfade: fade, outputSeconds: output, order: order))
    }

    // MARK: Scoring

    static func percentile90(_ values: [Double]) -> Double {
        let sorted = values.filter(\.isFinite).sorted()
        guard !sorted.isEmpty else { return 0 }
        let index = min(sorted.count - 1, max(0, Int(ceil(0.9 * Double(sorted.count))) - 1))
        return sorted[index]
    }

    static func outputSeconds(_ moments: [Moment], fade: Double) -> Double {
        guard let first = moments.first else { return 0 }
        var total = first.length
        for index in 1..<moments.count {
            let overlap = min(fade, moments[index - 1].length / 2, moments[index].length / 2)
            total += moments[index].length - max(0, overlap)
        }
        return max(0, total)
    }

    static func clock(_ seconds: Double) -> String {
        let clamped = max(0, seconds.isFinite ? seconds : 0)
        let minutes = Int(clamped / 60)
        let remainder = clamped - Double(minutes * 60)
        return String(format: "%d:%04.1f", minutes, remainder)
    }

    static func round3(_ value: Double) -> Double { (value * 1000).rounded() / 1000 }

    // MARK: Private scoring

    private static func candidates(signals: Signals, window: Interval, boundaries: [Double]) -> [Interval] {
        let spans = chop(window, at: boundaries)
        var found: [Interval] = []
        for span in spans {
            let localShots = signals.shots.compactMap { clip($0, to: span) }
            if !localShots.isEmpty {
                for shot in localShots { found.append(contentsOf: slice(shot)) }
            } else {
                found.append(contentsOf: slide(span))
            }
        }
        var seen = Set<String>()
        return found.filter { interval in
            guard interval.length >= shortestPiece - 0.05 else { return false }
            let key = "\(round3(interval.start))-\(round3(interval.end))"
            return seen.insert(key).inserted
        }
    }

    private static func slice(_ shot: Interval) -> [Interval] {
        if shot.length <= maxMoment {
            return shot.length >= shortestPiece - 0.05 ? [shot] : []
        }
        var out: [Interval] = []
        var cursor = shot.start
        while cursor < shot.end - 0.05 {
            let end = min(cursor + maxMoment, shot.end)
            let piece = Interval(start: cursor, end: end)
            if piece.length >= shortestPiece - 0.05 { out.append(piece) }
            if end >= shot.end - 0.001 { break }
            cursor += maxMoment
        }
        return out
    }

    private static func slide(_ span: Interval) -> [Interval] {
        let length = min(maxMoment, max(minMoment, 4))
        var out: [Interval] = []
        var cursor = span.start
        while cursor < span.end - 0.05 {
            let end = min(cursor + length, span.end)
            let piece = Interval(start: cursor, end: end)
            if piece.length >= shortestPiece - 0.05 { out.append(piece) }
            if end >= span.end - 0.001 { break }
            cursor += length
        }
        return out
    }

    private static func chop(_ interval: Interval, at boundaries: [Double]) -> [Interval] {
        var edges = [interval.start, interval.end]
        for boundary in boundaries where boundary > interval.start + 0.05 && boundary < interval.end - 0.05 {
            edges.append(boundary)
        }
        edges.sort()
        var out: [Interval] = []
        for index in 0..<(edges.count - 1) {
            let piece = Interval(start: edges[index], end: edges[index + 1])
            if piece.length >= 0.3 { out.append(piece) }
        }
        return out
    }

    private static func clip(_ interval: Interval, to span: Interval) -> Interval? {
        let clipped = Interval(start: max(interval.start, span.start), end: min(interval.end, span.end))
        return clipped.length > 0.05 ? clipped : nil
    }

    private static func score(_ window: Interval, signals: Signals, motionP90: Double, audioP90: Double) -> (Double, [String]) {
        var parts: [(weight: Double, value: Double, reason: String?)] = []
        if signals.measured.contains("motion"), motionP90 > 1e-4 {
            let values = samples(in: window, signals: signals).compactMap(\.motion)
            if !values.isEmpty {
                let norm = min(1, max(0, average(values) / motionP90))
                let reason = norm >= 0.55 ? "strong motion" : (norm >= 0.30 ? "some motion" : nil)
                parts.append((0.34, norm, reason))
            }
        }
        if signals.measured.contains("faces") {
            let counts = samples(in: window, signals: signals).compactMap(\.faces)
            if !counts.isEmpty {
                let norm = min(1, max(0, average(counts.map(Double.init))))
                let reason = norm >= 0.5 ? "a face is in frame" : nil
                parts.append((0.36, norm, reason))
            }
        }
        if signals.measured.contains("audio"), audioP90 > 1e-4 {
            let values = samples(in: window, signals: signals).compactMap(\.audio)
            if !values.isEmpty {
                let norm = min(1, max(0, average(values) / audioP90))
                let reason = norm >= 0.55 ? "high audio energy" : (norm >= 0.30 ? "audible energy" : nil)
                parts.append((0.30, norm, reason))
            }
        }
        let weight = parts.reduce(0) { $0 + $1.weight }
        var score = weight > 0 ? parts.reduce(0) { $0 + ($1.value * $1.weight / weight) } : 0
        var reasons = parts.compactMap(\.reason)
        if signals.measured.contains("scenes"),
           signals.sceneChanges.contains(where: { abs($0 - window.start) <= 0.35 }) {
            score += 0.08
            reasons.append("starts on a scene change")
        }
        var silenceFactor = 1.0
        if signals.measured.contains("silence"), !signals.silences.isEmpty {
            let overlap = overlapFraction(window, signals.silences)
            if overlap > 0.5 { silenceFactor = 0.2 }
            else if overlap > 0.2 { silenceFactor = 0.55 }
            else { reasons.append("avoids a quiet stretch") }
        }
        var blackFactor = 1.0
        if signals.measured.contains("black"), !signals.blackouts.isEmpty {
            let overlap = overlapFraction(window, signals.blackouts)
            if overlap > 0.35 { blackFactor = 0.12 }
            else { reasons.append("avoids a black stretch") }
        }
        score = min(1, max(0, score * silenceFactor * blackFactor))
        if silenceFactor < 0.5 {
            reasons.removeAll { $0.contains("audio") || $0.contains("energy") }
            reasons.append("mostly quiet")
        }
        if blackFactor < 0.5 { reasons.append("includes a black stretch") }
        return (score, reasons)
    }

    private static func samples(in window: Interval, signals: Signals) -> [Sample] {
        signals.samples.filter { $0.time >= window.start - 0.001 && $0.time < window.end - 0.001 }
    }

    private static func overlapFraction(_ window: Interval, _ blocks: [Interval]) -> Double {
        guard window.length > 0 else { return 0 }
        var covered = 0.0
        for block in blocks {
            let start = max(window.start, block.start)
            let end = min(window.end, block.end)
            if end > start { covered += end - start }
        }
        return min(1, covered / window.length)
    }

    private static func overlaps(_ moment: Moment, _ picked: [Moment], slack: Double) -> Bool {
        picked.contains { other in
            min(moment.end, other.end) - max(moment.start, other.start) > slack
        }
    }

    private static func average(_ values: [Double]) -> Double {
        guard !values.isEmpty else { return 0 }
        return values.reduce(0, +) / Double(values.count)
    }

    private static func intervals(_ value: JSONValue?) -> [Interval] {
        guard let rows = value?.arrayValue else { return [] }
        return rows.compactMap { row -> Interval? in
            guard let object = row.objectValue,
                  let start = object["start"]?.doubleValue,
                  let end = object["end"]?.doubleValue,
                  end > start, start >= 0 else { return nil }
            return Interval(start: start, end: end)
        }
    }

    // MARK: Plan building

    private static func buildSteps(moments: [Moment], scoped: [Source], all: [Source], fade: Double, inPlace: Bool) -> [EditPlanStep] {
        if inPlace, let clip = scoped.first {
            let chronological = moments.sorted { $0.start < $1.start }
            let cut = pieces(for: chronological, sources: [clip])
            return inPlaceSteps(clip: clip, pieces: cut, fade: fade)
        }
        if all.count == 1, let clip = all.first {
            let cut = pieces(for: moments, sources: [clip])
            return singleClipSteps(clip: clip, pieces: cut, fade: fade)
        }
        let cut = pieces(for: moments, sources: all)
        return replaceSteps(pieces: cut, originals: all, fade: fade)
    }

    static func pieces(for moments: [Moment], sources: [Source]) -> [Piece] {
        var built: [Piece] = []
        for moment in moments {
            for source in sources where source.speed > 0 {
                let start = max(moment.start, source.projectStart)
                let end = min(moment.end, source.projectEnd)
                guard end - start >= 0.4 else { continue }
                var srcStart = source.sourceStart + (start - source.projectStart) * source.speed
                var srcEnd = source.sourceStart + (end - source.projectStart) * source.speed
                srcStart = min(max(0, srcStart), source.assetDuration)
                srcEnd = min(srcEnd, source.assetDuration)
                guard srcEnd - srcStart >= 0.35 else { continue }
                built.append(Piece(
                    assetID: source.assetID, clipID: source.clipID,
                    sourceStart: srcStart, sourceEnd: srcEnd, speed: source.speed,
                    projectStart: start, projectEnd: end))
            }
        }
        return mergeAdjacent(built)
    }

    private static func mergeAdjacent(_ pieces: [Piece]) -> [Piece] {
        var out: [Piece] = []
        for piece in pieces {
            if var last = out.last,
               last.clipID == piece.clipID,
               last.assetID == piece.assetID,
               abs(last.speed - piece.speed) < 0.01,
               abs(last.sourceEnd - piece.sourceStart) < 0.12,
               abs(last.projectEnd - piece.projectStart) < 0.12 {
                last.sourceEnd = piece.sourceEnd
                last.projectEnd = piece.projectEnd
                out[out.count - 1] = last
            } else {
                out.append(piece)
            }
        }
        return out
    }

    private static func singleClipSteps(clip: Source, pieces: [Piece], fade: Double) -> [EditPlanStep] {
        guard let first = pieces.first else { return [] }
        if pieces.count == 1,
           abs(first.sourceStart - clip.sourceStart) < 0.03,
           abs(first.sourceEnd - clip.sourceEnd) < 0.03 {
            return []
        }
        var steps = [trimStep("t1", clip: clip.clipID, start: first.sourceStart, end: first.sourceEnd)]
        let rest = Array(pieces.dropFirst())
        let separate = fade > 0.04 || rest.contains { abs($0.speed - 1) > 0.01 }
        var appended: [String] = []
        if separate {
            for (index, piece) in rest.enumerated() {
                let id = "a\(index + 1)"
                steps.append(appendStep(id, pieces: [piece]))
                appended.append("$\(id).clipId")
                if abs(piece.speed - 1) > 0.01 {
                    steps.append(speedStep("v\(index + 1)", clip: "$\(id).clipId", speed: piece.speed))
                }
            }
        } else if !rest.isEmpty {
            steps.append(appendStep("a1", pieces: rest))
        }
        if fade > 0.04, pieces.count > 1 {
            let ids = [clip.clipID.uuidString] + appended
            for (index, id) in ids.dropLast().enumerated() {
                steps.append(fadeStep("f\(index + 1)", clip: id, fade: fade))
            }
        }
        return steps
    }

    private static func replaceSteps(pieces: [Piece], originals: [Source], fade: Double) -> [EditPlanStep] {
        guard !pieces.isEmpty else { return [] }
        let separate = fade > 0.04 || pieces.contains { abs($0.speed - 1) > 0.01 }
        var steps: [EditPlanStep] = []
        var appended: [String] = []
        if separate {
            for (index, piece) in pieces.enumerated() {
                let id = "a\(index + 1)"
                steps.append(appendStep(id, pieces: [piece]))
                appended.append("$\(id).clipId")
                if abs(piece.speed - 1) > 0.01 {
                    steps.append(speedStep("v\(index + 1)", clip: "$\(id).clipId", speed: piece.speed))
                }
            }
        } else {
            steps.append(appendStep("a1", pieces: pieces))
        }
        for (index, original) in originals.enumerated() {
            steps.append(removeStep("d\(index + 1)", clip: original.clipID.uuidString))
        }
        if fade > 0.04, appended.count > 1 {
            for (index, id) in appended.dropLast().enumerated() {
                steps.append(fadeStep("f\(index + 1)", clip: id, fade: fade))
            }
        }
        return steps
    }

    private static func inPlaceSteps(clip: Source, pieces: [Piece], fade: Double) -> [EditPlanStep] {
        guard let first = pieces.first, let last = pieces.last else { return [] }
        if pieces.count == 1,
           abs(first.sourceStart - clip.sourceStart) < 0.03,
           abs(first.sourceEnd - clip.sourceEnd) < 0.03 {
            return []
        }
        let outerStart = first.sourceStart
        var steps: [EditPlanStep] = []
        if abs(outerStart - clip.sourceStart) > 0.02 || abs(last.sourceEnd - clip.sourceEnd) > 0.02 {
            steps.append(trimStep("t1", clip: clip.clipID, start: outerStart, end: last.sourceEnd))
        }
        var gaps: [(start: Double, end: Double)] = []
        let speed = max(clip.speed, 0.0001)
        for index in 0..<(pieces.count - 1) {
            let gapStartSource = pieces[index].sourceEnd
            let gapEndSource = pieces[index + 1].sourceStart
            guard gapEndSource - gapStartSource >= 0.12 else { continue }
            let start = clip.projectStart + (gapStartSource - outerStart) / speed
            let end = clip.projectStart + (gapEndSource - outerStart) / speed
            guard end - start >= 0.12 else { continue }
            gaps.append((round3(start), round3(end)))
        }
        var trailing: [String] = []
        for index in stride(from: gaps.count - 1, through: 0, by: -1) {
            let gap = gaps[index]
            let keepID = "k\(index)"
            let gapID = "g\(index)"
            steps.append(splitStep(keepID, clip: clip.clipID, at: gap.end))
            steps.append(splitStep(gapID, clip: clip.clipID, at: gap.start))
            steps.append(removeStep("r\(index)", clip: "$\(gapID).rightClipId"))
            trailing.append("$\(keepID).rightClipId")
        }
        trailing.reverse()
        if fade > 0.04, pieces.count > 1 {
            let ids = [clip.clipID.uuidString] + trailing
            for (index, id) in ids.dropLast().enumerated() {
                steps.append(fadeStep("f\(index + 1)", clip: id, fade: fade))
            }
        }
        return steps
    }

    private static func trimStep(_ id: String, clip: UUID, start: Double, end: Double) -> EditPlanStep {
        EditPlanStep(id: id, tool: "trim_video_clip", arguments: [
            "clipId": .string(clip.uuidString),
            "sourceStart": .number(round3(start)),
            "sourceEnd": .number(round3(end)),
        ])
    }

    private static func appendStep(_ id: String, pieces: [Piece]) -> EditPlanStep {
        EditPlanStep(id: id, tool: "append_video_clips", arguments: [
            "clips": .array(pieces.map { piece in
                .object([
                    "assetId": .string(piece.assetID.uuidString),
                    "sourceStart": .number(round3(piece.sourceStart)),
                    "sourceEnd": .number(round3(piece.sourceEnd)),
                ])
            }),
        ])
    }

    private static func removeStep(_ id: String, clip: String) -> EditPlanStep {
        EditPlanStep(id: id, tool: "remove_video_clip", arguments: ["clipId": .string(clip)])
    }

    private static func splitStep(_ id: String, clip: UUID, at time: Double) -> EditPlanStep {
        EditPlanStep(id: id, tool: "split_video_clip", arguments: [
            "clipId": .string(clip.uuidString),
            "atProjectTime": .number(round3(time)),
        ])
    }

    private static func fadeStep(_ id: String, clip: String, fade: Double) -> EditPlanStep {
        EditPlanStep(id: id, tool: "set_clip_transition", arguments: [
            "clipId": .string(clip),
            "kind": .string("cross_dissolve"),
            "duration": .number(round3(fade)),
        ])
    }

    private static func speedStep(_ id: String, clip: String, speed: Double) -> EditPlanStep {
        EditPlanStep(id: id, tool: "set_clip_speed", arguments: [
            "clipId": .string(clip),
            "speed": .number(round3(speed)),
        ])
    }

    private static func summarize(
        moments: [Moment],
        window: Interval,
        fullDuration: Double,
        output: Double,
        fade: Double,
        droppedFade: Bool,
        order: Order,
        orderNote: String?,
        indexUsed: Bool,
        loudness: Double?,
        truncated: Bool,
        hasAudioTracks: Bool
    ) -> String {
        var parts: [String] = []
        let noun = moments.count == 1 ? "moment" : "moments"
        parts.append("Kept \(moments.count) \(noun), \(clock(output)) of \(clock(window.length)).")
        let lines = moments.map { moment in
            "\(clock(moment.start))–\(clock(moment.end)) (\(clock(moment.length))): \(moment.reasons.joined(separator: ", "))"
        }
        parts.append(lines.joined(separator: "; ") + ".")
        if fade > 0.04 {
            parts.append(String(format: "Joined with %.2fs crossfades.", fade))
        }
        if droppedFade {
            parts.append("Crossfades were left out so the cut stays one undo.")
        }
        if order == .score {
            parts.append("Ordered by score.")
        } else {
            parts.append("Kept in timeline order.")
        }
        if let orderNote { parts.append(orderNote) }
        if window.length + 0.3 < fullDuration {
            parts.append("Footage outside \(clock(window.start))–\(clock(window.end)) was left out of the reel.")
        }
        if indexUsed {
            parts.append("Scene, silence, and black-frame intervals come from the media index where it had them.")
        }
        if truncated {
            parts.append("Only the first 30 minutes were scored.")
        }
        if let loudness {
            parts.append(String(format: "Per-moment audio energy was not measured (file loudness %.1f LUFS), so moments were not ranked by loudness.", loudness))
        }
        if hasAudioTracks {
            parts.append("Music and narration tracks were left in place.")
        }
        return parts.joined(separator: " ")
    }
}

/// In-memory media indexes keyed by asset id. `analyze_media` can store one;
/// the highlight reel reads it instead of inventing scene, silence, or black intervals.
enum MediaIndexCache {
    private static let lock = NSLock()
    private static var indexes: [String: JSONValue] = [:]

    static func store(assetID: UUID, index: JSONValue) {
        lock.lock()
        indexes[assetID.uuidString] = index
        lock.unlock()
    }

    static func index(for assetID: UUID) -> JSONValue? {
        lock.lock()
        let value = indexes[assetID.uuidString]
        lock.unlock()
        return value
    }

    static func removeAll() {
        lock.lock()
        indexes.removeAll()
        lock.unlock()
    }
}
