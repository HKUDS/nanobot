import NanobotDesign
import NanobotModel
import SwiftUI

public struct RootView: View {
    private let app: AppStore
    @AppStorage(ThemePreset.storageKey) private var preset: ThemePreset = .default

    public init(app: AppStore) {
        self.app = app
    }

    public var body: some View {
        ZStack {
            switch app.phase {
            case .signedOut:
                ConnectView(app: app)
                    .transition(.opacity)
            case .signedIn(let workspace):
                WorkspaceView(workspace: workspace, signOut: app.signOut)
                    .transition(.opacity.combined(with: .scale(scale: 1.02)))
            }
        }
        .animation(.smooth(duration: 0.35), value: app.workspace == nil)
        // The WebUI's accent is its ink (`--primary`); orange stays for the cat and live marks.
        .tint(Palette.ink)
        .environment(\.theme, preset.theme)
    }
}

struct WorkspaceView: View {
    @Bindable var workspace: Workspace
    let signOut: () -> Void

    var body: some View {
        NavigationSplitView {
            SessionsView(workspace: workspace, signOut: signOut)
                // One scene behind every column, slower while a topic is open.
                .themeScene(slow: workspace.selection != nil)
        } detail: {
            if let chatId = workspace.selection {
                ChatScreen(store: workspace.chat(for: chatId), workspace: workspace)
                    .id(chatId)
            } else {
                NoChatSelected(workspace: workspace)
            }
        }
        .toast($workspace.toast)
    }
}

/// iPad's empty detail column.
struct NoChatSelected: View {
    let workspace: Workspace

    var body: some View {
        ContentUnavailableView {
            BrandMark().frame(width: 72, height: 72)
            Text("Pick up a topic, or start one")
        } description: {
            Text("Topics live on your gateway, so they continue wherever you left them.")
        } actions: {
            Button("New topic", systemImage: "square.and.pencil") {
                Task { await workspace.newChat() }
            }
            .buttonStyle(.glassProminent)
            .disabled(!workspace.isConnected)
        }
        .sceneLens(.open)
    }
}
