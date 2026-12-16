import XCTest
@testable import FinalCut

/// Scoring, media-index reuse, and the one-undo edit plan for a highlight reel.
final class HighlightReelTests: XCTestCase {
    private func asset(_ name: String, seconds: Double) -> MediaAsset {
        MediaAsset(id: UUID(), relativePath: "Media/\(name)", name: name, mediaType: .video,
                   duration: .seconds(seconds), naturalSize: CodableSize(width: 1920, height: 1080),
                   preferredTransform: .identity, nominalFrameRate: 30, hasAudio: true)
    }

    private func source(project: EditorProject, index: Int) -> HighlightReel.Source {
        let clip = project.videoClips[index]
        let entry = project.layout.first { $0.clipID == clip.id }!
        let media = project.asset(clip.assetID)!
        return HighlightReel.Source(
            clipID: clip.id, assetID: clip.assetID,
            projectStart: entry.start.seconds, projectEnd: entry.end.seconds,
            sourceStart: clip.sourceStart.seconds, sourceEnd: clip.sourceEnd.seconds,
            speed: clip.speed, assetDuration: media.duration.seconds)
    }

    private func signals(window: Double, shots: [HighlightReel.Interval], samples: [HighlightReel.Sample], measured: Set<String>, silences: [HighlightReel.Interval] = [], blackouts: [HighlightReel.Interval] = []) -> HighlightReel.Signals {
        var signals = HighlightReel.Signals()
        signals.shots = shots
        signals.sceneChanges = shots.map(\.start).filter { $0 > 0.05 }
        signals.samples = samples
        signals.measured = measured
        signals.silences = silences
        signals.blackouts = blackouts
        _ = window
        return signals
    }

    private func request(_ seconds: Double, fade: Double = 0, order: HighlightReel.Order = .chronological) -> HighlightReel.Request {
        HighlightReel.Request(targetSeconds: seconds, crossfadeSeconds: fade, order: order)
    }

    private func apply(_ steps: [EditPlanStep], to project: inout EditorProject) throws {
        var outputs: [String: [String: JSONValue]] = [:]
        var prior = Set<String>()
        let all = Set(steps.map(\.id))
        for step in steps {
            let args = try EditPlan.resolveObject(step.arguments, outputs: outputs, priorIDs: prior, allIDs: all)
            var created: [UUID] = []
            var last = ProjectCommandResult()
            switch step.tool {
            case "trim_video_clip":
                let id = try XCTUnwrap(args["clipId"]?.stringValue.flatMap(UUID.init(uuidString:)))
                last = try ProjectCommandExecutor.apply(.trimVideoClip(
                    clipID: id, sourceStart: try XCTUnwrap(args["sourceStart"]?.doubleValue),
                    sourceEnd: try XCTUnwrap(args["sourceEnd"]?.doubleValue)), to: &project)
            case "append_video_clips":
                for item in try XCTUnwrap(args["clips"]?.arrayValue) {
                    let object = try XCTUnwrap(item.objectValue)
                    let asset = try XCTUnwrap(object["assetId"]?.stringValue.flatMap(UUID.init(uuidString:)))
                    last = try ProjectCommandExecutor.apply(.appendVideoClip(
                        assetID: asset, sourceStart: object["sourceStart"]?.doubleValue,
                        sourceEnd: object["sourceEnd"]?.doubleValue), to: &project)
                    if let id = last.createdID { created.append(id) }
                }
                last.createdID = created.last
            case "remove_video_clip":
                let id = try XCTUnwrap(args["clipId"]?.stringValue.flatMap(UUID.init(uuidString:)))
                last = try ProjectCommandExecutor.apply(.removeVideoClip(clipID: id), to: &project)
            case "split_video_clip":
                let id = try XCTUnwrap(args["clipId"]?.stringValue.flatMap(UUID.init(uuidString:)))
                last = try ProjectCommandExecutor.apply(.splitVideoClip(
                    clipID: id, atProjectTime: try XCTUnwrap(args["atProjectTime"]?.doubleValue)), to: &project)
            case "set_clip_transition":
                let id = try XCTUnwrap(args["clipId"]?.stringValue.flatMap(UUID.init(uuidString:)))
                let kind: TransitionKind = args["kind"]?.stringValue == "cross_dissolve" ? .crossDissolve : .cut
                last = try ProjectCommandExecutor.apply(.setVideoClipTransition(
                    clipID: id, transition: TransitionSpec(kind: kind, duration: .seconds(args["duration"]?.doubleValue ?? 0))), to: &project)
            case "set_clip_speed":
                let id = try XCTUnwrap(args["clipId"]?.stringValue.flatMap(UUID.init(uuidString:)))
                last = try ProjectCommandExecutor.apply(.setVideoClipSpeed(
                    clipID: id, speed: try XCTUnwrap(args["speed"]?.doubleValue)), to: &project)
            default:
                XCTFail("unexpected plan tool \(step.tool)")
                return
            }
            if created.isEmpty, let id = last.createdID { created = [id] }
            outputs[step.id] = EditPlan.outputFields(
                tool: step.tool, arguments: args, result: last, project: project, createdIDs: created)
            prior.insert(step.id)
        }
    }

    // MARK: Request and index

    func testRequestDefaultsAndRejectsBadLengths() {
        guard case .success(let request) = HighlightReel.request(from: [:]) else {
            return XCTFail("defaults")
        }
        XCTAssertEqual(request.targetSeconds, 30, accuracy: 0.001)
        XCTAssertEqual(request.crossfadeSeconds, 0, accuracy: 0.001)
        XCTAssertEqual(request.order, .chronological)

        XCTAssertEqual(HighlightReel.request(from: ["durationSeconds": .number(1)]), .failure(.invalid("durationSeconds must be between 2 and 180")))
        XCTAssertEqual(HighlightReel.request(from: ["crossfadeSeconds": .number(3)]), .failure(.invalid("crossfadeSeconds must be between 0 and 2")))
        guard case .failure(.invalid(let order)) = HighlightReel.request(from: ["order": .string("random")]) else {
            return XCTFail("order")
        }
        XCTAssertTrue(order.contains("chronological"))
    }

    func testIndexSuppliesScenesSilenceAndBlackAndSkipsFailedSignals() throws {
        let raw = """
        {"features":{"scenes":{"status":"complete"},"silence":{"status":"complete"},"black":{"status":"failed"},"loudness":{"status":"complete"}},
         "shots":[{"start":0,"end":10},{"start":10,"end":40}],
         "silences":[{"start":2,"end":4}],
         "blackSegments":[{"start":8,"end":9}],
         "loudness":{"integratedLufs":-16.5}}
        """
        let index = try XCTUnwrap(HighlightReel.readIndex(try XCTUnwrap(JSONValue.parse(raw))))
        XCTAssertTrue(index.measured.contains("scenes"))
        XCTAssertTrue(index.measured.contains("silence"))
        XCTAssertFalse(index.measured.contains("black"))
        XCTAssertEqual(index.shots.count, 2)
        XCTAssertEqual(index.sceneChanges, [10])
        XCTAssertEqual(index.loudnessLufs ?? 0, -16.5, accuracy: 0.01)
        XCTAssertTrue(index.blackouts.isEmpty)

        let failed = """
        {"features":{"scenes":{"status":"failed"},"silence":{"status":"skipped"}},"shots":[{"start":0,"end":5}]}
        """
        XCTAssertNil(HighlightReel.readIndex(try XCTUnwrap(JSONValue.parse(failed))))
    }

    func testIndexTimesMapThroughTheClipSourceRange() throws {
        let raw = """
        {"features":{"scenes":{"status":"complete"},"silence":{"status":"partial"}},
         "shots":[{"start":0,"end":10},{"start":10,"end":40}],
         "silences":[{"start":0,"end":6}]}
        """
        let index = try XCTUnwrap(HighlightReel.readIndex(try XCTUnwrap(JSONValue.parse(raw))))
        let clip = HighlightReel.Source(
            clipID: UUID(), assetID: UUID(), projectStart: 0, projectEnd: 20,
            sourceStart: 5, sourceEnd: 25, speed: 1, assetDuration: 40)
        let mapped = HighlightReel.mapIndex(index, through: [clip], window: HighlightReel.Interval(start: 0, end: 20))
        XCTAssertEqual(mapped.shots.count, 2)
        XCTAssertEqual(mapped.shots[0].start, 0, accuracy: 0.01)
        XCTAssertEqual(mapped.shots[0].end, 5, accuracy: 0.01)
        XCTAssertEqual(mapped.shots[1].start, 5, accuracy: 0.01)
        XCTAssertEqual(mapped.shots[1].end, 20, accuracy: 0.01)
        XCTAssertEqual(mapped.silences[0].end, 1, accuracy: 0.01)
        XCTAssertTrue(mapped.usedMediaIndex)
    }

    // MARK: Scoring

    func testBestMomentCitesOnlyMeasuredSignals() throws {
        let shots = [0, 10, 20, 30].map { HighlightReel.Interval(start: Double($0), end: Double($0) + 10) }
        let samples = [
            HighlightReel.Sample(time: 3, motion: 0.05, faces: 0, audio: 0.02),
            HighlightReel.Sample(time: 15, motion: 0.9, faces: 2, audio: 0.8),
            HighlightReel.Sample(time: 25, motion: 0.15, faces: 0, audio: 0.08),
            HighlightReel.Sample(time: 35, motion: 0.2, faces: 0, audio: 0.1),
        ]
        let window = HighlightReel.Interval(start: 0, end: 40)
        let picked = try XCTUnwrap(pick(signals(window: 40, shots: shots, samples: samples, measured: ["motion", "faces", "audio", "scenes"]), window: window, seconds: 6))
        XCTAssertEqual(picked.moments.count, 1)
        XCTAssertEqual(picked.moments[0].start, 10, accuracy: 0.05)
        XCTAssertEqual(picked.moments[0].end, 16, accuracy: 0.05)
        let reasons = picked.moments[0].reasons
        XCTAssertTrue(reasons.contains("a face is in frame"), reasons.joined(separator: ", "))
        XCTAssertTrue(reasons.contains("strong motion"))
        XCTAssertTrue(reasons.contains("high audio energy"))
        XCTAssertTrue(reasons.contains("starts on a scene change"))
        XCTAssertFalse(reasons.contains { $0.contains("quiet") || $0.contains("black") })
    }

    func testUnmeasuredFacesAreNotCited() throws {
        let shots = [HighlightReel.Interval(start: 0, end: 10), HighlightReel.Interval(start: 10, end: 20)]
        let samples = [
            HighlightReel.Sample(time: 3, motion: 0.1, faces: nil, audio: nil),
            HighlightReel.Sample(time: 15, motion: 0.9, faces: nil, audio: nil),
        ]
        let window = HighlightReel.Interval(start: 0, end: 20)
        let picked = try XCTUnwrap(pick(signals(window: 20, shots: shots, samples: samples, measured: ["motion", "scenes"]), window: window, seconds: 6))
        XCTAssertEqual(picked.moments[0].start, 10, accuracy: 0.05)
        XCTAssertFalse(picked.moments[0].reasons.contains { $0.contains("face") })
        XCTAssertFalse(picked.moments[0].reasons.contains { $0.contains("audio") || $0.contains("energy") })
    }

    func testBlackAndSilenceLoseToAClearStretch() throws {
        let shots = [HighlightReel.Interval(start: 0, end: 10), HighlightReel.Interval(start: 10, end: 20)]
        let samples = [
            HighlightReel.Sample(time: 3, motion: 0.9, faces: 1, audio: 0.9),
            HighlightReel.Sample(time: 13, motion: 0.4, faces: 0, audio: 0.4),
        ]
        let window = HighlightReel.Interval(start: 0, end: 20)
        let black = signals(window: 20, shots: shots, samples: samples, measured: ["motion", "faces", "audio", "scenes", "black"], blackouts: [HighlightReel.Interval(start: 0, end: 6)])
        let blackPick = try XCTUnwrap(pick(black, window: window, seconds: 6))
        XCTAssertEqual(blackPick.moments[0].start, 10, accuracy: 0.05, blackPick.moments[0].reasons.joined(separator: ", "))

        let quiet = signals(window: 20, shots: shots, samples: samples, measured: ["motion", "faces", "audio", "scenes", "silence"], silences: [HighlightReel.Interval(start: 0, end: 6)])
        let quietPick = try XCTUnwrap(pick(quiet, window: window, seconds: 6))
        XCTAssertEqual(quietPick.moments[0].start, 10, accuracy: 0.05)
        XCTAssertTrue(quietPick.moments[0].reasons.contains("avoids a quiet stretch"))
        XCTAssertFalse(quietPick.moments[0].reasons.contains("mostly quiet"))
    }

    func testShortFootageIsNotCut() throws {
        let window = HighlightReel.Interval(start: 0, end: 8)
        let selection = try XCTUnwrap(pick(HighlightReel.Signals(measured: ["scenes"]), window: window, seconds: 30))
        XCTAssertTrue(selection.coveredEntireWindow)
        let clip = HighlightReel.Source(
            clipID: UUID(), assetID: UUID(), projectStart: 0, projectEnd: 8,
            sourceStart: 0, sourceEnd: 8, speed: 1, assetDuration: 8)
        let assembly = try assemble(selection, scoped: [clip], all: [clip], window: window, full: 8, target: 30)
        XCTAssertFalse(assembly.edited)
        XCTAssertTrue(assembly.steps.isEmpty)
        XCTAssertTrue(assembly.summary.contains("nothing was cut"))
        XCTAssertTrue(assembly.summary.contains("0:08.0"))
    }

    func testReelStaysWithinTheTargetAndCanLeadWithTheStrongestMoment() throws {
        let shots = [
            HighlightReel.Interval(start: 0, end: 8),
            HighlightReel.Interval(start: 20, end: 28),
        ]
        let samples = [
            HighlightReel.Sample(time: 2, motion: 0.1, faces: 0, audio: 0.05),
            HighlightReel.Sample(time: 24, motion: 0.95, faces: 1, audio: 0.9),
        ]
        let window = HighlightReel.Interval(start: 0, end: 40)
        let measured: Set<String> = ["motion", "faces", "audio", "scenes"]
        let base = signals(window: 40, shots: shots, samples: samples, measured: measured)
        let chronological = try XCTUnwrap(pick(base, window: window, seconds: 12, order: .chronological))
        XCTAssertLessThanOrEqual(chronological.outputSeconds, 12.05)
        XCTAssertEqual(chronological.moments.first?.start ?? -1, 0, accuracy: 0.05)
        XCTAssertEqual(chronological.moments.last?.start ?? -1, 20, accuracy: 0.05)

        let byScore = try XCTUnwrap(pick(base, window: window, seconds: 12, order: .score))
        XCTAssertEqual(byScore.moments.first?.start ?? -1, 20, accuracy: 0.05)
        XCTAssertLessThanOrEqual(byScore.outputSeconds, 12.05)
        XCTAssertEqual(byScore.order, .score)
    }

    func testFlatFootageDoesNotInventAReason() throws {
        let shots = [HighlightReel.Interval(start: 0, end: 10), HighlightReel.Interval(start: 10, end: 20)]
        let samples = [
            HighlightReel.Sample(time: 3, motion: 0, faces: 0, audio: 0),
            HighlightReel.Sample(time: 15, motion: 0, faces: 0, audio: 0),
        ]
        let window = HighlightReel.Interval(start: 0, end: 20)
        let picked = try XCTUnwrap(pick(signals(window: 20, shots: shots, samples: samples, measured: ["motion", "faces", "audio", "scenes"]), window: window, seconds: 6))
        let reasons = picked.moments[0].reasons.joined(separator: " ")
        XCTAssertFalse(reasons.contains("strong motion"))
        XCTAssertFalse(reasons.contains("face"))
        XCTAssertFalse(reasons.contains("high audio"))
        XCTAssertTrue(reasons.contains("no standout") || reasons.contains("scene change") || reasons.contains("clearest"))
    }

    // MARK: Assembly

    func testSingleClipPlanTrimsAppendsAndIsOneUndo() throws {
        let media = asset("long.mp4", seconds: 60)
        var project = EditorProject(name: "Reel", canvas: MediaProbe.defaultCanvas(for: [media]))
        project.assets = [media]
        var session = ProjectSession(project: project)
        _ = try session.perform(.appendVideoClip(assetID: media.id, sourceStart: nil, sourceEnd: nil))
        let clip = source(project: session.project, index: 0)
        let selection = try twoMoments(on: clip)
        let assembly = try assemble(selection, scoped: [clip], all: [clip], window: HighlightReel.Interval(start: 0, end: 60), full: 60, target: 12)
        XCTAssertTrue(assembly.edited)
        XCTAssertLessThanOrEqual(assembly.steps.count, EditPlan.maxSteps)
        XCTAssertEqual(assembly.steps.map(\.tool), ["trim_video_clip", "append_video_clips"])
        guard case .success = EditPlan.parseSteps(assembly.planArguments) else {
            return XCTFail("plan rejected")
        }
        var tx = session.openPlanTransaction()
        try apply(assembly.steps, to: &tx.working)
        session.commitPlanTransaction(tx)
        XCTAssertEqual(session.project.videoClips.count, 2)
        XCTAssertEqual(session.project.videoClips[0].sourceStart.seconds, 10, accuracy: 0.05)
        XCTAssertEqual(session.project.videoClips[0].sourceEnd.seconds, 16, accuracy: 0.05)
        XCTAssertEqual(session.project.videoClips[1].sourceStart.seconds, 40, accuracy: 0.05)
        XCTAssertEqual(session.project.videoClips[1].sourceEnd.seconds, 46, accuracy: 0.05)
        XCTAssertEqual(session.project.durationSeconds, 12, accuracy: 0.15)
        XCTAssertTrue(assembly.summary.contains("a face is in frame"))
        XCTAssertTrue(session.canUndo)
        XCTAssertTrue(session.undo())
        XCTAssertEqual(session.project.videoClips.count, 1)
        XCTAssertEqual(session.project.durationSeconds, 60, accuracy: 0.05)
    }

    func testCrossfadeIsOneTransitionAndShortensTheReel() throws {
        let media = asset("long.mp4", seconds: 60)
        var project = EditorProject(name: "Reel", canvas: MediaProbe.defaultCanvas(for: [media]))
        project.assets = [media]
        var session = ProjectSession(project: project)
        _ = try session.perform(.appendVideoClip(assetID: media.id, sourceStart: nil, sourceEnd: nil))
        let clip = source(project: session.project, index: 0)
        let selection = try twoMoments(on: clip, fade: 0.5)
        let assembly = try assemble(selection, scoped: [clip], all: [clip], window: HighlightReel.Interval(start: 0, end: 60), full: 60, target: 12)
        XCTAssertEqual(assembly.steps.map(\.tool), ["trim_video_clip", "append_video_clips", "set_clip_transition"])
        XCTAssertEqual(assembly.crossfade, 0.5, accuracy: 0.01)
        guard case .success = EditPlan.parseSteps(assembly.planArguments) else {
            return XCTFail("plan rejected")
        }
        var tx = session.openPlanTransaction()
        try apply(assembly.steps, to: &tx.working)
        session.commitPlanTransaction(tx)
        XCTAssertEqual(session.project.durationSeconds, 11.5, accuracy: 0.2)
        XCTAssertEqual(session.project.videoClips[0].transitionOut.kind, .crossDissolve)
        XCTAssertEqual(session.project.videoClips[1].transitionOut.kind, .cut)
        XCTAssertTrue(assembly.summary.contains("crossfades"))
    }

    func testSeveralClipsAreReplacedAndMusicStays() throws {
        let beach = asset("beach.mp4", seconds: 10)
        let hotel = asset("hotel.mp4", seconds: 10)
        let music = asset("music.m4a", seconds: 30)
        var musicAsset = music
        musicAsset = MediaAsset(id: music.id, relativePath: music.relativePath, name: music.name, mediaType: .audio,
                                duration: music.duration, naturalSize: music.naturalSize, preferredTransform: .identity,
                                nominalFrameRate: 0, hasAudio: true)
        var project = EditorProject(name: "Reel", canvas: MediaProbe.defaultCanvas(for: [beach]))
        project.assets = [beach, hotel, musicAsset]
        var session = ProjectSession(project: project)
        _ = try session.perform(.appendVideoClip(assetID: beach.id, sourceStart: nil, sourceEnd: nil))
        _ = try session.perform(.appendVideoClip(assetID: hotel.id, sourceStart: nil, sourceEnd: nil))
        let track = try XCTUnwrap(session.perform(.createAudioTrack(name: "Music", kind: .music)).createdID)
        _ = try session.perform(.insertAudioClip(
            trackID: track, assetID: musicAsset.id, timelineStart: 0,
            sourceStart: nil, sourceDuration: 20, gain: 0.4, loop: false, repeatUntil: nil))
        let first = source(project: session.project, index: 0)
        let second = source(project: session.project, index: 1)
        let moments = [
            HighlightReel.Moment(start: 1, end: 5, score: 0.4, reasons: ["some motion"], rank: 1),
            HighlightReel.Moment(start: 12, end: 16, score: 0.9, reasons: ["a face is in frame"], rank: 0),
        ]
        let selection = HighlightReel.Selection(
            moments: moments, crossfade: 0, order: .chronological, outputSeconds: 8, coveredEntireWindow: false)
        let assembly = try assemble(
            selection, scoped: [first, second], all: [first, second],
            window: HighlightReel.Interval(start: 0, end: 20), full: 20, target: 12,
            hasAudio: true)
        XCTAssertTrue(assembly.steps.contains { $0.tool == "append_video_clips" })
        XCTAssertEqual(assembly.steps.filter { $0.tool == "remove_video_clip" }.count, 2)
        guard case .success = EditPlan.parseSteps(assembly.planArguments) else {
            return XCTFail("plan rejected")
        }
        var tx = session.openPlanTransaction()
        try apply(assembly.steps, to: &tx.working)
        session.commitPlanTransaction(tx)
        XCTAssertEqual(session.project.videoClips.count, 2)
        XCTAssertEqual(session.project.videoClips[0].assetID, beach.id)
        XCTAssertEqual(session.project.videoClips[0].sourceStart.seconds, 1, accuracy: 0.05)
        XCTAssertEqual(session.project.videoClips[1].assetID, hotel.id)
        XCTAssertEqual(session.project.videoClips[1].sourceStart.seconds, 2, accuracy: 0.05)
        XCTAssertEqual(session.project.durationSeconds, 8, accuracy: 0.15)
        XCTAssertEqual(session.project.audioTracks.count, 1)
        XCTAssertTrue(assembly.summary.contains("Music and narration"))
        XCTAssertTrue(session.undo())
        XCTAssertEqual(session.project.videoClips.count, 2)
        XCTAssertEqual(session.project.durationSeconds, 20, accuracy: 0.05)
    }

    func testTargetClipIsCutInPlaceAndTheOtherClipStays() throws {
        let beach = asset("beach.mp4", seconds: 10)
        let long = asset("long.mp4", seconds: 40)
        var project = EditorProject(name: "Reel", canvas: MediaProbe.defaultCanvas(for: [beach]))
        project.assets = [beach, long]
        var session = ProjectSession(project: project)
        _ = try session.perform(.appendVideoClip(assetID: beach.id, sourceStart: nil, sourceEnd: nil))
        _ = try session.perform(.appendVideoClip(assetID: long.id, sourceStart: nil, sourceEnd: nil))
        let intro = source(project: session.project, index: 0)
        let body = source(project: session.project, index: 1)
        let moments = [
            HighlightReel.Moment(start: 12, end: 18, score: 0.8, reasons: ["strong motion"], rank: 0),
            HighlightReel.Moment(start: 30, end: 38, score: 0.7, reasons: ["high audio energy"], rank: 1),
        ]
        let selection = HighlightReel.Selection(
            moments: moments, crossfade: 0, order: .chronological, outputSeconds: 14, coveredEntireWindow: false)
        let assembly = try assemble(
            selection, scoped: [body], all: [intro, body],
            window: HighlightReel.Interval(start: 10, end: 50), full: 50, target: 20)
        XCTAssertTrue(assembly.steps.contains { $0.tool == "trim_video_clip" })
        XCTAssertTrue(assembly.steps.contains { $0.tool == "split_video_clip" })
        XCTAssertFalse(assembly.steps.contains { $0.tool == "append_video_clips" })
        guard case .success = EditPlan.parseSteps(assembly.planArguments) else {
            return XCTFail("in-place plan was rejected")
        }
        var tx = session.openPlanTransaction()
        try apply(assembly.steps, to: &tx.working)
        session.commitPlanTransaction(tx)
        XCTAssertEqual(session.project.videoClips.first?.assetID, beach.id)
        XCTAssertEqual(session.project.videoClips.first?.sourceEnd.seconds ?? 0, 10, accuracy: 0.05)
        let keeps = session.project.videoClips.filter { $0.assetID == long.id }
        XCTAssertEqual(keeps.count, 2)
        XCTAssertEqual(keeps[0].sourceStart.seconds, 2, accuracy: 0.2)
        XCTAssertEqual(keeps[0].sourceEnd.seconds, 8, accuracy: 0.2)
        XCTAssertEqual(keeps[1].sourceStart.seconds, 20, accuracy: 0.2)
        XCTAssertEqual(keeps[1].sourceEnd.seconds, 28, accuracy: 0.2)
        XCTAssertEqual(session.project.durationSeconds, 24, accuracy: 0.3)
        XCTAssertTrue(session.undo())
        XCTAssertEqual(session.project.videoClips.count, 2)
        XCTAssertEqual(session.project.durationSeconds, 50, accuracy: 0.05)
    }

    func testPlanStaysInsideTheStepLimit() throws {
        var sources: [HighlightReel.Source] = []
        for index in 0..<20 {
            sources.append(HighlightReel.Source(
                clipID: UUID(), assetID: UUID(),
                projectStart: Double(index), projectEnd: Double(index) + 1,
                sourceStart: 0, sourceEnd: 1, speed: 1, assetDuration: 1))
        }
        let moment = HighlightReel.Moment(start: 0, end: 1, score: 1, reasons: ["some motion"], rank: 0)
        let selection = HighlightReel.Selection(
            moments: [moment], crossfade: 0.4, order: .chronological, outputSeconds: 1, coveredEntireWindow: false)
        let result = HighlightReel.assemble(
            selection, scoped: sources, all: sources,
            window: HighlightReel.Interval(start: 0, end: 20), fullDuration: 20, targetSeconds: 30,
            measured: ["motion"], indexUsed: false, loudness: nil, truncated: false, hasAudioTracks: false)
        guard case .failure(.tooManyClips) = result else {
            return XCTFail("20 removes plus an append cannot fit in one 20-step plan")
        }
    }

    func testSamplerDeltaAndSceneCutAreMeasuredNotGuessed() {
        let flat = [UInt8](repeating: 10, count: 32 * 18)
        var jump = flat
        for index in jump.indices { jump[index] = 200 }
        XCTAssertEqual(HighlightSampler.meanAbsDelta(flat, flat), 0, accuracy: 0.0001)
        XCTAssertGreaterThan(HighlightSampler.meanAbsDelta(flat, jump), 0.7)
        XCTAssertFalse(HighlightSampler.isSceneCut(delta: 0.05, typical: 0.04))
        XCTAssertTrue(HighlightSampler.isSceneCut(delta: 0.5, typical: 0.05))
        XCTAssertFalse(HighlightSampler.isSceneCut(delta: 0.2, typical: 0.15))
    }

    func testToolIsKnownAndDoesNotPromoteAPhoto() {
        XCTAssertTrue(TimelineTools.names.contains("make_highlight_reel"))
        XCTAssertEqual(TimelineTools.names.contains(HighlightReel.toolName), true)
        XCTAssertEqual(ToolCatalog.requiredArgs["make_highlight_reel"], [])
        XCTAssertTrue(ToolCatalog.isKnown("make_highlight_reel"))
        XCTAssertFalse(StillVideoPromotion.needsStillVideo(tool: "make_highlight_reel"))
        XCTAssertEqual(
            ToolCatalog.plan(tool: "make_highlight_reel", arguments: ["durationSeconds": .number(30)]),
            .reject(error: "unsupported_on_device"))
    }

    // MARK: Helpers

    private func pick(_ signals: HighlightReel.Signals, window: HighlightReel.Interval, seconds: Double, fade: Double = 0, order: HighlightReel.Order = .chronological) -> HighlightReel.Selection? {
        guard case .success(let selection) = HighlightReel.select(signals, window: window, request: request(seconds, fade: fade, order: order)) else {
            return nil
        }
        return selection
    }

    private func assemble(
        _ selection: HighlightReel.Selection,
        scoped: [HighlightReel.Source],
        all: [HighlightReel.Source],
        window: HighlightReel.Interval,
        full: Double,
        target: Double,
        hasAudio: Bool = false
    ) throws -> HighlightReel.Assembly {
        switch HighlightReel.assemble(
            selection, scoped: scoped, all: all, window: window, fullDuration: full, targetSeconds: target,
            measured: ["motion", "faces", "audio", "scenes"], indexUsed: false, loudness: nil,
            truncated: false, hasAudioTracks: hasAudio) {
        case .success(let assembly):
            return assembly
        case .failure(let failure):
            XCTFail("assemble failed: \(failure)")
            throw HighlightReelTestError.assemble
        }
    }

    private func twoMoments(on clip: HighlightReel.Source, fade: Double = 0) throws -> HighlightReel.Selection {
        let shots = [
            HighlightReel.Interval(start: 0, end: 6),
            HighlightReel.Interval(start: 10, end: 16),
            HighlightReel.Interval(start: 40, end: 46),
        ]
        let samples = [
            HighlightReel.Sample(time: 2, motion: 0.05, faces: 0, audio: 0.02),
            HighlightReel.Sample(time: 13, motion: 0.92, faces: 2, audio: 0.85),
            HighlightReel.Sample(time: 43, motion: 0.7, faces: 1, audio: 0.6),
        ]
        let window = HighlightReel.Interval(start: clip.projectStart, end: clip.projectEnd)
        return try XCTUnwrap(pick(
            signals(window: 60, shots: shots, samples: samples, measured: ["motion", "faces", "audio", "scenes"]),
            window: window, seconds: 12, fade: fade))
    }
}

private enum HighlightReelTestError: Error { case assemble }
