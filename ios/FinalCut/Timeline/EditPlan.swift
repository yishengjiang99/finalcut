import AVFoundation
import Foundation

/// One step of `run_edit_plan`. `arguments` may contain "$stepId.field" strings.
struct EditPlanStep: Equatable, Sendable {
    var id: String
    var tool: String
    var arguments: [String: JSONValue]
}

enum EditPlanError: Error, Equatable {
    case message(String)
    var text: String {
        switch self {
        case .message(let text): return text
        }
    }
}

/// Working copy of a project. Commands apply here; the caller commits once, or
/// drops the copy to roll the plan back.
struct PlanTransaction: Sendable {
    var working: EditorProject
    let before: EditorProject

    mutating func apply(_ command: ProjectCommand) throws -> ProjectCommandResult {
        try ProjectCommandExecutor.apply(command, to: &working)
    }
}

/// "$stepId.field" resolution, duration-before-range checks, and the mutation
/// snapshot every successful edit (and every revision conflict) returns.
enum EditPlan {
    static let maxSteps = 20

    static func parseRef(_ text: String) -> (step: String, field: String)? {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.first == "$" else { return nil }
        let body = trimmed.dropFirst()
        guard let dot = body.firstIndex(of: "."), dot != body.startIndex else { return nil }
        let fieldStart = body.index(after: dot)
        guard fieldStart < body.endIndex else { return nil }
        let step = String(body[..<dot])
        let field = String(body[fieldStart...])
        guard isIdent(step), isIdent(field), !field.contains(".") else { return nil }
        return (step, field)
    }

    private static func isIdent(_ text: String) -> Bool {
        guard let first = text.first, first.isLetter || first == "_" else { return false }
        return text.allSatisfy { $0.isLetter || $0.isNumber || $0 == "_" || $0 == "-" }
    }

    static func parseSteps(_ args: [String: JSONValue]) -> Result<[EditPlanStep], EditPlanError> {
        guard let raw = args["steps"]?.arrayValue, !raw.isEmpty else {
            return .failure(.message("steps must be an array of 1 to \(maxSteps) edits"))
        }
        if raw.count > maxSteps {
            return .failure(.message("steps allows at most \(maxSteps) edits"))
        }
        var steps: [EditPlanStep] = []
        var seen = Set<String>()
        for (index, item) in raw.enumerated() {
            guard let object = item.objectValue,
                  let id = object["id"]?.stringValue, !id.isEmpty,
                  let tool = object["tool"]?.stringValue, !tool.isEmpty,
                  let arguments = object["arguments"]?.objectValue else {
                return .failure(.message("steps[\(index)] needs id, tool, and arguments"))
            }
            if seen.contains(id) { return .failure(.message("duplicate step id \(id)")) }
            seen.insert(id)
            steps.append(EditPlanStep(id: id, tool: tool, arguments: arguments))
        }
        if let order = durationOrderIssue(steps) { return .failure(.message(order)) }
        if let refs = forwardRefIssue(steps) { return .failure(.message(refs)) }
        return .success(steps)
    }

    static func isDurationChanging(_ tool: String) -> Bool {
        [
            "remove_silences", "trim", "trim_clip", "trim_video", "trim_video_clip", "trim_audio_clip",
            "speed", "adjust_speed", "set_clip_speed", "split", "split_clip", "split_video_clip",
            "sync_cuts_to_beats",
        ].contains(tool)
    }

    static func stepHasRange(_ step: EditPlanStep) -> Bool {
        guard let range = step.arguments["range"]?.objectValue else { return false }
        return range["start"] != nil || range["end"] != nil
    }

    /// Duration-changing steps must precede later steps that carry `range`.
    static func durationOrderIssue(_ steps: [EditPlanStep]) -> String? {
        var rangeStepId: String?
        for step in steps {
            if let earlier = rangeStepId, isDurationChanging(step.tool) {
                return "Step \"\(step.id)\" (\(step.tool)) changes duration after range edit \"\(earlier)\". "
                    + "Put remove_silences, trim, speed, and split before steps that use range {start, end}, so timestamps do not shift."
            }
            if stepHasRange(step) { rangeStepId = step.id }
        }
        return nil
    }

    static func forwardRefIssue(_ steps: [EditPlanStep]) -> String? {
        var seen = Set<String>()
        let all = Set(steps.map(\.id))
        for step in steps {
            if let ref = firstRefIssue(in: .object(step.arguments), seen: seen, all: all) {
                return ref
            }
            seen.insert(step.id)
        }
        return nil
    }

    private static func firstRefIssue(in value: JSONValue, seen: Set<String>, all: Set<String>) -> String? {
        switch value {
        case .string(let text):
            guard let ref = parseRef(text) else { return nil }
            if !all.contains(ref.step) { return "unknown step reference $\(ref.step).\(ref.field)" }
            if !seen.contains(ref.step) { return "$\(ref.step).\(ref.field) refers to a step that has not run yet" }
            return nil
        case .array(let items):
            for item in items {
                if let issue = firstRefIssue(in: item, seen: seen, all: all) { return issue }
            }
            return nil
        case .object(let object):
            for item in object.values {
                if let issue = firstRefIssue(in: item, seen: seen, all: all) { return issue }
            }
            return nil
        default:
            return nil
        }
    }

    static func resolve(_ value: JSONValue, outputs: [String: [String: JSONValue]], priorIDs: Set<String>, allIDs: Set<String>) throws -> JSONValue {
        switch value {
        case .string(let text):
            guard let ref = parseRef(text) else { return value }
            if !allIDs.contains(ref.step) {
                throw EditPlanError.message("unknown step reference $\(ref.step).\(ref.field)")
            }
            if !priorIDs.contains(ref.step) {
                throw EditPlanError.message("$\(ref.step).\(ref.field) refers to a step that has not run yet")
            }
            guard let field = outputs[ref.step]?[ref.field] else {
                throw EditPlanError.message("step \(ref.step) did not produce \"\(ref.field)\"")
            }
            return field
        case .array(let items):
            return .array(try items.map { try resolve($0, outputs: outputs, priorIDs: priorIDs, allIDs: allIDs) })
        case .object(let object):
            var copy: [String: JSONValue] = [:]
            for (key, item) in object {
                copy[key] = try resolve(item, outputs: outputs, priorIDs: priorIDs, allIDs: allIDs)
            }
            return .object(copy)
        default:
            return value
        }
    }

    static func resolveObject(_ arguments: [String: JSONValue], outputs: [String: [String: JSONValue]], priorIDs: Set<String>, allIDs: Set<String>) throws -> [String: JSONValue] {
        guard case .object(let object) = try resolve(.object(arguments), outputs: outputs, priorIDs: priorIDs, allIDs: allIDs) else {
            throw EditPlanError.message("step arguments must be an object")
        }
        return object
    }

    /// Fields a later step can read: clipId, rightClipId, leftClipId, trackId, duration.
    static func outputFields(tool: String, arguments: [String: JSONValue], result: ProjectCommandResult, project: EditorProject, createdIDs: [UUID] = []) -> [String: JSONValue] {
        var output: [String: JSONValue] = [
            "duration": .number(TimelineMutationState.rounded(project.durationSeconds)),
            "projectDuration": .number(TimelineMutationState.rounded(project.durationSeconds)),
        ]
        let created = result.createdID?.uuidString
        if tool == "split_video_clip" || tool == "split" || tool == "split_clip" {
            let left = arguments["clipId"]?.stringValue ?? ""
            if !left.isEmpty {
                output["leftClipId"] = .string(left)
                output["first"] = .string(left)
            }
            if let created {
                output["rightClipId"] = .string(created)
                output["second"] = .string(created)
                output["clipId"] = .string(created)
                output["createdClipId"] = .string(created)
            }
        } else if tool == "create_audio_track" {
            if let created {
                output["trackId"] = .string(created)
                output["createdTrackId"] = .string(created)
            }
        } else if let created {
            output["clipId"] = .string(created)
            output["createdClipId"] = .string(created)
        } else if result.affectedIDs.count == 1 {
            output["clipId"] = .string(result.affectedIDs[0].uuidString)
        }
        let createdList = createdIDs.isEmpty ? (result.createdID.map { [$0] } ?? []) : createdIDs
        if !createdList.isEmpty {
            output["createdClipIds"] = .array(createdList.map { .string($0.uuidString) })
        }
        if !result.affectedIDs.isEmpty {
            output["affectedClipIds"] = .array(result.affectedIDs.map { .string($0.uuidString) })
        }
        if let clipId = output["clipId"]?.stringValue,
           let id = UUID(uuidString: clipId),
           let entry = project.layout.first(where: { $0.clipID == id }) {
            output["clipDuration"] = .number(TimelineMutationState.rounded(CMTimeGetSeconds(entry.duration)))
        }
        return output
    }

    static func failureDetail(index: Int, count: Int, id: String, tool: String, message: String) -> String {
        "Step \(index + 1)/\(count) (\(id), \(tool)) failed: \(message). Nothing was applied."
    }
}

/// Fresh project state attached to every mutation result, and to a revision conflict.
enum TimelineMutationState {
    static func rounded(_ value: Double) -> Double { (value * 1000).rounded() / 1000 }

    static func clipDurations(_ project: EditorProject) -> JSONValue {
        .array(project.layout.map { entry in
            .object([
                "id": .string(entry.clipID.uuidString),
                "duration": .number(rounded(CMTimeGetSeconds(entry.duration))),
                "timelineStart": .number(rounded(CMTimeGetSeconds(entry.start))),
                "timelineEnd": .number(rounded(CMTimeGetSeconds(entry.end))),
            ])
        })
    }

    static func encodeSummary(_ project: EditorProject) -> JSONValue {
        guard let data = try? JSONEncoder().encode(project.summary()),
              let parsed = JSONValue.parse(String(decoding: data, as: UTF8.self)) else {
            return .object([:])
        }
        return parsed
    }

    static func successOutput(project: EditorProject, affected: [UUID] = [], createdClip: UUID? = nil, createdTrack: UUID? = nil, extra: [String: JSONValue] = [:]) -> [String: JSONValue] {
        let created = createdClip.map { [$0] } ?? []
        let modified = affected.filter { !created.contains($0) }
        var output: [String: JSONValue] = [
            "projectRevision": .number(Double(project.revision)),
            "revision": .number(Double(project.revision)),
            "duration": .number(rounded(project.durationSeconds)),
            "videoClipCount": .number(Double(project.videoClips.count)),
            "audioTrackCount": .number(Double(project.audioTracks.count)),
            "clipDurations": clipDurations(project),
            "project": encodeSummary(project),
        ]
        if !affected.isEmpty { output["affectedClipIds"] = .array(affected.map { .string($0.uuidString) }) }
        if !modified.isEmpty { output["modifiedClipIds"] = .array(modified.map { .string($0.uuidString) }) }
        if !created.isEmpty { output["createdClipIds"] = .array(created.map { .string($0.uuidString) }) }
        if let createdClip { output["createdClipId"] = .string(createdClip.uuidString) }
        if let createdTrack { output["createdTrackId"] = .string(createdTrack.uuidString) }
        for (key, value) in extra { output[key] = value }
        return output
    }

    /// Conflict payload: the same snapshot, plus `currentRevision`, so the model
    /// can replan without another get_project_timeline round.
    static func conflictOutput(project: EditorProject) -> [String: JSONValue] {
        var output = successOutput(project: project)
        output["currentRevision"] = .number(Double(project.revision))
        return output
    }
}
