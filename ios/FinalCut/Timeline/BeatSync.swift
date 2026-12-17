import Accelerate
import AVFoundation
import CoreMedia
import Foundation

/// Beat-synced cuts. On-device onset detection (Accelerate spectral flux) finds
/// the tempo of the music track, then clip boundaries and transitions snap onto
/// every beat, every second beat, or every bar. The edit is one undo, whether
/// the model calls `sync_cuts_to_beats` directly or as a step of `run_edit_plan`.
enum BeatSync {
    static let toolName = "sync_cuts_to_beats"
    static let noMusicTrack = "no_music_track"
    static let noClearBeat = "no_clear_beat"
    static let alignTolerance = 0.03
    static let minClipDuration = 0.08
    static let maxNewCuts = 100
    static let fftSize = 1024
    static let hopSize = 512

    enum Interval: String, Equatable, Sendable {
        case beat
        case every2nd = "every_2nd"
        case bar
    }

    struct Analysis: Equatable, Sendable {
        var bpm: Double
        var confidence: Double
        var beats: [Double]
        var clear: Bool
    }

    struct ClipCut: Equatable, Sendable {
        var id: UUID
        var timelineStart: Double
        var timelineDuration: Double
        var sourceStart: Double
        var sourceEnd: Double
        var speed: Double
        var assetDuration: Double
    }

    struct Trim: Equatable, Sendable {
        var id: UUID
        var sourceStart: Double
        var sourceEnd: Double
    }

    struct Split: Equatable, Sendable {
        var id: UUID
        var atProjectTime: Double
    }

    struct Plan: Equatable, Sendable {
        var trims: [Trim] = []
        var splits: [Split] = []
        var alignedCuts: [Double] = []
        var snappedCuts = 0
        var createdCuts = 0
        var alreadyAligned = 0
        var blocked = 0
        var truncated = false
        var bpm: Double = 0
        var interval: Interval = .beat
    }

    enum MusicPick: Equatable, Sendable {
        case found(UUID)
        case missing
        case notFound
    }

    // MARK: Music track

    /// The track to analyze. Camera audio and voiceover are not music. An
    /// explicit id that is not in the project is `notFound`; an empty track
    /// or no music at all is `missing`.
    static func resolveMusic(in project: EditorProject, trackID: UUID?) -> MusicPick {
        if let trackID {
            guard let track = project.audioTrack(trackID) else { return .notFound }
            return track.clips.isEmpty ? .missing : .found(track.id)
        }
        let withClips = project.audioTracks.filter { !$0.clips.isEmpty }
        if let music = longest(withClips.filter { $0.kind == .music }) { return .found(music.id) }
        let named = withClips.filter { $0.kind != .voiceover && looksLikeMusic($0.name) }
        if let music = longest(named) { return .found(music.id) }
        return .missing
    }

    static func looksLikeMusic(_ name: String) -> Bool {
        let folded = name.lowercased()
        return folded.contains("music") || folded.contains("soundtrack") || folded.contains("song") || folded.contains("beat")
    }

    private static func longest(_ tracks: [AudioTrack]) -> AudioTrack? {
        tracks.max { lhs, rhs in
            placedDuration(lhs) < placedDuration(rhs)
        }
    }

    private static func placedDuration(_ track: AudioTrack) -> Double {
        track.clips.reduce(0) { $0 + $1.sourceDuration.seconds }
    }

    // MARK: Onset detection

    /// Half-wave spectral flux of mono samples, one value per hop.
    static func onsetEnvelope(samples: [Float], sampleRate: Double) -> (strength: [Float], hopSeconds: Double) {
        let hopSeconds = Double(hopSize) / sampleRate
        guard samples.count >= fftSize, sampleRate > 0,
              let setup = vDSP_create_fftsetup(vDSP_Length(10), FFTRadix(kFFTRadix2)) else {
            return ([], hopSeconds)
        }
        defer { vDSP_destroy_fftsetup(setup) }
        var window = [Float](repeating: 0, count: fftSize)
        vDSP_hann_window(&window, vDSP_Length(fftSize), Int32(vDSP_HANN_NORM))
        let half = fftSize / 2
        var previous = [Float](repeating: 0, count: half)
        var flux: [Float] = []
        flux.reserveCapacity(samples.count / hopSize)
        var start = 0
        while start + fftSize <= samples.count {
            var frame = Array(samples[start..<(start + fftSize)])
            vDSP_vmul(frame, 1, window, 1, &frame, 1, vDSP_Length(fftSize))
            var realp = [Float](repeating: 0, count: half)
            var imagp = [Float](repeating: 0, count: half)
            var magnitude = [Float](repeating: 0, count: half)
            realp.withUnsafeMutableBufferPointer { realBuf in
                imagp.withUnsafeMutableBufferPointer { imagBuf in
                    frame.withUnsafeMutableBufferPointer { frameBuf in
                        guard let realBase = realBuf.baseAddress, let imagBase = imagBuf.baseAddress,
                              let frameBase = frameBuf.baseAddress else { return }
                        var split = DSPSplitComplex(realp: realBase, imagp: imagBase)
                        frameBase.withMemoryRebound(to: DSPComplex.self, capacity: half) { complex in
                            vDSP_ctoz(complex, 2, &split, 1, vDSP_Length(half))
                        }
                        vDSP_fft_zrip(setup, &split, 1, vDSP_Length(10), FFTDirection(FFT_FORWARD))
                        vDSP_zvmags(&split, 1, &magnitude, 1, vDSP_Length(half))
                    }
                }
            }
            var diff = [Float](repeating: 0, count: half)
            vDSP_vsub(previous, 1, magnitude, 1, &diff, 1, vDSP_Length(half))
            var floor: Float = 0
            vDSP_vthres(diff, 1, &floor, &diff, 1, vDSP_Length(half))
            var sum: Float = 0
            vDSP_sve(diff, 1, &sum, vDSP_Length(half))
            flux.append(sum)
            previous = magnitude
            start += hopSize
        }
        return (smooth(normalize(flux)), hopSeconds)
    }

    /// Tempo and beat grid from an onset envelope. `clear` is false when the
    /// envelope has no steady pulse in the 60–180 BPM range. The period is
    /// refined from the onset spacing so a hop-quantized pulse stays on the clicks.
    static func analyze(strength: [Float], hopSeconds: Double, duration: Double) -> Analysis {
        let empty = Analysis(bpm: 0, confidence: 0, beats: [], clear: false)
        guard hopSeconds > 0, duration > 0.4, strength.count >= 8 else { return empty }
        let onsets = peakTimes(strength: strength, hopSeconds: hopSeconds)
        guard onsets.count >= 4, let tempo = autocorrelate(strength: strength, hopSeconds: hopSeconds) else { return empty }
        let period = refinedPeriod(tempo.period, onsets: onsets)
        let phase = bestPhase(period: period, duration: duration, strength: strength, hopSeconds: hopSeconds)
        let anchor = onsets.min { abs($0 - phase) < abs($1 - phase) } ?? phase
        let beats = beatTimes(anchor: anchor, period: period, duration: duration)
        guard beats.count >= 4 else { return empty }
        let explained = onsets.filter { explained($0, period: period, phase: anchor) }.count
        let ratio = Double(explained) / Double(onsets.count)
        let clear = (tempo.confidence >= 0.15 || regularOnsets(onsets)) && ratio >= 0.45
        return Analysis(bpm: (60 / period * 10).rounded() / 10, confidence: tempo.confidence, beats: beats, clear: clear)
    }

    static func analyze(samples: [Float], sampleRate: Double) -> Analysis {
        let envelope = onsetEnvelope(samples: samples, sampleRate: sampleRate)
        let duration = Double(samples.count) / sampleRate
        return analyze(strength: envelope.strength, hopSeconds: envelope.hopSeconds, duration: duration)
    }

    /// Continue a detected grid out to `duration` and back to zero, keeping the phase.
    static func extend(beats: [Double], bpm: Double, to duration: Double) -> [Double] {
        guard bpm > 1, duration > 0, let last = beats.max() else { return beats }
        let period = 60 / bpm
        var times = beats.sorted()
        if let first = times.first {
            var earlier = first - period
            while earlier >= -0.001 {
                times.insert(max(0, earlier), at: 0)
                earlier -= period
            }
        }
        var later = last + period
        while later < duration - 0.001 {
            times.append(later)
            later += period
        }
        return dedupe(times)
    }

    /// Every beat, every second beat, or every bar. Ties keep the earlier phase.
    /// `origin` is the project time of strength frame 0.
    static func select(beats: [Double], interval: Interval, strength: [Float], hopSeconds: Double, origin: Double = 0) -> [Double] {
        let sorted = beats.sorted()
        guard !sorted.isEmpty else { return [] }
        switch interval {
        case .beat:
            return sorted
        case .every2nd:
            let even = sorted.enumerated().filter { $0.offset % 2 == 0 }.map(\.element)
            let odd = sorted.enumerated().filter { $0.offset % 2 == 1 }.map(\.element)
            let evenScore = score(even, strength: strength, hop: hopSeconds, origin: origin)
            let oddScore = score(odd, strength: strength, hop: hopSeconds, origin: origin)
            return evenScore >= oddScore ? even : odd
        case .bar:
            var bestOffset = 0
            var bestScore = -Double.infinity
            for offset in 0..<4 {
                let chosen = sorted.enumerated().filter { $0.offset % 4 == offset }.map(\.element)
                let value = score(chosen, strength: strength, hop: hopSeconds, origin: origin)
                if value > bestScore {
                    bestScore = value
                    bestOffset = offset
                }
            }
            return sorted.enumerated().filter { $0.offset % 4 == bestOffset }.map(\.element)
        }
    }

    // MARK: Cut plan

    static func clips(from project: EditorProject) -> [ClipCut] {
        var cursor = 0.0
        var spans: [ClipCut] = []
        for clip in project.videoClips {
            let duration = clip.outputDuration.seconds
            let assetDuration = project.asset(clip.assetID)?.duration.seconds ?? clip.sourceEnd.seconds
            spans.append(ClipCut(
                id: clip.id,
                timelineStart: cursor,
                timelineDuration: duration,
                sourceStart: clip.sourceStart.seconds,
                sourceEnd: clip.sourceEnd.seconds,
                speed: clip.speed,
                assetDuration: assetDuration))
            cursor += duration
        }
        return spans
    }

    /// Move existing cuts onto `grid`, or split a single clip at the grid.
    /// A cut that would run past the source media is left where it is.
    static func planCuts(
        clips: [ClipCut],
        grid: [Double],
        bpm: Double,
        interval: Interval,
        range: (start: Double, end: Double)?,
        onlyClip: UUID?
    ) -> Plan {
        var plan = Plan(bpm: bpm, interval: interval)
        let sorted = grid.sorted()
        guard !sorted.isEmpty, !clips.isEmpty else { return plan }
        if clips.count == 1, let clip = clips.first {
            return splitPlan(clip: clip, grid: sorted, bpm: bpm, interval: interval, range: range, onlyClip: onlyClip)
        }
        let spacing = medianSpacing(sorted)
        let limit = max(0.05, spacing * 0.5 + 0.0001)
        var startDelta = [Double](repeating: 0, count: clips.count)
        var endDelta = [Double](repeating: 0, count: clips.count)
        for index in 0..<(clips.count - 1) {
            let cut = clips[index].timelineStart + clips[index].timelineDuration
            guard inScope(cut, left: clips[index].id, right: clips[index + 1].id, range: range, onlyClip: onlyClip) else { continue }
            guard let target = nearest(cut, grid: sorted, limit: limit) else {
                plan.blocked += 1
                continue
            }
            let delta = target - cut
            if abs(delta) < alignTolerance {
                plan.alreadyAligned += 1
                plan.alignedCuts.append(cut)
                continue
            }
            let left = clips[index]
            let right = clips[index + 1]
            let leftEnd = left.sourceEnd + endDelta[index] + delta * left.speed
            let leftStart = left.sourceStart + startDelta[index]
            let rightStart = right.sourceStart + startDelta[index + 1] + delta * right.speed
            let rightEnd = right.sourceEnd + endDelta[index + 1]
            let leftOK = fits(start: leftStart, end: leftEnd, speed: left.speed, asset: left.assetDuration)
            let rightOK = fits(start: rightStart, end: rightEnd, speed: right.speed, asset: right.assetDuration)
            if leftOK && rightOK {
                endDelta[index] += delta * left.speed
                startDelta[index + 1] += delta * right.speed
                plan.snappedCuts += 1
                plan.alignedCuts.append(target)
            } else {
                plan.blocked += 1
            }
        }
        for (index, clip) in clips.enumerated() where abs(startDelta[index]) > 0.0005 || abs(endDelta[index]) > 0.0005 {
            let start = max(0, clip.sourceStart + startDelta[index])
            let end = min(clip.assetDuration, clip.sourceEnd + endDelta[index])
            guard end - start > 0.05 else { continue }
            plan.trims.append(Trim(id: clip.id, sourceStart: quantize(start), sourceEnd: quantize(end)))
        }
        return plan
    }

    /// Apply trims, then splits (latest first), then transitions on cuts that
    /// landed on the grid. Throws the command error and leaves `project`
    /// unchanged when a command is illegal — the caller passes a copy.
    static func apply(_ plan: Plan, transition: TransitionSpec?, beatPeriod: Double, to project: inout EditorProject) throws {
        for trim in plan.trims {
            _ = try ProjectCommandExecutor.apply(
                .trimVideoClip(clipID: trim.id, sourceStart: trim.sourceStart, sourceEnd: trim.sourceEnd),
                to: &project)
        }
        for split in plan.splits {
            _ = try ProjectCommandExecutor.apply(
                .splitVideoClip(clipID: split.id, atProjectTime: split.atProjectTime),
                to: &project)
        }
        guard let transition else { return }
        var cursor = 0.0
        var commands: [ProjectCommand] = []
        for (index, clip) in project.videoClips.enumerated() {
            let duration = clip.outputDuration.seconds
            let end = cursor + duration
            if index + 1 < project.videoClips.count,
               plan.alignedCuts.contains(where: { abs($0 - end) <= 0.06 }) {
                let next = project.videoClips[index + 1].outputDuration.seconds
                commands.append(.setVideoClipTransition(
                    clipID: clip.id,
                    transition: fitted(transition, left: duration, right: next, beatPeriod: beatPeriod)))
            }
            cursor = end
        }
        for command in commands {
            _ = try ProjectCommandExecutor.apply(command, to: &project)
        }
    }

    // MARK: Internals

    private static func splitPlan(
        clip: ClipCut,
        grid: [Double],
        bpm: Double,
        interval: Interval,
        range: (start: Double, end: Double)?,
        onlyClip: UUID?
    ) -> Plan {
        var plan = Plan(bpm: bpm, interval: interval)
        if let onlyClip, onlyClip != clip.id { return plan }
        let start = clip.timelineStart
        let end = start + clip.timelineDuration
        var times: [Double] = []
        for time in grid {
            guard time > start + minClipDuration, time < end - minClipDuration else { continue }
            if let range, time < range.start || time >= range.end { continue }
            times.append(time)
        }
        if times.count > maxNewCuts {
            times = Array(times.prefix(maxNewCuts))
            plan.truncated = true
        }
        plan.splits = times.sorted(by: >).map { Split(id: clip.id, atProjectTime: $0) }
        plan.createdCuts = plan.splits.count
        plan.alignedCuts = times
        return plan
    }

    private static func inScope(_ cut: Double, left: UUID, right: UUID, range: (start: Double, end: Double)?, onlyClip: UUID?) -> Bool {
        if let range, cut < range.start || cut >= range.end { return false }
        if let onlyClip, onlyClip != left && onlyClip != right { return false }
        return true
    }

    private static func fits(start: Double, end: Double, speed: Double, asset: Double) -> Bool {
        let rate = max(speed, 0.05)
        guard start >= -0.001, end <= asset + 0.05, end - start > 0.05 else { return false }
        return (end - start) / rate >= minClipDuration
    }

    private static func nearest(_ time: Double, grid: [Double], limit: Double) -> Double? {
        guard !grid.isEmpty else { return nil }
        var low = 0
        var high = grid.count - 1
        while low < high {
            let mid = (low + high) / 2
            if grid[mid] < time { low = mid + 1 } else { high = mid }
        }
        var best = grid[low]
        if low > 0, abs(grid[low - 1] - time) <= abs(best - time) { best = grid[low - 1] }
        return abs(best - time) <= limit ? best : nil
    }

    private static func medianSpacing(_ grid: [Double]) -> Double {
        guard grid.count >= 2 else { return 0.5 }
        var gaps: [Double] = []
        for index in 1..<grid.count { gaps.append(grid[index] - grid[index - 1]) }
        gaps.sort()
        return max(0.05, gaps[gaps.count / 2])
    }

    private static func fitted(_ requested: TransitionSpec, left: Double, right: Double, beatPeriod: Double) -> TransitionSpec {
        guard requested.kind != .cut else { return .cut }
        let cap = min(left, right) * 0.45
        let preferred = requested.duration.seconds > 0 ? requested.duration.seconds : min(0.3, max(0.08, beatPeriod * 0.35))
        let duration = min(preferred, cap)
        guard duration >= 0.05 else { return .cut }
        return TransitionSpec(kind: requested.kind, duration: .seconds(duration))
    }

    private static func quantize(_ time: Double) -> Double {
        (time * 600).rounded() / 600
    }

    private static func normalize(_ values: [Float]) -> [Float] {
        guard !values.isEmpty else { return values }
        var peak: Float = 0
        vDSP_maxv(values, 1, &peak, vDSP_Length(values.count))
        guard peak > 0 else { return values }
        var scale = 1 / peak
        var scaled = values
        vDSP_vsmul(values, 1, &scale, &scaled, 1, vDSP_Length(values.count))
        return scaled
    }

    private static func smooth(_ values: [Float]) -> [Float] {
        guard values.count >= 3 else { return values }
        var smoothed = values
        for index in 1..<(values.count - 1) {
            smoothed[index] = (values[index - 1] + values[index] + values[index + 1]) / 3
        }
        return smoothed
    }

    private static func peakTimes(strength: [Float], hopSeconds: Double) -> [Double] {
        guard strength.count >= 3 else { return [] }
        let sorted = strength.sorted()
        let median = sorted[sorted.count / 2]
        var peak: Float = 0
        vDSP_maxv(strength, 1, &peak, vDSP_Length(strength.count))
        let threshold = max(median * 3, peak * 0.2)
        let minFrames = max(1, Int((0.12 / hopSeconds).rounded()))
        var times: [Double] = []
        var last = -minFrames
        for index in 1..<(strength.count - 1) {
            let value = strength[index]
            guard value >= threshold, value >= strength[index - 1], value >= strength[index + 1] else { continue }
            guard index - last >= minFrames else { continue }
            times.append(Double(index) * hopSeconds)
            last = index
        }
        return times
    }

    private static func autocorrelate(strength: [Float], hopSeconds: Double) -> (bpm: Double, confidence: Double, period: Double)? {
        let minLag = max(1, Int((60 / 180 / hopSeconds).rounded()))
        let maxLag = min(Int((60 / 60 / hopSeconds).rounded()), strength.count / 2 - 1)
        guard maxLag > minLag + 1 else { return nil }
        var corr = [Float](repeating: 0, count: maxLag + 1)
        strength.withUnsafeBufferPointer { buffer in
            guard let base = buffer.baseAddress else { return }
            for lag in minLag...maxLag {
                var correlation: Float = 0
                vDSP_dotpr(base, 1, base + lag, 1, &correlation, vDSP_Length(strength.count - lag))
                corr[lag] = correlation
            }
        }
        var bestLag = minLag
        var best = corr[minLag]
        var total: Float = 0
        for lag in minLag...maxLag {
            total += corr[lag]
            if corr[lag] > best {
                best = corr[lag]
                bestLag = lag
            }
        }
        guard best > 0 else { return nil }
        // Hop quantization makes a 2× or 3× period line up more cleanly than the
        // pulse, so the longer lag wins by a hair (a 120 BPM click reads as 60).
        // Keep the shorter lag when it is nearly as strong. A real slow pulse
        // has almost no energy at half its period, so it stays put.
        bestLag = preferredPulseLag(corr, bestLag: bestLag, minLag: minLag, maxLag: maxLag)
        best = corr[bestLag]
        let mean = total / Float(maxLag - minLag + 1)
        let confidence = Double((best - mean) / best)
        var refined = Double(bestLag)
        if bestLag > minLag, bestLag < maxLag {
            let left = Double(corr[bestLag - 1])
            let mid = Double(corr[bestLag])
            let right = Double(corr[bestLag + 1])
            let denom = left - 2 * mid + right
            if abs(denom) > 1e-6 {
                let delta = 0.5 * (left - right) / denom
                if abs(delta) <= 1 { refined += delta }
            }
        }
        let period = refined * hopSeconds
        let bpm = 60 / period
        guard (55...190).contains(bpm), confidence > 0 else { return nil }
        return (bpm, confidence, period)
    }

    /// A harmonic lag only replaces the winning period when the faster pulse is
    /// nearly as strong. `0.8` is high enough that a weak off-beat does not
    /// halve a slow song, and low enough for a hop-smeared click train.
    private static func preferredPulseLag(_ corr: [Float], bestLag: Int, minLag: Int, maxLag: Int) -> Int {
        let best = corr[bestLag]
        guard best > 0 else { return bestLag }
        for divisor in [2, 3] {
            let center = Int((Double(bestLag) / Double(divisor)).rounded())
            let low = max(minLag, center - 1)
            let high = min(maxLag, center + 1)
            guard low <= high, high < bestLag else { continue }
            var peakLag = low
            var peak = corr[low]
            if high > low {
                for lag in (low + 1)...high where corr[lag] > peak {
                    peak = corr[lag]
                    peakLag = lag
                }
            }
            if peak >= best * 0.8 { return peakLag }
        }
        return bestLag
    }

    /// Prefer the onset spacing when it agrees with the autocorrelation period,
    /// including when onsets sit on half that period.
    private static func refinedPeriod(_ period: Double, onsets: [Double]) -> Double {
        let gaps = zip(onsets, onsets.dropFirst()).map { $1 - $0 }.filter { $0 > 0.05 }
        if let matched = medianGap(gaps, near: period) { return matched }
        let half = period / 2
        let halfInRange = half >= 60 / 180 && half <= 60 / 55
        let halfCount = gaps.filter { abs($0 - half) / half < 0.2 }.count
        if halfInRange, gaps.count >= 3, Double(halfCount) / Double(gaps.count) >= 0.6,
           let matched = medianGap(gaps, near: half) {
            return matched
        }
        return period
    }

    private static func medianGap(_ gaps: [Double], near period: Double) -> Double? {
        guard period > 0 else { return nil }
        let close = gaps.filter { abs($0 - period) / period < 0.2 }
        guard close.count >= 3 else { return nil }
        return close.sorted()[close.count / 2]
    }

    private static func regularOnsets(_ onsets: [Double]) -> Bool {
        let gaps = zip(onsets, onsets.dropFirst()).map { $1 - $0 }.filter { $0 > 0.28 && $0 < 1.05 }
        guard gaps.count >= 3 else { return false }
        let median = gaps.sorted()[gaps.count / 2]
        let close = gaps.filter { abs($0 - median) / median < 0.15 }.count
        return Double(close) / Double(gaps.count) >= 0.6
    }

    private static func bestPhase(period: Double, duration: Double, strength: [Float], hopSeconds: Double) -> Double {
        let steps = 40
        var bestPhase = 0.0
        var bestScore = -Double.infinity
        for step in 0..<steps {
            let phase = Double(step) / Double(steps) * period
            var value = 0.0
            var count = 0
            var time = phase
            while time < duration {
                let index = Int((time / hopSeconds).rounded())
                if index >= 0, index < strength.count { value += Double(strength[index]) }
                time += period
                count += 1
            }
            if count > 0 { value /= Double(count) }
            if value > bestScore {
                bestScore = value
                bestPhase = phase
            }
        }
        return bestPhase
    }

    private static func beatTimes(anchor: Double, period: Double, duration: Double) -> [Double] {
        guard period > 0 else { return [] }
        var time = anchor
        while time - period >= -0.001 { time -= period }
        if time < -0.001 { time += period }
        var times: [Double] = []
        while time < duration - 0.001 {
            if time >= -0.001 { times.append(max(0, time)) }
            time += period
        }
        return dedupe(times)
    }

    private static func explained(_ onset: Double, period: Double, phase: Double) -> Bool {
        let half = period / 2
        let delta = onset - phase
        let mod = delta.truncatingRemainder(dividingBy: half)
        let distance = min(abs(mod), abs(abs(mod) - half))
        return distance <= 0.05
    }

    private static func score(_ times: [Double], strength: [Float], hop: Double, origin: Double) -> Double {
        guard !times.isEmpty, hop > 0, !strength.isEmpty else { return 0 }
        var total = 0.0
        for time in times {
            let index = Int(((time - origin) / hop).rounded())
            if index >= 0, index < strength.count { total += Double(strength[index]) }
        }
        return total / Double(times.count)
    }

    private static func dedupe(_ times: [Double]) -> [Double] {
        var kept: [Double] = []
        for time in times.sorted() {
            if let last = kept.last, abs(last - time) < 0.02 { continue }
            kept.append(time)
        }
        return kept
    }
}

/// Reads a music clip as mono float PCM so `BeatSync` can run spectral flux
/// without uploading the audio.
enum BeatSyncAudio {
    static let sampleRate: Double = 22_050
    static let maxSeconds: Double = 180

    static func readMono(url: URL, sourceStart: Double, duration: Double) async -> [Float] {
        let seconds = min(maxSeconds, max(0, duration))
        guard seconds > 0.05 else { return [] }
        let asset = AVURLAsset(url: url)
        guard let track = try? await asset.loadTracks(withMediaType: .audio).first,
              let reader = try? AVAssetReader(asset: asset) else { return [] }
        let output = AVAssetReaderTrackOutput(track: track, outputSettings: [
            AVFormatIDKey: kAudioFormatLinearPCM,
            AVLinearPCMBitDepthKey: 32,
            AVLinearPCMIsFloatKey: true,
            AVLinearPCMIsBigEndianKey: false,
            AVNumberOfChannelsKey: 1,
            AVSampleRateKey: sampleRate,
        ])
        output.alwaysCopiesSampleData = false
        guard reader.canAdd(output) else { return [] }
        reader.add(output)
        reader.timeRange = CMTimeRange(
            start: CMTime(seconds: max(0, sourceStart), preferredTimescale: 600),
            duration: CMTime(seconds: seconds, preferredTimescale: 600))
        guard reader.startReading() else { return [] }
        var samples: [Float] = []
        samples.reserveCapacity(Int(sampleRate * seconds))
        while reader.status == .reading, let buffer = output.copyNextSampleBuffer() {
            guard let block = CMSampleBufferGetDataBuffer(buffer) else { continue }
            let length = CMBlockBufferGetDataLength(block)
            let count = length / MemoryLayout<Float>.size
            guard count > 0 else { continue }
            var chunk = [Float](repeating: 0, count: count)
            chunk.withUnsafeMutableBytes { destination in
                guard let address = destination.baseAddress else { return }
                _ = CMBlockBufferCopyDataBytes(block, atOffset: 0, dataLength: length, destination: address)
            }
            samples.append(contentsOf: chunk)
        }
        return samples
    }
}

/// Reads the music, builds the grid, and writes the edit onto a project copy.
/// A failure leaves the caller's project untouched.
enum BeatSyncSession {
    enum Outcome: Equatable {
        case success([String: JSONValue])
        case failure(code: String, message: String)
    }

    static func apply(arguments: [String: JSONValue], project: inout EditorProject) async -> Outcome {
        guard let interval = BeatSync.Interval(rawValue: arguments["interval"]?.stringValue ?? "beat") else {
            return .failure(code: "invalid_arguments", message: "interval must be beat, every_2nd, or bar.")
        }
        let transition = transitionSpec(arguments)
        if case .failure(let message) = transition {
            return .failure(code: "invalid_arguments", message: message)
        }
        let window = timeWindow(arguments["range"])
        if case .failure(let message) = window {
            return .failure(code: "invalid_arguments", message: message)
        }
        if project.videoClips.isEmpty {
            return .failure(code: "invalid_arguments", message: "There are no video clips to cut. Nothing was changed.")
        }
        let onlyClip: UUID?
        if let raw = arguments["clipId"]?.stringValue {
            guard let id = UUID(uuidString: raw), project.clip(id) != nil else {
                return .failure(code: "clip_not_found", message: "That clip is not on the timeline. Nothing was changed.")
            }
            onlyClip = id
        } else {
            onlyClip = nil
        }
        let requestedTrack = arguments["trackId"]?.stringValue.flatMap(UUID.init(uuidString:))
        if arguments["trackId"] != nil, requestedTrack == nil {
            return .failure(code: "invalid_arguments", message: "trackId must be a track id. Nothing was changed.")
        }
        switch BeatSync.resolveMusic(in: project, trackID: requestedTrack) {
        case .notFound:
            return .failure(code: "audio_track_not_found", message: "That audio track is not in the project. Nothing was changed.")
        case .missing:
            return .failure(code: BeatSync.noMusicTrack, message: "There is no music track to sync to. Add a soundtrack, then ask again. Nothing was changed.")
        case .found(let trackID):
            guard let track = project.audioTrack(trackID) else {
                return .failure(code: BeatSync.noMusicTrack, message: "There is no music track to sync to. Add a soundtrack, then ask again. Nothing was changed.")
            }
            guard let envelope = await projectEnvelope(project: project, track: track) else {
                return .failure(code: BeatSync.noClearBeat, message: "The music track could not be read, so no cuts were moved.")
            }
            let analysis = BeatSync.analyze(strength: envelope.strength, hopSeconds: envelope.hop, duration: envelope.duration)
            guard analysis.clear else {
                return .failure(code: BeatSync.noClearBeat, message: "The music does not have a clear beat, so no cuts were moved.")
            }
            let projectEnd = max(project.durationSeconds, envelope.origin + envelope.duration)
            let extended = BeatSync.extend(beats: analysis.beats.map { $0 + envelope.origin }, bpm: analysis.bpm, to: projectEnd)
            let grid = BeatSync.select(
                beats: extended, interval: interval, strength: envelope.strength,
                hopSeconds: envelope.hop, origin: envelope.origin)
            guard grid.count >= 2 else {
                return .failure(code: BeatSync.noClearBeat, message: "The music does not have a clear beat, so no cuts were moved.")
            }
            let range = window.range
            let plan = BeatSync.planCuts(
                clips: BeatSync.clips(from: project),
                grid: grid,
                bpm: analysis.bpm,
                interval: interval,
                range: range,
                onlyClip: onlyClip)
            return commit(plan: plan, transition: transition.spec, project: &project)
        }
    }

    private enum ParsedTransition {
        case none
        case some(TransitionSpec)
        case failure(String)
        var spec: TransitionSpec? {
            if case .some(let spec) = self { return spec }
            return nil
        }
    }

    private enum ParsedWindow {
        case window((start: Double, end: Double)?)
        case failure(String)
        var range: (start: Double, end: Double)? {
            if case .window(let value) = self { return value }
            return nil
        }
    }

    private static func transitionSpec(_ arguments: [String: JSONValue]) -> ParsedTransition {
        guard let name = arguments["transition"]?.stringValue else { return .none }
        let kind: TransitionKind
        switch name {
        case "cut": kind = .cut
        case "crossDissolve": kind = .crossDissolve
        case "fadeThroughBlack": kind = .fadeThroughBlack
        default:
            return .failure("transition must be cut, crossDissolve, or fadeThroughBlack.")
        }
        let duration = arguments["transitionDuration"]?.doubleValue ?? 0
        if let raw = arguments["transitionDuration"], raw.doubleValue == nil || duration < 0 || duration > 5 || !duration.isFinite {
            return .failure("transitionDuration must be a number from 0 to 5 seconds.")
        }
        return .some(TransitionSpec(kind: kind, duration: .seconds(max(0, duration))))
    }

    private static func timeWindow(_ value: JSONValue?) -> ParsedWindow {
        guard let value else { return .window(nil) }
        guard let object = value.objectValue,
              let start = object["start"]?.doubleValue,
              let end = object["end"]?.doubleValue,
              start.isFinite, end.isFinite, start >= 0, end > start else {
            return .failure("range needs a start and an end in seconds, with the end after the start.")
        }
        return .window((start, end))
    }

    private static func projectEnvelope(project: EditorProject, track: AudioTrack) async -> (strength: [Float], hop: Double, duration: Double, origin: Double)? {
        let placed = track.clips.filter { $0.sourceDuration.seconds > 0.05 }
        guard let origin = placed.map({ $0.timelineStart.seconds }).min(),
              let musicEnd = placed.map({ $0.timelineStart.seconds + $0.sourceDuration.seconds }).max() else { return nil }
        let span = min(BeatSyncAudio.maxSeconds, max(0.1, musicEnd - origin))
        let hop = Double(BeatSync.hopSize) / BeatSyncAudio.sampleRate
        var strength = [Float](repeating: 0, count: max(8, Int(ceil(span / hop)) + 4))
        var readAny = false
        for clip in placed {
            guard let asset = project.asset(clip.assetID) else { continue }
            let url = NativeComposer.resolveAssetURL(asset, in: project)
            let samples = await BeatSyncAudio.readMono(
                url: url,
                sourceStart: clip.sourceStart.seconds,
                duration: min(BeatSyncAudio.maxSeconds, clip.sourceDuration.seconds))
            guard !samples.isEmpty else { continue }
            readAny = true
            let envelope = BeatSync.onsetEnvelope(samples: samples, sampleRate: BeatSyncAudio.sampleRate)
            let local = clip.timelineStart.seconds - origin
            let shift = Int((local / envelope.hopSeconds).rounded())
            for (index, value) in envelope.strength.enumerated() {
                let frame = shift + index
                if frame >= 0, frame < strength.count { strength[frame] = max(strength[frame], value) }
            }
        }
        guard readAny else { return nil }
        return (strength, hop, span, origin)
    }

    private static func commit(plan: BeatSync.Plan, transition: TransitionSpec?, project: inout EditorProject) -> Outcome {
        if plan.trims.isEmpty, plan.splits.isEmpty, transition == nil || plan.alignedCuts.isEmpty {
            return .success(info(plan: plan, changed: false, message: idleMessage(plan)))
        }
        var copy = project
        do {
            try BeatSync.apply(plan, transition: transition, beatPeriod: 60 / max(plan.bpm, 1), to: &copy)
        } catch let error as ProjectCommandError {
            return .failure(code: error.code, message: "The cuts could not be moved onto the beat (\(error.code)). Nothing was changed.")
        } catch {
            return .failure(code: "invalid_arguments", message: "The cuts could not be moved onto the beat. Nothing was changed.")
        }
        if copy == project {
            return .success(info(plan: plan, changed: false, message: idleMessage(plan)))
        }
        project = copy
        let changedCuts = plan.snappedCuts + plan.createdCuts
        let tempo = Int(plan.bpm.rounded())
        let message: String
        if plan.createdCuts > 0 {
            message = "Cut the clip on \(plan.createdCuts) beats at \(tempo) BPM."
        } else if plan.snappedCuts > 0 {
            message = "Snapped \(plan.snappedCuts) cuts to the beat at \(tempo) BPM."
        } else {
            message = "Placed transitions on the beat at \(tempo) BPM."
        }
        var output = info(plan: plan, changed: true, message: message)
        output["changedCuts"] = .number(Double(changedCuts))
        if plan.truncated { output["truncated"] = .bool(true) }
        return .success(output)
    }

    private static func idleMessage(_ plan: BeatSync.Plan) -> String {
        if plan.createdCuts == 0, plan.snappedCuts == 0, plan.alreadyAligned > 0, plan.blocked == 0 {
            return "The cuts already land on the beat. Nothing was changed."
        }
        if plan.blocked > 0, plan.snappedCuts == 0, plan.createdCuts == 0 {
            return "The clips do not have enough extra media to land on the beat, so nothing was changed."
        }
        return "There is no beat inside the clip to cut on. Nothing was changed."
    }

    private static func info(plan: BeatSync.Plan, changed: Bool, message: String) -> [String: JSONValue] {
        [
            "changed": .bool(changed),
            "bpm": .number(plan.bpm),
            "tempo": .number(plan.bpm),
            "interval": .string(plan.interval.rawValue),
            "snappedCuts": .number(Double(plan.snappedCuts)),
            "createdCuts": .number(Double(plan.createdCuts)),
            "message": .string(message),
        ]
    }
}
