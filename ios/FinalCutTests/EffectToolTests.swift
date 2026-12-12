import CoreImage
import CoreMedia
import XCTest
@testable import FinalCut

final class EffectToolTests: XCTestCase {
    func testCatalogMatchesThePromptIndex() {
        let ids = EffectCatalog.effects.map(\.id)
        XCTAssertEqual(ids, ids.sorted())
        XCTAssertGreaterThan(ids.count, 25)
        XCTAssertTrue(EffectCatalog.indexPrompt.contains("audio: bass, chorus,"))
        XCTAssertTrue(EffectCatalog.indexPrompt.contains("color: brightness, color_controls, color_filter"))
        XCTAssertTrue(EffectCatalog.indexPrompt.contains("visual: crop, flip_horizontal, flip_vertical, rotate"))
        XCTAssertEqual(EffectCatalog.spec("volume")?.params.first?.max, 4)
    }

    func testListEffectsFiltersByCategoryAndRejectsAnUnknownOne() {
        guard case .list(let output) = RegistryEffectPlanner.list(.string("color")) else {
            return XCTFail("expected a list")
        }
        let effects = output["effects"]?.arrayValue ?? []
        XCTAssertFalse(effects.isEmpty)
        XCTAssertTrue(effects.allSatisfy { $0["category"]?.stringValue == "color" })
        guard case .failure = RegistryEffectPlanner.list(.string("nope")) else {
            return XCTFail("expected a failure")
        }
    }

    func testApplyClampsAndStoresRangeThenClearsAndUndoes() throws {
        let clipID = UUID()
        var session = ProjectSession(project: project(clip: clipID))
        let apply = RegistryEffectPlanner.plan(tool: "apply_effect", arguments: [
            "target": .object(["clipId": .string(clipID.uuidString)]),
            "effect": .string("brightness"),
            "params": .object(["brightness": .number(8)]),
            "range": .object(["start": .number(1), "end": .number(2)]),
        ], isPhoto: false)
        guard case .command(let command) = apply else { return XCTFail("expected a command") }
        _ = try session.perform(command)
        // The shared range helper splits the clip and applies the effect only inside [1, 2).
        let edited = try XCTUnwrap(session.project.videoClips.first { clip in
            clip.effectTags?.contains { $0.id == "brightness" } == true
        })
        guard case .colorControls(let brightness, let contrast, let saturation) = edited.effects.first else {
            return XCTFail("expected color controls")
        }
        XCTAssertEqual(brightness, 1)
        XCTAssertEqual(contrast, 1)
        XCTAssertEqual(saturation, 1)
        XCTAssertEqual(CMTimeGetSeconds(edited.sourceDuration), 1, accuracy: 0.05)
        XCTAssertEqual(session.project.durationSeconds, 10, accuracy: 0.05)

        let clear = RegistryEffectPlanner.plan(tool: "clear_effect", arguments: [
            "target": .object(["clipId": .string(edited.id.uuidString)]),
            "effect": .string("brightness"),
        ], isPhoto: false)
        guard case .command(let clearCommand) = clear else { return XCTFail("expected a clear command") }
        _ = try session.perform(clearCommand)
        XCTAssertFalse(session.project.videoClips.contains { $0.effectTags?.contains { $0.id == "brightness" } == true })
        XCTAssertTrue(session.undo())
        XCTAssertTrue(session.project.videoClips.contains { $0.effectTags?.contains { $0.id == "brightness" } == true })
        XCTAssertTrue(session.redo())
        XCTAssertFalse(session.project.videoClips.contains { $0.effectTags?.contains { $0.id == "brightness" } == true })
    }

    func testTargetMustBeExactlyOneAndVolumeHitsATrack() throws {
        let trackID = UUID()
        var project = EditorProject(name: "Audio", canvas: MediaProbe.defaultCanvas(for: []))
        project.audioTracks = [AudioTrack(id: trackID, name: "Music", kind: .music)]
        var session = ProjectSession(project: project)
        let missing = RegistryEffectPlanner.plan(tool: "apply_effect", arguments: [
            "target": .object(["clipId": .string(UUID().uuidString), "project": .bool(true)]),
            "effect": .string("volume"),
            "params": .object(["volume": .number(1)]),
        ], isPhoto: false)
        guard case .failure = missing else { return XCTFail("expected a rejected target") }

        let apply = RegistryEffectPlanner.plan(tool: "apply_effect", arguments: [
            "target": .object(["trackId": .string(trackID.uuidString)]),
            "effect": .string("volume"),
            "params": .object(["volume": .number(0.2)]),
        ], isPhoto: false)
        guard case .command(let command) = apply else { return XCTFail("expected a command") }
        _ = try session.perform(command)
        XCTAssertEqual(session.project.audioTracks[0].gain, 0.2, accuracy: 0.001)
        XCTAssertTrue(session.undo())
        XCTAssertEqual(session.project.audioTracks[0].gain, 1, accuracy: 0.001)
        XCTAssertTrue(session.redo())
        XCTAssertEqual(session.project.audioTracks[0].gain, 0.2, accuracy: 0.001)
    }

    func testRangedBrightnessIsSkippedOutsideTheWindow() {
        let gray = CIImage(color: CIColor(red: 0.4, green: 0.4, blue: 0.4)).cropped(to: CGRect(x: 0, y: 0, width: 4, height: 4))
        let plain = FrameRenderer(ops: [], sourceSize: CGSize(width: 4, height: 4))
        let ranged = FrameRenderer(
            ops: [.colorControls(brightness: 1, contrast: 1, saturation: 1)],
            sourceSize: CGSize(width: 4, height: 4),
            windows: [1..<2]
        )
        let before = sample(plain.apply(to: gray, time: 0))
        let outside = sample(ranged.apply(to: gray, time: 0))
        XCTAssertEqual(outside.0, before.0)
        XCTAssertEqual(outside.1, before.1)
        XCTAssertEqual(outside.2, before.2)
        XCTAssertGreaterThan(sample(ranged.apply(to: gray, time: 1.5)).0, before.0 + 20)
    }

    private func project(clip clipID: UUID) -> EditorProject {
        let asset = MediaAsset(
            id: UUID(), relativePath: "Media/clip.mov", name: "clip.mov", mediaType: .video,
            duration: .seconds(10), naturalSize: CodableSize(width: 100, height: 100),
            preferredTransform: .identity, nominalFrameRate: 30, hasAudio: true)
        var project = EditorProject(name: "Effects", canvas: MediaProbe.defaultCanvas(for: [asset]))
        project.assets = [asset]
        project.videoClips = [VideoClip(
            id: clipID, assetID: asset.id, sourceStart: .seconds(0), sourceEnd: .seconds(10),
            originalAudioEnabled: true)]
        return project
    }

    private func sample(_ image: CIImage) -> (Int, Int, Int) {
        let context = CIContext()
        var bytes = [UInt8](repeating: 0, count: 4)
        context.render(
            image, toBitmap: &bytes, rowBytes: 4,
            bounds: CGRect(x: 0, y: 0, width: 1, height: 1),
            format: .RGBA8, colorSpace: CGColorSpaceCreateDeviceRGB())
        return (Int(bytes[0]), Int(bytes[1]), Int(bytes[2]))
    }
}
