import SwiftUI
import PhotosUI
import AVFoundation
import UIKit

/// Editor — single root and first screen at launch (not tabs). Regions top→bottom:
/// TopBar → Preview (or Import panel when empty) → Chat → SampleChips → Composer.
/// ExportSheet and PaywallView are sheets.
struct EditorView: View {
    @EnvironmentObject private var appModel: AppModel
    @StateObject private var model = EditorViewModel()
    @State private var showExport = false
    @State private var showSettings = false
    /// Project history library (issue #125, Phase 1), presented from the top bar.
    @State private var showHistory = false
    @State private var showRecipes = false
    @StateObject private var dictation = DictationController()
    /// Layout rethink (2026-10-27): with a timeline project open the editor is in
    /// edit focus (tall timeline, chat peeked) or chat focus (compact timeline strip,
    /// full chat) — toggled by the grab handle above the chat.
    @State private var chatExpanded = false
    /// Observed so chips and routing refresh when Settings → Cloud processing changes.
    @AppStorage(NativeSettings.cloudProcessingKey) private var cloudProcessing = false
    /// The window's undo manager: shake to undo / redo drives the edit stack.
    @Environment(\.undoManager) private var undoManager

    var body: some View {
        editorColumn
            .background(AppTheme.background.ignoresSafeArea())
            .background(KeyboardDismissInstaller().frame(width: 0, height: 0))
            .accessibilityIdentifier("Editor")
        .sheet(isPresented: $showExport) {
            ExportSheet(videoURL: model.localVideoURL, state: model.state, stack: model.editStack)
        }
        .sheet(isPresented: $showSettings) {
            SettingsView()
        }
        .sheet(isPresented: $showHistory) {
            ProjectLibraryView(model: model)
        }
        .sheet(isPresented: $showRecipes) {
            EditRecipesSheet(model: model)
        }
        .alert(
            model.pendingPrompt?.title ?? "",
            isPresented: Binding(
                get: { model.pendingPrompt != nil },
                set: { if !$0 { model.resolvePrompt(primary: false) } }
            ),
            presenting: model.pendingPrompt
        ) { prompt in
            Button(prompt.primary) { model.resolvePrompt(primary: true) }
            Button(prompt.secondary, role: .cancel) { model.resolvePrompt(primary: false) }
        } message: { prompt in
            Text(prompt.message)
        }
        .sheet(isPresented: $appModel.isPaywallPresented) {
            PaywallView()
                .environmentObject(appModel)
        }
        .onChange(of: model.importPickerItems) { _, items in
            Task { await model.loadImportPickerItems(items) }
        }
        .onChange(of: model.photosPickerItems) { _, items in
            Task { await model.loadPhotosPickerItems(items) }
        }
        .onChange(of: model.localVideoURL) { _, url in
            // The editor surface now has a project/clip loaded.
            if url != nil { Telemetry.shared.track("editor_open") }
        }
        .onAppear {
            // No project is auto-restored on launch: every relaunch starts a
            // new project (issue #125 owner decision, 2026-10-27); past
            // projects live in the library behind the top bar's Projects button.
            model.loadEditRecipes()
            model.undoManager = undoManager
            model.apiClient = appModel.apiClient
            model.onOpenSettings = { showSettings = true }
            model.onPaywallRequired = { [weak appModel] in
                appModel?.presentPaywall(reason: .usageLimitReached)
            }
            model.onInferenceFinished = { [weak appModel] in
                Task { await appModel?.refreshQuota() }
            }
            // Dictation fills the composer live and queues each finished request.
            dictation.onTranscript = { [weak model] text in model?.composerText = text }
            dictation.onSend = { [weak model] text in
                model?.composerText = ""
                model?.submitPrompt(text)
            }
        }
        .onDisappear { dictation.stop() }
        .onChange(of: undoManager) { _, manager in model.undoManager = manager }
        .onChange(of: model.showTimeline) { _, shown in
            if !shown { chatExpanded = false }
        }
        .overlay(alignment: .top) {
            if model.state == .failed, model.importError == nil, let err = model.lastError {
                Text(err)
                    .font(.caption)
                    .foregroundStyle(.white)
                    .padding(8)
                    .background(AppTheme.danger)
                    .clipShape(RoundedRectangle(cornerRadius: 8))
                    .padding(.top, 56)
            }
        }
    }

    /// The column of top bar, preview, chat, and composer. Split out of `body` so the
    /// modifier chain type-checks on its own.
    private var editorColumn: some View {
        VStack(spacing: 0) {
            TopBarView(
                importPickerItems: $model.importPickerItems,
                onExport: { showExport = true },
                onUpgrade: { appModel.presentPaywall(reason: .upgradeTapped) },
                importEnabled: importEnabled,
                exportVisible: model.localVideoURL != nil,
                exportEnabled: !model.state.isBusy,
                showUpgrade: !appModel.hasSubscription,
                freeRemaining: TopBarView.visibleFreeRemaining(unlimited: appModel.isUnlimited, remaining: appModel.dailyRemaining),
                onSettings: { showSettings = true },
                onShowHistory: { showHistory = true },
                archived: model.isOpenProjectArchived,
                onUnarchive: {
                    if let id = model.timelineProject?.id { model.setProjectArchived(id: id, false) }
                },
                editControlsVisible: model.localVideoURL != nil,
                canUndo: model.canUndo,
                canRedo: model.canRedo,
                onUndo: { model.performUndo() },
                onRedo: { model.performRedo() },
                cameraAvailable: UIImagePickerController.isSourceTypeAvailable(.camera),
                onChooseFile: { url in Task { await model.importFile(url) } },
                onCapture: { url in Task { await model.handleImport(.success([url])) } }
            )

            if showsImportPanel {
                ImportPanelView(
                    importPickerItems: $model.importPickerItems,
                    onTrySample: { model.loadSampleClip() },
                    importError: model.importError
                )
                .frame(maxHeight: 240)
            } else {
                PreviewPaneView(
                    state: model.state,
                    videoURL: model.localVideoURL,
                    processingMessage: model.lyricStatus ?? model.toolProgress?.label ?? model.processingOverlay.message,
                    statusMessage: model.importStatus,
                    playerItem: model.previewItem,
                    photo: model.previewPhoto,
                    showsDimmer: model.isCloudStepRunning,
                    canUndo: false,
                    onCancel: model.lyricStatus != nil ? { model.cancelStreamingCaptions() } : nil,
                    seek: model.seekRequest,
                    onTimeChange: { [playhead = model.playhead] seconds in playhead.seconds = seconds }
                )
                .frame(maxHeight: timelineExpandedActive ? (chatExpanded ? 64 : 200) : 240)
                if FeatureFlags.timelineEnabled, !model.isPhoto, model.localVideoURL != nil {
                    TimelineView(model: model,
                                 compact: timelineExpandedActive && chatExpanded,
                                 onExpand: { withAnimation(.easeInOut(duration: 0.25)) { chatExpanded = false } })
                }
                if let importError = model.importError {
                    ImportErrorBanner(message: importError, importPickerItems: $model.importPickerItems)
                }
            }

            Divider().overlay(AppTheme.border)

            if model.localVideoURL != nil {
                looksBar
            }

            if timelineExpandedActive {
                chatHandle
            }

            ChatView(
                messages: model.messages,
                onRetry: { model.retry($0) },
                queuedIDs: Set(model.queuedPromptIDs),
                isWorking: model.isBusy,
                workingProgress: model.toolProgress,
                onJump: { model.seekPlayhead(to: $0) }
            )
                .frame(maxHeight: (timelineExpandedActive && !chatExpanded) ? 132 : .infinity)

            if model.showSampleChips && model.localVideoURL != nil {
                SampleChipsView(pills: model.clipSuggestions) { pill in
                    model.applySuggestion(pill)
                }
            }

            ComposerView(
                text: $model.composerText,
                importPickerItems: $model.importPickerItems,
                onSend: { model.sendMessage() },
                importEnabled: importEnabled,
                dictation: dictation,
                onSoundtrack: model.soundtrackButtonAvailable ? { model.prefillSoundtrackPrompt() } : nil
            )
        }
    }

    private var importEnabled: Bool {
        !model.state.isBusy
    }

    /// Launch / empty state shows the import panel in place of the preview.
    private var showsImportPanel: Bool {
        model.localVideoURL == nil && (model.state == .empty || model.state == .failed)
    }

    /// True while a multi-clip timeline project is the editor's focus surface —
    /// the two layout modes (edit focus / chat focus) only apply then; the legacy
    /// single-video flow keeps the original layout untouched.
    private var timelineExpandedActive: Bool {
        FeatureFlags.timelineEnabled && !model.isPhoto && model.localVideoURL != nil && model.showTimeline && model.timelineProject != nil
    }

    /// Opens the saved-looks sheet. Shown once a clip is loaded.
    private var looksBar: some View {
        Button { showRecipes = true } label: {
            Label(
                model.editRecipes.recipes.isEmpty ? "Looks" : "Looks (\(model.editRecipes.recipes.count))",
                systemImage: "slider.horizontal.3"
            )
            .font(.caption.weight(.semibold))
            .foregroundStyle(AppTheme.accent)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(.horizontal, 12)
        .padding(.vertical, 6)
        .background(AppTheme.surface)
        .accessibilityLabel("Looks")
        .accessibilityIdentifier("LooksButton")
    }

    /// Grab-handle row between the timeline and the chat sheet: toggles edit focus
    /// and chat focus.
    private var chatHandle: some View {
        Button {
            withAnimation(.easeInOut(duration: 0.25)) { chatExpanded.toggle() }
        } label: {
            VStack(spacing: 3) {
                Capsule().fill(AppTheme.border).frame(width: 38, height: 4.5)
                HStack(spacing: 5) {
                    Image(systemName: "text.bubble")
                    Text(chatExpanded ? "Back to editing" : "Chat")
                    Image(systemName: chatExpanded ? "chevron.down" : "chevron.up")
                }
                .font(.caption.weight(.semibold))
                .foregroundStyle(AppTheme.textSecondary)
            }
            .frame(maxWidth: .infinity)
            .padding(.vertical, 5)
            .background(AppTheme.surface)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(chatExpanded ? "Back to editing" : "Expand chat")
    }
}

/// Empty-state panel: pick a video from Photos (primary) or try the bundled sample clip.
struct ImportPanelView: View {
    @Binding var importPickerItems: [PhotosPickerItem]
    var onTrySample: () -> Void
    /// Import-step error (`import.failed.format`), shown with "Choose another".
    var importError: String? = nil

    var body: some View {
        ZStack {
            AppTheme.surface
            VStack(spacing: 14) {
                Image(systemName: "video.badge.plus")
                    .font(.system(size: 36))
                    .foregroundStyle(AppTheme.accent)
                Text("Import a photo or video to start editing")
                    .font(.subheadline.weight(.medium))
                    .foregroundStyle(AppTheme.textPrimary)
                if let importError {
                    Text(importError)
                        .font(.footnote)
                        .foregroundStyle(AppTheme.danger)
                        .multilineTextAlignment(.center)
                        .accessibilityIdentifier("ImportError")
                }
                PhotosPicker(
                    selection: $importPickerItems,
                    selectionBehavior: .ordered,
                    matching: EditorViewModel.pickerFilter,
                    preferredItemEncoding: .current,
                    photoLibrary: .shared()
                ) {
                    Label(importError == nil ? "Choose from Photos" : UXCopy.chooseAnother, systemImage: "photo.on.rectangle")
                        .font(.subheadline.weight(.semibold))
                        .foregroundStyle(.black)
                        .padding(.horizontal, 18)
                        .padding(.vertical, 10)
                        .background(AppTheme.accent)
                        .clipShape(Capsule())
                }
                .accessibilityIdentifier("ImportFromPhotos")
                Button("Try the sample clip", action: onTrySample)
                    .font(.footnote)
                    .foregroundStyle(AppTheme.textSecondary)
            }
            .padding(16)
        }
        .accessibilityIdentifier("ImportPanel")
    }
}

/// Import-step error while a clip is still loaded: copy + "Choose another" (reopens Photos).
struct ImportErrorBanner: View {
    var message: String
    @Binding var importPickerItems: [PhotosPickerItem]

    var body: some View {
        HStack(spacing: 10) {
            Text(message)
                .font(.footnote)
                .foregroundStyle(AppTheme.textPrimary)
            Spacer(minLength: 8)
            PhotosPicker(selection: $importPickerItems, selectionBehavior: .ordered, matching: EditorViewModel.pickerFilter, preferredItemEncoding: .current, photoLibrary: .shared()) {
                Text(UXCopy.chooseAnother)
                    .font(.footnote.weight(.semibold))
                    .foregroundStyle(AppTheme.accent)
            }
            .accessibilityIdentifier("ImportChooseAnother")
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 8)
        .background(AppTheme.danger.opacity(0.15))
        .accessibilityIdentifier("ImportError")
    }
}

@MainActor
final class EditorViewModel: ObservableObject {
    @Published var state: EditorState = .empty
    @Published var messages: [ChatMessage] = [] {
        didSet { persistTranscript() }
    }
    /// Index in `messages` where the current project's transcript starts;
    /// earlier messages belong to a previous project in this session.
    var transcriptBaseIndex = 0
    @Published var composerText = ""
    @Published var localVideoURL: URL?
    /// Photos multi-select for a new session (top bar, composer, import panel).
    @Published var importPickerItems: [PhotosPickerItem] = []
    /// Multi-select Photos picker (timeline "Add" flows).
    @Published var photosPickerItems: [PhotosPickerItem] = []
    /// Compact timeline workspace visibility (chat-first layout: collapsed by default).
    @Published var showTimeline = false
    /// True when this session began as a photo or a photo slideshow. Those stills
    /// carry silent audio, so caption tools should say so instead of "no speech".
    var sessionStartedFromPhotos = false
    /// Progress / outcome line for multi-file imports ("Importing 2 of 5…", failures).
    @Published var importStatus: String?
    /// Set by "New project" in the timeline: the next base import starts a fresh
    /// durable project instead of adapting the current session.
    var startNewProjectOnNextImport = false
    /// Timeline playhead (project seconds): follows the preview's playback, and is moved
    /// by the ruler scrubber and the seek_playhead tool via `seekPlayhead(to:)`.
    let playhead = PlayheadClock()
    /// The latest seek for the preview to perform (`seekPlayhead(to:)`).
    @Published var seekRequest: PlayheadSeek?
    /// Idempotency cache for timeline tool calls (server contract): a retried call
    /// carrying the same key returns the original result without re-applying.
    var timelineIdempotencyCache: [String: ClientToolResult] = [:]
    /// Saved looks. Loaded from this phone; there is no per-user recipe endpoint.
    @Published var editRecipes = EditRecipeLibrary()
    var editRecipeDefaults: UserDefaults = .standard
    var editRecipesLoaded = false
    /// The call `record` may store as the next saved look.
    var recipeCaptureCall: ClientToolCall?
    @Published var showSampleChips = true
    @Published var lastError: String?
    @Published var activeJobId: String?
    @Published var processingOverlay: ProcessingOverlayKind = .editing
    @Published var captionArtifacts = CaptionArtifacts()
    /// Import-step error (`import.failed.format`); never an edit card.
    @Published var importError: String?
    /// Two-button confirmation currently on screen (cloud upload consent, Cloud-off notice).
    @Published var pendingPrompt: CloudPrompt?
    /// Progress line for lyric captions ("Uploading audio…", "Listening to the song…", …).
    @Published var lyricStatus: String?
    /// Current stage of a long tool run (add_soundtrack); the timer starts at the first stage.
    @Published var toolProgress: ToolProgress?
    /// Generation for analyze_media progress. A callback from an earlier pass, or one that
    /// lands after the pass has finished, does not write `toolProgress`.
    var mediaAnalysisProgressGeneration = 0

    func beginMediaAnalysisProgress() -> Int {
        mediaAnalysisProgressGeneration += 1
        return mediaAnalysisProgressGeneration
    }

    func endMediaAnalysisProgress() {
        mediaAnalysisProgressGeneration += 1
        toolProgress = nil
    }

    func applyMediaAnalysisProgress(generation: Int, label: String, startedAt: Date) {
        guard generation == mediaAnalysisProgressGeneration else { return }
        toolProgress = ToolProgress(label: label, startedAt: startedAt)
    }
    /// Tests answer prompts without UI (return true for the primary button).
    var promptHandler: ((CloudPrompt) async -> Bool)?
    /// "Open Settings" on the Cloud-off notice: shows the app's Cloud processing setting.
    var onOpenSettings: (() -> Void)?
    private var promptContinuation: CheckedContinuation<Bool, Never>?
    /// Latest `turnToken` of the running client-mode chat turn (sent with the lyric captions upload).
    var currentTurnToken: String?
    /// Phase 2 (#125): the model-facing wire conversation for the current
    /// project — restored from wire-turns.json when a project opens, appended
    /// after each completed chat turn, and saved back per project. Separate
    /// from the display-only `messages` transcript, which stays session-scoped.
    var wireContext: [JSONValue] = []
    /// The project `wireContext` belongs to; nil until a project is opened or
    /// materialised in this session.
    var wireContextProjectID: UUID?
    /// Tests inject the socket, pacing, sleeping and watchdog timings.
    var streamingDepsTweak: ((inout StreamingDeps) -> Void)?
    var captionSocketFactory: (URL) -> CaptionSocket = { URLSessionCaptionSocket(url: $0) }

    /// Stop translated captions in flight: closes the socket and stops the translate calls
    /// (the cancelled task tears the engine down); nothing is applied.
    func cancelStreamingCaptions() {
        guard lyricStatus != nil else { return }
        processingTask?.cancel()
        lyricStatus = nil
        isCloudStepRunning = false
        processingOverlay = .editing
        activeJobId = nil
        state = localVideoURL == nil ? .empty : .ready
        messages.append(ChatMessage(role: .assistant, content: "Captions cancelled. Nothing was changed."))
    }

    /// Photos and videos (photo mode, NATIVE_EDIT_UX.md §7).
    nonisolated static var pickerFilter: PHPickerFilter { .any(of: [.images, .videos]) }

    /// The loaded asset is a photo (JPEG/PNG after on-device normalisation).
    var isPhoto: Bool {
        localVideoURL.map { MediaMIME.isImage(url: $0) } ?? false
    }

    /// Per-turn results so failed cards follow the §8 rules.
    var turnOutcome = EditTurnOutcome()
    private var turnPrompt = ""

    // MARK: Native editing state
    /// Non-destructive edit stack for the loaded clip/photo (base file never modified).
    @Published var editStack: EditStack?
    /// Composed preview for videos (rebuilt from the stack; nothing rendered until export).
    @Published var previewItem: AVPlayerItem?
    /// Rendered preview for photos.
    @Published var previewPhoto: UIImage?
    /// True only while a cloud step runs (the only edit that may dim the preview).
    @Published var isCloudStepRunning = false
    /// Prompts waiting for the current edit to finish (dictation queue, FIFO).
    @Published var queuedPromptIDs: [UUID] = []
    private var queuedPrompts: [(id: UUID, text: String)] = []
    private(set) var composedVideo: ComposedVideo?
    private var previewGeneration = 0

    /// Settings → Cloud processing (default off). Off means nothing is ever uploaded.
    var cloudProcessingEnabled: Bool {
        UserDefaults.standard.bool(forKey: NativeSettings.cloudProcessingKey)
    }

    /// Shared API client from AppModel (jobs for long FFmpeg edits; captions sync).
    var apiClient: APIClient?
    /// On-device speech-to-text for `generate_captions` and speech answers (swapped in tests).
    var captioner: CaptionTranscribing = OnDeviceCaptioner()
    /// Puts a copied transcript on the pasteboard (swapped in tests).
    var pasteTranscript: (String) -> Void = { UIPasteboard.general.string = $0 }
    /// Translates an SRT for a speech-as-text request. Nil uses `/api/translate-captions`.
    var speechTranslate: ((String, String) async throws -> String)?
    /// Transcript for the current clip. Follow-up questions reuse it.
    private var speechCache: SpeechCacheEntry?
    /// Chips and jumps a `read_speech` tool call attaches to the model's reply.
    var pendingSpeechAttachment: SpeechAttachment?
    /// Server reported the free usage limit (402 `paywall` / 429 `daily_limit_reached`).
    var onPaywallRequired: (() -> Void)?
    /// An inference request completed (success or failure) — refresh quota display.
    var onInferenceFinished: (() -> Void)?

    /// Sample chips (photo-safe set for photos). Each maps to a correct tool with complete args.
    var sampleChips: [String] { EditorRoute.chips(isPhoto: isPhoto) }

    // MARK: Suggestion chips
    //
    // Chosen on device from the open clip (SuggestionSelection). The same clip keeps one
    // row for this editor session; another clip or the next launch rotates the tail.
    // A server list cannot see duration, frame size, speech, or music, so it is not used here.

    let chipSessionSeed = UUID().uuidString

    var clipSuggestions: [SuggestionPill] {
        SuggestionSelection.select(
            context: SuggestionSelection.context(stack: editStack, isPhoto: isPhoto),
            seed: SuggestionSelection.seed(session: chipSessionSeed, stack: editStack)
        )
    }

    /// A pill sends its full prompt (the label is only what the pill shows).
    func applySuggestion(_ pill: SuggestionPill) {
        submitPrompt(pill.prompt)
    }

    /// Choose File: security-scoped read, copied into the app sandbox by the shared import path.
    /// With a session already open, a chosen file APPENDS to the timeline project
    /// (audio included); in an empty editor it takes the legacy first-import path.
    func importFile(_ url: URL) async {
        let accessed = url.startAccessingSecurityScopedResource()
        defer { if accessed { url.stopAccessingSecurityScopedResource() } }
        if localVideoURL != nil {
            _ = await appendImportedMedia(url)
        } else {
            await handleImport(.success([url]))
        }
    }

    private var processingTask: Task<Void, Never>?

    enum CaptionIntent: Equatable {
        case generate
        case translate(language: String)
        case burnIn
        case otherEdit
    }

    /// Imports a local file URL (copied into app-owned temp storage). The UI imports from
    /// Photos via `PhotosPicker` → `loadImportPickerItems`; this path is kept for tests/local URLs.
    func handleImport(_ result: Result<[URL], Error>) async {
        switch result {
        case .success(let urls):
            guard let url = urls.first else { return }
            state = .importing
            lastError = nil
            do {
                let video = try await Task.detached {
                    try ImportedVideo.copy(from: url)
                }.value
                finishImport(video, message: "Imported \(video.url.lastPathComponent)")
                // Multi-file imports: the first file takes the legacy path, the rest
                // append to the (newly materialised) timeline project in order.
                for extra in urls.dropFirst() {
                    let copied = try await Task.detached { try ImportedVideo.copy(from: extra) }.value
                    _ = await appendImportedMedia(copied.url)
                }
            } catch {
                failImport(isPhoto: MediaMIME.isImage(url: url) || error is PhotoTranscoder.TranscodeError)
            }
        case .failure:
            failImport(isPhoto: false)
        }
    }

    /// Photos multi-select import: starts a new session from the selection, in pick order.
    /// The first video becomes the base and the other videos append to its timeline; a photo
    /// opens (photo mode) only when no video was picked, since photos can't join a video
    /// project. Items that are skipped or fail to load are named in one chat line.
    func loadImportPickerItems(_ items: [PhotosPickerItem]) async {
        guard !items.isEmpty else { return }
        state = .importing
        lastError = nil
        // Reset selection so choosing the same items again triggers another import.
        defer { importPickerItems = [] }
        var videos: [ImportedVideo] = []
        var photos: [ImportedVideo] = []
        var failures = 0
        var photoFailed = false
        for (index, item) in items.enumerated() {
            if Task.isCancelled { break }
            if items.count > 1 { importStatus = "Importing \(index + 1) of \(items.count)…" }
            let pickedPhoto = item.supportedContentTypes.contains { $0.conforms(to: .image) }
                && !item.supportedContentTypes.contains { $0.conforms(to: .movie) }
            do {
                guard let video = try await ImportedVideo.load(from: item) else {
                    throw APIError.message(UXCopy.videoImportFailed)
                }
                if video.isPhoto { photos.append(video) } else { videos.append(video) }
            } catch {
                failures += 1
                photoFailed = photoFailed || pickedPhoto || error is PhotoTranscoder.TranscodeError
            }
        }
        importStatus = nil
        await importSelection(videos: videos, photos: photos, failures: failures, photoFailed: photoFailed)
    }

    /// Applies a loaded multi-select (see `loadImportPickerItems`); split out so the
    /// ordering rules are testable without a Photos library.
    func importSelection(videos: [ImportedVideo], photos: [ImportedVideo], failures: Int, photoFailed: Bool = false) async {
        guard let base = videos.first ?? photos.first else {
            failImport(isPhoto: photoFailed)
            return
        }
        var notes: [String] = []
        if videos.isEmpty, photos.count > 1 {
            await importSlideshow(photos)
        } else {
            let extraVideos = videos.dropFirst()
            finishImport(base, message: base.isPhoto ? "Imported photo from Photos"
                         : extraVideos.isEmpty ? "Imported from Photos" : "Imported \(videos.count) videos from Photos")
            for video in extraVideos {
                _ = await appendImportedMedia(video.url)
            }
            if !base.isPhoto, !photos.isEmpty {
                notes.append("\(photos.count) photo(s) weren't added — photos can't join a video project.")
            }
        }
        if failures > 0 { notes.append("\(failures) item(s) couldn't be imported.") }
        if !notes.isEmpty {
            messages.append(ChatMessage(role: .system, content: notes.joined(separator: " ")))
        }
    }

    /// Several photos (and no video): joined in pick order into one slideshow video.
    private func importSlideshow(_ photos: [ImportedVideo]) async {
        state = .importing
        importStatus = "Building slideshow…"
        do {
            let url = try await SlideshowBuilder.build(photos: photos.map(\.url)) { fraction in
                Task { @MainActor [weak self] in
                    guard let self, self.state == .importing else { return }
                    self.importStatus = "Building slideshow… \(Int(fraction * 100))%"
                }
            }
            importStatus = nil
            finishImport(ImportedVideo(url: url), message: "Made a slideshow from \(photos.count) photos")
            sessionStartedFromPhotos = true
        } catch {
            importStatus = nil
            failImport(isPhoto: true)
        }
    }

    private func finishImport(_ video: ImportedVideo, message: String) {
        localVideoURL = video.url
        resetPlayhead()
        captionArtifacts = CaptionArtifacts()
        importError = nil
        state = .ready
        messages.append(ChatMessage(role: .system, content: message))
        sessionStartedFromPhotos = video.isPhoto
        startEditing(video.url)
    }

    // MARK: - Native edit stack

    /// Resets the edit stack to a new base and shows it.
    func startEditing(_ url: URL) {
        editStack = nil
        undoManager?.removeAllActions(withTarget: self)
        composedVideo = nil
        previewItem = nil
        previewPhoto = nil
        Task { _ = await ensureStack() }
    }

    /// The stack for the current `localVideoURL` (created on demand).
    @discardableResult
    func ensureStack() async -> EditStack? {
        guard let url = localVideoURL else { return nil }
        if let stack = editStack, stack.base == url { return stack }
        guard let canvas = await Self.loadCanvas(url) else { return nil }
        // Another caller may have created the stack while the canvas loaded (an import
        // appending clips right after `startEditing`); replacing it would drop its project.
        if let stack = editStack, stack.base == url { return stack }
        let stack = EditStack(base: url, baseCanvas: canvas)
        editStack = stack
        // Server-side size trail: what the app actually received as its source,
        // so an export that comes out smaller can be traced to the import, a
        // cloud rebase, or the render itself (see export_render/export_guard).
        Telemetry.shared.track("edit_base", props: [
            "via": "open", "base_w": canvas.width, "base_h": canvas.height,
            "ext": url.pathExtension.lowercased(), "is_photo": canvas.isPhoto,
        ])
        await refreshPreview()
        return stack
    }

    /// Size/duration/audio of a file, with orientation applied.
    nonisolated static func loadCanvas(_ url: URL) async -> NativeCanvas? {
        if MediaMIME.isImage(url: url) {
            guard let size = PhotoTranscoder.orientedPixelSize(of: url) else { return nil }
            return NativeCanvas(width: size.width, height: size.height, duration: 0, isPhoto: true, hasAudio: false)
        }
        let asset = AVURLAsset(url: url)
        guard let track = try? await asset.loadTracks(withMediaType: .video).first,
              let (size, transform) = try? await track.load(.naturalSize, .preferredTransform) else { return nil }
        let oriented = CGRect(origin: .zero, size: size).applying(transform)
        let duration = (try? await asset.load(.duration)).map(CMTimeGetSeconds) ?? 0
        let hasAudio = !((try? await asset.loadTracks(withMediaType: .audio)) ?? []).isEmpty
        return NativeCanvas(
            width: Int(abs(oriented.width).rounded()),
            height: Int(abs(oriented.height).rounded()),
            duration: duration.isFinite ? duration : 0,
            isPhoto: false,
            hasAudio: hasAudio
        )
    }

    /// Rebuilds the preview from the stack. Video: new composed `AVPlayerItem` (instant,
    /// nothing is rendered). Photo: Core Image render of the edited photo.
    func refreshPreview() async {
        syncMirroredProject()
        guard let stack = editStack else { return }
        previewGeneration += 1
        let generation = previewGeneration
        if stack.isPhoto {
            let image = await Task.detached(priority: .userInitiated) { try? PhotoRenderer.previewImage(stack) }.value
            guard generation == previewGeneration else { return }
            previewPhoto = image
            previewItem = nil
            composedVideo = nil
        } else if stack.isTimelineProject, let project = stack.project {
            if project.videoClips.isEmpty {
                // Empty timeline (every clip deleted): nothing to preview, and
                // composing it traps inside AVFoundation (see ProjectComposer's
                // no_video_clips guard) — just clear the preview.
                composedVideo = nil
                previewItem = nil
                previewPhoto = nil
                return
            }
            // Multi-clip preview comes straight from the project composition — no
            // intermediate file is rendered. The generation counter drops results of
            // superseded edits so an older build can't overwrite a newer preview.
            // A compose failure leaves the preview black; report it (it was
            // previously swallowed by try?, which made export/preview failures
            // in opened projects undiagnosable).
            let composed: ComposedVideo
            do {
                composed = try await NativeComposer.compose(project: project)
            } catch {
                Telemetry.shared.track("preview_compose_fail", props: ["detail": "\(error)"])
                return
            }
            guard generation == previewGeneration else { return }
            composedVideo = composed
            previewItem = composed.makePlayerItem()
            previewPhoto = nil
        } else {
            guard let composed = try? await NativeComposer.compose(stack) else { return }
            guard generation == previewGeneration else { return }
            composedVideo = composed
            previewItem = composed.makePlayerItem()
            previewPhoto = nil
        }
    }

    // MARK: - Undo / Redo

    /// The window's undo manager (shake to undo). Set by the view; each step registers its
    /// inverse, and the edit stack stays the source of truth.
    weak var undoManager: UndoManager?

    /// A new edit on the stack: shows it, clears Redo (in `push`) and registers shake-to-undo.
    func commitEdit(_ stack: EditStack) {
        var stack = stack
        // Any edit unarchives the project (#125 Phase 3).
        let unarchived = stack.project?.isArchived == true
        if unarchived { stack.project?.isArchived = nil }
        editStack = stack
        registerUndo(redo: false)
        if unarchived { saveTimelineProject() }
    }

    /// Undo the last edit (Design §3). Never touches the base file.
    func undoLastEdit(registering: Bool = true) {
        guard var stack = editStack, stack.undo() else { return }
        apply(stack)
        if registering { registerUndo(redo: true) }
    }

    /// Re-apply the last undone edit.
    func redoLastEdit(registering: Bool = true) {
        guard var stack = editStack, stack.redo() else { return }
        apply(stack)
        if registering { registerUndo(redo: false) }
    }

    /// Top-bar buttons go through the undo manager when it has the step, so its stack
    /// (shake to undo) stays in sync with ours; otherwise they act on the edit stack directly.
    func performUndo() {
        if let manager = undoManager, manager.canUndo { manager.undo() } else { undoLastEdit(registering: false) }
    }

    func performRedo() {
        if let manager = undoManager, manager.canRedo { manager.redo() } else { redoLastEdit(registering: false) }
    }

    var canUndo: Bool { editStack?.canUndo == true && !isBusy }
    var canRedo: Bool { editStack?.canRedo == true && !isBusy }

    private func apply(_ stack: EditStack) {
        var stack = stack
        // Undo/redo restore an older project snapshot; pin/archive are library
        // state, not edits, so keep the current values (#125 Phase 3).
        if stack.project != nil, let current = editStack?.project {
            stack.project?.isPinned = current.isPinned
            stack.project?.isArchived = nil
        }
        editStack = stack
        localVideoURL = stack.base
        // Undo/redo restore the stack's project snapshot too — persist it,
        // or the undone edit resurrects from project.json on the next launch.
        // (Mutations save via performTimelineCommand; undo/redo land here.)
        // No-op for legacy stacks: saveTimelineProject guards on project.
        saveTimelineProject()
        Task { await refreshPreview() }
    }

    /// Registers the inverse step: after an edit/redo that's Undo, after an undo it's Redo.
    private func registerUndo(redo: Bool) {
        guard let manager = undoManager else { return }
        manager.registerUndo(withTarget: self) { target in
            MainActor.assumeIsolated {
                if redo { target.redoLastEdit() } else { target.undoLastEdit() }
            }
        }
        manager.setActionName(UXCopy.editActionName)
    }

    /// Import failed: keep the current clip; photos get the import-step copy + "Choose another".
    private func failImport(isPhoto: Bool) {
        state = .failed
        if isPhoto {
            importError = UXCopy.importFailedFormat
            lastError = UXCopy.importFailedFormat
        } else {
            importError = nil
            lastError = UXCopy.videoImportFailed
        }
    }

    /// Server 415 `unsupported_image_format` (should be unreachable: photos are JPEG/PNG
    /// before upload). Shown at the import step, not as an edit card.
    private func showUnsupportedImageFormat() {
        localVideoURL = nil
        captionArtifacts = CaptionArtifacts()
        importError = UXCopy.importFailedFormat
        lastError = nil
        state = .empty
    }

    /// Retry from a generic failed edit card: resend the same prompt.
    func retry(_ card: EditFailureCard) {
        guard card.showsRetry, let prompt = card.retryPrompt else { return }
        guard !state.isBusy else { return }
        composerText = prompt
        sendMessage()
    }

    func loadBundledTestVideo() {
        guard canAutoLoadBundledTestVideo else { return }
        guard let url = bundledTestVideoURL else {
            state = .failed
            lastError = "Test video unavailable"
            return
        }
        processingTask?.cancel()
        activeJobId = nil
        messages = []
        composerText = ""
        localVideoURL = url
        importPickerItems = []
        lastError = nil
        captionArtifacts = CaptionArtifacts()
        processingOverlay = .editing
        state = .ready
        showSampleChips = true
        messages.append(ChatMessage(role: .system, content: "Loaded test video"))
    }

    /// User-initiated "Try the sample clip" from the empty-state import panel.
    func loadSampleClip() {
        guard !state.isBusy else { return }
        guard let url = bundledTestVideoURL else {
            state = .failed
            lastError = "Sample clip unavailable"
            return
        }
        localVideoURL = url
        lastError = nil
        importError = nil
        captionArtifacts = CaptionArtifacts()
        processingOverlay = .editing
        state = .ready
        showSampleChips = true
        messages.append(ChatMessage(role: .system, content: "Loaded sample clip"))
        startEditing(url)
    }

    /// Clears the whole session for a fresh timeline project (used by the timeline's
    /// "New project" action). Saved projects on disk are not touched.
    func resetSessionForNewProject() {
        processingTask?.cancel()
        clearWireContext()
        transcriptBaseIndex = messages.count
        activeJobId = nil
        localVideoURL = nil
        editStack = nil
        previewItem = nil
        previewPhoto = nil
        composedVideo = nil
        captionArtifacts = CaptionArtifacts()
        importError = nil
        importStatus = nil
        startNewProjectOnNextImport = true
        resetPlayhead()
        state = .empty
    }

    func resetBundledTestVideoIfNeeded() {
        guard shouldResetBundledTestVideo else { return }
        processingTask?.cancel()
        activeJobId = nil
        state = .empty
        messages = []
        composerText = ""
        self.localVideoURL = nil
        importPickerItems = []
        lastError = nil
        captionArtifacts = CaptionArtifacts()
        processingOverlay = .editing
        showSampleChips = true
    }

    /// The Add soundtrack button shows for an open video (photos: later phase).
    var soundtrackButtonAvailable: Bool {
        localVideoURL != nil && editStack?.isPhoto != true
    }

    /// Pre-fills the composer with the soundtrack prompt; the user edits and sends it.
    func prefillSoundtrackPrompt() {
        composerText = Self.soundtrackPrompt(duration: editStack?.canvas.duration)
        Telemetry.shared.track("soundtrack_button_tapped")
    }

    nonisolated static func soundtrackPrompt(duration: Double?) -> String {
        let length = duration.flatMap { $0 > 0 ? "about \(Int($0.rounded())) seconds long" : nil }
        return "Add a music soundtrack to this video. Generate an original track that fits it, "
            + "\(length ?? "about as long as the video"), and add it as the music track."
    }

    func applySampleChip(_ chip: String) {
        composerText = chip
        sendMessage()
    }

    /// True while a turn (chat round-trip or edit) is running.
    var isBusy: Bool { state.isBusy }

    /// Sends a prompt now, or queues it (FIFO) while an edit is running. Queued prompts
    /// show immediately as a user bubble labelled "Queued" (Design #96).
    func submitPrompt(_ raw: String) {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        if isBusy {
            let message = ChatMessage(role: .user, content: text)
            messages.append(message)
            queuedPrompts.append((message.id, text))
            queuedPromptIDs.append(message.id)
            return
        }
        composerText = text
        sendMessage()
    }

    /// Starts the next queued prompt once the editor is idle.
    private func drainQueueIfIdle() {
        guard !isBusy, !queuedPrompts.isEmpty else { return }
        let next = queuedPrompts.removeFirst()
        queuedPromptIDs.removeAll { $0 == next.id }
        startTurn(text: next.text)
    }

    func sendMessage() {
        let text = composerText.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        composerText = ""
        if isBusy {
            // Keep order: the running edit finishes first.
            let message = ChatMessage(role: .user, content: text)
            messages.append(message)
            queuedPrompts.append((message.id, text))
            queuedPromptIDs.append(message.id)
            return
        }
        messages.append(ChatMessage(role: .user, content: text))
        startTurn(text: text)
    }

    private func startTurn(text: String) {
        loadEditRecipes()
        var library = editRecipes
        library.beginUserTurn()
        editRecipes = library
        lastError = nil
        var resolved = EditorRoute.route(for: text)
        if case .captions = resolved, !cloudProcessingEnabled {
            // Server captions need an upload; with Cloud processing off the model decides.
            resolved = .chat(text)
        }
        let route = resolved
        turnOutcome = EditTurnOutcome()
        turnPrompt = text
        let editSource: String
        switch route {
        case .chat: editSource = "chat"
        case .tool: editSource = "chip"
        case .captions: editSource = "captions"
        }
        Telemetry.shared.track("edit_start", props: ["source": editSource])
        switch route {
        case .captions(let intent):
            processingOverlay = Self.overlay(for: intent)
        case .tool, .chat:
            processingOverlay = .editing
        }
        state = .processing

        processingTask?.cancel()
        processingTask = Task {
            switch route {
            case .captions(.generate):
                await runGenerateCaptions()
            case .captions(.translate(let language)):
                await runTranslateCaptions(targetLanguage: language)
            case .captions(.burnIn), .captions(.otherEdit):
                await runBurnIn()
            case .tool(let name, let arguments):
                // Chip shortcut: same validation/execution path as a model tool call.
                let call = ClientToolCall(id: "chip-\(UUID().uuidString.prefix(8))", name: name, arguments: arguments)
                _ = await executeToolCall(call)
                finishTurn()
            case .chat(let prompt):
                if case .answer(let task) = SpeechQuestion.route(prompt) {
                    await runSpeechAnswer(task)
                } else if !isPhoto, let edit = HeavyEditRoute.route(prompt) {
                    // Same execution path as a model tool call: cloud job, then rebase (undoable).
                    let call = ClientToolCall(id: "route-\(UUID().uuidString.prefix(8))", name: edit.tool, arguments: edit.arguments)
                    _ = await executeToolCall(call)
                    finishTurn()
                } else {
                    await runChatTurn(prompt: prompt)
                }
            }
            if !Task.isCancelled {
                onInferenceFinished?()
            }
            self.drainQueueIfIdle()
        }
    }

    static func detectCaptionIntent(_ prompt: String) -> CaptionIntent {
        let lower = prompt.lowercased()
        if lower.contains("burn") {
            return .burnIn
        }
        if lower.contains("translate") {
            if lower.contains("spanish") || lower.contains("español") || lower.contains("es ") || lower.hasSuffix(" es") {
                return .translate(language: "Spanish")
            }
            if lower.contains("french") || lower.contains("français") {
                return .translate(language: "French")
            }
            if lower.contains("chinese") || lower.contains("zh") {
                return .translate(language: "Chinese")
            }
            // "Translate to X" — take trailing token when present
            if let range = lower.range(of: "translate to ") {
                let rest = prompt[range.upperBound...].trimmingCharacters(in: .whitespacesAndNewlines)
                if !rest.isEmpty {
                    return .translate(language: String(rest.prefix(32)))
                }
            }
            return .translate(language: "Spanish")
        }
        if lower.contains("caption") || lower.contains("subtitl") {
            return .generate
        }
        return .otherEdit
    }

    static func overlay(for intent: CaptionIntent) -> ProcessingOverlayKind {
        switch intent {
        case .generate: return .generatingCaptions
        case .translate: return .translating
        case .burnIn: return .burningSubtitles
        case .otherEdit: return .editing
        }
    }

    // MARK: - Captions three steps (sync; NOT one async captions job)

    private func ensureClientAndToken() async throws -> APIClient {
        guard let client = apiClient else {
            throw APIError.message("API client unavailable")
        }
        if client.sampleModeEnabled {
            _ = try await client.ensureSampleAccessToken()
        }
        return client
    }

    private func readLocalVideoData() throws -> (Data, URL) {
        guard let videoURL = localVideoURL else {
            throw APIError.message("Import a video first")
        }
        let accessed = videoURL.startAccessingSecurityScopedResource()
        defer { if accessed { videoURL.stopAccessingSecurityScopedResource() } }
        let data = try Data(contentsOf: videoURL)
        return (data, videoURL)
    }

    /// Server captions upload the clip, so they only run with Cloud processing on and after the
    /// user confirms. (With it off captions stay on the device: `OnDeviceCaptioner`.)
    private func confirmServerCaptionsUpload() async -> Bool {
        guard cloudProcessingEnabled else { return false }
        return await confirm(LyricCaptionsCopy.serverCaptionsPrompt)
    }

    func runGenerateCaptions(language: String = "auto", confirmed: Bool = false) async {
        if !confirmed, !(await confirmServerCaptionsUpload()) {
            // Not now (or Cloud processing off): nothing was sent.
            state = localVideoURL == nil ? .empty : .ready
            processingOverlay = .editing
            return
        }
        do {
            let client = try await ensureClientAndToken()
            let (videoData, videoURL) = try readLocalVideoData()
            processingOverlay = .generatingCaptions
            let result = try await client.generateCaptions(
                videoData: videoData,
                mimeType: Self.mimeType(for: videoURL),
                language: language
            )
            captionArtifacts.srt = result.srt
            captionArtifacts.vtt = result.vtt
            captionArtifacts.language = result.language
            noteEditSuccess()
            state = .ready
            processingOverlay = .editing
            messages.append(
                ChatMessage(
                    role: .assistant,
                    content: "Captions ready — soft SRT/VTT chips below.",
                    downloadChips: Self.sourceChips(srt: result.srt, vtt: result.vtt)
                )
            )
        } catch is CancellationError {
            // cancelled
        } catch let error as APIError {
            finishCaptionFailure(error)
        } catch {
            finishCaptionFailure(APIError.message(error.localizedDescription))
        }
    }

    private func runTranslateCaptions(targetLanguage: String) async {
        guard cloudProcessingEnabled else {
            state = localVideoURL == nil ? .empty : .ready
            return
        }
        do {
            guard let srt = captionArtifacts.srt, !srt.isEmpty else {
                state = .failed
                lastError = "Generate captions first"
                messages.append(
                    ChatMessage(
                        role: .assistant,
                        content: "Couldn't translate — generate captions first"
                    )
                )
                return
            }
            let client = try await ensureClientAndToken()
            processingOverlay = .translating
            let result = try await client.translateCaptions(
                srtContent: srt,
                targetLanguage: targetLanguage
            )
            captionArtifacts.translatedSrt = result.srt
            captionArtifacts.translatedVtt = result.vtt
            captionArtifacts.targetLanguage = result.targetLanguage
            noteEditSuccess()
            state = .ready
            processingOverlay = .editing

            var chips = Self.sourceChips(
                srt: captionArtifacts.srt ?? srt,
                vtt: captionArtifacts.vtt ?? ""
            )
            chips.append(contentsOf: Self.translationChips(
                srt: result.srt,
                vtt: result.vtt,
                language: result.targetLanguage
            ))
            messages.append(
                ChatMessage(
                    role: .assistant,
                    content: "Translated to \(result.targetLanguage) — source + target chips below.",
                    downloadChips: chips
                )
            )
        } catch is CancellationError {
            // cancelled
        } catch let error as APIError {
            finishCaptionFailure(error, fallback: "Couldn't translate captions — try again")
        } catch {
            finishCaptionFailure(APIError.message(error.localizedDescription), fallback: "Couldn't translate captions — try again")
        }
    }

    /// Sync burn-in via POST /api/process-video (never jobs).
    private func runBurnIn() async {
        guard cloudProcessingEnabled else {
            state = localVideoURL == nil ? .empty : .ready
            return
        }
        do {
            guard let srt = captionArtifacts.srt, !srt.isEmpty else {
                state = .failed
                lastError = "Generate captions first"
                messages.append(
                    ChatMessage(
                        role: .assistant,
                        content: "Couldn't burn captions — generate captions first"
                    )
                )
                return
            }
            let client = try await ensureClientAndToken()
            let (videoData, videoURL) = try readLocalVideoData()
            processingOverlay = .burningSubtitles
            let burned = try await client.burnSubtitles(
                videoData: videoData,
                fileName: videoURL.lastPathComponent,
                mimeType: Self.mimeType(for: videoURL),
                srtContent: srt,
                translatedSrtContent: captionArtifacts.translatedSrt
            )
            let out = FileManager.default.temporaryDirectory
                .appendingPathComponent("burned-\(UUID().uuidString).mp4")
            try burned.write(to: out)
            await rebaseStack(onto: out)
            noteEditSuccess()
            state = .ready
            processingOverlay = .editing

            var chips = Self.sourceChips(srt: srt, vtt: captionArtifacts.vtt ?? "")
            if let tSrt = captionArtifacts.translatedSrt, let tVtt = captionArtifacts.translatedVtt {
                chips.append(contentsOf: Self.translationChips(
                    srt: tSrt,
                    vtt: tVtt,
                    language: captionArtifacts.targetLanguage ?? "translated"
                ))
            }
            messages.append(
                ChatMessage(
                    role: .assistant,
                    content: captionArtifacts.hasTranslation
                        ? "Burned dual-language preview — soft chips still available."
                        : "Burned captions into preview — soft chips still available.",
                    downloadChips: chips
                )
            )
        } catch is CancellationError {
            // cancelled
        } catch let error as APIError {
            finishCaptionFailure(error, fallback: "Couldn't burn captions — try again")
        } catch {
            finishCaptionFailure(APIError.message(error.localizedDescription), fallback: "Couldn't burn captions — try again")
        }
    }

    /// Usage limit hit → keep the current clip, present the Paywall sheet (not the failed state).
    /// Returns true when the error was a paywall signal and has been handled.
    @discardableResult
    /// Whether a bare HTTP 429 is the free-quota gate rather than a transient
    /// rate limit, judged from the account standing in `GET /api/auth/status`:
    /// authenticated, no subscription, not in an unlimited period, and today's
    /// free quota fully used. Pure decision — unit-tested.
    static func isQuotaExhausted429(statusCode: Int?, status: AuthStatus) -> Bool {
        guard statusCode == 429, status.authenticated else { return false }
        guard status.user?.hasSubscription != true, !status.isUnlimited else { return false }
        return status.dailyRemaining == 0
    }

    /// `APIClient.error(forStatus:)` maps a 429 to `.paywallRequired` only when
    /// the body carries the JSON code; a plain-text 429 (the rate limiter's
    /// response) lands in `.httpStatus` and would otherwise surface as a
    /// generic failure whose Retry can never succeed. When the account
    /// standing says the free quota is what ran out, present the upgrade path
    /// instead of the failure card.
    private func presentUpgradeForQuota429IfNeeded(_ error: Error) async -> Bool {
        guard let apiError = error as? APIError, !apiError.isPaywall,
              apiError.httpStatusCode == 429, let client = apiClient,
              let status = try? await client.fetchAuthStatus() else { return false }
        guard Self.isQuotaExhausted429(statusCode: apiError.httpStatusCode, status: status) else { return false }
        return handlePaywallIfNeeded(APIError.paywallRequired(nil))
    }

    func handlePaywallIfNeeded(_ error: Error) -> Bool {
        guard let apiError = error as? APIError, apiError.isPaywall else { return false }
        processingOverlay = .editing
        activeJobId = nil
        lastError = nil
        state = localVideoURL == nil ? .empty : .ready
        messages.append(
            ChatMessage(
                role: .assistant,
                content: "You've used today's free edits — upgrade to keep editing."
            )
        )
        onPaywallRequired?()
        return true
    }

    private func finishCaptionFailure(_ error: APIError, fallback: String? = nil) {
        if handlePaywallIfNeeded(error) { return }
        noteEditError(kind: error.serverFailureKind)
        state = .failed
        processingOverlay = .editing
        let copy: String
        if case .noSpeechDetected = error {
            copy = error.captionsChatMessage
        } else if error.serverFailureKind == .photoUnsupported {
            copy = UXCopy.photoUnsupported
        } else if let fallback {
            copy = fallback
        } else {
            copy = error.captionsChatMessage
        }
        // Fixed copy only; never the server's or system's error text.
        lastError = copy
        messages.append(ChatMessage(role: .assistant, content: copy))
        // No fake VTT/SRT chips on failure.
    }

    static func sourceChips(srt: String, vtt: String) -> [CaptionDownloadChip] {
        var chips: [CaptionDownloadChip] = []
        if !srt.isEmpty {
            chips.append(CaptionDownloadChip(label: "SRT", filename: "captions.srt", content: srt))
        }
        if !vtt.isEmpty {
            chips.append(CaptionDownloadChip(label: "VTT", filename: "captions.vtt", content: vtt))
        }
        return chips
    }

    static func translationChips(srt: String, vtt: String, language: String) -> [CaptionDownloadChip] {
        let tag = language.prefix(2).uppercased()
        var chips: [CaptionDownloadChip] = []
        if !srt.isEmpty {
            chips.append(CaptionDownloadChip(label: "\(tag) SRT", filename: "captions-\(tag.lowercased()).srt", content: srt))
        }
        if !vtt.isEmpty {
            chips.append(CaptionDownloadChip(label: "\(tag) VTT", filename: "captions-\(tag.lowercased()).vtt", content: vtt))
        }
        return chips
    }

    // MARK: - Free-text edits → server chat tool calls (execution: "client")

    /// Hard local stop matching the server's progress-aware cap (15).
    static let maxClientRounds = 15

    /// Sends free text to `/api/chat` in client-execution mode. The model picks the tools
    /// and args; each tool call runs here (server jobs API for now) and its result is posted
    /// back until `status: "final"`. There is no local keyword fallback.
    func runChatTurn(prompt: String) async {
        pendingSpeechAttachment = nil
        guard let client = apiClient else {
            finishChatFailure(APIError.message("API client unavailable"))
            return
        }
        do {
            try await prepareAuth(client)
            // Seed with the project's restored wire context (Phase 2, #125) so
            // a follow-up edit builds on the earlier conversation; the server
            // stays stateless and simply receives the fuller history.
            let wireSeed = wireContext
            var conversation: [JSONValue] = wireSeed + [ClientChat.userMessage(prompt)]
            var response = try await client.sendClientChat(
                ClientChatRequest(messages: conversation, media: await currentMedia(), thumbnails: await currentThumbnails())
            )
            var rounds = 0
            defer { currentTurnToken = nil }
            while response.status == "tool_calls", !response.toolCalls.isEmpty, rounds < Self.maxClientRounds {
                rounds += 1
                currentTurnToken = response.turnToken
                var results: [(callId: String, result: ClientToolResult)] = []
                for (index, call) in response.toolCalls.enumerated() {
                    if Task.isCancelled { return }
                    let total = response.toolCalls.count
                    if total > 1 || rounds > 1 {
                        toolProgress = ToolProgress(
                            label: Self.label(for: call.name),
                            startedAt: toolProgress?.startedAt ?? Date(),
                            step: total > 1 ? index + 1 : rounds,
                            stepCount: total > 1 ? total : nil
                        )
                    }
                    let result = await executeToolCall(call)
                    if Task.isCancelled { return }
                    results.append((call.id, result))
                    if importError != nil, localVideoURL == nil { break }
                }
                conversation = ClientChat.continuation(previous: conversation, response: response, results: results)
                if importError != nil, localVideoURL == nil {
                    // 415: the photo is gone from the editor; stop the loop at the import step.
                    finishTurn()
                    return
                }
                state = .processing
                processingOverlay = .editing
                response = try await client.sendClientChat(
                    ClientChatRequest(
                        messages: conversation,
                        media: await currentMedia(),
                        thumbnails: await currentThumbnails(),
                        turnToken: response.turnToken
                    )
                )
            }
            if let text = response.finalText?.trimmingCharacters(in: .whitespacesAndNewlines), !text.isEmpty {
                appendAssistantReply(text)
            } else if pendingSpeechAttachment != nil {
                appendAssistantReply(pendingSpeechAttachment?.fallbackText ?? "")
            }
            recordCompletedWireTurn(seed: wireSeed, previous: conversation, response: response)
            finishTurn()
        } catch is CancellationError {
            // User sent another message or view torn down.
        } catch {
            if Task.isCancelled { return }
            if await presentUpgradeForQuota429IfNeeded(error) { return }
            finishChatFailure(error)
        }
    }

    // MARK: - Transcript + auto-title (Phase 2, #125)

    /// Saves the current project's slice of the visible chat to transcript.json
    /// and auto-titles a still-default project from its first user prompt.
    /// Messages sent before a project materialises are adopted by the first
    /// project the session creates (mirrors the wire-context rule).
    func persistTranscript() {
        guard let project = timelineProject else { return }
        if transcriptBaseIndex > messages.count { transcriptBaseIndex = 0 }
        let slice = Array(messages[transcriptBaseIndex...])
        TranscriptStore.save(slice, projectID: project.id)
        if let prompt = slice.first(where: { $0.role == .user })?.content {
            var titled = project
            if titled.applyAutoTitle(from: prompt), var stack = editStack {
                stack.project = titled
                editStack = stack
                saveTimelineProject()
            }
        }
    }

    // MARK: - Wire context (Phase 2, #125)

    /// Loads a project's saved wire turns as the session's model context
    /// (sanitised + budget-pruned; empty when the project has none saved).
    func restoreWireContext(forProject projectID: UUID) {
        wireContext = WireTurnStore.restoredContext(projectID: projectID)
        wireContextProjectID = projectID
    }

    /// Drops the session's wire context (new project / session reset).
    func clearWireContext() {
        wireContext = []
        wireContextProjectID = nil
    }

    /// Appends a completed chat turn's wire messages to the session context
    /// and persists them under the current project, when one exists. Turns
    /// recorded before a project materialises are adopted by the first
    /// project the session creates; if the context was restored from a
    /// different project than the one now open, the turn starts that
    /// project's context fresh instead of mixing two conversations.
    private func recordCompletedWireTurn(seed: [JSONValue], previous: [JSONValue], response: ClientChatResponse) {
        let delta = ClientChat.completedTurnMessages(seed: seed, previous: previous, response: response)
        guard !delta.isEmpty else { return }
        if let projectID = timelineProject?.id {
            if let owner = wireContextProjectID, owner != projectID {
                wireContext = delta
            } else {
                wireContext += delta
            }
            wireContextProjectID = projectID
            WireTurnStore.save(wireContext, projectID: projectID)
        } else {
            wireContext += delta
        }
    }

    // MARK: - Edit telemetry

    private func noteEditSuccess() {
        Telemetry.shared.track("edit_success")
    }

    /// Kind only — never the error's message text (may echo user content).
    private func noteEditError(kind: EditFailureKind) {
        Telemetry.shared.track("edit_error", props: ["kind": kind.rawValue])
    }

    /// Ends a turn and shows at most one end-of-turn card (generic → Retry; invalid
    /// arguments only when nothing succeeded). Photo-unsupported cards were already shown.
    private func finishTurn() {
        processingOverlay = .editing
        activeJobId = nil
        if let card = turnOutcome.endOfTurnCard(prompt: turnPrompt) {
            noteEditError(kind: card.kind)
            messages.append(.failure(card))
        } else {
            noteEditSuccess()
        }
        turnOutcome = EditTurnOutcome()
        toolProgress = nil
        if state == .processing || state == .failed {
            state = localVideoURL == nil ? .empty : .ready
        }
        isCloudStepRunning = false
    }

    /// The chat request itself failed. Copy comes from the stable code only.
    private func finishChatFailure(_ error: Error) {
        if handlePaywallIfNeeded(error) { return }
        processingOverlay = .editing
        activeJobId = nil
        let apiError = error as? APIError
        if case .clientModeUnavailable = apiError {
            // Keep the clip usable; this is not an edit failure.
            noteEditError(kind: .unavailable)
            state = localVideoURL == nil ? .empty : .ready
            messages.append(ChatMessage(role: .assistant, content: APIError.clientModeUnavailable.errorDescription ?? UXCopy.generic))
            return
        }
        let kind = apiError?.serverFailureKind ?? .generic
        if kind == .unsupportedImageFormat {
            noteEditError(kind: .unsupportedImageFormat)
            showUnsupportedImageFormat()
            return
        }
        state = localVideoURL == nil ? .empty : .ready
        lastError = nil
        let card = EditFailureCard(kind: kind, retryPrompt: kind.allowsRetry ? turnPrompt : nil)
        noteEditError(kind: card.kind)
        messages.append(.failure(card))
        turnOutcome = EditTurnOutcome()
    }

    private func prepareAuth(_ client: APIClient) async throws {
        if client.sampleModeEnabled {
            _ = try await client.ensureSampleAccessToken()
        } else {
            try? await client.ensureDeviceSession()
        }
    }

    /// Metadata for the model (`media` in the client-mode request). Never uploads the clip.
    func currentMedia() async -> ClientMedia? {
        guard let url = localVideoURL else { return nil }
        if let stack = await ensureStack() {
            // The edited clip, as the user sees it.
            let canvas = stack.canvas
            if canvas.isPhoto {
                return ClientMedia(type: "image", width: canvas.width, height: canvas.height)
            }
            let fps = try? await AVURLAsset(url: stack.base).loadTracks(withMediaType: .video).first?.load(.nominalFrameRate)
            var project = stack.project?.summary()
            project?.playheadSeconds = playhead.seconds
            return ClientMedia(
                type: "video",
                duration: stack.project?.durationSeconds ?? canvas.duration,
                width: stack.project?.canvas.width ?? canvas.width,
                height: stack.project?.canvas.height ?? canvas.height,
                fps: fps.flatMap { $0 > 0 ? Double($0) : nil },
                hasAudio: canvas.hasAudio,
                project: project
            )
        }
        if MediaMIME.isImage(url: url) {
            return ClientMedia(type: "image")
        }
        let asset = AVURLAsset(url: url)
        let duration = (try? await asset.load(.duration)).map { CMTimeGetSeconds($0) }
        var width: Int?
        var height: Int?
        var fps: Double?
        if let track = try? await asset.loadTracks(withMediaType: .video).first,
           let loaded = try? await track.load(.naturalSize, .preferredTransform, .nominalFrameRate) {
            let (size, transform, rate) = loaded
            let oriented = size.applying(transform)
            width = Int(abs(oriented.width).rounded())
            height = Int(abs(oriented.height).rounded())
            fps = rate > 0 ? Double(rate) : nil
        }
        let hasAudio = ((try? await asset.loadTracks(withMediaType: .audio)) ?? []).isEmpty == false
        return ClientMedia(
            type: "video",
            duration: duration.flatMap { $0.isFinite ? $0 : nil },
            width: width,
            height: height,
            fps: fps,
            hasAudio: hasAudio
        )
    }

    /// Executes one tool call (from the model or a chip). Missing required args are never
    /// sent to the server — they go back to the model as `ok: false`.
    func executeToolCall(_ call: ClientToolCall) async -> ClientToolResult {
        recipeCaptureCall = call
        defer { recipeCaptureCall = nil }
        let tool = ToolCatalog.canonicalName(call.name)
        if call.argumentsError != nil {
            return record(.failure(ServerErrorCode.invalidArguments, on: .device), kind: .invalidArguments)
        }
        if tool == "edit_recipe" {
            let result = await executeEditRecipe(call)
            let kind: EditFailureKind? = result.ok ? nil : (result.error == "no_media" ? .generic : .invalidArguments)
            return record(result, kind: kind)
        }
        guard var stack = await ensureStack() else {
            return record(.failure("no_media", on: .device), kind: .generic)
        }
        // Read-only on-device analysis (analyze_media / search_media, pick_thumbnail) runs
        // before any photo-to-video promotion: it never needs a timeline.
        if Self.mediaAnalysisToolNames.contains(tool) {
            let result = await executeMediaAnalysisTool(call)
            return record(result, kind: result.ok ? nil : EditFailureKind.from(deviceCode: result.error))
        }
        if tool == ThumbnailPicker.toolName {
            let result = await executePickThumbnail(call)
            return record(result, kind: result.ok ? nil : EditFailureKind.from(deviceCode: result.error))
        }
        if stack.isPhoto, tool == "run_edit_plan", StillVideoPromotion.planNeedsStillVideo(call.arguments) {
            let requested = StillVideoPromotion.planStillVideoDuration(call.arguments)
            do {
                try await promotePhotoToStillVideo(duration: StillVideoPromotion.duration(requested: requested))
            } catch {
                return stillVideoFailure()
            }
            guard let promoted = await ensureStack() else {
                return record(.failure("no_media", on: .device), kind: .generic)
            }
            stack = promoted
        }
        if stack.isPhoto, StillVideoPromotion.needsStillVideo(tool: tool) {
            // Soundtrack tools without a requested duration wait until the
            // audio file is in hand so the still video can match its length.
            let requested = StillVideoPromotion.requestedDuration(tool: tool, arguments: call.arguments)
            let delayForSoundtrack = requested == nil && (tool == "add_soundtrack" || tool == "youtube_soundtrack")
            if !delayForSoundtrack {
                do {
                    try await promotePhotoToStillVideo(duration: StillVideoPromotion.duration(requested: requested))
                } catch {
                    return stillVideoFailure()
                }
                guard let promoted = await ensureStack() else {
                    return record(.failure("no_media", on: .device), kind: .generic)
                }
                stack = promoted
            }
        }
        if tool == HorizonLevel.toolName {
            return await runLevelHorizon(call: call)
        }
        if FilterGraphPlanner.handles(tool) {
            return await runFilterGraphTool(call: call)
        }
        if tool == SmartReframe.toolName {
            return await runSmartReframe(call: call)
        }
        if let planned = RegistryEffectPlanner.plan(tool: tool, arguments: call.arguments, isPhoto: stack.isPhoto) {
            switch planned {
            case .unsupported:
                break
            case .failure(let code):
                if code == ServerErrorCode.unsupportedForPhoto {
                    messages.append(.failure(EditFailureCard(kind: .photoUnsupported)))
                    return record(.failure(code, on: .device), kind: .photoUnsupported)
                }
                return record(.failure(code, on: .device), kind: .invalidArguments)
            case .list(let output):
                return record(.success(on: .device, output: output), kind: nil)
            case .native(let op, _):
                stack.push(EditEntry(tool: tool, op: op, toolCallId: call.id))
                commitEdit(stack)
                await refreshPreview()
                return record(.success(on: .device, output: [:]), kind: nil)
            case .command(let command):
                guard await ensureTimelineProject() != nil, let live = timelineProject else {
                    return record(.failure("no_media", on: .device), kind: .generic)
                }
                if let expected = call.arguments["expectedRevision"]?.doubleValue.map({ Int($0) }),
                   expected != live.revision {
                    var conflict = ClientToolResult.failure("project_revision_conflict", on: .device)
                    conflict.output = TimelineMutationState.conflictOutput(project: live)
                    return record(conflict, kind: .invalidArguments)
                }
                guard let performed = await performTimelineCommand(command), let updated = timelineProject else {
                    return record(.failure(lastError ?? "invalid_arguments", on: .device), kind: .invalidArguments)
                }
                return record(.success(on: .device, output: TimelineMutationState.successOutput(
                    project: updated, affected: performed.affectedIDs, createdClip: performed.createdID
                )), kind: nil)
            }
        }
        // Multi-clip timeline tools dispatch to the shared ProjectCommand layer.
        if TimelineTools.names.contains(tool) {
            let result = await executeTimelineTool(call)
            return record(result, kind: result.ok ? nil : EditFailureKind.from(deviceCode: result.error))
        }
        // Legacy single-clip tools on a timeline project are translated onto it
        // (selected clip / canvas / one-clip disambiguation) when a translation exists.
        // A target or range on a picture/audio tool is a timeline edit even when
        // the session is still a single-clip mirror of the EditStack.
        let wantsEditScope = EditTargetParsing.hasScope(call.arguments)
        if stack.isTimelineProject || wantsEditScope, let translated = await executeLegacyToolOnProject(call) {
            return record(translated, kind: translated.ok ? nil : EditFailureKind.from(deviceCode: translated.error))
        }
        switch NativeToolParser.plan(tool: tool, arguments: call.arguments, canvas: stack.canvas) {
        case .success(.query(let name)):
            return record(localQueryResult(name, media: await currentMedia()), kind: nil)
        case .success(.captions(let language, let burnIn)):
            return await runOnDeviceCaptions(call: call, stack: stack, language: language, burnIn: burnIn)
        case .success(.styleCaptions(let patch)):
            return await runStyleCaptions(call: call, stack: stack, patch: patch)
        case .success(.clearCaptions):
            return await runClearCaptions(call: call, stack: stack)
        case .success(.lyricCaptions(let request)):
            return await runLyricCaptions(call: call, stack: stack, request: request)
        case .success(.readSpeech(let task)):
            return await runReadSpeech(task: task, stack: stack)
        case .success(.youtubeSoundtrack(let url, let startOffset, let originalVolume)):
            return await runYouTubeSoundtrack(call: call, url: url, startOffset: startOffset, originalVolume: originalVolume)
        case .success(.generatedSoundtrack(let arguments, let originalVolume)):
            return await runGeneratedSoundtrack(call: call, arguments: arguments, originalVolume: originalVolume)
        case .success(.apply(let op)):
            // Face blur is drawn later, frame by frame: look at the picture before it so the
            // result says whether there were faces to hide (never "blurred" over no faces).
            // The check, and a fallback compose, run off the main actor.
            let faceCheck: JSONValue?
            if case .segment(let segment) = op, segment.action == "blur_faces" || segment.action == "pixelate_faces" {
                faceCheck = await measureFaceBlur(stack: stack, keep: segment.keep)
            } else {
                faceCheck = nil
            }
            stack.push(EditEntry(tool: tool, op: op, toolCallId: call.id))
            commitEdit(stack)
            await refreshPreview()
            messages.append(ChatMessage(role: .system, content: "\(Self.label(for: tool)) · \(UXCopy.onDevice)"))
            let canvas = stack.canvas
            var output: [String: JSONValue] = [
                "width": .number(Double(canvas.width)),
                "height": .number(Double(canvas.height)),
            ]
            if !canvas.isPhoto { output["duration"] = .number((canvas.duration * 1000).rounded() / 1000) }
            if let faceCheck {
                output["faceCheck"] = faceCheck
                if let note = faceCheck["note"] { output["note"] = note }
            }
            return record(.success(on: .device, output: output), kind: nil)
        case .failure(.unsupportedForPhoto):
            messages.append(.failure(EditFailureCard(kind: .photoUnsupported)))
            return record(.failure(ServerErrorCode.unsupportedForPhoto, on: .device), kind: .photoUnsupported)
        case .failure(.invalidArguments):
            return record(.failure(ServerErrorCode.invalidArguments, on: .device), kind: .invalidArguments)
        case .failure(.unsupportedOnDevice):
            guard cloudProcessingEnabled else {
                // Default: nothing is uploaded. Quiet card; the model explains in one line.
                messages.append(.failure(EditFailureCard(kind: .unavailable)))
                return record(.failure("unsupported_on_device", on: .device), kind: .unavailable)
            }
        }
        // Cloud processing is on and the tool has no native version: server path.
        let media = await currentMedia()
        let plan = ToolCatalog.plan(
            tool: tool,
            arguments: call.arguments,
            mediaDuration: media?.duration,
            isPhoto: isPhoto
        )
        switch plan {
        case .reject(let error):
            // Returned to the model; the user sees a card per the §8 rules, never this text.
            if error == ServerErrorCode.unsupportedForPhoto {
                messages.append(.failure(EditFailureCard(kind: .photoUnsupported)))
                return record(.failure(error, on: .device), kind: .photoUnsupported)
            }
            return record(.failure(error, on: .device), kind: .invalidArguments)
        case .localQuery(let name):
            return record(localQueryResult(name, media: media), kind: nil)
        case .captions(let language, let translateLanguage, let burnIn):
            let result = await runCaptionsTool(language: language, translateLanguage: translateLanguage, burnIn: burnIn)
            // Caption flows post their own fixed-copy chat message on failure.
            return record(result, kind: nil)
        case .serverJob(let operation, let args):
            return await runServerJob(tool: tool, operation: operation, args: args)
        case .ffmpegCli(let args):
            return await runFfmpegCliTool(call: call, arguments: args)
        case .filterGraph:
            return await runFilterGraphTool(call: call)
        }
    }

    /// `generate_captions` on the device: transcribe the edited clip's audio, offer SRT/VTT,
    /// and (by default) burn the captions into preview and export as an undoable edit.
    private func runOnDeviceCaptions(call: ClientToolCall, stack: EditStack, language: String?, burnIn: Bool) async -> ClientToolResult {
        processingOverlay = .generatingCaptions
        defer { processingOverlay = .editing }
        guard let composed = await composeForCaptions(stack) else {
            return record(.failure("captions_failed", on: .device), kind: .generic)
        }
        if CaptionChunker.chunks(duration: composed.duration) == nil {
            messages.append(ChatMessage(role: .system, content: UXCopy.captionsTooLong))
            return record(.failure("audio_too_long", on: .device), kind: nil)
        }
        let transcript: CaptionTranscript
        do {
            transcript = try await captioner.transcribe(composed, language: language)
        } catch OnDeviceCaptioner.Failure.notAuthorized {
            messages.append(ChatMessage(role: .system, content: UXCopy.captionsPermission))
            return record(.failure("speech_permission_denied", on: .device), kind: nil)
        } catch OnDeviceCaptioner.Failure.unavailable {
            messages.append(.failure(EditFailureCard(kind: .unavailable)))
            return record(.failure("unsupported_on_device", on: .device), kind: .unavailable)
        } catch OnDeviceCaptioner.Failure.tooLong {
            messages.append(ChatMessage(role: .system, content: UXCopy.captionsTooLong))
            return record(.failure("audio_too_long", on: .device), kind: nil)
        } catch {
            return record(.failure("captions_failed", on: .device), kind: .generic)
        }
        let cues = CaptionFormatter.cues(from: transcript.words)
        guard !cues.isEmpty else {
            messages.append(ChatMessage(role: .system, content: captionsNoSpeechCopy()))
            return record(.failure("no_speech", on: .device), kind: nil)
        }
        let srt = CaptionFormatter.srt(cues)
        let vtt = CaptionFormatter.vtt(cues)
        captionArtifacts = CaptionArtifacts(srt: srt, vtt: vtt, language: transcript.language)
        let style = CaptionOverlayStyle.standard.applying(CaptionStylePatch.parse(call.arguments))
        if burnIn, var current = editStack {
            current.push(EditEntry(tool: "generate_captions", op: .captions(CaptionBurn(cues: cues, style: style)), toolCallId: call.id))
            current.commitProjectCaptions(cues: cues, style: style)
            commitEdit(current)
            if current.project != nil { saveTimelineProject() }
            await refreshPreview()
        }
        messages.append(ChatMessage(
            role: .system,
            content: "\(UXCopy.captionsOnDevice) · \(UXCopy.onDevice)",
            downloadChips: Self.sourceChips(srt: srt, vtt: vtt)
        ))
        let text = cues.map(\.text).joined(separator: " ")
        return record(.success(on: .device, output: [
            "cues": .number(Double(cues.count)),
            "language": .string(transcript.language),
            "burnedIn": .bool(burnIn),
            "style": .string(style.summary),
            "text": .string(String(text.prefix(600))),
        ]), kind: nil)
    }

    /// `style_captions`: change the look of captions already on the timeline. The words stay.
    private func runStyleCaptions(call: ClientToolCall, stack: EditStack, patch: CaptionStylePatch) async -> ClientToolResult {
        guard stack.hasVisibleCaptions else {
            messages.append(ChatMessage(role: .system, content: UXCopy.captionsNoneToRestyle))
            return record(.failure("no_captions", on: .device), kind: nil)
        }
        let currentStyle: CaptionOverlayStyle
        if stack.isTimelineProject, let projectStyle = stack.project?.captionStyle {
            currentStyle = projectStyle
        } else {
            currentStyle = stack.lyricTrack.map { stack.lyricStyleOverride ?? CaptionOverlayStyle.fromLyric($0) } ?? stack.plainCaptionStyle
        }
        guard patch.changesStyle else {
            return record(.success(on: .device, output: [
                "unchanged": .bool(true),
                "style": .string(currentStyle.summary),
                "ignored": .array(patch.ignored.map { .string($0) }),
            ]), kind: nil)
        }
        let next = currentStyle.applying(patch)
        var updated = stack
        updated.push(EditEntry(tool: "style_captions", op: .captionStyle(next), toolCallId: call.id))
        updated.commitProjectCaptions(cues: updated.visibleCaptionCues, style: next)
        commitEdit(updated)
        if updated.project != nil { saveTimelineProject() }
        await refreshPreview()
        messages.append(ChatMessage(role: .system, content: "\(UXCopy.captionsRestyled) · \(next.summary)"))
        var output: [String: JSONValue] = [
            "restyled": .bool(true),
            "style": .string(next.summary),
            "position": .string(next.placement.rawValue),
            "sizeScale": .number(next.sizeScale),
            "positionFromBottomPct": .number(next.positionFromBottomPct),
        ]
        if !patch.ignored.isEmpty { output["ignored"] = .array(patch.ignored.map { .string($0) }) }
        return record(.success(on: .device, output: output), kind: nil)
    }

    /// `clear_captions`: drop every caption. One undo puts them back.
    private func runClearCaptions(call: ClientToolCall, stack: EditStack) async -> ClientToolResult {
        let removed = stack.visibleCaptionCues.count + (stack.isTimelineProject ? 0 : (stack.lyricTrack?.lines.count ?? 0))
        guard removed > 0 else {
            messages.append(ChatMessage(role: .system, content: UXCopy.captionsNoneToClear))
            return record(.failure("no_captions", on: .device), kind: nil)
        }
        var updated = stack
        updated.push(EditEntry(tool: "clear_captions", op: .captions(CaptionBurn(cues: [])), toolCallId: call.id))
        updated.commitProjectCaptions(cues: [], style: nil)
        commitEdit(updated)
        if updated.project != nil { saveTimelineProject() }
        await refreshPreview()
        messages.append(ChatMessage(role: .system, content: UXCopy.captionsCleared))
        return record(.success(on: .device, output: [
            "cleared": .bool(true),
            "removed": .number(Double(removed)),
        ]), kind: nil)
    }

    // MARK: - Confirmation prompts

    /// Shows a two-button prompt and waits for the answer (true = primary button).
    func confirm(_ prompt: CloudPrompt) async -> Bool {
        if let promptHandler { return await promptHandler(prompt) }
        promptContinuation?.resume(returning: false)
        promptContinuation = nil
        return await withCheckedContinuation { continuation in
            promptContinuation = continuation
            pendingPrompt = prompt
        }
    }

    func resolvePrompt(primary: Bool) {
        let continuation = promptContinuation
        promptContinuation = nil
        pendingPrompt = nil
        continuation?.resume(returning: primary)
    }

    // MARK: - lyric_captions (streamed transcription + translation, audio only)

    /// `lyric_captions`: the audio is decoded on the device and streamed to ElevenLabs (never the
    /// video), the text goes to FinalCap to be translated, and the timed lines become an undoable
    /// overlay burned in on preview and export. Not gated by Cloud processing.
    private func runLyricCaptions(call: ClientToolCall, stack: EditStack, request: LyricCaptionRequest) async -> ClientToolResult {
        func fail(_ code: String, copy: String? = nil) -> ClientToolResult {
            if let copy { messages.append(ChatMessage(role: .assistant, content: copy)) }
            return record(.failure(code, on: .device), kind: nil)
        }
        if stack.canvas.duration > StreamingConstants.maxAudioSeconds {
            return fail("audio_too_long", copy: LyricCaptionsCopy.tooLong)
        }
        // No Cloud-processing gate and no consent dialog: this runs whatever the setting. A short,
        // non-blocking note says what is sent (the audio, not the video).
        messages.append(ChatMessage(role: .system, content: LyricCaptionsCopy.audioNote(target: LyricCaptionsCopy.targetName(request.targetLanguage))))
        guard let client = apiClient else { return fail("lyric_captions_failed", copy: LyricCaptionsCopy.generic) }

        state = .processing
        isCloudStepRunning = true
        lyricStatus = StreamingPercent.text(stage: .connecting, percent: nil)
        UIApplication.shared.isIdleTimerDisabled = true
        defer {
            UIApplication.shared.isIdleTimerDisabled = false
            isCloudStepRunning = false
            lyricStatus = nil
            activeJobId = nil
        }
        guard let composed = await composeForCaptions(stack) else {
            return fail("lyric_captions_failed", copy: LyricCaptionsCopy.generic)
        }
        let pcm: [Int16]
        do {
            pcm = try await CaptionAudioDecoder.pcm16kMono(composed)
        } catch CaptionAudioDecoder.DecodeError.noAudio {
            return fail("no_audio", copy: LyricCaptionsCopy.noAudio)
        } catch {
            return fail("lyric_captions_failed", copy: LyricCaptionsCopy.generic)
        }
        if Task.isCancelled { return .failure("cancelled", on: .server) }

        let turnToken = currentTurnToken
        var deps = StreamingDeps(
            mint: { source, resume in
                do {
                    try await self.prepareAuth(client)
                    return try await client.mintStreamingCaptionsToken(sourceLanguage: source, resumeSessionId: resume, turnToken: turnToken, toolCallId: call.id)
                } catch {
                    throw APIClient.streamingError(from: error)
                }
            },
            translate: { batch in
                do {
                    return try await client.translateStreamingCaptions(batch, turnToken: turnToken, toolCallId: call.id)
                } catch is CancellationError {
                    throw CancellationError()
                } catch let error as URLError where error.code == .cancelled {
                    throw CancellationError()
                } catch {
                    throw APIClient.streamingError(from: error)
                }
            },
            makeSocket: captionSocketFactory
        )
        deps.confirmContinue = { [weak self] atSec, reason in
            guard let self else { return false }
            let message = reason == "time_limit" ? StreamingCopy.timeLimit(at: atSec) : StreamingCopy.connectionDropped(at: atSec)
            return await self.confirm(LyricCaptionsCopy.continuePrompt(message: message))
        }
        deps.onProgress = { [weak self] progress in
            // Monotonic and never above 99: 100 is only shown once the overlay is ready.
            self?.lyricStatus = progress.text
        }
        streamingDepsTweak?(&deps)

        do {
            let engine = StreamingCaptionsEngine(deps: deps)
            let result = try await engine.run(pcm: pcm, targetLanguage: request.targetLanguage, sourceLanguage: request.sourceLanguage)
            let lines = result.lines
                .map { LyricLine(start: $0.start, end: $0.end, text: $0.text, translation: $0.translation) }
                .filter { $0.start.isFinite && $0.end.isFinite && $0.end > $0.start && !$0.displayText.isEmpty }
            guard !lines.isEmpty else {
                if sessionStartedFromPhotos || editStack?.startedFromStillPhoto == true {
                    return fail("no_speech", copy: UXCopy.captionsNoSpeechOnPhoto)
                }
                return lyricFailure(StreamingError(code: "no_speech"))
            }

            lyricStatus = LyricCaptionsCopy.addingCaptions
            let track = LyricCaptionTrack(
                lines: lines,
                positionFromBottomPct: request.positionFromBottomPct ?? LyricCaptionStyle.defaultPositionPct,
                fontSize: request.fontSize
            )
            guard var current = editStack else { return fail("no_media") }
            current.push(EditEntry(tool: "lyric_captions", op: .lyricCaptions(track), toolCallId: call.id, executedOn: .server))
            let lyricCues = lines.map { CaptionCue(start: $0.start, end: $0.end, text: $0.displayText) }
            current.commitProjectCaptions(cues: lyricCues, style: current.lyricStyleOverride ?? CaptionOverlayStyle.fromLyric(track))
            commitEdit(current)
            if current.project != nil { saveTimelineProject() }
            await refreshPreview()
            let canvas = composed.renderSize
            messages.append(ChatMessage(
                role: .system,
                content: LyricCaptionsCopy.appliedLabel(song: nil, language: result.language, targetLanguage: request.targetLanguage)
            ))
            // Short result for the model: never the caption text.
            var output: [String: JSONValue] = [
                "lineCount": .number(Double(lines.count)),
                "targetLanguage": .string(request.targetLanguage),
                "mode": .string("speech"),
                "burnedIn": .bool(true),
                "width": .number(Double(canvas.width.rounded())),
                "height": .number(Double(canvas.height.rounded())),
                "duration": .number((composed.duration * 1000).rounded() / 1000),
            ]
            if let language = result.language { output["language"] = .string(language) }
            return record(.success(on: .server, output: output), kind: nil)
        } catch is CancellationError {
            return .failure("cancelled", on: .server)
        } catch {
            let streaming = APIClient.streamingError(from: error)
            if streaming.code == "paywall" {
                handlePaywallIfNeeded(APIError.paywallRequired(nil))
                return record(.failure("paywall", on: .server), kind: nil)
            }
            return lyricFailure(streaming)
        }
    }

    /// Friendly chat card for a streaming-captions error; nothing was applied.
    private func lyricFailure(_ error: StreamingError) -> ClientToolResult {
        messages.append(ChatMessage(role: .assistant, content: StreamingCopy.friendly(error)))
        let known: Set<String> = ["no_speech", "audio_too_long", "no_audio", "streaming_captions_unavailable", "streaming_captions_busy"]
        let stable: String
        switch error.code {
        case _ where known.contains(error.code): stable = error.code
        case "unavailable": stable = "streaming_captions_unavailable"
        case "busy", "rate_limited": stable = "streaming_captions_busy"
        default: stable = error.status == 503 ? "streaming_captions_unavailable" : "lyric_captions_failed"
        }
        return record(.failure(stable, on: .server), kind: nil)
    }

    @discardableResult
    private func record(_ result: ClientToolResult, kind: EditFailureKind?) -> ClientToolResult {
        if result.ok, let call = recipeCaptureCall {
            loadEditRecipes()
            var library = editRecipes
            if library.noteSuccessfulEdit(tool: ToolCatalog.canonicalName(call.name), arguments: call.arguments) {
                editRecipes = library
                persistEditRecipes()
            }
        }
        turnOutcome.record(result, kind: kind)
        return result
    }

    /// Applies the §8 UI for a failed server step and returns the model-facing result.
    private func serverFailure(_ kind: EditFailureKind) -> ClientToolResult {
        switch kind {
        case .photoUnsupported:
            messages.append(.failure(EditFailureCard(kind: .photoUnsupported)))
        case .unsupportedImageFormat:
            showUnsupportedImageFormat()
        case .invalidArguments, .generic, .unavailable:
            break // end-of-turn card
        }
        return record(.failure(kind.toolError, on: .server), kind: kind)
    }

    private func localQueryResult(_ tool: String, media: ClientMedia?) -> ClientToolResult {
        switch tool {
        case "get_video_dimensions":
            guard let media else { return .failure("no_media", on: .device) }
            var output: [String: JSONValue] = ["type": .string(media.type)]
            if let w = media.width { output["width"] = .number(Double(w)) }
            if let h = media.height { output["height"] = .number(Double(h)) }
            if let d = media.duration { output["duration"] = .number(d) }
            if let f = media.fps { output["fps"] = .number(f) }
            if let a = media.hasAudio { output["hasAudio"] = .bool(a) }
            return .success(on: .device, output: output)
        default:
            return .success(on: .device, output: [
                "video": .array(["mp4", "mov"].map { .string($0) }),
                "image": .array(["jpg", "png", "heic"].map { .string($0) }),
            ])
        }
    }

    /// Short human label for an edit card.
    static func label(for tool: String) -> String {
        let names: [String: String] = [
            "trim_video": "Trim", "adjust_speed": "Speed", "crop_video": "Crop", "rotate_video": "Rotate",
            "flip_video_horizontal": "Flip", "flip_video_vertical": "Flip vertical", "resize_video": "Resize",
            "resize_video_preset": "Aspect ratio", "adjust_brightness": "Brightness", "adjust_contrast": "Contrast",
            "adjust_saturation": "Saturation", "adjust_hue": "Hue", "apply_color_filter": "Color filter",
            "add_text": "Text", "adjust_audio_volume": "Volume", "audio_fade": "Fade",
            "youtube_soundtrack": "Soundtrack", "add_soundtrack": "Soundtrack",
            "level_horizon": "Straighten",
            "generate_captions": "Captions", "style_captions": "Caption style", "clear_captions": "Remove captions",
            "stabilize_video": "Stabilize", "remove_silences": "Remove silences",
            "sync_cuts_to_beats": "Cut to the beat",
            "reframe_video": "Reframe",
            "convert_video_format": "Format", "convert_image_format": "Format",
        ]
        return names[tool] ?? tool.replacingOccurrences(of: "_", with: " ").capitalized
    }

    /// Up to 4 small JPEG frames of the edited clip for the model (never the video).
    func currentThumbnails() async -> [String]? {
        guard let stack = editStack else { return nil }
        if stack.isPhoto {
            guard let image = previewPhoto, let data = Self.thumbnailJPEG(image) else { return nil }
            return [data.base64EncodedString()]
        }
        guard let composed = composedVideo, composed.duration > 0 else { return nil }
        let generator = composed.makeImageGenerator(maxSize: CGSize(width: 512, height: 512))
        generator.requestedTimeToleranceBefore = CMTime(seconds: 0.5, preferredTimescale: 600)
        generator.requestedTimeToleranceAfter = CMTime(seconds: 0.5, preferredTimescale: 600)
        var frames: [String] = []
        for i in 0..<4 {
            let t = CMTime(seconds: composed.duration * (Double(i) + 0.5) / 4, preferredTimescale: 600)
            if let cg = try? await generator.image(at: t).image,
               let data = Self.thumbnailJPEG(UIImage(cgImage: cg)) {
                frames.append(data.base64EncodedString())
            }
        }
        return frames.isEmpty ? nil : frames
    }

    /// JPEG ≤ 300 KB (server limit), longest side ≤ 512.
    static func thumbnailJPEG(_ image: UIImage) -> Data? {
        let longest = max(image.size.width, image.size.height)
        let scale = longest > 512 ? 512 / longest : 1
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let small = UIGraphicsImageRenderer(size: size, format: format).image { _ in image.draw(in: CGRect(origin: .zero, size: size)) }
        for quality in [0.6, 0.4, 0.25] {
            if let data = small.jpegData(compressionQuality: quality), data.count <= 300_000 { return data }
        }
        return nil
    }

    private func runCaptionsTool(language: String, translateLanguage: String?, burnIn: Bool) async -> ClientToolResult {
        guard await confirmServerCaptionsUpload() else {
            return .failure(cloudProcessingEnabled ? "skipped_by_user" : "unsupported_on_device", on: .device)
        }
        // Captions time against the edited clip: bake device edits in before uploading.
        if let stack = editStack, !stack.entries.isEmpty {
            isCloudStepRunning = true
            let flat = await flattenedMediaURL()
            isCloudStepRunning = false
            guard let flat else { return record(.failure("render_failed", on: .device), kind: .generic) }
            await rebaseStack(onto: flat)
        }
        processingOverlay = .generatingCaptions
        await runGenerateCaptions(language: language, confirmed: true)
        guard captionArtifacts.hasSource else {
            return .failure("captions_failed", on: .server)
        }
        if let translateLanguage {
            state = .processing
            await runTranslateCaptions(targetLanguage: translateLanguage)
            guard captionArtifacts.hasTranslation else {
                return .failure("translation_failed", on: .server)
            }
        }
        if burnIn {
            state = .processing
            let before = localVideoURL
            await runBurnIn()
            if state == .failed || localVideoURL == before {
                return .failure("burn_in_failed", on: .server)
            }
        }
        state = .processing
        return .success(on: .server)
    }

    /// Runs one operation on the async jobs API, then swaps the preview to the result.
    /// The upload carries the file's real MIME type; the result keeps the server's type.
    private func runServerJob(tool: String, operation: String, args: [String: JSONValue], extraOutput: [String: JSONValue] = [:]) async -> ClientToolResult {
        guard let client = apiClient, localVideoURL != nil else {
            return record(.failure("no_media", on: .server), kind: .generic)
        }
        // Cloud steps bake the device edits in first (Design §3 "flatten"); the result becomes
        // the stack's new base and the pre-cloud state stays undoable.
        state = .processing
        isCloudStepRunning = true
        defer { isCloudStepRunning = false }
        guard let mediaURL = await flattenedMediaURL() else {
            return record(.failure("render_failed", on: .device), kind: .generic)
        }
        // Photos upload as JPEG/PNG only — never HEIC (prod FFmpeg has no HEIF decoder).
        let uploadURL: URL
        if MediaMIME.isImage(url: mediaURL) {
            guard let safe = try? PhotoTranscoder.uploadablePhoto(at: mediaURL) else {
                return serverFailure(.unsupportedImageFormat)
            }
            uploadURL = safe
        } else {
            uploadURL = mediaURL
        }
        do {
            try await prepareAuth(client)
            // Cloud processing is on (this path is unreachable with it off).
            state = .uploading
            processingOverlay = .editing
            let uploadData = try Data(contentsOf: uploadURL)
            let enqueue = try await client.submitProcessVideoJob(
                videoData: uploadData,
                fileName: uploadURL.lastPathComponent,
                mimeType: MediaMIME.mimeType(for: uploadURL),
                operation: operation,
                args: args.mapValues { $0.foundationValue }
            )
            activeJobId = enqueue.jobId
            state = .processing
            let final = try await client.pollJob(id: enqueue.jobId)
            activeJobId = nil
            guard final.status == .succeeded else {
                // Failed polls carry the stable `code` (Backend #88); `error` text is ignored.
                return serverFailure(EditFailureKind.from(code: final.code))
            }
            let download = try await client.downloadJobResultWithContentType(
                id: enqueue.jobId,
                resultUrl: final.resultUrl
            )
            let ext = MediaMIME.fileExtension(
                forContentType: final.contentType ?? download.contentType,
                mediaType: final.mediaType
            )
            let out = FileManager.default.temporaryDirectory
                .appendingPathComponent("\(enqueue.jobId).\(ext)")
            try download.data.write(to: out)
            await rebaseStack(onto: out)
            messages.append(ChatMessage(role: .system, content: "\(Self.label(for: tool)) · \(UXCopy.cloud)"))
            return record(.success(on: .server, output: extraOutput.isEmpty ? nil : extraOutput), kind: nil)
        } catch is CancellationError {
            activeJobId = nil
            return .failure("cancelled", on: .server)
        } catch {
            activeJobId = nil
            if let apiError = error as? APIError, apiError.isPaywall {
                handlePaywallIfNeeded(apiError)
                return .failure("paywall", on: .server)
            }
            // Sync error bodies (submit 400/415) carry the same stable codes.
            return serverFailure((error as? APIError)?.serverFailureKind ?? .generic)
        }
    }

    /// `run_filter_graph` and its stabilize / remove_silences recipes.
    /// Discover and plan are JSON-only. Run plans first when it has no plan_id, then
    /// uploads through the jobs API. The result is rebased, so Undo restores the previous base.
    private func runFilterGraphTool(call: ClientToolCall) async -> ClientToolResult {
        let arguments = FilterGraphPlanner.handles(call.name) && call.name != FilterGraphPlanner.toolName
            ? FilterGraphPlanner.arguments(
                recipe: call.name == "stabilize_video" ? "stabilize" : "remove_silences",
                extra: call.arguments
            )
            : call.arguments
        if isPhoto {
            messages.append(.failure(EditFailureCard(kind: .photoUnsupported)))
            return record(.failure(ServerErrorCode.unsupportedForPhoto, on: .device), kind: .photoUnsupported)
        }
        guard cloudProcessingEnabled else {
            messages.append(.failure(EditFailureCard(kind: .unavailable)))
            return record(.failure("unsupported_on_device", on: .device), kind: .unavailable)
        }
        guard let client = apiClient else {
            return record(.failure("no_media", on: .server), kind: .generic)
        }
        do {
            try await prepareAuth(client)
        } catch {
            return record(.failure("auth_failed", on: .server), kind: .generic)
        }
        switch FilterGraphPlanner.step(arguments) {
        case .reject(let error):
            return record(.failure(error, on: .device), kind: .invalidArguments)
        case .json(let action):
            var params = arguments.mapValues { $0.foundationValue }
            params.removeValue(forKey: "action")
            do {
                let planned = try await client.filterGraphPlan(action: action, params: params)
                return record(.success(on: .server, output: ["result": .string(planned.raw)]), kind: nil)
            } catch {
                return serverFailure((error as? APIError)?.serverFailureKind ?? .generic)
            }
        case .job(let needsPlan, var args):
            if needsPlan {
                var params = args.mapValues { $0.foundationValue }
                params.removeValue(forKey: "action")
                let planned: APIClient.FilterGraphPlanResult
                do {
                    planned = try await client.filterGraphPlan(action: "plan", params: params)
                } catch {
                    return serverFailure((error as? APIError)?.serverFailureKind ?? .generic)
                }
                guard planned.ok, let planId = planned.planId, !planId.isEmpty else {
                    return record(.failure(planned.code ?? "plan_required", on: .server), kind: .invalidArguments)
                }
                args["plan_id"] = .string(planId)
                args["action"] = .string("run")
            }
            return await runServerJob(
                tool: FilterGraphPlanner.labelTool(args),
                operation: FilterGraphPlanner.toolName,
                args: args
            )
        }
    }

    /// Server-side FFmpeg fallback for `ffmpeg_cli` tool calls: no on-device (AVFoundation)
    /// tool can handle the request, so it runs on the server instead.
    /// - `discover` / `plan` are JSON-only (no upload); the result goes back to the model.
    /// - `run` uploads the flattened current video to POST /api/ffmpeg-cli/run and the
    ///   processed bytes download back, rebased onto the edit stack as the new base —
    ///   seamless for the user (previous state stays undoable).
    private func runFfmpegCliTool(call: ClientToolCall, arguments: [String: JSONValue]) async -> ClientToolResult {
        guard let client = apiClient else {
            return record(.failure("no_media", on: .server), kind: .generic)
        }
        let action = arguments["action"]?.stringValue ?? ""
        var params = arguments.mapValues { $0.foundationValue }
        params.removeValue(forKey: "action")
        do {
            try await prepareAuth(client)
        } catch {
            return record(.failure("auth_failed", on: .server), kind: .generic)
        }
        switch action {
        case "discover", "plan":
            do {
                let data = try await client.ffmpegCliJSON(action: action, params: params)
                let text = String(data: data, encoding: .utf8) ?? "{}"
                return record(.success(on: .server, output: ["result": .string(text)]), kind: nil)
            } catch {
                return serverFailure((error as? APIError)?.serverFailureKind ?? .generic)
            }
        case "run":
            break
        default:
            return record(.failure(ServerErrorCode.invalidArguments, on: .device), kind: .invalidArguments)
        }
        guard localVideoURL != nil else {
            return record(.failure("no_media", on: .server), kind: .generic)
        }
        // Cloud steps bake the device edits in first (Design §3 "flatten"); the result becomes
        // the stack's new base and the pre-cloud state stays undoable.
        state = .processing
        isCloudStepRunning = true
        defer { isCloudStepRunning = false }
        guard let mediaURL = await flattenedMediaURL() else {
            return record(.failure("render_failed", on: .device), kind: .generic)
        }
        do {
            // Cloud processing is on (this path is unreachable with it off).
            state = .uploading
            processingOverlay = .editing
            let uploadData = try Data(contentsOf: mediaURL)
            state = .processing
            let result = try await client.runFfmpegCli(
                videoData: uploadData,
                fileName: mediaURL.lastPathComponent,
                mimeType: MediaMIME.mimeType(for: mediaURL),
                args: params
            )
            let ext = Self.ffmpegCliOutputExtension(for: result.outputFormat)
            let out = FileManager.default.temporaryDirectory
                .appendingPathComponent("ffmpeg-cli-\(call.id).\(ext)")
            try result.data.write(to: out)
            await rebaseStack(onto: out)
            let detail = result.explanation.isEmpty ? "Processed with FFmpeg" : result.explanation
            messages.append(ChatMessage(role: .system, content: "\(detail) · \(UXCopy.cloud)"))
            return record(.success(on: .server, output: [
                "outputFormat": .string(result.outputFormat),
                "command": .string(result.command),
                "explanation": .string(result.explanation),
            ]), kind: nil)
        } catch is CancellationError {
            return .failure("cancelled", on: .server)
        } catch {
            if let apiError = error as? APIError, apiError.isPaywall {
                handlePaywallIfNeeded(apiError)
                return .failure("paywall", on: .server)
            }
            // Sync error bodies (400 validation errors) carry the same stable codes.
            return serverFailure((error as? APIError)?.serverFailureKind ?? .generic)
        }
    }

    // MARK: - youtube_soundtrack (server-fetched audio, on-device mix)

    /// `youtube_soundtrack`: sends ONLY the pasted link to `POST /api/youtube-audio/fetch`,
    /// saves the returned AAC in the app's cache, and pushes an undoable `.soundtrack`
    /// edit — the composer plays the song from `startOffset`, trimmed to the video's
    /// length, with the original audio scaled to `originalVolume`. Requires Cloud
    /// processing: with it off, the muted `unsupported_on_device` card shows and
    /// nothing is fetched (docs/ios/native-tools.md §5c).
    private func runYouTubeSoundtrack(call: ClientToolCall, url: String, startOffset: Double, originalVolume: Double) async -> ClientToolResult {
        guard cloudProcessingEnabled else {
            messages.append(.failure(EditFailureCard(kind: .unavailable)))
            return record(.failure("unsupported_on_device", on: .device), kind: .unavailable)
        }
        guard let client = apiClient else {
            return record(.failure("no_media", on: .server), kind: .generic)
        }
        do {
            try await prepareAuth(client)
        } catch {
            return record(.failure("auth_failed", on: .server), kind: .generic)
        }
        state = .processing
        isCloudStepRunning = true
        processingOverlay = .editing
        defer { isCloudStepRunning = false }
        let fetched: APIClient.YouTubeAudioResult
        do {
            fetched = try await client.fetchYouTubeAudio(url: url)
        } catch is CancellationError {
            return .failure("cancelled", on: .server)
        } catch {
            if let apiError = error as? APIError, apiError.isPaywall {
                handlePaywallIfNeeded(apiError)
                return .failure("paywall", on: .server)
            }
            // The endpoint's stable codes (youtube_audio_too_long, invalid_youtube_url,
            // youtube_fetch_failed, …) ride back to the model so it can react; the
            // failure card follows the §8 rules via the recorded kind.
            if let apiError = error as? APIError, let code = apiError.serverCode {
                return record(.failure(code, on: .server), kind: apiError.serverFailureKind)
            }
            return serverFailure((error as? APIError)?.serverFailureKind ?? .generic)
        }
        // Same check the web tool makes: the offset must land inside the song.
        if let duration = fetched.duration, duration > 0, startOffset >= duration {
            return record(.failure(ServerErrorCode.invalidArguments, on: .device), kind: .invalidArguments)
        }
        let file: URL
        do {
            file = try Self.storeSoundtrack(data: fetched.data, name: fetched.videoId, ext: "m4a")
        } catch {
            return record(.failure("youtube_fetch_failed", on: .device), kind: .generic)
        }
        var extra: [String: JSONValue] = [:]
        if let title = fetched.title, !title.isEmpty { extra["title"] = .string(title) }
        if let duration = fetched.duration { extra["audioDuration"] = .number(duration) }
        return await applySoundtrack(call: call, tool: "youtube_soundtrack", file: file, startOffset: startOffset,
                                     originalVolume: originalVolume, extra: extra, failureCode: "youtube_fetch_failed")
    }

    /// Pushes a stored soundtrack as an undoable edit (timeline lane or legacy `.soundtrack` op).
    private func applySoundtrack(call: ClientToolCall, tool: String, file: URL, startOffset: Double, originalVolume: Double,
                                 extra: [String: JSONValue], failureCode: String) async -> ClientToolResult {
        guard var current = editStack else {
            return record(.failure("no_media", on: .device), kind: .generic)
        }
        if current.isPhoto {
            let requested = StillVideoPromotion.requestedDuration(tool: tool, arguments: call.arguments)
            var songDuration = extra["audioDuration"]?.doubleValue.flatMap { $0 > 0 ? $0 : nil }
            if songDuration == nil {
                songDuration = await (try? AVURLAsset(url: file).load(.duration)).map(CMTimeGetSeconds)
            }
            do {
                try await promotePhotoToStillVideo(
                    duration: StillVideoPromotion.duration(requested: requested, soundtrackLength: songDuration)
                )
            } catch {
                return stillVideoFailure()
            }
            guard let promoted = editStack else {
                return record(.failure("no_media", on: .device), kind: .generic)
            }
            current = promoted
        }
        if current.project != nil {
            // Timeline mode: the song becomes a normal audio clip on a Soundtrack
            // lane (movable/trimmable/removable like any other audio clip).
            guard await insertSoundtrackIntoTimeline(file: file, startOffset: startOffset, originalVolume: originalVolume) else {
                return record(.failure(failureCode, on: .device), kind: .generic)
            }
            state = .ready
            messages.append(ChatMessage(role: .system, content: "\(Self.label(for: tool)) · \(UXCopy.cloud)"))
            let project = timelineProject
            var output: [String: JSONValue] = [
                "duration": .number(((project?.durationSeconds ?? 0) * 1000).rounded() / 1000),
            ]
            output.merge(extra) { _, new in new }
            return record(.success(on: .server, output: output), kind: nil)
        }
        current.push(EditEntry(
            tool: tool,
            op: .soundtrack(file: file, startOffset: startOffset, originalVolume: originalVolume),
            toolCallId: call.id,
            executedOn: .server
        ))
        commitEdit(current)
        await refreshPreview()
        messages.append(ChatMessage(role: .system, content: "\(Self.label(for: tool)) · \(UXCopy.cloud)"))
        let canvas = current.canvas
        var output: [String: JSONValue] = [
            "width": .number(Double(canvas.width)),
            "height": .number(Double(canvas.height)),
            "duration": .number((canvas.duration * 1000).rounded() / 1000),
        ]
        output.merge(extra) { _, new in new }
        return record(.success(on: .server, output: output), kind: nil)
    }

    // MARK: - add_soundtrack (GBK-generated music on the server, on-device mix)

    /// `add_soundtrack`: sends only the tool arguments to `POST /api/soundtrack/generate`;
    /// the server generates original music with GBK and returns a WAV, mixed in like a
    /// YouTube soundtrack. Needs Cloud processing; limits come back as stable codes.
    private func runGeneratedSoundtrack(call: ClientToolCall, arguments: [String: JSONValue], originalVolume: Double) async -> ClientToolResult {
        guard cloudProcessingEnabled else {
            messages.append(.failure(EditFailureCard(kind: .unavailable)))
            return record(.failure("unsupported_on_device", on: .device), kind: .unavailable)
        }
        guard let client = apiClient else { return record(.failure("no_media", on: .server), kind: .generic) }
        do { try await prepareAuth(client) } catch { return record(.failure("auth_failed", on: .server), kind: .generic) }
        state = .processing
        isCloudStepRunning = true
        processingOverlay = .editing
        setToolStage("Composing track…")
        defer { isCloudStepRunning = false; toolProgress = nil }
        Telemetry.shared.track("soundtrack_generation_started")
        let data: Data
        do {
            data = try await client.generateSoundtrack(arguments: arguments) { [weak self] in self?.setToolStage($0) }
        } catch is CancellationError {
            return .failure("cancelled", on: .server)
        } catch {
            Telemetry.shared.track("soundtrack_generation_failed")
            if let apiError = error as? APIError, apiError.isPaywall {
                handlePaywallIfNeeded(apiError)
                return .failure("paywall", on: .server)
            }
            // soundtrack_limit / soundtrack_timeout / soundtrack_unavailable go back to the model.
            if let apiError = error as? APIError, let code = apiError.serverCode {
                return record(.failure(code, on: .server), kind: apiError.serverFailureKind)
            }
            return serverFailure((error as? APIError)?.serverFailureKind ?? .generic)
        }
        Telemetry.shared.track("soundtrack_generation_completed")
        setToolStage("Mixing into video…")
        let file: URL
        do {
            file = try Self.storeSoundtrack(data: data, name: nil, ext: "wav")
        } catch {
            return record(.failure("soundtrack_failed", on: .device), kind: .generic)
        }
        return await applySoundtrack(call: call, tool: "add_soundtrack", file: file, startOffset: 0,
                                     originalVolume: originalVolume, extra: ["generated": .bool(true)], failureCode: "soundtrack_failed")
    }

    func setToolStage(_ label: String) {
        toolProgress = ToolProgress(label: label, startedAt: toolProgress?.startedAt ?? Date())
    }

    /// Saves a soundtrack in the Caches directory, named by YouTube video id when the
    /// server sent one (repeat fetches of a song reuse the same file).
    private static func storeSoundtrack(data: Data, name: String?, ext: String) throws -> URL {
        let caches = try FileManager.default.url(for: .cachesDirectory, in: .userDomainMask, appropriateFor: nil, create: true)
        let dir = caches.appendingPathComponent("soundtracks", isDirectory: true)
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        let safeId = (name ?? "").filter { $0.isLetter || $0.isNumber || $0 == "-" || $0 == "_" }
        let file = dir.appendingPathComponent("\(safeId.isEmpty ? UUID().uuidString : safeId).\(ext)")
        try data.write(to: file, options: .atomic)
        return file
    }

    /// Safe file extension for an ffmpeg_cli output format (server allowlist mirror).
    private static func ffmpegCliOutputExtension(for format: String) -> String {
        let known: Set<String> = ["mp4", "mov", "webm", "mkv", "gif", "mp3", "wav", "m4a", "aac", "ogg", "flac", "jpg", "png"]
        let lower = format.lowercased()
        return known.contains(lower) ? lower : "mp4"
    }

    /// The file a cloud step should upload: the timeline project when it drives preview,
    /// the photo render when the stack is a photo, otherwise the single-clip stack.
    private func flattenedMediaURL() async -> URL? {
        guard let url = localVideoURL else { return nil }
        guard let stack = await ensureStack() else { return url }
        if stack.isPhoto {
            if stack.entries.isEmpty { return url }
            return await Task.detached(priority: .userInitiated) { try? PhotoRenderer.exportFile(stack) }.value
        }
        if stack.isTimelineProject, let project = stack.project {
            guard let composed = try? await NativeComposer.compose(project: project) else { return nil }
            return try? await NativeExporter().export(composed, format: stack.outputFormat, progress: { _ in })
        }
        guard !stack.entries.isEmpty else { return url }
        guard let composed = try? await NativeComposer.compose(stack) else { return nil }
        let flat = try? await NativeExporter().export(composed, format: stack.outputFormat, progress: { _ in })
        if let flat {
            // A flattened file becomes the upload for cloud steps and, for some
            // tools, the stack's new base — log its size against the base canvas
            // so a small flatten is visible in the server trail.
            Telemetry.shared.track("flatten_render", props: [
                "base_w": stack.baseCanvas.width, "base_h": stack.baseCanvas.height,
                "render_w": Int(composed.renderSize.width.rounded()),
                "render_h": Int(composed.renderSize.height.rounded()),
                "ext": flat.pathExtension.lowercased(),
            ])
        }
        return flat
    }

    /// Turns the current photo (plus any frame edits already on the stack) into
    /// a still video of `duration` seconds with a silent audio track. Undo of
    /// this rebase returns to the photo.
    func promotePhotoToStillVideo(duration: Double) async throws {
        // `startEditing` creates the stack in a detached Task, so `editStack`
        // can still be nil right after import even though `isPhoto` is true.
        guard let ready = await ensureStack() else {
            throw SlideshowBuilder.BuildError.writer("no media")
        }
        guard ready.isPhoto else { return }
        var stack = ready
        let source: URL
        if stack.entries.isEmpty {
            source = stack.base
        } else {
            source = try await Task.detached(priority: .userInitiated) { try PhotoRenderer.exportFile(stack) }.value
        }
        let video = try await SlideshowBuilder.buildStill(photo: source, duration: duration)
        guard let canvas = await Self.loadCanvas(video) else {
            throw SlideshowBuilder.BuildError.writer("still video canvas")
        }
        stack.rebase(onto: video, canvas: canvas)
        editStack = stack
        localVideoURL = video
        sessionStartedFromPhotos = true
        registerUndo(redo: false)
        await refreshPreview()
    }

    /// Cloud result → new stack base (previous state kept for Undo).
    func rebaseStack(onto url: URL) async {
        let canvas = await Self.loadCanvas(url)
        if var stack = editStack, let canvas {
            if stack.entries.isEmpty == false || stack.base != url {
                stack.rebase(onto: url, canvas: canvas)
                editStack = stack
                Telemetry.shared.track("edit_base", props: [
                    "via": "rebase", "base_w": canvas.width, "base_h": canvas.height,
                    "ext": url.pathExtension.lowercased(), "is_photo": canvas.isPhoto,
                ])
                registerUndo(redo: false)
            } else {
                editStack = stack
            }
            localVideoURL = url
            if editStack?.project != nil {
                saveTimelineProject()
            }
            await refreshPreview()
        } else {
            localVideoURL = url
            startEditing(url)
        }
    }

    /// Preview composition for caption tools: timeline projects compose from the
    /// project, otherwise from the single-clip stack.
    private func composeForCaptions(_ stack: EditStack) async -> ComposedVideo? {
        if let current = composedVideo, editStack == stack { return current }
        if stack.isTimelineProject, let project = stack.project {
            return try? await NativeComposer.compose(project: project)
        }
        return try? await NativeComposer.compose(stack)
    }

    private func captionsNoSpeechCopy() -> String {
        if sessionStartedFromPhotos || editStack?.startedFromStillPhoto == true {
            return UXCopy.captionsNoSpeechOnPhoto
        }
        return UXCopy.captionsNoSpeech
    }

    private func stillVideoFailure() -> ClientToolResult {
        messages.append(ChatMessage(role: .system, content: UXCopy.stillVideoFailed))
        return record(.failure("still_video_failed", on: .device), kind: .generic)
    }

    nonisolated static func mimeType(for url: URL) -> String {
        MediaMIME.mimeType(for: url)
    }

    private var bundledTestVideoURL: URL? {
        Bundle.main.url(forResource: "sample-lake", withExtension: "mp4")
            ?? Bundle.main.url(forResource: "finalcap-test-video", withExtension: "mp4")
    }

    private var canAutoLoadBundledTestVideo: Bool {
        guard localVideoURL == nil else { return false }
        guard state == .empty, activeJobId == nil, captionArtifacts == CaptionArtifacts() else { return false }
        guard composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return messages.isEmpty
    }

    private var shouldResetBundledTestVideo: Bool {
        guard isBundledTestVideoLoaded else { return false }
        guard state == .ready, activeJobId == nil, captionArtifacts == CaptionArtifacts() else { return false }
        guard composerText.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return false }
        return messages.isEmpty || (
            messages.count == 1 &&
            messages[0].role == .system &&
            messages[0].content == "Loaded test video"
        )
    }

    private var isBundledTestVideoLoaded: Bool {
        guard let localVideoURL else { return false }
        return localVideoURL.standardizedFileURL == bundledTestVideoURL?.standardizedFileURL
    }

    // MARK: - Speech answers (transcript in chat, no caption burn)

    /// Answer a question about the spoken words. Reuses the caption recognizer and
    /// does not push an edit.
    func runSpeechAnswer(_ task: SpeechTask) async {
        pendingSpeechAttachment = nil
        defer {
            toolProgress = nil
            finishTurn()
        }
        if case .translate(let language) = task, language.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            messages.append(ChatMessage(role: .assistant, content: "Which language should I translate the speech into?"))
            return
        }
        switch await speechDraft(for: task) {
        case .message(let message):
            messages.append(ChatMessage(role: .assistant, content: message))
        case .ready(let draft):
            deliver(draft)
        }
    }

    /// `read_speech` from the planner. Same transcript as a direct question, returned
    /// to the model so it can phrase the reply. The video is not edited.
    private func runReadSpeech(task: SpeechTask, stack: EditStack) async -> ClientToolResult {
        processingOverlay = .readingSpeech
        defer {
            toolProgress = nil
            if processingOverlay == .readingSpeech || processingOverlay == .translating {
                processingOverlay = .editing
            }
        }
        switch await speechDraft(for: task, stack: stack) {
        case .message(let message):
            messages.append(ChatMessage(role: .assistant, content: message))
            let code = message == Self.speechPermissionCopy ? "speech_permission_denied"
                : message == Self.speechNoneCopy ? "no_speech"
                : (message == Self.speechNoAudioCopy || message == Self.speechPhotoCopy) ? "no_audio"
                : "speech_unavailable"
            return record(.failure(code, on: .device), kind: nil)
        case .ready(let draft):
            if let copy = draft.copyText { pasteTranscript(copy) }
            if let seek = draft.seek { seekPlayhead(to: seek) }
            pendingSpeechAttachment = SpeechAttachment(
                chips: draft.files.map { CaptionDownloadChip(label: $0.label, filename: $0.filename, content: $0.content) },
                jumps: draft.jumps.map { TranscriptJump(label: $0.label, seconds: $0.seconds) },
                fallbackText: draft.text
            )
            var output: [String: JSONValue] = [
                "changedVideo": .bool(false),
                "speakers": .bool(false),
                "text": .string(String(draft.text.prefix(8_000))),
            ]
            if draft.text.count > 8_000 { output["truncated"] = .bool(true) }
            return record(.success(on: .device, output: output), kind: nil)
        }
    }

    private func deliver(_ draft: SpeechAnswerDraft) {
        if let copy = draft.copyText { pasteTranscript(copy) }
        if let seek = draft.seek { seekPlayhead(to: seek) }
        messages.append(ChatMessage(
            role: .assistant,
            content: draft.text,
            downloadChips: draft.files.map { CaptionDownloadChip(label: $0.label, filename: $0.filename, content: $0.content) },
            jumps: draft.jumps.map { TranscriptJump(label: $0.label, seconds: $0.seconds) }
        ))
    }

    /// The model's final sentence, plus any transcript file or jump the tool prepared.
    private func appendAssistantReply(_ text: String) {
        let extra = pendingSpeechAttachment
        pendingSpeechAttachment = nil
        let body = text.trimmingCharacters(in: .whitespacesAndNewlines)
        let content = body.isEmpty ? (extra?.fallbackText ?? "") : body
        guard !content.isEmpty else { return }
        messages.append(ChatMessage(
            role: .assistant,
            content: content,
            downloadChips: extra?.chips ?? [],
            jumps: extra?.jumps ?? []
        ))
    }

    private func speechDraft(for task: SpeechTask, stack explicit: EditStack? = nil) async -> SpeechDraftOutcome {
        if localVideoURL == nil { return .message("Import a video first.") }
        if isPhoto { return .message(Self.speechPhotoCopy) }
        let resolved: EditStack?
        if let explicit {
            resolved = explicit
        } else {
            resolved = await ensureStack()
        }
        guard let stack = resolved else { return .message("Import a video first.") }
        if stack.canvas.isPhoto { return .message(Self.speechPhotoCopy) }
        if !stack.canvas.hasAudio { return .message(Self.speechNoAudioCopy) }

        processingOverlay = .readingSpeech
        toolProgress = ToolProgress(label: "Reading speech", startedAt: toolProgress?.startedAt ?? Date())
        let loaded: (cues: [CaptionCue], language: String)
        do {
            loaded = try await loadSpeechCues(stack: stack)
        } catch OnDeviceCaptioner.Failure.notAuthorized {
            return .message(Self.speechPermissionCopy)
        } catch OnDeviceCaptioner.Failure.unavailable {
            return .message(Self.speechUnavailableCopy)
        } catch {
            return .message(Self.speechFailedCopy)
        }
        guard !loaded.cues.isEmpty else { return .message(Self.speechNoneCopy) }

        if case .translate(let language) = task {
            processingOverlay = .translating
            toolProgress = ToolProgress(label: "Translating speech", startedAt: toolProgress?.startedAt ?? Date())
            do {
                let srt = try await translatedSRT(CaptionFormatter.srt(loaded.cues), language: language)
                return .ready(SpeechQuestion.compose(task: task, cues: loaded.cues, translationSRT: srt))
            } catch {
                var draft = SpeechQuestion.compose(task: .transcript(timestamps: true), cues: loaded.cues)
                draft.text = "Couldn't translate the speech. Here's the original:\n\n" + SpeechQuestion.plain(loaded.cues, timestamps: loaded.cues.count > 1)
                return .ready(draft)
            }
        }
        return .ready(SpeechQuestion.compose(task: task, cues: loaded.cues))
    }

    private func loadSpeechCues(stack: EditStack) async throws -> (cues: [CaptionCue], language: String) {
        let key = speechCacheKey(stack)
        if let speechCache, speechCache.key == key { return (speechCache.cues, speechCache.language) }
        let composed: ComposedVideo
        if let current = composedVideo, editStack == stack {
            composed = current
        } else if let fresh = try? await NativeComposer.compose(stack) {
            composed = fresh
        } else {
            throw OnDeviceCaptioner.Failure.failed
        }
        let transcript = try await captioner.transcribe(composed, language: nil)
        let cues = CaptionFormatter.cues(from: transcript.words)
        if !cues.isEmpty {
            speechCache = SpeechCacheEntry(key: key, cues: cues, language: transcript.language)
        }
        return (cues, transcript.language)
    }

    /// Words already transcribed for the current edit, in project seconds: the
    /// read_speech cache when it matches this edit, else burned-in caption cues.
    /// nil when nothing has been transcribed. Never starts a transcription.
    func availableTranscriptCues() -> [CaptionCue]? {
        guard let stack = editStack else { return nil }
        if let speechCache, speechCache.key == speechCacheKey(stack), !speechCache.cues.isEmpty { return speechCache.cues }
        let burned = stack.visibleCaptionCues
        return burned.isEmpty ? nil : burned
    }

    private func speechCacheKey(_ stack: EditStack) -> String {
        let entries = stack.entries.map(\.id.uuidString).joined(separator: ",")
        let project = stack.project.map { "\($0.id.uuidString):\($0.revision)" } ?? ""
        return "\(stack.base.path)|\(entries)|\(project)"
    }

    private func translatedSRT(_ srt: String, language: String) async throws -> String {
        if let speechTranslate { return try await speechTranslate(srt, language) }
        guard let client = apiClient else { throw APIError.message("API client unavailable") }
        try await prepareAuth(client)
        return try await client.translateCaptions(srtContent: srt, targetLanguage: language).srt
    }

    private static let speechPermissionCopy = "Turn on Speech Recognition for FinalCap in Settings to read the speech in this video."
    private static let speechNoneCopy = "No speech detected in this clip."
    private static let speechNoAudioCopy = "This clip has no audio track."
    private static let speechPhotoCopy = "This photo has no spoken audio."
    private static let speechUnavailableCopy = "Speech recognition isn't available on this iPhone."
    private static let speechFailedCopy = "Couldn't read the speech. Nothing was changed."

    /// "Make this vertical for TikTok" / "square for Instagram" / "4:5".
    /// Vision builds a smoothed crop path. Cloud processing renders that path
    /// with server FFmpeg. Otherwise, and on a timeline project (the preview
    /// is the project, not the uploaded file), one frame of the path is applied
    /// on device so the preview aspect changes. No subject means a center crop.
    private func runSmartReframe(call: ClientToolCall) async -> ClientToolResult {
        guard let preset = SmartReframe.canonicalPreset(call.arguments["preset"]?.stringValue) else {
            return record(.failure(ServerErrorCode.invalidArguments, on: .device), kind: .invalidArguments)
        }
        guard let stack = await ensureStack() else {
            return record(.failure("no_media", on: .device), kind: .generic)
        }
        if stack.isTimelineProject, let project = stack.project {
            return await runTimelineReframe(preset: preset, project: project)
        }
        setToolStage("Finding the subject…")
        let sourceURL: URL
        if stack.entries.isEmpty {
            sourceURL = stack.base
        } else if let flat = await flattenedMediaURL() {
            sourceURL = flat
        } else {
            toolProgress = nil
            return record(.failure("render_failed", on: .device), kind: .generic)
        }
        let width = stack.canvas.width
        let height = stack.canvas.height
        let observations = await ReframeSampler.observations(
            url: sourceURL, duration: stack.canvas.duration, width: width, height: height, isPhoto: stack.isPhoto)
        toolProgress = nil
        guard let plan = SmartReframe.plan(
            sourceWidth: width, sourceHeight: height, duration: stack.canvas.duration,
            preset: preset, observations: observations) else {
            return record(.failure(ServerErrorCode.invalidArguments, on: .device), kind: .invalidArguments)
        }
        if plan.coversFullFrame(sourceWidth: width, sourceHeight: height) {
            messages.append(ChatMessage(role: .system, content: "\(Self.label(for: SmartReframe.toolName)) · already \(preset)"))
            return record(.success(on: .device, output: plan.resultOutput(rendered: "unchanged")), kind: nil)
        }
        if cloudProcessingEnabled {
            return await runServerJob(
                tool: SmartReframe.toolName,
                operation: SmartReframe.toolName,
                args: plan.jobArguments(),
                extraOutput: plan.resultOutput(rendered: "server"))
        }
        return await applyDeviceReframe(plan, call: call)
    }

    /// One crop from the smoothed path, on the current stack. The crop's
    /// aspect is the preset, so the preview frame changes with it.
    private func applyDeviceReframe(_ plan: ReframePlan, call: ClientToolCall) async -> ClientToolResult {
        guard var stack = editStack else {
            return record(.failure("no_media", on: .device), kind: .generic)
        }
        let frame = plan.representative
        guard frame.width >= 2, frame.height >= 2,
              frame.x >= 0, frame.y >= 0,
              frame.x + frame.width <= stack.canvas.width,
              frame.y + frame.height <= stack.canvas.height else {
            return record(.failure(ServerErrorCode.invalidArguments, on: .device), kind: .invalidArguments)
        }
        stack.push(EditEntry(
            tool: SmartReframe.toolName,
            op: .crop(x: frame.x, y: frame.y, width: frame.width, height: frame.height),
            toolCallId: call.id))
        commitEdit(stack)
        await refreshPreview()
        messages.append(ChatMessage(role: .system, content: "\(Self.label(for: SmartReframe.toolName)) · \(UXCopy.onDevice)"))
        return record(.success(on: .device, output: plan.resultOutput(rendered: "device")), kind: nil)
    }

    /// Timeline preview and export follow the project, so the crop and the
    /// canvas are applied there. The rectangle is the middle of the smoothed
    /// path (a timeline clip holds one crop).
    private func runTimelineReframe(preset: String, project: EditorProject) async -> ClientToolResult {
        let clip = project.selectedClipID.flatMap { project.clip($0) } ?? project.videoClips.first
        guard let clip, let asset = project.asset(clip.assetID) else {
            return record(.failure("no_media", on: .device), kind: .generic)
        }
        let url = NativeComposer.resolveAssetURL(asset, in: project)
        guard let canvas = await Self.loadCanvas(url) else {
            return record(.failure("no_media", on: .device), kind: .generic)
        }
        setToolStage("Finding the subject…")
        let observations = await ReframeSampler.observations(
            url: url, duration: canvas.duration, width: canvas.width, height: canvas.height, isPhoto: canvas.isPhoto)
        toolProgress = nil
        guard let plan = SmartReframe.plan(
            sourceWidth: canvas.width, sourceHeight: canvas.height, duration: canvas.duration,
            preset: preset, observations: observations) else {
            return record(.failure(ServerErrorCode.invalidArguments, on: .device), kind: .invalidArguments)
        }
        let frame = plan.representative
        if !plan.coversFullFrame(sourceWidth: canvas.width, sourceHeight: canvas.height) {
            guard await performTimelineCommand(.applyClipEffect(
                clipID: clip.id,
                effect: .crop(x: frame.x, y: frame.y, width: frame.width, height: frame.height))) != nil else {
                return record(.failure(lastError ?? "invalid_arguments", on: .device), kind: .invalidArguments)
            }
        }
        let live = timelineProject ?? project
        if live.canvas.width != frame.width || live.canvas.height != frame.height {
            guard await performTimelineCommand(.setCanvas(width: frame.width, height: frame.height, fit: .aspectFit)) != nil else {
                return record(.failure(lastError ?? "invalid_arguments", on: .device), kind: .invalidArguments)
            }
        } else if plan.coversFullFrame(sourceWidth: canvas.width, sourceHeight: canvas.height) {
            return record(.success(on: .device, output: plan.resultOutput(rendered: "unchanged")), kind: nil)
        }
        messages.append(ChatMessage(role: .system, content: "\(Self.label(for: SmartReframe.toolName)) · \(UXCopy.onDevice)"))
        return record(.success(on: .device, output: plan.resultOutput(rendered: "device")), kind: nil)
    }
}

private struct SpeechCacheEntry {
    var key: String
    var cues: [CaptionCue]
    var language: String
}

struct SpeechAttachment {
    var chips: [CaptionDownloadChip]
    var jumps: [TranscriptJump]
    var fallbackText: String
}

/// A transcript ready to show, or a sentence explaining why it isn't.
private enum SpeechDraftOutcome {
    case ready(SpeechAnswerDraft)
    case message(String)
}

#Preview {
    EditorView()
        .environmentObject(AppModel())
}
