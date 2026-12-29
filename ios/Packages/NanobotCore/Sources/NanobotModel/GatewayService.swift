import Foundation
import NanobotProtocol
import Synchronization

/// Where the gateway lives and the WebUI password (`channels.websocket.tokenIssueSecret`).
public struct GatewayEndpoint: Sendable, Equatable {
    public var baseURL: URL
    public var credential: GatewayCredential
    public var clientId: String

    public init(baseURL: URL, credential: GatewayCredential, clientId: String) {
        self.baseURL = baseURL
        self.credential = credential
        self.clientId = clientId
    }

    /// Accepts `host`, `host:port` or a full URL; a bare host means HTTPS, as `tailscale serve` provides.
    public static func baseURL(from input: String) -> URL? {
        let trimmed = input.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let text = trimmed.contains("://") ? trimmed : "https://\(trimmed)"
        guard var components = URLComponents(string: text), let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https", components.host?.isEmpty == false else { return nil }
        components.scheme = scheme
        components.path = ""
        components.query = nil
        components.fragment = nil
        return components.url
    }
}

/// What the gateway knows this app by.
public enum GatewayCredential: Sendable, Equatable {
    /// The WebUI's, the same for every client.
    case password(String)
    /// This device's own, from pairing. It can be removed on the gateway without touching other devices.
    case device(id: String, secret: String)
}

public enum ConnectionStatus: Sendable, Equatable {
    case connecting
    case connected
    case reconnecting(String)
    /// Retrying cannot help, e.g. the password changed on the gateway.
    case failed(String)
}

public enum GatewayError: Error, Equatable, LocalizedError {
    case unauthorized
    /// The gateway no longer knows this device: someone removed it there.
    case deviceRemoved
    case http(Int)
    case invalidResponse(String)
    case notConnected
    case timedOut
    case rejected(String)
    /// More than fits in memory; it can still go to disk.
    case tooLarge

    public var errorDescription: String? {
        switch self {
        case .unauthorized: "The gateway rejected the password"
        case .deviceRemoved: "This device was removed from the gateway"
        case .http(let status): "Gateway request failed (HTTP \(status))"
        case .invalidResponse(let detail): "The gateway sent an unexpected response (\(detail))"
        case .notConnected: "Not connected to the gateway"
        case .timedOut: "The gateway did not answer in time"
        case .rejected(let message): message
        case .tooLarge: "The file is too large to show here"
        }
    }

    /// A wrong password stays wrong; everything else may succeed on retry.
    public var isRetryable: Bool {
        switch self {
        case .unauthorized, .deviceRemoved, .invalidResponse, .rejected, .tooLarge: false
        case .http(let status): status == 408 || status == 429 || status >= 500
        case .notConnected, .timedOut: true
        }
    }
}

/// The port features use to talk to one gateway; `NanobotGateway` provides the live adapter.
///
/// Intent-level on purpose: features never build wire frames or correlate replies themselves.
@MainActor
public protocol GatewayService: AnyObject, Sendable {
    var host: String { get }
    var status: ConnectionStatus { get }
    /// The gateway's default model, until a chat reports the one its turn used.
    var defaultModelName: String? { get }
    var attachmentLimits: AttachmentLimits { get }

    func connect()
    /// Going to the background: close the socket, which iOS would otherwise let die unnoticed.
    func suspend()
    /// Back in the foreground, or tired of waiting: reconnect now unless a socket is up or opening.
    func resume()
    func disconnect()

    /// Each call is an independent subscription; the current status is delivered first.
    func statusUpdates() -> AsyncStream<ConnectionStatus>
    /// Each call is an independent subscription to every event on the shared socket.
    func events() -> AsyncStream<InboundEvent>

    func listing() async throws -> TopicListing
    /// The newest page of a topic, or the one before an earlier page's `beforeCursor`.
    func history(chatId: String, before cursor: String?) async throws -> HistoryPage
    func commands() async throws -> [SlashCommand]
    /// The bytes of an attachment's `source`.
    func media(_ source: String) async throws -> Data
    /// As `media`, but to a temporary file, whatever its size. The caller moves it away or removes it.
    func download(_ source: String) async throws -> URL
    /// Where a player can stream an attachment's `source`; nil if it names nothing to fetch.
    func mediaURL(_ source: String) -> URL?
    /// Replaces the shared pins, renames and project names; returns them as the gateway saved them.
    func updateSidebarState(_ state: SidebarState) async throws -> SidebarState
    func setArchived(_ keys: [String], archived: Bool) async throws

    /// Where its tools work and what they may touch; nil leaves both to the gateway.
    func newChat(in scope: WorkspaceScope?) async throws -> String
    /// Returns once the gateway has subscribed this socket to the chat, so a history page read
    /// afterwards misses nothing the socket does not deliver.
    func attach(chatId: String) async throws
    /// Uploads `files` first. If the connection drops meanwhile it throws, and the gateway got nothing.
    func send(_ text: String, files: [OutgoingFile], settings: TurnSettings, chatId: String, turnId: String) async throws

    /// What the gateway answered last time, kept on this device to show until it answers again. nil if
    /// nothing is kept. The first two are small, and read at once so that the first screen has them.
    func savedListing() -> TopicListing?
    func savedModelSettings() -> ModelSettings?
    /// The newest page of a topic.
    func savedHistory(chatId: String) async -> HistoryPage?

    func modelSettings() async throws -> ModelSettings
    /// The levels of thinking a model takes, from its provider; nil if the provider doesn't say.
    func efforts(of model: String, provider: String) async throws -> [String]?
    /// Changes the model of a topic's next turns, and drops its own options. Returns the preset it uses now.
    func selectPreset(_ name: String, chatId: String) async throws -> String
    /// Only between turns: the gateway refuses while one runs.
    func setScope(_ scope: WorkspaceScope, chatId: String) async throws
    /// Carries on a turn that broke off, or leaves it at that. Returns where that brought it.
    func recover(_ recoveryId: String, chatId: String, by action: RecoveryAction) async throws -> RecoveryState
    /// Throws if the gateway refuses or keeps the chat, e.g. because automations run in it.
    func deleteChat(_ session: SessionSummary) async throws
}

/// What sign-in remembers between launches.
public struct SavedGateway: Sendable, Equatable {
    public var baseURL: URL
    public var credential: GatewayCredential

    public init(baseURL: URL, credential: GatewayCredential) {
        self.baseURL = baseURL
        self.credential = credential
    }
}

public protocol CredentialStore: Sendable {
    func load() -> SavedGateway?
    func save(_ gateway: SavedGateway)
    func clear()
    /// The last address, kept after sign-out so the form can prefill it.
    var lastAddress: String? { get }
    /// Stable per install; the gateway's `allowFrom` and logs see this, never the device name.
    var clientId: String { get }
}

/// Keeps credentials for this launch only: previews, demo mode, and test runs.
public final class InMemoryCredentialStore: CredentialStore {
    private let state: Mutex<SavedGateway?>
    public let clientId: String

    public init(saved: SavedGateway? = nil, clientId: String = "ios-preview") {
        state = Mutex(saved)
        self.clientId = clientId
    }

    public var lastAddress: String? { state.withLock { $0?.baseURL.absoluteString } }
    public func load() -> SavedGateway? { state.withLock { $0 } }
    public func save(_ gateway: SavedGateway) { state.withLock { $0 = gateway } }
    public func clear() { state.withLock { $0 = nil } }
}
