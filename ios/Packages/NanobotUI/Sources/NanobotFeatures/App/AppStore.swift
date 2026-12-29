import Foundation
import NanobotDesign
import NanobotModel
import NanobotProtocol
import Observation

/// How the app reaches gateways. The app target supplies the live adapters; previews and
/// tests supply fakes, so nothing in Features depends on networking or the Keychain.
public struct AppEnvironment: Sendable {
    public typealias Pair = @Sendable (PairingInvitation, _ onAsked: @Sendable () async -> Void) async throws -> SavedGateway

    public var credentials: any CredentialStore
    /// Checks an address and password without keeping a connection open.
    public var verify: @Sendable (GatewayEndpoint) async throws -> Void
    /// Uses up an invitation for a sign-in of this device's own. Calls back once it's up to the gateway's owner.
    public var pair: Pair
    public var makeGateway: @MainActor @Sendable (GatewayEndpoint) -> any GatewayService

    public init(
        credentials: any CredentialStore,
        verify: @escaping @Sendable (GatewayEndpoint) async throws -> Void,
        pair: @escaping Pair = { _, _ in throw GatewayError.notConnected },
        makeGateway: @escaping @MainActor @Sendable (GatewayEndpoint) -> any GatewayService
    ) {
        self.credentials = credentials
        self.verify = verify
        self.pair = pair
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
    /// Someone has to choose Allow on the computer before pairing goes on.
    public private(set) var awaitsApproval = false
    public var signInError: String?
    /// From a link opened outside the app, until the reader says yes: any website can open one.
    public var invitation: PairingInvitation?

    @ObservationIgnored private let environment: AppEnvironment
    @ObservationIgnored private var pairing: Task<SavedGateway, any Error>?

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
        let saved = SavedGateway(baseURL: url, credential: .password(password))
        do {
            try await environment.verify(endpoint(for: saved))
            environment.credentials.save(saved)
            open(saved)
        } catch {
            signInError = Self.message(for: error)
        }
    }

    /// Made-up topics, for a look around without a gateway. Nothing is saved, so the next launch asks to sign in.
    public func startDemo() {
        guard !isSigningIn else { return }
        signInError = nil
        phase = .signedIn(Workspace(gateway: DemoGateway()))
    }

    /// A `nanobot://pair` link, such as from the code scanned with the Camera app.
    public func open(_ link: URL) {
        guard let invitation = PairingInvitation(link.absoluteString) else {
            return report("That link isn't a nanobot code.")
        }
        self.invitation = invitation
    }

    /// Stays signed in to the gateway there was, if any, unless this one lets the device in.
    public func pair(with invitation: PairingInvitation) async {
        guard !isSigningIn else { return }
        isSigningIn = true
        signInError = nil
        let task = Task { [pair = environment.pair] in
            try await pair(invitation) { [weak self] in await self?.askForApproval() }
        }
        pairing = task
        defer {
            isSigningIn = false
            awaitsApproval = false
            pairing = nil
        }
        do {
            let saved = try await task.value
            signOut()
            environment.credentials.save(saved)
            open(saved)
        } catch {
            if !task.isCancelled { report(Self.message(for: error)) }
        }
    }

    /// The gateway takes the question back when the device hangs up.
    public func cancelPairing() { pairing?.cancel() }

    static let approvalHint = "Choose Allow on your computer to let this device in."

    private func askForApproval() {
        awaitsApproval = true
        workspace?.toast = ToastMessage(Self.approvalHint)
    }

    private func report(_ problem: String) {
        if let workspace { workspace.toast = ToastMessage(problem) } else { signInError = problem }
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
        GatewayEndpoint(baseURL: saved.baseURL, credential: saved.credential, clientId: environment.credentials.clientId)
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
