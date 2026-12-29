#if DEBUG
import NanobotModel
import SwiftUI

extension AppEnvironment {
    /// Never reaches a network: sign-in always succeeds into the demo gateway.
    public static var demo: AppEnvironment {
        AppEnvironment(credentials: InMemoryCredentialStore(), verify: { _ in }, makeGateway: { _ in DemoGateway() })
    }
}

#Preview("Topics") {
    RootView(app: AppStore(gateway: DemoGateway(), environment: .demo))
}

#Preview("Sign in") {
    RootView(app: AppStore(environment: .demo))
}
#endif
