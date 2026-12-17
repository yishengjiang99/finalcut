import AVFoundation
import CoreGraphics
import ImageIO
import Vision
import Foundation

/// Face boxes for `segment` blur_faces / pixelate_faces (ON_DEVICE_TOOLS.md §5.2).
/// Detection runs every `detectInterval` (3 frames at 30 fps); `VNTrackObjectRequest`
/// moves each box in between. A box whose tracking confidence drops keeps its last
/// position, and a face stays hidden for `hold` seconds after it was last confirmed,
/// so a missed frame never reveals it. Boxes are Vision-normalized (0...1, lower-left origin).
/// Pure bookkeeping: `SegmentSession` feeds it detections and tracking results.
struct FaceTracks: Equatable, Sendable {
    static let detectInterval = 0.1
    static let hold = 0.5
    static let matchIoU: CGFloat = 0.3
    static let minTrackConfidence: Float = 0.3
    /// keep = largest_face switches the kept face only when another is this much larger.
    static let keepSwitchRatio: CGFloat = 1.3
    /// A jump this large (or any step backwards) is a seek: tracks start over.
    static let seekGap = 1.0

    struct Track: Equatable, Sendable {
        var id: Int
        var box: CGRect
        var lastConfirmed: Double
        /// True when the Vision tracker must be re-seeded from `box` (new or re-detected).
        var needsSeed: Bool
    }

    private(set) var tracks: [Track] = []
    private(set) var lastDetect: Double = -1
    private(set) var lastTime: Double = -1
    private(set) var keptID: Int?
    private var nextID = 0

    /// Starts over on a seek. Returns true when the caller should run detection on this frame.
    mutating func begin(time: Double) -> Bool {
        if lastTime >= 0, time + 0.001 < lastTime || time - lastTime > Self.seekGap {
            tracks = []
            lastDetect = -1
            keptID = nil
        }
        lastTime = time
        return lastDetect < 0 || time - lastDetect >= Self.detectInterval - 0.0001
    }

    /// Detections replace matched boxes (IoU ≥ 0.3, greedy by overlap) and start new tracks.
    /// Unmatched tracks keep their last box until the hold expires.
    mutating func ingest(detections: [CGRect], time: Double) {
        lastDetect = time
        var unmatched = Set(tracks.indices)
        var pairs: [(track: Int, detection: Int, iou: CGFloat)] = []
        for (t, track) in tracks.enumerated() {
            for (d, box) in detections.enumerated() {
                let overlap = Self.iou(track.box, box)
                if overlap >= Self.matchIoU { pairs.append((t, d, overlap)) }
            }
        }
        var usedDetections = Set<Int>()
        for pair in pairs.sorted(by: { $0.iou > $1.iou }) where unmatched.contains(pair.track) && !usedDetections.contains(pair.detection) {
            tracks[pair.track].box = detections[pair.detection]
            tracks[pair.track].lastConfirmed = time
            tracks[pair.track].needsSeed = true
            unmatched.remove(pair.track)
            usedDetections.insert(pair.detection)
        }
        for (d, box) in detections.enumerated() where !usedDetections.contains(d) {
            tracks.append(Track(id: nextID, box: box, lastConfirmed: time, needsSeed: true))
            nextID += 1
        }
    }

    /// Tracker output for one track. Low confidence keeps the last box and does not refresh the hold.
    mutating func ingest(trackID: Int, box: CGRect?, confidence: Float, time: Double) {
        guard let i = tracks.firstIndex(where: { $0.id == trackID }) else { return }
        tracks[i].needsSeed = false
        guard let box, confidence >= Self.minTrackConfidence else { return }
        tracks[i].box = box
        tracks[i].lastConfirmed = time
    }

    /// Drops faces not confirmed within `hold`, then returns the boxes to hide.
    /// keep = "largest_face" leaves the largest track sharp, with hysteresis so the kept
    /// face does not flicker between two similar faces.
    mutating func boxesToHide(time: Double, keep: String?) -> [CGRect] {
        tracks.removeAll { time - $0.lastConfirmed > Self.hold + 0.0001 }
        guard keep == "largest_face", !tracks.isEmpty else {
            keptID = nil
            return tracks.map(\.box)
        }
        let largest = tracks.max { Self.area($0.box) < Self.area($1.box) }!
        if let kept = keptID, let current = tracks.first(where: { $0.id == kept }),
           Self.area(current.box) * Self.keepSwitchRatio >= Self.area(largest.box) {
            // Keep the current face.
        } else {
            keptID = largest.id
        }
        return tracks.filter { $0.id != keptID }.map(\.box)
    }

    static func area(_ r: CGRect) -> CGFloat { max(0, r.width) * max(0, r.height) }

    static func iou(_ a: CGRect, _ b: CGRect) -> CGFloat {
        let inter = a.intersection(b)
        guard !inter.isNull, !inter.isEmpty else { return 0 }
        let union = area(a) + area(b) - area(inter)
        return union > 0 ? area(inter) / union : 0
    }
}

/// Whether `segment` blur_faces / pixelate_faces will have anything to hide. The blur itself is
/// drawn later, frame by frame, so without this the result could only say "applied" and the
/// model would tell the user faces were blurred in a video that has none. Samples a few frames
/// of the picture before the blur; counts are measured, or the check reports it did not run.
enum FacePresence {
    static let sampleCount = 8
    static let longSide: CGFloat = 512

    struct Check: Equatable, Sendable {
        var framesSampled: Int
        var framesChecked: Int
        var framesWithFaces: Int
        var maxFacesInAFrame: Int
    }

    /// Faces in one frame, or nil when Vision could not run on it.
    static func faceCount(_ image: CGImage) -> Int? {
        let request = VNDetectFaceRectanglesRequest()
        do { try VNImageRequestHandler(cgImage: image, options: [:]).perform([request]) } catch { return nil }
        return request.results?.count ?? 0
    }

    static func tally(_ counts: [Int?]) -> Check {
        let checked = counts.compactMap { $0 }
        return Check(framesSampled: counts.count, framesChecked: checked.count,
                     framesWithFaces: checked.filter { $0 > 0 }.count, maxFacesInAFrame: checked.max() ?? 0)
    }

    /// Sample times spread across `windows` only, so a blur on one clip or a range
    /// is judged from the picture that blur will cover.
    static func sampleTimes(in windows: [(start: Double, end: Double)], count: Int = sampleCount) -> [Double] {
        let spans = windows.filter { $0.end - $0.start > 0.001 }.sorted { $0.start < $1.start }
        let total = spans.reduce(0.0) { $0 + ($1.end - $1.start) }
        guard total > 0, count > 0 else { return [] }
        return (0..<count).map { i in
            var offset = total * (Double(i) + 0.5) / Double(count)
            for (index, span) in spans.enumerated() {
                let length = span.end - span.start
                if offset < length || index == spans.count - 1 {
                    return span.start + min(max(0, offset), max(0, length - 0.0001))
                }
                offset -= length
            }
            return spans[spans.count - 1].start
        }
    }

    /// Project-time windows a face blur will cover: each span clipped to `range`.
    static func projectWindows(spans: [(start: Double, end: Double)], range: EditRange?) -> [(start: Double, end: Double)] {
        spans.compactMap { span in
            let start = max(span.start, range?.start ?? span.start)
            let end = min(span.end, range?.end ?? span.end)
            guard end - start > 0.001 else { return nil }
            return (start, end)
        }
    }

    static func projectWindows(clipIDs: [UUID], project: EditorProject, range: EditRange?) -> [(start: Double, end: Double)] {
        let spans: [(start: Double, end: Double)] = clipIDs.compactMap { id in
            guard let entry = project.layout(for: id) else { return nil }
            return (entry.start.seconds, entry.end.seconds)
        }
        return projectWindows(spans: spans, range: range)
    }

    /// Faces in the composed picture, sampled only inside `windows` (project seconds).
    /// Frame reads and Vision run off the main actor.
    static func check(_ composed: ComposedVideo, windows: [(start: Double, end: Double)]) async -> Check {
        let times = sampleTimes(in: windows)
        guard !times.isEmpty else { return tally([nil]) }
        return await Task.detached(priority: .userInitiated) {
            let generator = composed.makeImageGenerator(maxSize: CGSize(width: longSide, height: longSide))
            let tolerance = CMTime(seconds: 0.1, preferredTimescale: 600)
            generator.requestedTimeToleranceBefore = tolerance
            generator.requestedTimeToleranceAfter = tolerance
            var counts: [Int?] = []
            for time in times {
                let image = try? await generator.image(at: CMTime(seconds: time, preferredTimescale: 600)).image
                counts.append(image.flatMap(faceCount))
            }
            return tally(counts)
        }.value
    }

    static func check(_ composed: ComposedVideo) async -> Check {
        await check(composed, windows: [(0, max(composed.duration, 0))])
    }

    static func check(imageAt url: URL) async -> Check {
        await Task.detached(priority: .userInitiated) {
            guard let source = CGImageSourceCreateWithURL(url as CFURL, nil),
                  let image = CGImageSourceCreateThumbnailAtIndex(source, 0, [
                      kCGImageSourceCreateThumbnailFromImageAlways: true,
                      kCGImageSourceCreateThumbnailWithTransform: true,
                      kCGImageSourceThumbnailMaxPixelSize: longSide,
                  ] as CFDictionary) else { return tally([nil]) }
            return tally([faceCount(image)])
        }.value
    }

    /// The `faceCheck` object for the tool result, with a note the model must follow.
    static func output(_ check: Check, keep: String?) -> JSONValue {
        var out: [String: JSONValue] = ["framesSampled": .number(Double(check.framesSampled))]
        guard check.framesChecked > 0 else {
            out["status"] = .string("not_measured")
            out["note"] = .string("Faces were not checked: face detection could not run (the Simulator does not run Vision, or the frames could not be read). Tell the user the face blur is set and will hide faces where it finds them, but that you could not confirm the video has faces. Do not say faces were blurred.")
            return .object(out)
        }
        out["status"] = .string(check.framesChecked == check.framesSampled ? "measured" : "partial")
        out["framesChecked"] = .number(Double(check.framesChecked))
        out["framesWithFaces"] = .number(Double(check.framesWithFaces))
        out["maxFacesInAFrame"] = .number(Double(check.maxFacesInAFrame))
        if check.framesWithFaces == 0 {
            out["note"] = .string("No faces were found in \(check.framesChecked) sampled frames, so this may change nothing. Tell the user no faces were seen; do not say faces were blurred.")
        } else if keep == "largest_face", check.maxFacesInAFrame <= 1 {
            out["note"] = .string("At most one face was seen in a sampled frame, and keep largest_face leaves that face sharp, so this may blur nothing. Tell the user.")
        }
        return .object(out)
    }
}

/// Which picture `blur_faces` / `pixelate_faces` will hide, matching the clip and
/// range the timeline command applies. Nil when the call is not a face blur.
enum FaceBlurScope {
    struct Target: Equatable, Sendable {
        var keep: String?
        var windows: [(start: Double, end: Double)]
    }

    static func resolve(tool: String, args: [String: JSONValue], project: EditorProject, canvas: NativeCanvas) -> Target? {
        guard tool == "segment",
              case .success(.apply(let op)) = NativeToolParser.plan(tool: tool, arguments: args, canvas: canvas),
              case .segment(let segment) = op,
              segment.action == "blur_faces" || segment.action == "pixelate_faces" else { return nil }
        var parsed: ParsedEditScope
        switch EditTargetParsing.parse(args: args, legacyKey: nil) {
        case .failure:
            return nil
        case .success(let value):
            parsed = value
        }
        if parsed.target == nil {
            guard let fallback = project.selectedClipID ?? project.videoClips.first?.id else { return nil }
            parsed.legacyID = fallback
        }
        guard case .success(let resolved) = EditTargetResolver.resolve(parsed, domain: .video, project: project, omittedMeansAll: false) else {
            return nil
        }
        let windows = FacePresence.projectWindows(clipIDs: resolved.ids, project: project, range: resolved.range)
        guard !windows.isEmpty else { return nil }
        return Target(keep: segment.keep, windows: windows)
    }
}
