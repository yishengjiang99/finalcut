import Foundation

/// One applied edit.
struct EditEntry: Identifiable, Equatable, Sendable {
    let id: UUID
    var tool: String
    var op: NativeOp
    var toolCallId: String?
    var executedOn: ClientToolResult.ExecutedOn

    init(id: UUID = UUID(), tool: String, op: NativeOp, toolCallId: String? = nil, executedOn: ClientToolResult.ExecutedOn = .device) {
        self.id = id
        self.tool = tool
        self.op = op
        self.toolCallId = toolCallId
        self.executedOn = executedOn
    }
}

/// Non-destructive edit stack: the base file is never modified; the preview is composed
/// from `base` + `entries` and a file is written only on export.
struct EditStack: Equatable, Sendable {
    var base: URL
    var baseCanvas: NativeCanvas
    var entries: [EditEntry] = []
    /// Multi-clip timeline project (Timeline/EditorProject.swift), once the session has
    /// been upgraded by an import of additional media or a timeline tool. Single-clip
    /// sessions leave this nil and behave exactly as before.
    var project: EditorProject?
    /// History of project states for undo/redo of timeline commands (value snapshots of
    /// the project only — never media files).
    var projectHistory = ProjectHistory()

    /// Set while `project` was adapted from this stack (`makeProject`) and no timeline
    /// command has changed it since: the project only mirrors `base` + `entries`, so
    /// preview/export stay on the single-source path and the editor re-derives the project
    /// when chat edits move on. The first content-changing timeline command clears it.
    var projectMirror: ProjectMirror?

    struct ProjectMirror: Equatable, Sendable {
        var base: URL
        var entryIDs: [UUID]
    }

    /// What `projectMirror` must equal for the mirrored project to be current.
    var currentProjectMirror: ProjectMirror {
        ProjectMirror(base: base, entryIDs: entries.map(\.id))
    }

    /// True when preview/export must be composed from `project`: any project that is not
    /// just a mirror of the single-clip stack — a timeline edit (even on one clip), an
    /// opened project, or one with media appended.
    var isTimelineProject: Bool {
        project != nil && projectMirror == nil
    }
    /// Pre-cloud states (cloud steps flatten the stack into a new base).
    var history: [HistoryState] = []
    /// States undone since the last new edit, most recent last (Redo pops from here).
    private(set) var redoStates: [Snapshot] = []

    /// Everything Undo/Redo swaps (the redo list itself excluded).
    struct Snapshot: Equatable, Sendable {
        var base: URL
        var baseCanvas: NativeCanvas
        var entries: [EditEntry]
        var history: [HistoryState]
        var project: EditorProject?
        var projectHistory: ProjectHistory
        var projectMirror: ProjectMirror?
    }

    private var snapshot: Snapshot {
        Snapshot(base: base, baseCanvas: baseCanvas, entries: entries, history: history,
                 project: project, projectHistory: projectHistory, projectMirror: projectMirror)
    }

    private mutating func restore(_ state: Snapshot) {
        base = state.base
        baseCanvas = state.baseCanvas
        entries = state.entries
        history = state.history
        project = state.project
        projectHistory = state.projectHistory
        projectMirror = state.projectMirror
    }

    struct HistoryState: Equatable, Sendable {
        var base: URL
        var baseCanvas: NativeCanvas
        var entries: [EditEntry]
        var project: EditorProject? = nil
        var projectHistory: ProjectHistory = ProjectHistory()
        var projectMirror: ProjectMirror? = nil
    }

    var isPhoto: Bool { baseCanvas.isPhoto }
    var ops: [NativeOp] { entries.map(\.op) }

    /// Canvas after every edit (what the user sees).
    var canvas: NativeCanvas {
        entries.reduce(baseCanvas) { $0.applying($1.op) }
    }

    /// The active YouTube soundtrack edit, if any (the latest one wins, like captions).
    var soundtrack: (file: URL, startOffset: Double, originalVolume: Double)? {
        for entry in entries.reversed() {
            if case .soundtrack(let file, let startOffset, let originalVolume) = entry.op {
                return (file, startOffset, originalVolume)
            }
        }
        return nil
    }

    /// Last requested container/format (`mp4`/`mov` for video, `jpg`/`png` for photos).
    var outputFormat: String? {
        for entry in entries.reversed() {
            if case .outputFormat(let f) = entry.op { return f }
        }
        return nil
    }

    /// Source-time window when the stack is trims and nothing else: export can
    /// then pass the source media through without re-encoding (lossless, HDR
    /// intact). Each trim is expressed on the timeline as it stood when it was
    /// applied; with no speed op in an all-trim stack the accumulated speed is
    /// 1, so each window just shifts by the trim's start. nil when the stack is
    /// empty (the base is returned as-is), holds any other op, or the folded
    /// window is inconsistent.
    var passthroughTrimRange: (start: Double, end: Double)? {
        guard !entries.isEmpty, baseCanvas.duration > 0 else { return nil }
        var start = 0.0
        var end = baseCanvas.duration
        for entry in entries {
            guard case .trim(let a, let b) = entry.op else { return nil }
            let shiftedStart = start + a
            let shiftedEnd = start + b
            guard a >= 0, b > a, shiftedEnd <= end + 1e-6 else { return nil }
            start = shiftedStart
            end = shiftedEnd
        }
        guard end > start else { return nil }
        return (start, end)
    }

    /// A new edit. Clears Redo.
    mutating func push(_ entry: EditEntry) {
        entries.append(entry)
        redoStates.removeAll()
    }

    /// Removes the last edit (or restores the pre-cloud state when the stack is empty).
    /// The undone state can be brought back with `redo()` until the next new edit.
    @discardableResult
    mutating func undo() -> Bool {
        let current = snapshot
        // Once the timeline drives the preview, its edits are the visible ones: undo them
        // first, so Undo never silently pops a single-clip entry the project ignores.
        if isTimelineProject, let currentProject = project, let restored = projectHistory.undo(current: currentProject) {
            project = restored
        } else if !entries.isEmpty {
            entries.removeLast()
        } else if let previous = history.popLast() {
            base = previous.base
            baseCanvas = previous.baseCanvas
            entries = previous.entries
            project = previous.project
            projectHistory = previous.projectHistory
            projectMirror = previous.projectMirror
        } else if let currentProject = project, let restored = projectHistory.undo(current: currentProject) {
            project = restored
        } else {
            return false
        }
        redoStates.append(current)
        bumpProjectRevision(past: current.project?.revision ?? 0)
        return true
    }

    /// Re-applies the most recently undone step.
    @discardableResult
    mutating func redo() -> Bool {
        guard let next = redoStates.popLast() else { return false }
        let currentRevision = project?.revision ?? 0
        restore(next)
        bumpProjectRevision(past: currentRevision)
        return true
    }

    /// Undo/redo are mutations too (server contract): the restored project's revision
    /// moves past every revision seen so far, so a stale plan can never silently match.
    private mutating func bumpProjectRevision(past previous: Int) {
        guard var working = project else { return }
        working.revision = max(working.revision, previous) + 1
        project = working
    }

    /// A cloud step's result becomes the new base; the old state stays in history for undo.
    /// Timeline projects collapse onto that flattened file so preview/export, which compose
    /// from `project` once the timeline drives them, show the cloud result.
    mutating func rebase(onto url: URL, canvas: NativeCanvas) {
        history.append(HistoryState(
            base: base, baseCanvas: baseCanvas, entries: entries,
            project: project, projectHistory: projectHistory, projectMirror: projectMirror
        ))
        let previous = project
        base = url
        baseCanvas = canvas
        entries = []
        redoStates.removeAll()
        guard let previous, !canvas.isPhoto else { return }
        var rebuilt = makeProject(name: previous.name)
        rebuilt.id = previous.id
        rebuilt.revision = previous.revision + 1
        rebuilt.isPinned = previous.isPinned
        project = rebuilt
        projectHistory.clear()
        // The flattened file is the whole edit: preview can use the single-clip path
        // until the next timeline command.
        projectMirror = currentProjectMirror
    }

    /// Writes burned captions onto a timeline project so preview and export, which
    /// compose from `project` rather than the single-clip stack, actually draw them.
    mutating func commitProjectCaptions(cues: [CaptionCue], style: CaptionOverlayStyle?) {
        guard isTimelineProject, var working = project else { return }
        let before = working
        working.captions = cues
        working.captionStyle = style
        for index in working.videoClips.indices {
            working.videoClips[index].captions = []
        }
        working.revision = before.revision + 1
        projectHistory.record(before: before)
        project = working
        projectMirror = nil
        redoStates.removeAll()
    }

    var canUndo: Bool { !entries.isEmpty || !history.isEmpty || projectHistory.canUndo }
    var canRedo: Bool { !redoStates.isEmpty }

    /// Runs one timeline command through the shared command layer (the same executor the
    /// timeline UI and the AI tools use), recording the pre-change project for undo.
    /// The caller is responsible for having materialised `project` (see
    /// `EditStackProjectAdapter.makeProject`); a failed command changes nothing.
    @discardableResult
    mutating func performProjectCommand(_ command: ProjectCommand) throws -> ProjectCommandResult {
        guard var working = project else { throw ProjectCommandError.invalid("no_project") }
        let before = working
        let result = try ProjectCommandExecutor.apply(command, to: &working)
        working.revision = before.revision + 1
        projectHistory.record(before: before)
        project = working
        redoStates.removeAll()
        if !command.isSelectionOnly { projectMirror = nil }
        return result
    }

    /// Starts a plan on a copy. Commit once with `commitPlanTransaction`, or drop
    /// the copy to leave the project untouched.
    func openPlanTransaction() throws -> PlanTransaction {
        guard let project else { throw ProjectCommandError.invalid("no_project") }
        return PlanTransaction(working: project, before: project)
    }

    /// One undo entry and one revision bump for a finished edit plan.
    mutating func commitPlanTransaction(_ transaction: PlanTransaction) {
        var working = transaction.working
        working.revision = transaction.before.revision + 1
        projectHistory.record(before: transaction.before)
        project = working
        redoStates.removeAll()
        projectMirror = nil
    }

    /// Applies a batch of timeline commands all-or-nothing (the `batch_timeline_edits`
    /// contract): every command is validated/applied against a working copy first; if
    /// any fails, the project is unchanged and the failing index is reported. A
    /// successful batch is ONE undo step and ONE revision increment.
    mutating func performProjectBatch(_ commands: [ProjectCommand]) throws -> (results: [ProjectCommandResult], failedIndex: Int?) {
        guard var working = project else { throw ProjectCommandError.invalid("no_project") }
        let before = working
        var results: [ProjectCommandResult] = []
        for (index, command) in commands.enumerated() {
            do {
                results.append(try ProjectCommandExecutor.apply(command, to: &working))
            } catch {
                return (results, index)
            }
        }
        working.revision = before.revision + 1
        projectHistory.record(before: before)
        project = working
        redoStates.removeAll()
        if commands.contains(where: { !$0.isSelectionOnly }) { projectMirror = nil }
        return (results, nil)
    }

    /// Index of the latest captions entry (`generate_captions` or `lyric_captions`); the latest wins.
    private var latestCaptionIndex: Int? {
        entries.lastIndex { entry in
            switch entry.op {
            case .captions, .lyricCaptions: return true
            default: return false
            }
        }
    }

    /// Captions the preview is drawing: the timeline project once it drives preview,
    /// otherwise the single-clip stack.
    var visibleCaptionCues: [CaptionCue] {
        if isTimelineProject, let project { return project.projectCaptions() }
        return captionCues
    }

    /// Burned-in captions on the final timeline: the latest captions entry, remapped through
    /// any trims/speed changes made after it. Empty when the latest captions are lyric captions.
    var captionCues: [CaptionCue] {
        guard let index = latestCaptionIndex, case .captions(let burn) = entries[index].op else { return [] }
        var cues = burn.cues
        for entry in entries[(index + 1)...] {
            switch entry.op {
            case .trim(let start, let end): cues = CaptionFormatter.trimmed(cues, start: start, end: end)
            case .speed(let factor): cues = CaptionFormatter.sped(cues, factor: factor)
            default: break
            }
        }
        return cues
    }

    /// Look of the latest same-language captions, including a later `style_captions`.
    /// Standard when the latest captions are lyric lines or there are none.
    var plainCaptionStyle: CaptionOverlayStyle {
        guard let index = latestCaptionIndex, case .captions(let burn) = entries[index].op else { return .standard }
        return styleOverride(after: index) ?? burn.style
    }

    /// Set when `style_captions` restyled the current lyric track. Nil keeps the track's own look.
    var lyricStyleOverride: CaptionOverlayStyle? {
        guard let index = latestCaptionIndex, case .lyricCaptions = entries[index].op else { return nil }
        return styleOverride(after: index)
    }

    /// True when the preview is drawing caption lines right now.
    var hasVisibleCaptions: Bool {
        if isTimelineProject, let project { return !project.projectCaptions().isEmpty }
        return !captionCues.isEmpty || !(lyricTrack?.lines.isEmpty ?? true)
    }

    /// True when this session began as a photo or a photo slideshow (silent still audio).
    var startedFromStillPhoto: Bool {
        baseCanvas.isPhoto || history.contains { $0.baseCanvas.isPhoto }
    }

    private func styleOverride(after index: Int) -> CaptionOverlayStyle? {
        var found: CaptionOverlayStyle?
        for entry in entries[(index + 1)...] {
            if case .captionStyle(let style) = entry.op { found = style }
        }
        return found
    }

    /// Lyric captions on the final timeline (when they are the latest captions), remapped the same way.
    var lyricTrack: LyricCaptionTrack? {
        guard let index = latestCaptionIndex, case .lyricCaptions(var track) = entries[index].op else { return nil }
        for entry in entries[(index + 1)...] {
            switch entry.op {
            case .trim(let start, let end): track = track.trimmed(start: start, end: end)
            case .speed(let factor): track = track.sped(factor: factor)
            default: break
            }
        }
        return track
    }
}
