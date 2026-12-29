import NanobotDesign
import NanobotModel
import SwiftUI

/// Shown only while the socket is not usable.
struct ConnectionBanner: View {
    let status: ConnectionStatus

    var body: some View {
        Group {
            switch status {
            case .connected:
                EmptyView()
            case .connecting:
                StatusPill("Connecting…", isBusy: true)
            case .reconnecting(let reason):
                StatusPill("Reconnecting · \(reason)", isBusy: true)
            case .failed(let reason):
                StatusPill(reason, systemImage: "exclamationmark.triangle.fill", tint: Palette.danger)
            }
        }
        .animation(.snappy, value: status)
    }
}
