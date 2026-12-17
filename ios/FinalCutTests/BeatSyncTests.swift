import AVFoundation
import XCTest
@testable import FinalCut

/// Onset tempo, beat-grid choice, cut snapping, and one-undo application.
final class BeatSyncTests: XCTestCase {
    private let hop = 512.0 / 22_050.0

    private func asset(_ name: String, seconds: Double, type: ProjectMediaType = .video) -> MediaAsset {
        MediaAsset(id: UUID(), relativePath: "Media/\(name)", name: name, mediaType: type,
                   duration: .seconds(seconds), naturalSize: CodableSize(width: 1920, height: 1080),
                   preferredTransform: .identity, nominalFrameRate: 30, hasAudio: true)
    }

    private func videoProject(_ ranges: [(start: Double, end: Double, asset: Double)]) -> EditorProject {
        var project = EditorProject(name: "Beat", canvas: .hd1080Landscape)
        for (index, range) in ranges.enumerated() {
            let source = asset("clip-\(index).mp4", seconds: range.asset)
            project.assets.append(source)
            project.videoClips.append(VideoClip(
                id: UUID(), assetID: source.id,
                sourceStart: .seconds(range.start), sourceEnd: .seconds(range.end)))
        }
        return project
    }

    private func spikeTrain(period: Double, count: Int, first: Double) -> [Float] {
        let duration = first + period * Double(count) + 0.2
        let frames = Int(duration / hop)
        var strength = [Float](repeating: 0, count: frames)
        for index in 0..<count {
            let frame = Int(((first + period * Double(index)) / hop).rounded())
            guard frame > 1, frame < frames - 1 else { continue }
            strength[frame - 1] = 0.45
            strength[frame] = 1
            strength[frame + 1] = 0.35
        }
        return strength
    }

    /// A hop-quantized grid drifts a little from ideal click times. Most clicks
    /// must still have a beat within 80 ms, and the spacing must be the tempo.
    private func assertGrid(_ beats: [Double], first: Double, spacing: Double, count: Int) {
        var hits = 0
        for index in 0..<count {
            let expected = first + spacing * Double(index)
            if beats.contains(where: { abs($0 - expected) < 0.08 }) { hits += 1 }
        }
        XCTAssertGreaterThanOrEqual(hits, count - 2, "beats \(beats)")
        guard beats.count >= 3 else { return XCTFail("too few beats \(beats)") }
        let gaps = zip(beats, beats.dropFirst()).map { $1 - $0 }.sorted()
        XCTAssertEqual(gaps[gaps.count / 2], spacing, accuracy: 0.04)
    }

    private func clicks(bpm: Double, count: Int, first: Double = 0.2) -> [Float] {
        let period = 60 / bpm
        let sampleRate = 22_050.0
        let total = first + period * Double(count - 1) + 0.4
        var samples = [Float](repeating: 0, count: Int(total * sampleRate))
        let burst = Int(0.012 * sampleRate)
        for index in 0..<count {
            let start = Int((first + period * Double(index)) * sampleRate)
            for sample in 0..<burst {
                let at = start + sample
                guard at < samples.count else { break }
                let phase = Double(sample) / sampleRate
                let tone = sin(2 * Double.pi * 1_000 * phase)
                samples[at] = Float(tone * 0.9)
            }
        }
        return samples
    }

    func testEnvelopeFinds120BPMAndRejectsSilence() {
        let strength = spikeTrain(period: 0.5, count: 8, first: 0.25)
        let duration = Double(strength.count) * hop
        let analysis = BeatSync.analyze(strength: strength, hopSeconds: hop, duration: duration)
        XCTAssertTrue(analysis.clear, "bpm \(analysis.bpm) confidence \(analysis.confidence) beats \(analysis.beats)")
        XCTAssertEqual(analysis.bpm, 120, accuracy: 8)
        assertGrid(analysis.beats, first: 0.25, spacing: 0.5, count: 8)

        let silent = BeatSync.analyze(strength: [Float](repeating: 0, count: 200), hopSeconds: hop, duration: 4)
        XCTAssertFalse(silent.clear)
        let sparse = BeatSync.analyze(strength: spikeTrain(period: 1.2, count: 2, first: 0.2), hopSeconds: hop, duration: 3)
        XCTAssertFalse(sparse.clear)
    }

    func testSpectralFluxFindsClicksAt120BPM() {
        let samples = clicks(bpm: 120, count: 8)
        let analysis = BeatSync.analyze(samples: samples, sampleRate: 22_050)
        XCTAssertTrue(analysis.clear, "bpm \(analysis.bpm) confidence \(analysis.confidence) beats \(analysis.beats)")
        XCTAssertEqual(analysis.bpm, 120, accuracy: 8)
        assertGrid(analysis.beats, first: 0.2, spacing: 0.5, count: 8)
    }

    func testReadsClickTrackAudioAndStillFindsTheBeat() async throws {
        let samples = clicks(bpm: 100, count: 8, first: 0.3)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("beats-\(UUID().uuidString).caf")
        defer { try? FileManager.default.removeItem(at: url) }
        let format = try XCTUnwrap(AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 22_050, channels: 1, interleaved: false))
        let file = try AVAudioFile(forWriting: url, settings: format.settings)
        let buffer = try XCTUnwrap(AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)))
        buffer.frameLength = AVAudioFrameCount(samples.count)
        if let channel = buffer.floatChannelData?[0] {
            for index in 0..<samples.count { channel[index] = samples[index] }
        }
        try file.write(from: buffer)

        let read = await BeatSyncAudio.readMono(url: url, sourceStart: 0, duration: Double(samples.count) / 22_050)
        XCTAssertGreaterThan(read.count, samples.count / 2)
        let analysis = BeatSync.analyze(samples: read, sampleRate: BeatSyncAudio.sampleRate)
        XCTAssertTrue(analysis.clear, "bpm \(analysis.bpm) confidence \(analysis.confidence) beats \(analysis.beats)")
        XCTAssertEqual(analysis.bpm, 100, accuracy: 8)
    }

    func testSelectsEveryBeatEverySecondBeatAndEveryBar() {
        let beats = stride(from: 0.0, through: 3.5, by: 0.5).map { $0 }
        let all = BeatSync.select(beats: beats, interval: .beat, strength: [Float](repeating: 1, count: 8), hopSeconds: 0.5)
        XCTAssertEqual(all, beats)

        let even = BeatSync.select(beats: beats, interval: .every2nd, strength: [Float](repeating: 1, count: 8), hopSeconds: 0.5)
        XCTAssertEqual(even, [0.0, 1.0, 2.0, 3.0])

        var oddStrength = [Float](repeating: 0.1, count: 8)
        for index in [1, 3, 5, 7] { oddStrength[index] = 1 }
        let odd = BeatSync.select(beats: beats, interval: .every2nd, strength: oddStrength, hopSeconds: 0.5)
        XCTAssertEqual(odd, [0.5, 1.5, 2.5, 3.5])

        let bars = BeatSync.select(beats: beats, interval: .bar, strength: [Float](repeating: 1, count: 8), hopSeconds: 0.5)
        XCTAssertEqual(bars, [0.0, 2.0])

        let extended = BeatSync.extend(beats: [0.5, 1.0, 1.5], bpm: 120, to: 3)
        XCTAssertTrue(extended.contains { abs($0 - 0) < 0.02 })
        XCTAssertTrue(extended.contains { abs($0 - 2.5) < 0.02 })
    }

    func testSnapsACutOntoTheNearestBeatWithoutChangingDuration() throws {
        let project = videoProject([(0, 2.2, 10), (1.0, 3.8, 10)])
        let grid = stride(from: 0.0, through: 5.0, by: 0.5).map { $0 }
        let plan = BeatSync.planCuts(clips: BeatSync.clips(from: project), grid: grid, bpm: 120, interval: .beat, range: nil, onlyClip: nil)
        XCTAssertEqual(plan.snappedCuts, 1)
        XCTAssertEqual(plan.trims.count, 2)
        var session = ProjectSession(project: project)
        var transaction = session.openPlanTransaction()
        try BeatSync.apply(plan, transition: TransitionSpec(kind: .crossDissolve, duration: .seconds(0.2)), beatPeriod: 0.5, to: &transaction.working)
        session.commitPlanTransaction(transaction)
        XCTAssertEqual(session.project.videoClips[0].outputDuration.seconds, 2, accuracy: 0.02)
        XCTAssertEqual(session.project.videoClips[1].sourceStart.seconds, 0.8, accuracy: 0.02)
        let editorial = session.project.videoClips.reduce(0.0) { $0 + $1.outputDuration.seconds }
        XCTAssertEqual(editorial, 5, accuracy: 0.02)
        XCTAssertEqual(session.project.videoClips[0].transitionOut.kind, .crossDissolve)
        XCTAssertEqual(session.project.revision, project.revision + 1)
        XCTAssertTrue(session.undo())
        XCTAssertEqual(session.project.videoClips[0].outputDuration.seconds, 2.2, accuracy: 0.02)
        XCTAssertEqual(session.project.videoClips[0].transitionOut.kind, .cut)
        XCTAssertEqual(session.project.videoClips.count, 2)
    }

    func testLeavesACutAloneWhenTheSourceCannotReachTheBeat() {
        let project = videoProject([(0, 2.2, 2.2), (0, 2.8, 2.8)])
        let grid = stride(from: 0.0, through: 5.0, by: 0.5).map { $0 }
        let plan = BeatSync.planCuts(clips: BeatSync.clips(from: project), grid: grid, bpm: 120, interval: .beat, range: nil, onlyClip: nil)
        XCTAssertEqual(plan.snappedCuts, 0)
        XCTAssertTrue(plan.trims.isEmpty)
        XCTAssertGreaterThan(plan.blocked, 0)
    }

    func testAlreadyOnTheBeatDoesNotTrim() {
        let project = videoProject([(0, 2, 10), (0, 2, 10)])
        let grid = stride(from: 0.0, through: 4.0, by: 0.5).map { $0 }
        let plan = BeatSync.planCuts(clips: BeatSync.clips(from: project), grid: grid, bpm: 120, interval: .beat, range: nil, onlyClip: nil)
        XCTAssertEqual(plan.alreadyAligned, 1)
        XCTAssertTrue(plan.trims.isEmpty)
        XCTAssertEqual(plan.snappedCuts, 0)
    }

    func testRangeAndClipLimitWhichCutMoves() {
        let project = videoProject([(0, 2.2, 10), (1, 3.2, 10), (0, 2, 10)])
        let grid = stride(from: 0.0, through: 8.0, by: 0.5).map { $0 }
        let clips = BeatSync.clips(from: project)
        let ranged = BeatSync.planCuts(clips: clips, grid: grid, bpm: 120, interval: .beat, range: (0, 1), onlyClip: nil)
        XCTAssertEqual(ranged.snappedCuts, 0)
        XCTAssertTrue(ranged.trims.isEmpty)

        let onlyLast = BeatSync.planCuts(clips: clips, grid: grid, bpm: 120, interval: .beat, range: nil, onlyClip: project.videoClips[2].id)
        XCTAssertEqual(onlyLast.snappedCuts, 1)
        XCTAssertFalse(onlyLast.trims.contains { $0.id == project.videoClips[0].id })
    }

    func testSplitsOneClipOnTheGridAsOneUndo() throws {
        let project = videoProject([(0, 4, 4)])
        let plan = BeatSync.planCuts(
            clips: BeatSync.clips(from: project),
            grid: [1, 2, 3],
            bpm: 60,
            interval: .beat,
            range: nil,
            onlyClip: nil)
        XCTAssertEqual(plan.splits.map(\.atProjectTime), [3.0, 2.0, 1.0])
        var session = ProjectSession(project: project)
        var transaction = session.openPlanTransaction()
        try BeatSync.apply(plan, transition: TransitionSpec(kind: .fadeThroughBlack, duration: .seconds(0.15)), beatPeriod: 1, to: &transaction.working)
        session.commitPlanTransaction(transaction)
        XCTAssertEqual(session.project.videoClips.count, 4)
        XCTAssertEqual(session.project.videoClips[0].transitionOut.kind, .fadeThroughBlack)
        XCTAssertEqual(session.project.videoClips[3].transitionOut.kind, .cut)
        let editorial = session.project.videoClips.reduce(0.0) { $0 + $1.outputDuration.seconds }
        XCTAssertEqual(editorial, 4, accuracy: 0.05)
        XCTAssertTrue(session.canUndo)
        XCTAssertTrue(session.undo())
        XCTAssertEqual(session.project.videoClips.count, 1)
        XCTAssertEqual(session.project.videoClips[0].sourceEnd.seconds, 4, accuracy: 0.01)
        XCTAssertFalse(session.canUndo)
    }

    func testMusicTrackResolutionSkipsCameraAudioAndVoiceover() {
        var project = videoProject([(0, 4, 4)])
        XCTAssertEqual(BeatSync.resolveMusic(in: project, trackID: nil), .missing)

        let voice = AudioTrack(id: UUID(), name: "Narration", kind: .voiceover, clips: [
            AudioClip(id: UUID(), assetID: project.assets[0].id, sourceStart: .zero, sourceDuration: .seconds(4), timelineStart: .zero),
        ])
        project.audioTracks = [voice]
        XCTAssertEqual(BeatSync.resolveMusic(in: project, trackID: nil), .missing)

        let short = AudioTrack(id: UUID(), name: "Bed", kind: .music, clips: [
            AudioClip(id: UUID(), assetID: project.assets[0].id, sourceStart: .zero, sourceDuration: .seconds(2), timelineStart: .zero),
        ])
        let long = AudioTrack(id: UUID(), name: "Song", kind: .music, clips: [
            AudioClip(id: UUID(), assetID: project.assets[0].id, sourceStart: .zero, sourceDuration: .seconds(8), timelineStart: .zero),
        ])
        project.audioTracks = [voice, short, long]
        XCTAssertEqual(BeatSync.resolveMusic(in: project, trackID: nil), .found(long.id))
        XCTAssertEqual(BeatSync.resolveMusic(in: project, trackID: UUID()), .notFound)

        let named = AudioTrack(id: UUID(), name: "Soundtrack", kind: .other, clips: [
            AudioClip(id: UUID(), assetID: project.assets[0].id, sourceStart: .zero, sourceDuration: .seconds(6), timelineStart: .zero),
        ])
        project.audioTracks = [voice, named]
        XCTAssertEqual(BeatSync.resolveMusic(in: project, trackID: nil), .found(named.id))

        let empty = AudioTrack(id: UUID(), name: "Music", kind: .music)
        project.audioTracks = [empty]
        XCTAssertEqual(BeatSync.resolveMusic(in: project, trackID: empty.id), .missing)
    }
}
