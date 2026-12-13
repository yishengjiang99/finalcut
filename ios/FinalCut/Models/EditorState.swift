import Foundation

/// Editor lifecycle states (Design).
/// `importing` = loading from Photos/Files/camera into the app (on device). `uploading` is
/// only ever used by the opt-in Cloud processing path; with it off nothing is uploaded and the
/// word never appears.
enum EditorState: String, Codable, CaseIterable, Equatable {
    case empty
    case importing
    case uploading
    case ready
    case processing
    case failed

    /// Import, cloud upload or an edit turn is running.
    var isBusy: Bool { self == .importing || self == .uploading || self == .processing }

    /// Preview/status copy while media moves (nil otherwise).
    var transferMessage: String? {
        switch self {
        case .importing: return UXCopy.importing
        case .uploading: return UXCopy.cloudUploading
        default: return nil
        }
    }
}

/// Dimmer copy during `processing` (Design UX — captions three-step flow).
enum ProcessingOverlayKind: String, Codable, CaseIterable, Equatable {
    case editing
    case generatingCaptions
    case translating
    case burningSubtitles
    case readingSpeech

    /// User-visible overlay string. Burn-in uses a specific label (not generic “Editing”).
    var message: String {
        switch self {
        case .editing:
            return UXCopy.applyingEdit
        case .generatingCaptions:
            return "Generating captions…"
        case .translating:
            return "Translating…"
        case .burningSubtitles:
            return "Burning subtitles…"
        case .readingSpeech:
            return "Reading speech…"
        }
    }
}

/// Stage of a long tool run shown in chat and on the dimmer, e.g. "Step 2/4… Rendering audio… 12s".
struct ToolProgress: Equatable {
    var label: String
    var startedAt: Date
    /// 1-based step while a plan or a multi-call round is running.
    var step: Int? = nil
    /// Total steps when it is known (a plan, or the calls in this round).
    var stepCount: Int? = nil

    func text(at now: Date) -> String {
        let head: String
        if let step, let stepCount, stepCount > 1 {
            head = "Step \(step)/\(stepCount)…"
        } else if let step, step > 1 {
            head = "Step \(step)…"
        } else {
            head = ""
        }
        let body = head.isEmpty ? label : "\(head) \(label)"
        let seconds = Int(now.timeIntervalSince(startedAt))
        return seconds >= 1 ? "\(body) \(seconds)s" : body
    }
}

/// Soft caption artifacts retained for share/export chips and burn-in args.
struct CaptionArtifacts: Equatable, Codable {
    var srt: String?
    var vtt: String?
    var language: String?
    var translatedSrt: String?
    var translatedVtt: String?
    var targetLanguage: String?

    var hasSource: Bool { srt?.isEmpty == false }
    var hasTranslation: Bool { translatedSrt?.isEmpty == false }
}

/// Async jobs poll API status (Backend #47).
/// Editor stays `.processing` for `queued` | `running`; flips only on terminal.
enum JobStatus: String, Codable, CaseIterable, Equatable {
    case queued
    case running
    case succeeded
    case failed

    var isTerminal: Bool {
        switch self {
        case .succeeded, .failed: return true
        case .queued, .running: return false
        }
    }

    /// Maps job poll status → editor UI state. Non-terminal keeps the dimmer.
    var editorState: EditorState {
        switch self {
        case .queued, .running: return .processing
        case .succeeded: return .ready
        case .failed: return .failed
        }
    }
}
