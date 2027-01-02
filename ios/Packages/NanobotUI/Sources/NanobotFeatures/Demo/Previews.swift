#if DEBUG
import NanobotModel
import SwiftUI

extension AppEnvironment {
    /// Never reaches a network: sign-in always succeeds into the demo gateway.
    public static var demo: AppEnvironment {
        AppEnvironment(
            credentials: InMemoryCredentialStore(), verify: { _ in },
            pair: { invitation, onAsked in
                await onAsked()
                try await Task.sleep(for: .seconds(3))
                return SavedGateway(baseURL: invitation.address, credential: .device(id: "demo", secret: "demo"))
            },
            makeGateway: { _ in DemoGateway() })
    }
}

#Preview("Topics") {
    RootView(app: AppStore(gateway: DemoGateway(), environment: .demo))
}

#Preview("Sign in") {
    RootView(app: AppStore(environment: .demo))
}
#endif
