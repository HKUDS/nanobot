import NanobotDesign
import NanobotModel
import NanobotProtocol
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
        .onOpenURL(perform: app.open)
        .alert(
            "Connect to \(app.invitation?.displayName ?? "this gateway")?", isPresented: isInvited, presenting: app.invitation
        ) { invitation in
            Button("Connect") { Task { await app.pair(with: invitation) } }
            Button("Cancel", role: .cancel) {}
        } message: { invitation in
            let address = invitation.address.host() ?? ""
            if let workspace = app.workspace {
                Text("\(address)\nThis device then leaves \(workspace.gateway.host).")
            } else {
                Text("\(address)\nOnly connect to a gateway you know.")
            }
        }
        // The WebUI's accent is its ink (`--primary`); orange stays for the cat and live marks.
        .tint(Palette.ink)
        .environment(\.theme, preset.theme)
    }

    private var isInvited: Binding<Bool> {
        Binding { app.invitation != nil } set: { if !$0 { app.invitation = nil } }
    }
}

extension PairingInvitation {
    /// What its owner calls the computer, or else where it is.
    var displayName: String { gatewayName.isEmpty ? address.host() ?? "this gateway" : gatewayName }
}

struct WorkspaceView: View {
    @Bindable var workspace: Workspace
    let signOut: () -> Void
    /// Follows `workspace.selection`, on a phone only once the keyboard is gone. If the home screen is
    /// covered with the keyboard still up, SwiftUI no longer lifts its composer over the next one.
    @State private var shown: String?
    @State private var hasKeyboard = false
    @Environment(\.horizontalSizeClass) private var width

    init(workspace: Workspace, signOut: @escaping () -> Void) {
        self.workspace = workspace
        self.signOut = signOut
        _shown = State(initialValue: workspace.selection)
    }

    var body: some View {
        NavigationSplitView {
            // Asked out here: inside the split view, a sidebar calls itself compact on an iPad too.
            SessionsView(workspace: workspace, isAlone: width == .compact, shown: opened, signOut: signOut)
                // The system's 320 points leave a title only a few letters beside its age and actions.
                .navigationSplitViewColumnWidth(min: 300, ideal: 360, max: 460)
                // One scene behind every column, slower while a topic is open.
                .themeScene(slow: shown != nil)
        } detail: {
            if let shown {
                ChatScreen(store: workspace.chat(for: shown), workspace: workspace)
                    .id(shown)
            } else {
                NoChatSelected(workspace: workspace)
            }
        }
        .toast($workspace.toast)
        .onChange(of: workspace.selection) { _, next in
            guard next != nil, shown == nil, hasKeyboard, width == .compact else { return shown = next }
            UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
            Task {
                // In case it never says that it's gone.
                try? await Task.sleep(for: .seconds(1))
                shown = workspace.selection
            }
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { _ in hasKeyboard = true }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardDidHideNotification)) { _ in
            hasKeyboard = false
            shown = workspace.selection
        }
    }

    /// Going back closes the topic at once.
    private var opened: Binding<String?> {
        Binding { shown } set: { next in
            workspace.selection = next
            if next == nil { shown = nil }
        }
    }
}

/// iPad's empty detail column, where a topic can start.
struct NoChatSelected: View {
    let workspace: Workspace

    var body: some View {
        ContentUnavailableView {
            BrandMark().frame(width: 72, height: 72)
            Text("Pick up a topic, or start one")
        } description: {
            Text("Topics live on your gateway, so they continue wherever you left them.")
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .safeAreaBar(edge: .bottom) {
            NewTopicComposer(
                workspace: workspace, project: workspace.sessions.catalog.startingProject(in: workspace.sessions.scope))
        }
        .sceneLens(.open)
    }
}
