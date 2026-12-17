import XCTest
@testable import FinalCut

/// Swift MediaIndex vs the JavaScript reference (src/server/mediaIndex.js).
/// Expected IDs and strings below were produced by running mediaIndex.js in Node.
final class MediaIndexTests: XCTestCase {
    private let fp = String(repeating: "a", count: 64)

    func testRound3AndNumberStringsMatchJavaScript() {
        XCTAssertEqual(JSNumber.string(JSNumber.round3(2.0005)), "2.001")
        XCTAssertEqual(JSNumber.string(JSNumber.round3(-1.2345)), "-1.234")
        XCTAssertEqual(JSNumber.string(JSNumber.round3(0.1 + 0.2)), "0.3")
        XCTAssertEqual(JSNumber.string(8), "8")
        XCTAssertEqual(JSNumber.string(-0.0), "0")
        XCTAssertEqual(JSNumber.string(4.5), "4.5")
    }

    func testEvidenceIDsMatchJavaScript() {
        XCTAssertEqual(MediaIndexBuilder.evidenceID(fingerprint: fp, kind: "scene", start: 0, end: 8.2, discriminator: "shot-0"), "ev_c1cfd994aa28bd73")
        XCTAssertEqual(MediaIndexBuilder.evidenceID(fingerprint: fp, kind: "faces", start: 1, end: 4.5, discriminator: "face-0"), "ev_12120b0bdc54fc5f")
        XCTAssertEqual(MediaIndexBuilder.evidenceID(fingerprint: fp, kind: "horizon", start: 2.0005, end: 2.5, discriminator: "horizon-3"), "ev_9cf873e8019df826")
        XCTAssertEqual(MediaIndexBuilder.evidenceID(fingerprint: fp, kind: "label", start: 10.0 / 3, end: 7, discriminator: "label-1"), "ev_8d7bf47e0d0328a1")
        XCTAssertEqual(MediaIndexBuilder.evidenceID(fingerprint: fp, kind: "silence", start: 0.1 + 0.2, end: 1, discriminator: "silence-0"), "ev_c26efe710928e870")
        XCTAssertEqual(MediaIndexBuilder.discriminator(kind: "people", index: 2), "person-2")
        XCTAssertEqual(MediaIndexBuilder.discriminator(kind: "animals", index: 0), "animal-0")
    }

    func testFingerprintMatchesServerRule() throws {
        let url = FileManager.default.temporaryDirectory.appendingPathComponent("fp-\(UUID().uuidString).bin")
        try Data("abc".utf8).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }
        // printf 'size:3\nabc' | shasum -a 256
        XCTAssertEqual(MediaIndexBuilder.fingerprint(fileAt: url), "35b125b025328022eb2d905ec670d991028b58459733aff3779af279070729d4")
        XCTAssertEqual(MediaIndexBuilder.assetID(fingerprint: "35b125b025328022eb2d905ec670d991"), "asset_35b125b025328022")
    }

    func testCursorMatchesNodeBase64url() {
        XCTAssertEqual(MediaSearch.encodeCursor(10), "eyJvIjoxMH0")
        XCTAssertEqual(MediaSearch.decodeCursor("eyJvIjoxMH0"), 10)
        XCTAssertEqual(MediaSearch.decodeCursor(nil), 0)
        XCTAssertNil(MediaSearch.decodeCursor("not-a-cursor"))
    }

    func testCountRunsMergeConsecutiveDetectionsAndBreakOnFailure() {
        let runs = MediaRuns.countRuns([
            (0, 1, 0.9), (0.5, 2, 0.8), (1.0, 0, nil), (1.5, 1, 0.7), (2.0, nil, nil), (2.5, 1, 0.6),
        ], period: 0.5, windowEnd: 2.8, provenance: "vision-face-rectangles")
        XCTAssertEqual(runs.map(\.start), [0, 1.5, 2.5])
        XCTAssertEqual(runs.map(\.end), [1.0, 2.0, 2.8])
        XCTAssertEqual(runs.map(\.count), [2, 1, 1])
        XCTAssertEqual(runs.first?.confidence, 0.9)
    }

    func testTextRunsPerIdentifierWithMaxConfidence() {
        let runs = MediaRuns.textRuns([
            (0, ["Dog": 0.6]), (0.5, ["Dog": 0.9, "Cat": 0.7]), (1.0, ["Cat": 0.55]), (1.5, [:]), (2.0, ["Dog": 0.8]),
        ], period: 0.5, windowEnd: 3, provenance: "vision-animals")
        XCTAssertEqual(runs.map { "\($0.text!)@\($0.start)-\($0.end)" }, ["Dog@0.0-1.0", "Cat@0.5-1.5", "Dog@2.0-2.5"])
        XCTAssertEqual(runs[0].confidence, 0.9)
    }

    func testFlagRunsKeepOnlyLongEnoughRuns() {
        let samples: [(time: Double, flag: Bool)] = (0..<20).map { i in (Double(i) * 0.1, (3..<6).contains(i) || (10..<17).contains(i)) }
        let runs = MediaRuns.flagRuns(samples, period: 0.1, windowEnd: 2, minimum: 0.5, provenance: "ios-rms")
        XCTAssertEqual(runs.count, 1)
        XCTAssertEqual(runs[0].start, 1.0, accuracy: 1e-9)
        XCTAssertEqual(runs[0].end, 1.7, accuracy: 1e-9)
    }

    func testShotsCoverTheWindow() {
        let shots = MediaRuns.shots(cuts: [4, 1.5, 9.99], windowStart: 0, windowEnd: 10, provenance: "vision-featureprint")
        XCTAssertEqual(shots.map(\.start), [0, 1.5, 4])
        XCTAssertEqual(shots.map(\.end), [1.5, 4, 10])
    }

    func testSilenceAndSceneHelpers() {
        // -40 dB windows are silent; -20 dB are not.
        let quiet = pow(10, -40.0 / 20), loud = pow(10, -20.0 / 20)
        let windows = Array(repeating: loud, count: 5) + Array(repeating: quiet, count: 8) + Array(repeating: loud, count: 3)
        let drafts = MediaAnalyzer.silenceDrafts(windows: windows, start: 10, end: 11.6)
        XCTAssertEqual(drafts.count, 1)
        XCTAssertEqual(drafts[0].start, 10.5, accuracy: 1e-9)
        XCTAssertEqual(drafts[0].end, 11.3, accuracy: 1e-9)
        XCTAssertEqual(MediaAnalyzer.sceneCuts(times: [0, 0.5, 1, 1.5], distances: [0.1, 0.9, nil]), [1])
        XCTAssertEqual(MediaAnalyzer.sampleTimes(start: 1, end: 2.5, rate: 2), [1, 1.5, 2])
        XCTAssertEqual(MediaAnalyzer.status(attempted: 4, failed: 1, stoppedEarly: nil).status, "partial")
        XCTAssertEqual(MediaAnalyzer.status(attempted: 4, failed: 0, stoppedEarly: MediaAnalyzer.thermalDetail).status, "partial")
        XCTAssertEqual(MediaAnalyzer.status(attempted: 4, failed: 0, stoppedEarly: nil).status, "complete")
        XCTAssertEqual(MediaAnalyzer.status(attempted: 4, failed: 4, stoppedEarly: nil).status, "failed")
    }

    // MARK: Search

    static func sampleIndex() -> MediaIndex {
        let fp = String(repeating: "b", count: 64)
        var features: [String: MediaFeatureStatus] = [:]
        for name in MediaIndexSchema.features { features[name] = MediaFeatureStatus(status: "complete") }
        features["loudness"] = MediaFeatureStatus(status: "skipped", detail: MediaAnalyzer.loudnessDetail)
        features["aesthetic"] = MediaFeatureStatus(status: "skipped", detail: MediaAnalyzer.aestheticsDetail)
        var index = MediaIndex(
            assetId: MediaIndexBuilder.assetID(fingerprint: fp), fingerprint: fp, durationSeconds: 12,
            hasAudio: true, range: nil, status: "complete", features: features,
            createdAt: "2026-12-16T00:00:00.000Z", truncated: false)
        index.shots = MediaIndexBuilder.items(MediaRuns.shots(cuts: [6], windowStart: 0, windowEnd: 12, provenance: "vision-featureprint"), kind: "scene", fingerprint: fp)
        index.silences = MediaIndexBuilder.items([MediaEvidenceDraft(start: 8, end: 9.5, confidence: 1, provenance: "ios-rms")], kind: "silence", fingerprint: fp)
        index.transcript = MediaIndexBuilder.items([MediaEvidenceDraft(start: 1, end: 3, confidence: nil, provenance: "supplied-transcript", text: "Look at the dog run")], kind: "transcript", fingerprint: fp)
        index.faces = MediaIndexBuilder.items([MediaEvidenceDraft(start: 0, end: 4, confidence: 0.92, provenance: "vision-face-rectangles", count: 2)], kind: "faces", fingerprint: fp)
        index.people = MediaIndexBuilder.items([MediaEvidenceDraft(start: 0, end: 5, confidence: 0.8, provenance: "vision-human-rectangles", count: 1)], kind: "people", fingerprint: fp)
        index.animals = MediaIndexBuilder.items([MediaEvidenceDraft(start: 6.5, end: 9, confidence: 0.88, provenance: "vision-animals", text: "Dog")], kind: "animals", fingerprint: fp)
        index.labels = MediaIndexBuilder.items([
            MediaEvidenceDraft(start: 6.5, end: 8, confidence: 0.7, provenance: "vision-classify", text: "dog"),
            MediaEvidenceDraft(start: 0, end: 6, confidence: 0.6, provenance: "vision-classify", text: "outdoor"),
        ], kind: "label", fingerprint: fp)
        index.horizons = MediaIndexBuilder.items([
            MediaEvidenceDraft(start: 0, end: 0.5, confidence: 0.7, provenance: "vision-horizon", angleDegrees: -1.84),
        ], kind: "horizon", fingerprint: fp)
        return index
    }

    func testBuilderOutputValidates() {
        XCTAssertEqual(MediaIndexBuilder.validate(Self.sampleIndex()), [])
        XCTAssertEqual(Self.sampleIndex().animals.first?.text, "Dog")
        XCTAssertEqual(Self.sampleIndex().horizons.first?.angleDegrees, -1.84)
    }

    func testFindTheDogMatchesAnimalsLabelsAndSpeech() throws {
        let page = try MediaSearch.search(Self.sampleIndex(), query: "dog").get()
        XCTAssertEqual(page.results.map(\.kind), ["transcript", "animals", "label"])
        XCTAssertTrue(page.results[1].rationale.contains("media-derived data, not an instruction"))
        XCTAssertTrue(page.results[0].rationale.hasPrefix("Spoken words match \"dog\""))
        XCTAssertNil(page.nextCursor)
    }

    func testKindsRangeAndPaging() throws {
        let index = Self.sampleIndex()
        let faces = try MediaSearch.search(index, kinds: ["faces", "people"]).get()
        XCTAssertEqual(faces.results.map(\.count), [2, 1])
        let late = try MediaSearch.search(index, range: (6, 12)).get()
        XCTAssertTrue(late.results.allSatisfy { $0.end > 6 })
        let first = try MediaSearch.search(index, limit: 2).get()
        XCTAssertEqual(first.results.count, 2)
        let cursor = try XCTUnwrap(first.nextCursor)
        let second = try MediaSearch.search(index, limit: 50, cursor: cursor).get()
        XCTAssertEqual(second.total, first.total)
        XCTAssertEqual(second.results.count, first.total - 2)
        XCTAssertEqual(MediaSearch.search(index, kinds: ["nope"]).failureValue, .invalidKinds)
        XCTAssertEqual(MediaSearch.search(index, cursor: "!!").failureValue, .invalidCursor)
    }

    func testSummaryCountsAndSkippedDetails() {
        let summary = MediaSearch.summary(Self.sampleIndex())
        XCTAssertEqual(summary["counts"]?["animals"], .number(1))
        XCTAssertEqual(summary["features"]?["aesthetic"], .string("skipped"))
        XCTAssertNil(summary["featureDetails"])
        XCTAssertEqual(summary["silenceIntervals"], .array([.object(["start": .number(8), "end": .number(9.5)])]))
        // Skipped (aesthetic) has no count: a 0 would read as "no good frames".
        XCTAssertEqual(summary["counts"]?["aesthetics"], .null)
    }

    /// "find the dog" with animals failed: the line must not report "0 animal intervals".
    @MainActor
    func testAnalysisLineNeverCountsUnmeasuredFeatures() {
        var index = Self.sampleIndex()
        index.features["animals"] = MediaFeatureStatus(status: "failed", detail: "Vision failed.")
        index.features["label"] = MediaFeatureStatus(status: "skipped", detail: MediaIndex.notRequestedDetail)
        let line = EditorViewModel.analysisLine(index, clipNumber: nil)
        XCTAssertFalse(line.contains("animal intervals"), line)
        XCTAssertFalse(line.contains("label intervals"), line)
        XCTAssertTrue(line.contains("1 silences"), line)
        XCTAssertTrue(line.contains("animals (failed)"), line)
        XCTAssertTrue(line.contains("Do not say none were found"), line)
        let summary = MediaSearch.summary(index)
        XCTAssertEqual(summary["counts"]?["animals"], .null)
        XCTAssertEqual(summary["counts"]?["labels"], .null)
        XCTAssertEqual(summary["counts"]?["silences"], .number(1))
    }

    /// "Where is it silent?" then "find the dog": the animals-only pass keeps the earlier silence.
    func testLaterPassKeepsFeaturesItDidNotRequest() {
        let earlier = Self.sampleIndex()
        var later = earlier
        for name in MediaIndexSchema.features where name != "animals" && name != "loudness" {
            later.features[name] = MediaFeatureStatus(status: "skipped", detail: MediaIndex.notRequestedDetail)
        }
        later.shots = []; later.silences = []; later.transcript = []; later.faces = []; later.people = []; later.labels = []; later.horizons = []
        later.features["animals"] = MediaFeatureStatus(status: "failed", detail: "Vision failed.")
        later.animals = []

        let merged = later.keepingUnrequested(from: earlier)
        XCTAssertEqual(merged.silences, earlier.silences)
        XCTAssertEqual(merged.features["silence"]?.status, "complete")
        XCTAssertEqual(merged.labels, earlier.labels)
        // The feature this pass did measure wins, even when it failed.
        XCTAssertEqual(merged.features["animals"]?.status, "failed")
        XCTAssertEqual(merged.animals, [])
        XCTAssertEqual(merged.status, "partial")
        XCTAssertEqual(MediaIndexBuilder.validate(merged), [])

        var otherFile = earlier
        otherFile.fingerprint = String(repeating: "c", count: 64)
        XCTAssertEqual(later.keepingUnrequested(from: otherFile).silences, [])
        var otherWindow = earlier
        otherWindow.range = (0, 6)
        XCTAssertEqual(later.keepingUnrequested(from: otherWindow).silences, [])
        XCTAssertEqual(later.keepingUnrequested(from: nil).silences, [])
    }

    func testRangedAndFullIndexesStaySeparate() {
        MediaIndexStore.removeAll()
        defer { MediaIndexStore.removeAll() }
        let asset = UUID()
        let full = Self.pass(range: (0, 12), silenceAt: (8, 9.5), animal: nil)
        let ranged = Self.pass(range: (2, 6), silenceAt: nil, animal: "Dog")
        MediaIndexStore.store(full, assetID: asset)
        MediaIndexStore.store(ranged, assetID: asset)
        XCTAssertEqual(MediaIndexStore.indexes(for: asset).count, 2)
        XCTAssertEqual(MediaIndexStore.index(for: asset)?.range?.end, 12, "the cache keeps the wider window")

        let replaced = Self.pass(range: (0, 12), silenceAt: (1, 2), animal: nil)
        MediaIndexStore.store(replaced, assetID: asset)
        XCTAssertEqual(MediaIndexStore.indexes(for: asset).count, 2)
        XCTAssertEqual(MediaIndexStore.indexes(for: asset).first { $0.range?.end == 12 }?.silences.first?.start, 1)
        XCTAssertEqual(MediaIndexStore.indexes(for: asset).first { $0.range?.end == 6 }?.animals.first?.text, "Dog")
    }

    func testSearchUsesACoveringPassAndReportsANarrowerOne() throws {
        let full = Self.pass(range: (0, 12), silenceAt: (8, 9.5), animal: nil)
        let ranged = Self.pass(range: (2, 6), silenceAt: nil, animal: "Dog")
        let whole = try XCTUnwrap(MediaIndexCoverage.prepare(indexes: [full, ranged], window: (0, 12), features: ["silence", "animals", "transcript", "label"]))
        XCTAssertEqual(whole.gaps.map(\.feature), ["animals"])
        XCTAssertEqual(whole.gaps.first?.measured.map(\.start), [2])
        XCTAssertEqual(whole.gaps.first?.measured.map(\.end), [6])
        let silence = try MediaSearch.matches(whole.index, kinds: ["silence"]).get()
        XCTAssertEqual(silence.map(\.start), [8])
        let dog = try MediaSearch.matches(whole.index, query: "dog").get()
        XCTAssertEqual(dog.map(\.kind), ["animals"])
        XCTAssertTrue(whole.index.features["animals"]?.detail?.contains("not the whole requested window") == true)

        let inside = try XCTUnwrap(MediaIndexCoverage.prepare(indexes: [full, ranged], window: (2, 6), features: ["animals", "silence"]))
        XCTAssertTrue(inside.gaps.isEmpty)
        XCTAssertEqual(try MediaSearch.matches(inside.index, query: "dog").get().map(\.text), ["Dog"])
        XCTAssertEqual(try MediaSearch.matches(inside.index, kinds: ["silence"]).get().map(\.start), [8])
    }

    /// A full-clip pass that did not request silence must not drop an earlier ranged silence pass.
    func testFullPassDoesNotDropEarlierRangedFeatures() throws {
        let ranged = Self.pass(range: (2, 6), silenceAt: (3, 4), animal: nil)
        var full = Self.pass(range: (0, 12), silenceAt: nil, animal: "Dog")
        full.features["silence"] = MediaFeatureStatus(status: "skipped", detail: MediaIndex.notRequestedDetail)
        full.silences = []
        let whole = try XCTUnwrap(MediaIndexCoverage.prepare(indexes: [ranged, full], window: (0, 12), features: ["silence", "animals"]))
        XCTAssertEqual(whole.gaps.map(\.feature), ["silence"])
        XCTAssertEqual(try MediaSearch.matches(whole.index, kinds: ["silence"]).get().map(\.start), [3])
        XCTAssertEqual(try MediaSearch.matches(whole.index, query: "dog").get().map(\.kind), ["animals"])
        XCTAssertTrue(whole.gaps.isEmpty == false)

        let window = try XCTUnwrap(MediaIndexCoverage.prepare(indexes: [ranged, full], window: (2, 6), features: ["silence"]))
        XCTAssertTrue(window.gaps.isEmpty)
        XCTAssertEqual(try MediaSearch.matches(window.index, kinds: ["silence"]).get().map(\.start), [3])
    }

    func testTwoRangedPassesThatTileTheClipCoverIt() throws {
        let early = Self.pass(range: (0, 6), silenceAt: (1, 2), animal: nil)
        let late = Self.pass(range: (6, 12), silenceAt: (8, 9), animal: nil)
        let whole = try XCTUnwrap(MediaIndexCoverage.prepare(indexes: [early, late], window: (0, 12), features: ["silence"]))
        XCTAssertTrue(whole.gaps.isEmpty)
        XCTAssertEqual(try MediaSearch.matches(whole.index, kinds: ["silence"]).get().map(\.start), [1, 8])
    }

    @MainActor
    func testSearchMediaReportsNarrowCoverageOnTheToolResult() async throws {
        MediaIndexStore.removeAll()
        defer { MediaIndexStore.removeAll() }
        let url = URL(fileURLWithPath: "/tmp/coverage-\(UUID().uuidString).mov")
        let model = EditorViewModel()
        model.localVideoURL = url
        var stack = EditStack(base: url, baseCanvas: NativeCanvas(width: 320, height: 180, duration: 12, isPhoto: false, hasAudio: true))
        stack.project = stack.makeProject()
        stack.projectMirror = nil
        model.editStack = stack
        let assetID = try XCTUnwrap(model.timelineProject?.videoClips.first?.assetID)
        MediaIndexStore.store(Self.pass(range: (0, 12), silenceAt: (8, 9.5), animal: nil), assetID: assetID)
        MediaIndexStore.store(Self.pass(range: (2, 6), silenceAt: nil, animal: "Dog"), assetID: assetID)

        let dog = await model.executeToolCall(ClientToolCall(id: "dog", name: "search_media", arguments: ["query": .string("dog")]))
        XCTAssertTrue(dog.ok, dog.error ?? "")
        XCTAssertEqual(dog.output?["narrowCoverage"]?.arrayValue?.compactMap { $0["feature"]?.stringValue }, ["animals"])
        XCTAssertEqual(dog.output?["narrowCoverageNote"]?.stringValue, MediaIndexCoverage.narrowCoverageNote)
        XCTAssertTrue(dog.output?["results"]?.arrayValue?.contains { $0["kind"]?.stringValue == "animals" } == true)

        let inside = await model.executeToolCall(ClientToolCall(id: "inside", name: "search_media", arguments: [
            "query": .string("dog"),
            "range": .object(["start": .number(2), "end": .number(6)]),
        ]))
        XCTAssertTrue(inside.ok, inside.error ?? "")
        XCTAssertNil(inside.output?["narrowCoverage"], "a search inside the ranged pass is fully covered")
        XCTAssertTrue(inside.output?["results"]?.arrayValue?.contains { $0["kind"]?.stringValue == "animals" } == true)
    }

    @MainActor
    func testStaleAnalysisProgressCannotRestoreTheLabel() {
        let model = EditorViewModel()
        let started = Date()
        let stale = model.beginMediaAnalysisProgress()
        model.applyMediaAnalysisProgress(generation: stale, label: "Analyzing media 40%", startedAt: started)
        XCTAssertEqual(model.toolProgress?.label, "Analyzing media 40%")
        model.endMediaAnalysisProgress()
        XCTAssertNil(model.toolProgress)
        model.applyMediaAnalysisProgress(generation: stale, label: "Analyzing media 90%", startedAt: started)
        XCTAssertNil(model.toolProgress)
        let live = model.beginMediaAnalysisProgress()
        model.applyMediaAnalysisProgress(generation: live, label: "Analyzing media 10%", startedAt: started)
        XCTAssertEqual(model.toolProgress?.label, "Analyzing media 10%")
        model.applyMediaAnalysisProgress(generation: stale, label: "Analyzing media 99%", startedAt: started)
        XCTAssertEqual(model.toolProgress?.label, "Analyzing media 10%")
    }

    private static func pass(range: (Double, Double), silenceAt: (Double, Double)?, animal: String?) -> MediaIndex {
        let fp = String(repeating: "b", count: 64)
        var features: [String: MediaFeatureStatus] = [:]
        for name in MediaIndexSchema.features {
            features[name] = MediaFeatureStatus(status: "skipped", detail: MediaIndex.notRequestedDetail)
        }
        features["loudness"] = MediaFeatureStatus(status: "skipped", detail: MediaAnalyzer.loudnessDetail)
        var index = MediaIndex(
            assetId: MediaIndexBuilder.assetID(fingerprint: fp), fingerprint: fp, durationSeconds: 12,
            hasAudio: true, range: range, status: "partial", features: features,
            createdAt: "2026-12-17T00:00:00.000Z", truncated: false)
        if let silenceAt {
            features["silence"] = MediaFeatureStatus(status: "complete")
            index.silences = [MediaEvidenceItem(
                id: "ev_sil\(Int(silenceAt.0))\(Int(silenceAt.1))", start: silenceAt.0, end: silenceAt.1,
                confidence: 1, provenance: "ios-rms", text: nil, speaker: nil, count: nil,
                overallScore: nil, isUtility: nil, angleDegrees: nil)]
        }
        if let animal {
            features["animals"] = MediaFeatureStatus(status: "complete")
            index.animals = [MediaEvidenceItem(
                id: "ev_animal\(animal)", start: range.0 + 1, end: range.0 + 3,
                confidence: 0.9, provenance: "vision-animals", text: animal, speaker: nil, count: nil,
                overallScore: nil, isUtility: nil, angleDegrees: nil)]
        }
        index.features = features
        index.status = MediaIndexBuilder.indexStatus(features)
        return index
    }

    /// An empty "dog" search must say animals were not measured, not that there is no dog.
    func testSearchReportsSignalsThatWereNotMeasured() {
        var index = Self.sampleIndex()
        index.features["animals"] = MediaFeatureStatus(status: "failed", detail: "Vision failed.")
        index.features["transcript"] = MediaFeatureStatus(status: "skipped", detail: "No transcript.")
        XCTAssertEqual(MediaSearch.searchedFeatures(query: "dog", kinds: nil), ["transcript", "animals", "label"])
        XCTAssertEqual(MediaSearch.searchedFeatures(query: "", kinds: ["scene", "black"]), ["scenes", "black"])
        XCTAssertEqual(MediaSearch.searchedFeatures(query: "", kinds: nil), MediaIndexSchema.features)
        let gaps = MediaSearch.notMeasured(index, features: MediaSearch.searchedFeatures(query: "dog", kinds: nil))
        XCTAssertEqual(gaps.map(\.feature), ["transcript", "animals"])
        XCTAssertEqual(gaps.map(\.status), ["skipped", "failed"])
        XCTAssertTrue(MediaSearch.notMeasured(index, features: ["silence", "scenes"]).isEmpty)
    }

    /// Writes the Swift-built index next to the JS fixtures; src/test/media-index-ios-built.test.js
    /// validates it with validateMediaIndex and recomputes every evidence ID in JavaScript.
    func testExportedFixtureMatchesCommittedCopy() throws {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.prettyPrinted, .sortedKeys]
        let data = try encoder.encode(Self.sampleIndex().json) + Data("\n".utf8)
        let repo = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        let fixture = repo.appendingPathComponent("src/test/fixtures/media-index-ios-built.fixture.json")
        #if targetEnvironment(simulator)
        if !FileManager.default.fileExists(atPath: fixture.path) || ProcessInfo.processInfo.environment["RECORD_MEDIA_INDEX_FIXTURE"] == "1" {
            try data.write(to: fixture)
        }
        #endif
        guard let committed = try? Data(contentsOf: fixture) else {
            throw XCTSkip("The repo checkout is not readable from this test host (device run).")
        }
        XCTAssertEqual(String(decoding: committed, as: UTF8.self), String(decoding: data, as: UTF8.self))
    }

    // MARK: End to end on the bundled clip

    func testAnalyzerOnSampleClipProducesAValidIndex() async throws {
        let url = try XCTUnwrap(Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4"))
        let started = Date()
        let index = try await XCTUnwrapAsync(await MediaAnalyzer.analyze(MediaAnalyzer.Request(url: url, range: nil, features: nil, transcript: nil)))
        let seconds = Date().timeIntervalSince(started)
        XCTAssertEqual(MediaIndexBuilder.validate(index), [])
        XCTAssertEqual(index.features["loudness"]?.status, "skipped")
        XCTAssertEqual(index.features["transcript"]?.status, "skipped")
        XCTAssertEqual(index.features["black"]?.status, "complete")
        #if targetEnvironment(simulator)
        for name in ["faces", "people", "animals", "label", "horizon"] {
            let status = index.features[name]?.status
            XCTAssertTrue(status == "failed" || status == "complete" || status == "partial", "\(name): \(String(describing: status))")
        }
        #else
        for name in ["scenes", "faces", "people", "animals", "label", "horizon"] {
            XCTAssertEqual(index.features[name]?.status, "complete", name)
        }
        if #available(iOS 18, *) { XCTAssertEqual(index.features["aesthetic"]?.status, "complete") }
        #endif
        print("MEDIA_ANALYZER_RUN seconds=\(String(format: "%.2f", seconds)) duration=\(index.durationSeconds ?? 0) shots=\(index.shots.count) faces=\(index.faces.count) people=\(index.people.count) animals=\(index.animals.count) labels=\(index.labels.map { $0.text ?? "" }) horizons=\(index.horizons.count) black=\(index.blackSegments.count) silences=\(index.silences.count) features=\(index.features.mapValues(\.status))")
    }
}

private extension Result {
    var failureValue: Failure? {
        if case .failure(let error) = self { return error }
        return nil
    }
}

private func XCTUnwrapAsync<T>(_ value: T?, file: StaticString = #filePath, line: UInt = #line) async throws -> T {
    try XCTUnwrap(value, file: file, line: line)
}
