import XCTest
@testable import FinalCut

/// Target resolution and range-scoped edits. Range application is one command,
/// so undo restores the timeline from before the split.
final class EditTargetTests: XCTestCase {
    private struct Fixture {
        var session: ProjectSession
        let beach: MediaAsset
        let music: MediaAsset
        var project: EditorProject { session.project }
    }

    private func makeFixture() -> Fixture {
        let beach = MediaAsset(
            id: UUID(), relativePath: "Media/beach.mp4", name: "beach.mp4", mediaType: .video,
            duration: .seconds(10), naturalSize: CodableSize(width: 1920, height: 1080),
            preferredTransform: .identity, nominalFrameRate: 30, hasAudio: true)
        let music = MediaAsset(
            id: UUID(), relativePath: "Media/music.m4a", name: "music.m4a", mediaType: .audio,
            duration: .seconds(60), naturalSize: CodableSize(width: 0, height: 0),
            preferredTransform: .identity, nominalFrameRate: 0, hasAudio: true)
        var project = EditorProject(name: "Range", canvas: .hd1080Landscape)
        project.assets = [beach, music]
        return Fixture(session: ProjectSession(project: project), beach: beach, music: music)
    }

    private func videoClip(_ fixture: inout Fixture) throws -> UUID {
        try fixture.session.perform(.appendVideoClip(assetID: fixture.beach.id, sourceStart: nil, sourceEnd: nil)).createdID!
    }

    private func parse(_ args: [String: JSONValue], legacy: String? = "clipId") -> ParsedEditScope {
        guard case .success(let parsed) = EditTargetParsing.parse(args: args, legacyKey: legacy) else {
            XCTFail("parse failed")
            return ParsedEditScope()
        }
        return parsed
    }

    // MARK: Parsing and resolution

    func testParseAcceptsClipTrackAndProject() {
        let clip = UUID()
        let track = UUID()
        XCTAssertEqual(parse(["target": .object(["clipId": .string(clip.uuidString)])]).target?.kind, .clip(clip))
        XCTAssertEqual(parse(["target": .object(["trackId": .string(track.uuidString)])], legacy: "trackId").target?.kind, .track(track))
        XCTAssertEqual(parse(["target": .object(["project": .bool(true)])]).target?.kind, .project)
        XCTAssertTrue(EditTargetParsing.hasScope(["target": .object(["project": .bool(true)])]))
        XCTAssertTrue(EditTargetParsing.hasScope(["range": .object(["start": .number(0), "end": .number(1)])]))
        // normalize_audio.target is a loudness number, not an edit scope.
        XCTAssertFalse(EditTargetParsing.hasScope(["target": .number(-16)]))
        let ranged = parse([
            "clipId": .string(clip.uuidString),
            "range": .object(["start": .number(1), "end": .number(4)]),
        ])
        XCTAssertNil(ranged.target)
        XCTAssertEqual(ranged.legacyID, clip)
        XCTAssertEqual(ranged.range, EditRange(start: 1, end: 4))
    }

    func testParseRejectsABadTargetOrRange() {
        let clip = UUID()
        let other = UUID()
        for args in [
            ["target": .object(["clipId": .string(clip.uuidString), "project": .bool(true)])],
            ["target": .object([:])],
            ["target": .object(["project": .bool(false)])],
            ["target": .string("project")],
            ["target": .object(["clipId": .string("not-a-uuid")])],
            ["clipId": .string(clip.uuidString), "target": .object(["clipId": .string(other.uuidString)])],
            ["clipId": .string(clip.uuidString), "target": .object(["project": .bool(true)])],
            ["range": .object(["start": .number(4), "end": .number(1)])],
            ["range": .object(["start": .number(-1), "end": .number(2)])],
            ["range": .object(["start": .number(1)])],
        ] as [[String: JSONValue]] {
            guard case .failure(.code("invalid_arguments")) = EditTargetParsing.parse(args: args, legacyKey: "clipId") else {
                return XCTFail("expected invalid_arguments for \(args)")
            }
        }
    }

    func testResolveClipTrackProjectAndMissingIds() throws {
        var fixture = makeFixture()
        let clip = try videoClip(&fixture)
        let track = try fixture.session.perform(.createAudioTrack(name: "Music", kind: .music)).createdID!
        let audio = try fixture.session.perform(.insertAudioClip(
            trackID: track, assetID: fixture.music.id, timelineStart: 0,
            sourceStart: 0, sourceDuration: 10, gain: 1, loop: false, repeatUntil: nil)).createdID!
        let project = fixture.project

        let one = try XCTUnwrap(resolved(["target": .object(["clipId": .string(clip.uuidString)])], .video, project))
        XCTAssertEqual(one.ids, [clip])

        let all = try XCTUnwrap(resolved(["target": .object(["project": .bool(true)])], .video, project))
        XCTAssertEqual(all.ids, [clip])

        let legacy = try XCTUnwrap(resolved(["clipId": .string(clip.uuidString)], .video, project))
        XCTAssertEqual(legacy.ids, [clip])
        XCTAssertNil(legacy.range)

        XCTAssertEqual(code(["target": .object(["clipId": .string(UUID().uuidString)])], .video, project), "clip_not_found")
        XCTAssertEqual(code(["target": .object(["clipId": .string(audio.uuidString)])], .video, project), "clip_not_found")
        XCTAssertEqual(code(["target": .object(["trackId": .string(track.uuidString)])], .video, project), "invalid_arguments")
        XCTAssertEqual(code([:], .video, project, omittedMeansAll: false), "invalid_arguments")

        let trackClips = try XCTUnwrap(resolved(["target": .object(["trackId": .string(track.uuidString)])], .audioClip, project, legacy: "clipId"))
        XCTAssertEqual(trackClips.ids, [audio])
        let tracks = try XCTUnwrap(resolved(["target": .object(["project": .bool(true)])], .audioTrack, project, legacy: "trackId"))
        XCTAssertEqual(tracks.ids, [track])
        XCTAssertEqual(code(["target": .object(["clipId": .string(audio.uuidString)])], .audioTrack, project, legacy: "trackId"), "invalid_arguments")
        XCTAssertEqual(code(["target": .object(["trackId": .string(UUID().uuidString)])], .audioTrack, project, legacy: "trackId"), "audio_track_not_found")
        XCTAssertEqual(code(["target": .object(["clipId": .string(clip.uuidString)])], .audioClip, project), "audio_clip_not_found")
    }

    // MARK: Range application

    func testRangeAppliesTheEffectOnlyInsideTheWindowAndUndoRestoresTheClip() throws {
        var fixture = makeFixture()
        let clip = try videoClip(&fixture)
        let effect = ClipEffect.colorControls(brightness: 0.2, contrast: 1, saturation: 1)
        let result = try fixture.session.perform(.editVideoRange(
            clipIDs: [clip], range: EditRange(start: 2, end: 5), change: .effect(effect)))
        XCTAssertEqual(fixture.project.videoClips.count, 3)
        XCTAssertEqual(fixture.project.durationSeconds, 10, accuracy: 0.001)
        let clips = fixture.project.videoClips
        XCTAssertEqual(clips[0].sourceEnd.seconds, 2, accuracy: 0.001)
        XCTAssertEqual(clips[1].sourceStart.seconds, 2, accuracy: 0.001)
        XCTAssertEqual(clips[1].sourceEnd.seconds, 5, accuracy: 0.001)
        XCTAssertEqual(clips[2].sourceStart.seconds, 5, accuracy: 0.001)
        XCTAssertEqual(clips[0].effects, [])
        XCTAssertEqual(clips[1].effects, [effect])
        XCTAssertEqual(clips[2].effects, [])
        XCTAssertEqual(result.affectedIDs, [clips[1].id])
        XCTAssertTrue(fixture.project.isValid)

        XCTAssertTrue(fixture.session.undo())
        XCTAssertEqual(fixture.project.videoClips.count, 1)
        XCTAssertEqual(fixture.project.videoClips[0].id, clip)
        XCTAssertEqual(fixture.project.videoClips[0].effects, [])
        XCTAssertEqual(fixture.project.durationSeconds, 10, accuracy: 0.001)
        XCTAssertTrue(fixture.session.redo())
        XCTAssertEqual(fixture.project.videoClips.count, 3)
        XCTAssertEqual(fixture.project.videoClips[1].effects, [effect])
    }

    func testRangeThatCoversTheClipDoesNotSplitAndAMissLeavesTheProjectAlone() throws {
        var fixture = makeFixture()
        let clip = try videoClip(&fixture)
        _ = try fixture.session.perform(.editVideoRange(
            clipIDs: [clip], range: EditRange(start: 0, end: 100),
            change: .effect(.flipHorizontal)))
        XCTAssertEqual(fixture.project.videoClips.count, 1)
        XCTAssertEqual(fixture.project.videoClips[0].effects, [.flipHorizontal])

        let before = fixture.project
        XCTAssertThrowsError(try fixture.session.perform(.editVideoRange(
            clipIDs: [clip], range: EditRange(start: 12, end: 20), change: .effect(.flipVertical)))) { error in
            XCTAssertEqual((error as? ProjectCommandError)?.code, "invalid_timeline_position")
        }
        // A window shorter than the smallest splittable piece is rejected, not clamped into a sliver.
        XCTAssertThrowsError(try fixture.session.perform(.editVideoRange(
            clipIDs: [clip], range: EditRange(start: 1, end: 1.02), change: .effect(.flipVertical)))) { error in
            XCTAssertEqual((error as? ProjectCommandError)?.code, "invalid_timeline_position")
        }
        XCTAssertEqual(fixture.project.videoClips.count, 1)
        XCTAssertEqual(fixture.project.videoClips[0].effects, before.videoClips[0].effects)
    }

    func testRangeClampsPastTheEndAndAbsorbsATinyHead() throws {
        var fixture = makeFixture()
        let clip = try videoClip(&fixture)
        _ = try fixture.session.perform(.editVideoRange(
            clipIDs: [clip], range: EditRange(start: 8, end: 100), change: .speed(2)))
        XCTAssertEqual(fixture.project.videoClips.count, 2)
        XCTAssertEqual(fixture.project.videoClips[0].speed, 1, accuracy: 0.001)
        XCTAssertEqual(fixture.project.videoClips[1].speed, 2, accuracy: 0.001)
        XCTAssertEqual(fixture.project.videoClips[1].sourceStart.seconds, 8, accuracy: 0.001)
        // 8s at 1x + 2s at 2x.
        XCTAssertEqual(fixture.project.durationSeconds, 9, accuracy: 0.001)

        XCTAssertTrue(fixture.session.undo())
        _ = try fixture.session.perform(.editVideoRange(
            clipIDs: [fixture.project.videoClips[0].id], range: EditRange(start: 0.02, end: 4),
            change: .effect(.flipHorizontal)))
        XCTAssertEqual(fixture.project.videoClips.count, 2)
        XCTAssertEqual(fixture.project.videoClips[0].sourceStart.seconds, 0, accuracy: 0.001)
        XCTAssertEqual(fixture.project.videoClips[0].sourceEnd.seconds, 4, accuracy: 0.001)
        XCTAssertEqual(fixture.project.videoClips[0].effects, [.flipHorizontal])
        XCTAssertEqual(fixture.project.videoClips[1].effects, [])
    }

    func testSpeedOnAMiddleWindowShortensOnlyThatPiece() throws {
        var fixture = makeFixture()
        let clip = try videoClip(&fixture)
        _ = try fixture.session.perform(.editVideoRange(
            clipIDs: [clip], range: EditRange(start: 2, end: 5), change: .speed(2)))
        XCTAssertEqual(fixture.project.videoClips.map(\.speed), [1, 2, 1] as [Double])
        XCTAssertEqual(fixture.project.durationSeconds, 8.5, accuracy: 0.001)
        XCTAssertTrue(fixture.session.undo())
        XCTAssertEqual(fixture.project.videoClips.count, 1)
        XCTAssertEqual(fixture.project.videoClips[0].speed, 1, accuracy: 0.001)
        XCTAssertEqual(fixture.project.durationSeconds, 10, accuracy: 0.001)
    }

    func testProjectTargetSetsEveryClipAndASingleClipCallDoesNotSplit() throws {
        var fixture = makeFixture()
        _ = try videoClip(&fixture)
        _ = try videoClip(&fixture)
        _ = try fixture.session.perform(.editVideoRange(
            clipIDs: fixture.project.videoClips.map(\.id), range: nil,
            change: .effect(.flipHorizontal)))
        XCTAssertEqual(fixture.project.videoClips.count, 2)
        XCTAssertTrue(fixture.project.videoClips.allSatisfy { $0.effects == [.flipHorizontal] })
    }

    func testAudioRangeSetsGainOnTheMiddlePieceOnly() throws {
        var fixture = makeFixture()
        _ = try videoClip(&fixture)
        let track = try fixture.session.perform(.createAudioTrack(name: "Music", kind: .music)).createdID!
        let audio = try fixture.session.perform(.insertAudioClip(
            trackID: track, assetID: fixture.music.id, timelineStart: 0,
            sourceStart: 0, sourceDuration: 10, gain: 1, loop: false, repeatUntil: nil)).createdID!
        _ = try fixture.session.perform(.editAudioClipRange(
            clipIDs: [audio], range: EditRange(start: 3, end: 6), change: .gain(0.2)))
        let clips = try XCTUnwrap(fixture.project.audioTrack(track)?.clips)
        XCTAssertEqual(clips.count, 3)
        XCTAssertEqual(clips.map(\.gain), [1, 0.2, 1])
        XCTAssertEqual(clips[0].sourceDuration.seconds, 3, accuracy: 0.001)
        XCTAssertEqual(clips[1].timelineStart.seconds, 3, accuracy: 0.001)
        XCTAssertEqual(clips[1].sourceDuration.seconds, 3, accuracy: 0.001)
        XCTAssertEqual(clips[2].timelineStart.seconds, 6, accuracy: 0.001)
        XCTAssertEqual(fixture.project.audioTrack(track)?.gain ?? -1, 1, accuracy: 0.001)

        XCTAssertTrue(fixture.session.undo())
        XCTAssertEqual(fixture.project.audioTrack(track)?.clips.count, 1)
        XCTAssertEqual(fixture.project.audioClip(audio)?.clip.gain ?? -1, 1, accuracy: 0.001)
    }

    func testRangedTrackVolumeDoesNotChangeTheTrackMultiplier() throws {
        var fixture = makeFixture()
        _ = try videoClip(&fixture)
        let track = try fixture.session.perform(.createAudioTrack(name: "Music", kind: .music)).createdID!
        _ = try fixture.session.perform(.insertAudioClip(
            trackID: track, assetID: fixture.music.id, timelineStart: 0,
            sourceStart: 0, sourceDuration: 10, gain: 1, loop: false, repeatUntil: nil))
        _ = try fixture.session.perform(.editAudioTrackRange(
            trackIDs: [track], range: nil, change: .gain(0.5)))
        XCTAssertEqual(fixture.project.audioTrack(track)?.gain ?? -1, 0.5, accuracy: 0.001)
        XCTAssertEqual(fixture.project.audioTrack(track)?.clips.count, 1)

        _ = try fixture.session.perform(.editAudioTrackRange(
            trackIDs: [track], range: EditRange(start: 0, end: 4), change: .gain(0.2)))
        XCTAssertEqual(fixture.project.audioTrack(track)?.gain ?? -1, 0.5, accuracy: 0.001)
        let clips = try XCTUnwrap(fixture.project.audioTrack(track)?.clips)
        XCTAssertEqual(clips.count, 2)
        XCTAssertEqual(clips[0].gain, 0.2, accuracy: 0.001)
        XCTAssertEqual(clips[1].gain, 1, accuracy: 0.001)
    }

    func testLoopingClipKeepsOneClipAndHoldsTheGainInsideTheWindow() throws {
        var fixture = makeFixture()
        _ = try videoClip(&fixture)
        let track = try fixture.session.perform(.createAudioTrack(name: "Music", kind: .music)).createdID!
        let audio = try fixture.session.perform(.insertAudioClip(
            trackID: track, assetID: fixture.music.id, timelineStart: 0,
            sourceStart: 0, sourceDuration: 4, gain: 1, loop: true, repeatUntil: nil)).createdID!
        _ = try fixture.session.perform(.editAudioClipRange(
            clipIDs: [audio], range: EditRange(start: 2, end: 5), change: .gain(0.25)))
        XCTAssertEqual(fixture.project.audioTrack(track)?.clips.count, 1)
        let clip = try XCTUnwrap(fixture.project.audioClip(audio)?.clip)
        XCTAssertEqual(clip.gain, 1, accuracy: 0.001)
        XCTAssertTrue(clip.loop)
        let inside = clip.automation.filter { $0.time.seconds >= 2 && $0.time.seconds < 5 }
        XCTAssertFalse(inside.isEmpty)
        XCTAssertTrue(inside.allSatisfy { abs($0.gain - 0.25) < 0.001 })
        let before = clip.automation.filter { $0.time.seconds < 2 }
        XCTAssertTrue(before.allSatisfy { abs($0.gain - 1) < 0.001 })
    }

    func testSecondRangedEditOnALoopingClipKeepsTheFirst() throws {
        var fixture = makeFixture()
        let long = MediaAsset(
            id: UUID(), relativePath: "Media/long.mp4", name: "long.mp4", mediaType: .video,
            duration: .seconds(60), naturalSize: CodableSize(width: 1920, height: 1080),
            preferredTransform: .identity, nominalFrameRate: 30, hasAudio: true)
        fixture.session.project.assets.append(long)
        _ = try fixture.session.perform(.appendVideoClip(assetID: long.id, sourceStart: nil, sourceEnd: nil))
        let track = try fixture.session.perform(.createAudioTrack(name: "Music", kind: .music)).createdID!
        let audio = try fixture.session.perform(.insertAudioClip(
            trackID: track, assetID: fixture.music.id, timelineStart: 0,
            sourceStart: 0, sourceDuration: 4, gain: 1, loop: true, repeatUntil: nil)).createdID!
        _ = try fixture.session.perform(.editAudioClipRange(
            clipIDs: [audio], range: EditRange(start: 10, end: 20), change: .gain(0.2)))
        _ = try fixture.session.perform(.editAudioClipRange(
            clipIDs: [audio], range: EditRange(start: 40, end: 50), change: .muted(true)))
        let automation = try XCTUnwrap(fixture.project.audioClip(audio)?.clip.automation)
        XCTAssertEqual(fixture.project.audioTrack(track)?.clips.count, 1)
        XCTAssertEqual(RangeEdit.multiplier(at: 15, automation: automation), 0.2, accuracy: 0.01)
        XCTAssertEqual(RangeEdit.multiplier(at: 45, automation: automation), 0, accuracy: 0.01)
        XCTAssertEqual(RangeEdit.multiplier(at: 5, automation: automation), 1, accuracy: 0.01)
        XCTAssertEqual(RangeEdit.multiplier(at: 30, automation: automation), 1, accuracy: 0.01)
        XCTAssertEqual(RangeEdit.multiplier(at: 55, automation: automation), 1, accuracy: 0.01)
    }

    func testRangedUnmuteRestoresOnlyThatWindowOnALoopingClip() throws {
        var fixture = makeFixture()
        _ = try videoClip(&fixture)
        let track = try fixture.session.perform(.createAudioTrack(name: "Music", kind: .music)).createdID!
        let audio = try fixture.session.perform(.insertAudioClip(
            trackID: track, assetID: fixture.music.id, timelineStart: 0,
            sourceStart: 0, sourceDuration: 4, gain: 1, loop: true, repeatUntil: nil)).createdID!
        _ = try fixture.session.perform(.editAudioClipRange(
            clipIDs: [audio], range: EditRange(start: 2, end: 6), change: .muted(true)))
        _ = try fixture.session.perform(.editAudioClipRange(
            clipIDs: [audio], range: EditRange(start: 3, end: 5), change: .muted(false)))
        let clip = try XCTUnwrap(fixture.project.audioClip(audio)?.clip)
        XCTAssertFalse(clip.muted)
        XCTAssertEqual(fixture.project.audioTrack(track)?.clips.count, 1)
        let automation = clip.automation
        XCTAssertEqual(RangeEdit.multiplier(at: 1, automation: automation), 1, accuracy: 0.01)
        XCTAssertEqual(RangeEdit.multiplier(at: 2.5, automation: automation), 0, accuracy: 0.01)
        XCTAssertEqual(RangeEdit.multiplier(at: 4, automation: automation), 1, accuracy: 0.01)
        XCTAssertEqual(RangeEdit.multiplier(at: 5.5, automation: automation), 0, accuracy: 0.01)
        XCTAssertEqual(RangeEdit.multiplier(at: 8, automation: automation), 1, accuracy: 0.01)
    }

    func testEditStackUndoRestoresTheUnsplitClip() throws {
        let url = URL(fileURLWithPath: "/tmp/range-base.mov")
        var stack = EditStack(base: url, baseCanvas: NativeCanvas(width: 1280, height: 720, duration: 10, isPhoto: false, hasAudio: true))
        stack.project = stack.makeProject()
        stack.projectMirror = stack.currentProjectMirror
        let clip = try XCTUnwrap(stack.project?.videoClips.first?.id)
        _ = try stack.performProjectCommand(.editVideoRange(
            clipIDs: [clip], range: EditRange(start: 2, end: 6),
            change: .originalAudio(enabled: false, gain: nil)))
        XCTAssertTrue(stack.isTimelineProject)
        XCTAssertEqual(stack.project?.videoClips.count, 3)
        XCTAssertEqual(stack.project?.videoClips.map(\.originalAudioEnabled), [true, false, true])
        XCTAssertTrue(stack.undo())
        XCTAssertEqual(stack.project?.videoClips.count, 1)
        XCTAssertEqual(stack.project?.videoClips.first?.originalAudioEnabled, true)
        XCTAssertTrue(stack.redo())
        XCTAssertEqual(stack.project?.videoClips.count, 3)
    }

    @MainActor
    func testCommandForPreservesWholeClipCallsAndMapsARange() throws {
        var fixture = makeFixture()
        let clip = try videoClip(&fixture)
        let model = EditorViewModel()
        let plain = model.commandFor(
            tool: "set_clip_speed",
            args: ["clipId": .string(clip.uuidString), "speed": .number(2)],
            project: fixture.project)
        guard let plain, case .success(let speed) = plain else { return XCTFail("plain call \(String(describing: plain))") }
        XCTAssertEqual(speed, .setVideoClipSpeed(clipID: clip, speed: 2))

        let ranged = model.commandFor(
            tool: "set_clip_effect",
            args: [
                "target": .object(["clipId": .string(clip.uuidString)]),
                "range": .object(["start": .number(1), "end": .number(3)]),
                "effect": .object(["kind": .string("flip_horizontal")]),
            ],
            project: fixture.project)
        guard let ranged, case .success(let edit) = ranged else { return XCTFail("ranged call \(String(describing: ranged))") }
        XCTAssertEqual(edit, .editVideoRange(
            clipIDs: [clip], range: EditRange(start: 1, end: 3), change: .effect(.flipHorizontal)))

        let missing = model.commandFor(tool: "set_clip_speed", args: ["speed": .number(2)], project: fixture.project)
        guard let missing, case .failure("invalid_arguments") = missing else { return XCTFail("missing scope \(String(describing: missing))") }
        let unknown = model.commandFor(
            tool: "set_audio_clip_volume",
            args: ["target": .object(["clipId": .string(UUID().uuidString)]), "volume": .number(0.2)],
            project: fixture.project)
        guard let unknown, case .failure("audio_clip_not_found") = unknown else { return XCTFail("unknown \(String(describing: unknown))") }
    }

    // MARK: Helpers

    private func resolved(
        _ args: [String: JSONValue], _ domain: EditDomain, _ project: EditorProject,
        legacy: String = "clipId", omittedMeansAll: Bool = false
    ) -> ResolvedEditScope? {
        guard case .success(let parsed) = EditTargetParsing.parse(args: args, legacyKey: legacy) else { return nil }
        guard case .success(let resolved) = EditTargetResolver.resolve(parsed, domain: domain, project: project, omittedMeansAll: omittedMeansAll) else { return nil }
        return resolved
    }

    private func code(
        _ args: [String: JSONValue], _ domain: EditDomain, _ project: EditorProject,
        legacy: String = "clipId", omittedMeansAll: Bool = false
    ) -> String? {
        guard case .success(let parsed) = EditTargetParsing.parse(args: args, legacyKey: legacy) else { return "invalid_arguments" }
        guard case .failure(let error) = EditTargetResolver.resolve(parsed, domain: domain, project: project, omittedMeansAll: omittedMeansAll) else { return nil }
        return error.code
    }
}
