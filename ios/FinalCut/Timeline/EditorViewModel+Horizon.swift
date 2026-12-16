import Foundation

/// `level_horizon`: measure, then store one straighten on the same effect chain
/// preview and export already share. A photo with no target stays on the stack so
/// `PhotoRenderer` (not the video compositor) draws it.
extension EditorViewModel {
    func runLevelHorizon(call: ClientToolCall) async -> ClientToolResult {
        toolProgress = ToolProgress(label: "Measuring horizon…", startedAt: Date())
        defer { toolProgress = nil }
        guard let stack = editStack else {
            return finishHorizon(.failure("no_media", on: .device), kind: .generic)
        }
        if stack.isTimelineProject || EditTargetParsing.hasScope(call.arguments) {
            guard await ensureTimelineProject() != nil, let project = timelineProject else {
                return finishHorizon(.failure("no_media", on: .device), kind: .generic)
            }
            return await applyHorizonPlan(await HorizonLeveling.plan(args: call.arguments, project: project))
        }
        return await applyHorizonStack(call: call, stack: stack)
    }

    private func applyHorizonStack(call: ClientToolCall, stack: EditStack) async -> ClientToolResult {
        let outcome = await HorizonLeveling.measure(stack: stack)
        let packaged = HorizonLevel.toolOutput(rows: [(nil, outcome)])
        switch outcome {
        case .apply(let radians, _, _):
            var edited = stack
            edited.push(EditEntry(tool: HorizonLevel.toolName, op: .levelHorizon(radians: radians), toolCallId: call.id))
            commitEdit(edited)
            await refreshPreview()
            messages.append(ChatMessage(role: .system, content: "Straighten · \(UXCopy.onDevice)"))
            return finishHorizon(.success(on: .device, output: packaged.output), kind: nil)
        case .skipped:
            messages.append(ChatMessage(role: .system, content: packaged.output["detail"]?.stringValue ?? "Nothing was changed."))
            return finishHorizon(.success(on: .device, output: packaged.output), kind: nil)
        case .failed:
            return failedHorizon(packaged.output)
        }
    }

    private func applyHorizonPlan(_ plan: HorizonEditPlan) async -> ClientToolResult {
        switch plan {
        case .failure(let code):
            let kind: EditFailureKind = code == "invalid_arguments" ? .invalidArguments : .generic
            return finishHorizon(.failure(code, on: .device), kind: kind)
        case .failed(let output):
            return failedHorizon(output)
        case .skipped(let output):
            messages.append(ChatMessage(role: .system, content: output["detail"]?.stringValue ?? "Nothing was changed."))
            return finishHorizon(.success(on: .device, output: output), kind: nil)
        case .commands(let commands, let output):
            guard var stack = editStack else {
                return finishHorizon(.failure("no_media", on: .device), kind: .generic)
            }
            do {
                let (_, failedIndex) = try stack.performProjectBatch(commands)
                if failedIndex != nil {
                    return finishHorizon(.failure("invalid_arguments", on: .device), kind: .invalidArguments)
                }
                commitEdit(stack)
                saveTimelineProject()
                await refreshPreview()
                messages.append(ChatMessage(role: .system, content: "Straighten · \(UXCopy.onDevice)"))
                return finishHorizon(.success(on: .device, output: output), kind: nil)
            } catch {
                return finishHorizon(.failure("invalid_arguments", on: .device), kind: .invalidArguments)
            }
        }
    }

    private func failedHorizon(_ output: [String: JSONValue]) -> ClientToolResult {
        messages.append(ChatMessage(role: .system, content: output["detail"]?.stringValue ?? HorizonLevel.unreadableDetail))
        var result = ClientToolResult.failure("failed", on: .device)
        result.output = output
        return finishHorizon(result, kind: .generic)
    }

    private func finishHorizon(_ result: ClientToolResult, kind: EditFailureKind?) -> ClientToolResult {
        turnOutcome.record(result, kind: kind)
        return result
    }
}
