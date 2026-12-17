import CoreGraphics
import Foundation

/// Pure horizon-level decision. Vision is not called here, so unit tests run in
/// the simulator (Vision itself is not executed there; see ON_DEVICE_TOOLS §5).
///
/// A clip is sampled at `sampleCount` interior times (one frame for a still).
/// The median finite angle is the measurement. `CIStraightenFilter` receives the
/// negated angle and scales to fill. Below `skipBelowDegrees`, or when no sample
/// returned an angle, the clip is left unchanged — never an estimated tilt.
enum HorizonLevel {
    static let toolName = "level_horizon"
    /// Video samples per clip. Stills use one frame.
    static let sampleCount = 5
    /// Long side of the frame Vision sees, in pixels (ON_DEVICE_TOOLS §5).
    static let analysisLongSide: CGFloat = 512
    /// |median| below this is already level. Exactly 0.5° is applied.
    static let skipBelowDegrees = 0.5
    static let filterName = "CIStraightenFilter"
    static let provenance = "vision-horizon"

    enum SkipReason: String, Equatable, Sendable {
        case noHorizon = "no_horizon"
        case alreadyLevel = "already_level"
    }

    /// `straightenRadians` is the `CIStraightenFilter` `inputAngle` (negated, clamped to ±π).
    enum Outcome: Equatable, Sendable {
        case apply(straightenRadians: Double, measuredDegrees: Double, samples: Int)
        case skipped(SkipReason, measuredDegrees: Double?, samples: Int)
        case failed(String)
    }

    struct FilterMapping: Equatable, Sendable {
        var name: String
        var inputAngle: Double
    }

    /// Negated horizon angle, clamped to the filter's ±π slider (ON_DEVICE_TOOLS §5).
    static func filterMapping(horizonRadians: Double) -> FilterMapping {
        let negated = -horizonRadians
        let clamped = min(.pi, max(-.pi, negated))
        return FilterMapping(name: filterName, inputAngle: clamped.isFinite ? clamped : 0)
    }

    /// Orientation ops that change the horizon of a later straighten. Crop and color do not.
    static func geometryOps(_ ops: [NativeOp]) -> [NativeOp] {
        ops.filter { op in
            switch op {
            case .rotate, .flipHorizontal, .flipVertical, .levelHorizon:
                return true
            default:
                return false
            }
        }
    }

    /// Interior sample times in `[start, end]`. A still or a zero-length window is one time.
    static func sampleTimes(start: Double, end: Double, count: Int = sampleCount) -> [Double] {
        guard start.isFinite else { return [] }
        let safeCount = max(1, count)
        guard end.isFinite, end > start + 0.000_1, safeCount > 1 else { return [start] }
        let span = end - start
        return (0..<safeCount).map { index in
            start + span * (Double(index) + 0.5) / Double(safeCount)
        }
    }

    /// Median of the finite values. Empty or all non-finite is nil (no measurement).
    static func median(_ values: [Double]) -> Double? {
        let finite = values.filter(\.isFinite).sorted()
        guard !finite.isEmpty else { return nil }
        let mid = finite.count / 2
        if finite.count % 2 == 1 { return finite[mid] }
        return (finite[mid - 1] + finite[mid]) / 2
    }

    /// Decide from measured horizon angles in radians. Non-finite samples are dropped.
    static func decide(radians samples: [Double]) -> Outcome {
        let finite = samples.filter(\.isFinite)
        guard let medianRadians = median(finite) else {
            return .skipped(.noHorizon, measuredDegrees: nil, samples: 0)
        }
        let measuredDegrees = medianRadians * 180 / .pi
        if abs(measuredDegrees) < skipBelowDegrees {
            return .skipped(.alreadyLevel, measuredDegrees: measuredDegrees, samples: finite.count)
        }
        let mapping = filterMapping(horizonRadians: medianRadians)
        return .apply(straightenRadians: mapping.inputAngle, measuredDegrees: measuredDegrees, samples: finite.count)
    }

    static func roundDegrees(_ value: Double) -> Double {
        Double(Int((value * 100).rounded())) / 100
    }

    /// Fixed two-decimal degrees, independent of locale.
    static func formatDegrees(_ value: Double) -> String {
        let scaled = Int((value * 100).rounded())
        let sign = scaled < 0 ? "-" : ""
        let magnitude = abs(scaled)
        let frac = magnitude % 100
        return "\(sign)\(magnitude / 100).\(frac < 10 ? "0" : "")\(frac)"
    }

    static func fields(_ outcome: Outcome) -> [String: JSONValue] {
        switch outcome {
        case .apply(let straightenRadians, let measuredDegrees, let samples):
            let measured = roundDegrees(measuredDegrees)
            let straighten = roundDegrees(straightenRadians * 180 / .pi)
            return [
                "status": .string("applied"),
                "measuredDegrees": .number(measured),
                "straightenDegrees": .number(straighten),
                "samples": .number(Double(samples)),
                "filter": .string(filterName),
                "provenance": .string(provenance),
                "detail": .string(
                    "Measured horizon angle \(formatDegrees(measuredDegrees))°. " +
                    "Applied one \(filterName) at \(formatDegrees(straightenRadians * 180 / .pi))° (the negated angle, scaled to fill)."
                ),
            ]
        case .skipped(let reason, let measuredDegrees, let samples):
            var object: [String: JSONValue] = [
                "status": .string("skipped"),
                "reason": .string(reason.rawValue),
                "samples": .number(Double(samples)),
                "provenance": .string(provenance),
            ]
            if let measuredDegrees {
                object["measuredDegrees"] = .number(roundDegrees(measuredDegrees))
            }
            switch reason {
            case .noHorizon:
                object["detail"] = .string("No horizon was detected in the sampled frames, so nothing was changed.")
            case .alreadyLevel:
                let shown = formatDegrees(measuredDegrees ?? 0)
                object["detail"] = .string("Measured horizon angle \(shown)°, under 0.5°, so nothing was changed.")
            }
            return object
        case .failed(let detail):
            return [
                "status": .string("failed"),
                "reason": .string("unreadable"),
                "samples": .number(0),
                "provenance": .string(provenance),
                "detail": .string(detail),
            ]
        }
    }

    /// One clip flattens to its fields. Several clips roll up to applied, skipped, partial, or failed.
    static func toolOutput(rows: [(id: UUID?, outcome: Outcome)]) -> (ok: Bool, output: [String: JSONValue]) {
        let outcomes = rows.map(\.outcome)
        let status = rollup(outcomes)
        if rows.count == 1 {
            var output = fields(rows[0].outcome)
            if let id = rows[0].id { output["clipId"] = .string(id.uuidString) }
            return (status != "failed", output)
        }
        let clips: [JSONValue] = rows.map { row in
            var object = fields(row.outcome)
            if let id = row.id { object["clipId"] = .string(id.uuidString) }
            return .object(object)
        }
        let detail = rows.compactMap { fields($0.outcome)["detail"]?.stringValue }.filter { !$0.isEmpty }.joined(separator: " ")
        return (status != "failed", [
            "status": .string(status),
            "provenance": .string(provenance),
            "detail": .string(detail),
            "clips": .array(clips),
        ])
    }

    static func rollup(_ outcomes: [Outcome]) -> String {
        guard !outcomes.isEmpty else { return "failed" }
        let applied = outcomes.filter { if case .apply = $0 { return true }; return false }.count
        let failed = outcomes.filter { if case .failed = $0 { return true }; return false }.count
        if applied == outcomes.count { return "applied" }
        if applied == 0 && failed == outcomes.count { return "failed" }
        if applied == 0 { return "skipped" }
        return "partial"
    }

    static let unreadableDetail = "Could not read frames to measure the horizon."
}
