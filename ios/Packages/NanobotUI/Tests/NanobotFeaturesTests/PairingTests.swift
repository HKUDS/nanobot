import Foundation
import NanobotModel
import NanobotProtocol
import Testing
@testable import NanobotFeatures

@MainActor
@Suite struct PairingStoreTests {
    private let invitation = PairingInvitation(
        address: URL(string: "https://studio.test")!, token: "token", gatewayName: "studio")
    private let studio = SavedGateway(baseURL: URL(string: "https://studio.test")!, credential: .device(id: "dev_1", secret: "s"))
    private let home = SavedGateway(baseURL: URL(string: "https://home.test")!, credential: .password("p"))

    private func app(_ credentials: InMemoryCredentialStore, pair: @escaping AppEnvironment.Pair) -> AppStore {
        AppStore(environment: AppEnvironment(
            credentials: credentials, verify: { _ in }, pair: pair, makeGateway: { _ in FakeGateway() }))
    }

    @Test func pairingSignsInAndIsRemembered() async {
        let credentials = InMemoryCredentialStore()
        let app = app(credentials) { [studio] _, _ in studio }
        await app.pair(with: invitation)
        #expect(app.workspace != nil)
        #expect(credentials.load() == studio)
    }

    @Test func aRefusedInvitationLeavesTheGatewayThereWas() async {
        let credentials = InMemoryCredentialStore(saved: home)
        let app = app(credentials) { _, _ in throw GatewayError.rejected("This code has expired") }
        let before = app.workspace
        await app.pair(with: invitation)
        #expect(app.workspace === before)
        #expect(app.workspace?.toast?.text == "This code has expired")
        #expect(credentials.load() == home)
    }

    @Test func pairingElsewhereReplacesTheGatewayThereWas() async {
        let credentials = InMemoryCredentialStore(saved: home)
        let app = app(credentials) { [studio] _, _ in studio }
        let before = app.workspace
        await app.pair(with: invitation)
        #expect(app.workspace != nil && app.workspace !== before)
        #expect(credentials.load() == studio)
    }

    @Test func theWaitForAnAllowCanBeCalledOff() async throws {
        let app = app(InMemoryCredentialStore()) { _, onAsked in
            await onAsked()
            try await Task.sleep(for: .seconds(60))
            throw GatewayError.timedOut
        }
        async let pairing: Void = app.pair(with: invitation)
        for _ in 0..<200 where !app.awaitsApproval { try await Task.sleep(for: .milliseconds(10)) }
        #expect(app.awaitsApproval && app.isSigningIn)
        app.cancelPairing()
        await pairing
        #expect(!app.awaitsApproval && !app.isSigningIn)
        #expect(app.signInError == nil && app.workspace == nil)
    }

    /// Any website can open one.
    @Test func aLinkWaitsForAYes() throws {
        let app = app(InMemoryCredentialStore()) { _, _ in throw GatewayError.notConnected }
        let payload = Data(#"{"v":1,"u":["https://studio.test"],"t":"token","n":"studio"}"#.utf8).base64EncodedString()
        app.open(try #require(URL(string: "nanobot://pair?code=nbmp1.\(payload.replacing("=", with: ""))")))
        #expect(app.invitation == invitation)
        #expect(app.workspace == nil && !app.isSigningIn)

        app.invitation = nil
        app.open(try #require(URL(string: "nanobot://pair?code=nonsense")))
        #expect(app.invitation == nil)
        #expect(app.signInError == "That link isn't a nanobot code.")
    }
}
