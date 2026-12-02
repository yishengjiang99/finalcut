import SwiftUI
import PhotosUI
import UIKit

struct ComposerView: View {
    @Binding var text: String
    /// Photos multi-select (photos or videos), in pick order.
    @Binding var importPickerItems: [PhotosPickerItem]
    var onSend: () -> Void
    var importEnabled = true
    /// On-device dictation; nil hides the mic (previews/tests).
    var dictation: DictationController? = nil
    /// "Add soundtrack": pre-fills the field (never sends); nil hides the button.
    var onSoundtrack: (() -> Void)? = nil

    @FocusState private var fieldFocused: Bool

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(alignment: .bottom, spacing: 10) {
                PhotosPicker(
                    selection: $importPickerItems,
                    selectionBehavior: .ordered,
                    matching: EditorViewModel.pickerFilter,
                    preferredItemEncoding: .current,
                    photoLibrary: .shared()
                ) {
                    Image(systemName: "plus.circle.fill")
                        .font(.title2)
                        .foregroundStyle(AppTheme.accent)
                }
                .accessibilityLabel("Import")
                .accessibilityHint("Choose photos or videos from Photos")
                .disabled(!importEnabled)
                .opacity(importEnabled ? 1 : 0.35)

                if let onSoundtrack {
                    Button(action: onSoundtrack) {
                        Image(systemName: "music.note")
                            .font(.title3)
                            .foregroundStyle(AppTheme.accent)
                    }
                    .accessibilityLabel("Add soundtrack")
                    .accessibilityIdentifier("SoundtrackButton")
                }

                TextField(isListening ? UXCopy.dictationListening : "Describe an edit…", text: $text, axis: .vertical)
                    .lineLimit(1...5)
                    .padding(10)
                    .background(AppTheme.surfaceElevated)
                    .clipShape(RoundedRectangle(cornerRadius: AppTheme.cornerRadius))
                    .foregroundStyle(AppTheme.textPrimary)
                    .focused($fieldFocused)
                    .onChange(of: fieldFocused) { _, focused in
                        // Tapping the field stops listening; the text stays unsent.
                        if focused, isListening { dictation?.stop() }
                    }
                    .toolbar {
                        ToolbarItemGroup(placement: .keyboard) {
                            Spacer()
                            Button("Done") { fieldFocused = false }
                                .accessibilityIdentifier("KeyboardDone")
                        }
                    }
                    .accessibilityIdentifier("ComposerField")

                trailingButton
            }
            if let note = dictationNote {
                HStack(spacing: 6) {
                    Text(note)
                        .font(.caption)
                        .foregroundStyle(AppTheme.textSecondary)
                    if dictation?.status == .permissionDenied {
                        Button("Settings") {
                            if let url = URL(string: UIApplication.openSettingsURLString) {
                                UIApplication.shared.open(url)
                            }
                        }
                        .font(.caption.weight(.semibold))
                        .foregroundStyle(AppTheme.accent)
                    }
                }
                .accessibilityIdentifier("DictationNote")
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
        .background(AppTheme.surface)
        .overlay(alignment: .top) {
            Rectangle().fill(AppTheme.border).frame(height: 1)
        }
        .accessibilityIdentifier("Composer")
    }

    private var isListening: Bool { dictation?.isListening == true }
    private var hasText: Bool { !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

    private var dictationNote: String? { Self.note(for: dictation?.status) }

    /// Note under the composer. Denied/unavailable keep the mic visible and explain why.
    static func note(for status: DictationController.Status?) -> String? {
        switch status {
        case .permissionDenied: return UXCopy.dictationPermissionDenied
        case .unavailable: return UXCopy.dictationUnavailable
        default: return nil
        }
    }

    enum TrailingControl: Equatable {
        case send
        case mic
        case stop
    }

    /// Mic and Send share one slot (Design #94): the mic shows whenever the field is empty,
    /// whatever the permission state; Send once there's text; stop while listening.
    static func trailingControl(text: String, hasDictation: Bool, isListening: Bool) -> TrailingControl {
        if hasDictation, isListening { return .stop }
        let hasText = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
        return hasText || !hasDictation ? .send : .mic
    }

    private func send() {
        fieldFocused = false
        onSend()
    }

    @ViewBuilder
    private var trailingButton: some View {
        switch Self.trailingControl(text: text, hasDictation: dictation != nil, isListening: isListening) {
        case .stop:
            DictationStopButton { dictation?.stop() }
        case .send:
            Button(action: send) {
                Image(systemName: "arrow.up.circle.fill")
                    .font(.title2)
                    .foregroundStyle(hasText ? AppTheme.accent : AppTheme.textSecondary)
            }
            .disabled(!hasText)
            .accessibilityLabel("Send")
            .accessibilityIdentifier("ComposerSend")
        case .mic:
            let supported = dictation?.isSupported ?? false
            Button {
                fieldFocused = false
                dictation?.toggle()
            } label: {
                Image(systemName: "mic.fill")
                    .font(.title3)
                    .foregroundStyle(supported ? AppTheme.accent : AppTheme.textSecondary)
                    .frame(width: 30, height: 30)
            }
            .opacity(supported ? 1 : 0.45)
            .accessibilityLabel("Dictate")
            .accessibilityIdentifier("DictationMic")
        }
    }
}

/// Red stop button with a pulsing ring while listening.
private struct DictationStopButton: View {
    var action: () -> Void
    @State private var pulse = false

    var body: some View {
        Button(action: action) {
            ZStack {
                Circle()
                    .stroke(Color.red.opacity(0.5), lineWidth: 2)
                    .frame(width: 34, height: 34)
                    .scaleEffect(pulse ? 1.25 : 0.9)
                    .opacity(pulse ? 0 : 1)
                Circle()
                    .fill(Color.red)
                    .frame(width: 30, height: 30)
                RoundedRectangle(cornerRadius: 2)
                    .fill(Color.white)
                    .frame(width: 10, height: 10)
            }
        }
        .accessibilityLabel("Stop dictation")
        .accessibilityIdentifier("DictationStop")
        .onAppear {
            withAnimation(.easeOut(duration: 1.1).repeatForever(autoreverses: false)) { pulse = true }
        }
    }
}

#Preview {
    ComposerView(text: .constant(""), importPickerItems: .constant([]), onSend: {})
}
