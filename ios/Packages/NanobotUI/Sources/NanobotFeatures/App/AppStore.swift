import Foundation
import NanobotModel
import Observation

/// How the app reaches gateways. The app target supplies the live adapters; previews and
/// tests supply fakes, so nothing in Features depends on networking or the Keychain.
public struct AppEnvironment: Sendable {
    public var credentials: any CredentialStore
    /// Checks an address and password without keeping a connection open.
    public var verify: @Sendable (GatewayEndpoint) async throws -> Void
    public var makeGateway: @MainActor @Sendable (GatewayEndpoint) -> any GatewayService

    public init(
        credentials: any CredentialStore,
        verify: @escaping @Sendable (GatewayEndpoint) async throws -> Void,
        makeGateway: @escaping @MainActor @Sendable (GatewayEndpoint) -> any GatewayService
    ) {
        self.credentials = credentials
        self.verify = verify
        self.makeGateway = makeGateway
    }
}

/// Signed out, or signed in to exactly one gateway.
@MainActor @Observable
public final class AppStore {
    public enum Phase {
        case signedOut
        case signedIn(Workspace)
    }

    public private(set) var phase: Phase = .signedOut
    public private(set) var isSigningIn = false
    public var signInError: String?

    @ObservationIgnored private let environment: AppEnvironment

    public init(environment: AppEnvironment) {
        self.environment = environment
        if let saved = environment.credentials.load() { open(saved) }
    }

    /// Starts signed in to `gateway`, e.g. the demo gateway.
    public init(gateway: any GatewayService, environment: AppEnvironment) {
        self.environment = environment
        phase = .signedIn(Workspace(gateway: gateway))
    }

    /// Call at launch, before anything shows: an app that was ended can't tidy up after itself.
    public static func removeLeftoverFiles() { MediaStore.removeLeftovers() }

    public var workspace: Workspace? {
        if case .signedIn(let workspace) = phase { workspace } else { nil }
    }

    /// The last address, without the scheme a bare host implies.
    public var lastAddress: String {
        guard let address = environment.credentials.lastAddress, let url = URL(string: address) else { return "" }
        return url.scheme == "https" && url.port == nil ? url.host() ?? address : address
    }

    /// Verifies before saving, so a wrong address or password is never stored.
    public func signIn(address: String, password: String) async {
        guard let url = GatewayEndpoint.baseURL(from: address) else {
            signInError = "Enter the gateway address, like my-mac.tailnet.ts.net"
            return
        }
        guard !password.isEmpty else {
            signInError = "Enter the WebUI password"
            return
        }
        isSigningIn = true
        signInError = nil
        defer { isSigningIn = false }
        let saved = SavedGateway(baseURL: url, password: password)
        do {
            try await environment.verify(endpoint(for: saved))
            environment.credentials.save(saved)
            open(saved)
        } catch {
            signInError = Self.message(for: error)
        }
    }

    public func signOut() {
        workspace?.close()
        environment.credentials.clear()
        phase = .signedOut
    }

    private func open(_ saved: SavedGateway) {
        phase = .signedIn(Workspace(gateway: environment.makeGateway(endpoint(for: saved))))
    }

    private func endpoint(for saved: SavedGateway) -> GatewayEndpoint {
        GatewayEndpoint(baseURL: saved.baseURL, secret: saved.password, clientId: environment.credentials.clientId)
    }

    static func message(for error: any Error) -> String {
        if let error = error as? GatewayError {
            switch error {
            case .unauthorized: return "That password didn't work. Use the WebUI password from the gateway's config."
            case .http(404): return "No nanobot gateway answered at that address."
            default: return error.localizedDescription
            }
        }
        guard let error = error as? URLError else { return error.localizedDescription }
        switch error.code {
        case .cannotFindHost, .dnsLookupFailed:
            return "Can't find that address. Check it, and that Tailscale is connected."
        case .cannotConnectToHost:
            return "Nothing answered there. Is the gateway running?"
        case .timedOut:
            return "The gateway took too long to answer."
        case .notConnectedToInternet, .networkConnectionLost:
            return "You're offline."
        case .appTransportSecurityRequiresSecureConnection:
            return "Plain http only works for local addresses. Use https, e.g. with tailscale serve."
        case .secureConnectionFailed, .serverCertificateUntrusted, .serverCertificateHasBadDate,
             .serverCertificateHasUnknownRoot, .serverCertificateNotYetValid:
            return "Couldn't make a secure connection to that address."
        default:
            return error.localizedDescription
        }
    }
}
