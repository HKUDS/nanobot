import NanobotFeatures
import NanobotGateway
import NanobotModel
import SwiftUI

/// The composition root: the only place that knows which adapters back the features.
@main
struct NanobotApp: App {
    @State private var app = makeAppStore()
    /// The app's phase, not one window's: the socket is the app's.
    @Environment(\.scenePhase) private var scenePhase

    var body: some Scene {
        WindowGroup {
            RootView(app: app)
        }
        .onChange(of: scenePhase) { _, phase in
            switch phase {
            case .active: app.workspace?.resume()
            case .background: app.workspace?.suspend()
            default: break
            }
        }
    }
}

extension AppEnvironment {
    /// Keychain-backed sign-in and the live gateway.
    static func live(credentials: any CredentialStore = KeychainCredentialStore()) -> AppEnvironment {
        AppEnvironment(
            credentials: credentials,
            verify: { try await LiveGateway.verify($0) },
            makeGateway: { LiveGateway(endpoint: $0) }
        )
    }
}

@MainActor
private func makeAppStore() -> AppStore {
    #if DEBUG
    // Simulator and UI-test runs skip the form, and never touch the Keychain.
    let environment = ProcessInfo.processInfo.environment
    if environment["NANOBOT_DEMO"] != nil {
        let app = AppStore(gateway: DemoGateway(), environment: .demo)
        app.workspace?.selection = environment["NANOBOT_DEMO_CHAT"]
        return app
    }
    if let address = environment["NANOBOT_GATEWAY_URL"], let password = environment["NANOBOT_GATEWAY_PASSWORD"],
       let url = GatewayEndpoint.baseURL(from: address) {
        let credentials = InMemoryCredentialStore(
            saved: SavedGateway(baseURL: url, password: password), clientId: KeychainCredentialStore().clientId)
        return AppStore(environment: .live(credentials: credentials))
    }
    #endif
    return AppStore(environment: .live())
}
