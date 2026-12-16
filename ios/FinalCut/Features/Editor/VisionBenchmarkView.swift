import SwiftUI
import UIKit

/// Hidden Phase 0 screen. Opens from Settings on DEBUG and TestFlight builds.
/// See `VisionBenchmarkAccess.entryInstructions`.
struct VisionBenchmarkView: View {
    @Environment(\.dismiss) private var dismiss
    @State private var status = "Idle"
    @State private var table = ""
    @State private var running = false
    @State private var copied = false
    @State private var task: Task<Void, Never>?

    var body: some View {
        NavigationStack {
            VStack(alignment: .leading, spacing: 12) {
                Text("Times built-in Vision at \(VisionBenchmark.longSidePx) px long side on a generated \(VisionBenchmark.sourceWidth)×\(VisionBenchmark.sourceHeight) clip. The simulator skips the run and does not report timings. Aesthetics run on iOS 18 and later; earlier iOS marks that row skipped. Leave the app in the foreground. This can take a minute.")
                    .font(.footnote)
                    .foregroundStyle(.secondary)
                Text(status)
                    .font(.subheadline.weight(.semibold))
                    .accessibilityIdentifier("VisionBenchmarkStatus")
                HStack {
                    Button(running ? "Running…" : "Run benchmark") { start() }
                        .disabled(running)
                        .buttonStyle(.borderedProminent)
                        .tint(AppTheme.accent)
                        .accessibilityIdentifier("VisionBenchmarkRun")
                    Button(copied ? "Copied" : "Copy results") {
                        UIPasteboard.general.string = table
                        copied = true
                    }
                    .disabled(table.isEmpty)
                    .accessibilityIdentifier("VisionBenchmarkCopy")
                }
                ScrollView([.horizontal, .vertical]) {
                    Text(table.isEmpty ? "No results yet." : table)
                        .font(.system(size: 12, design: .monospaced))
                        .textSelection(.enabled)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .accessibilityIdentifier("VisionBenchmarkTable")
                }
            }
            .padding()
            .navigationTitle("Vision benchmark")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Done") { dismiss() }
                }
            }
            .accessibilityIdentifier("VisionBenchmark")
        }
        .onDisappear { task?.cancel() }
    }

    private func start() {
        task?.cancel()
        copied = false
        running = true
        status = "Starting"
        table = ""
        task = Task { @MainActor in
            UIApplication.shared.isIdleTimerDisabled = true
            defer { UIApplication.shared.isIdleTimerDisabled = false }
            let report = await VisionBenchmark.run { message in
                Task { @MainActor in status = message }
            }
            table = report.tableText
            status = report.outcome.label
            running = false
        }
    }
}
