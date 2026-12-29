import NanobotDesign
import NanobotModel
import SwiftUI

/// Shown only while the socket is not usable, or what's on screen is being brought up to date.
struct ConnectionBanner: View {
    let status: ConnectionStatus
    var isUpdating = false

    var body: some View {
        Group {
            switch status {
            case .connected:
                if isUpdating { StatusPill("Updating…", isBusy: true).appearsLate() }
            case .connecting:
                StatusPill("Connecting…", isBusy: true).appearsLate()
            case .reconnecting(let reason):
                StatusPill("Reconnecting · \(reason)", isBusy: true)
            case .failed(let reason):
                StatusPill(reason, systemImage: "exclamationmark.triangle.fill", tint: Palette.danger)
            }
        }
        .animation(.snappy, value: status)
        .animation(.snappy, value: isUpdating)
    }
}

extension View {
    /// What a topic waits for, under its title: there it moves nothing, while a banner above the composer
    /// would push the transcript up and let it fall again on every return to the app.
    func progressSubtitle(status: ConnectionStatus, isUpdating: Bool) -> some View {
        modifier(ProgressSubtitle(text: status == .connecting ? "Connecting…" : status == .connected && isUpdating ? "Updating…" : nil))
    }
}

private struct ProgressSubtitle: ViewModifier {
    let text: String?
    @State private var shown: String?
    @State private var waiting: Task<Void, Never>?

    func body(content: Content) -> some View {
        content
            .navigationSubtitle(shown ?? "")
            // Not `.task(id:)`: iOS can cancel a screen's tasks for good while it's still coming in.
            .onChange(of: text, initial: true) { _, text in
                waiting?.cancel()
                // Over a fast connection it would only flicker.
                guard let text, shown == nil else { return shown = text }
                waiting = Task {
                    try? await Task.sleep(for: AppearsLate.delay)
                    if !Task.isCancelled { shown = text }
                }
            }
    }
}
