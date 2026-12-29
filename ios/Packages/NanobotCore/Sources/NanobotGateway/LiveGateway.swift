import Foundation
import NanobotModel
import NanobotProtocol

/// The production `GatewayService`: REST through `GatewayAPI`, everything live through one socket.
///
/// Owns the wire-level bookkeeping features should not see: which `attached` answers which
/// request, and which `webui_response` settles which mutation. Replies are matched by the ids the
/// gateway echoes (`request_id`, `chat_id`), never by arrival order.
@MainActor
public final class LiveGateway: GatewayService {
    public let host: String
    public private(set) var status: ConnectionStatus = .connecting
    public private(set) var defaultModelName: String?
    public private(set) var attachmentLimits = AttachmentLimits()

    /// Where this connection may upload; each one gets its own.
    private var upload: UploadTarget?
    private let api: GatewayAPI
    private let socket: GatewaySocket
    private let statuses = Broadcast<ConnectionStatus>(buffering: .bufferingNewest(1))
    private let inbound = Broadcast<InboundEvent>(buffering: .unbounded)
    /// Attaches waiting for their `attached`, by chat and then by caller.
    private var pendingAttaches: [String: [UUID: CheckedContinuation<Void, any Error>]] = [:]
    private var pendingNewChat: (requestId: String, continuation: CheckedContinuation<String, any Error>)?
    private var pendingRequests: [String: CheckedContinuation<JSONValue?, any Error>] = [:]

    public init(endpoint: GatewayEndpoint, session: URLSession = GatewayAPI.privateSession) {
        host = endpoint.baseURL.host() ?? endpoint.baseURL.absoluteString
        api = GatewayAPI(endpoint: endpoint, session: session)
        socket = GatewaySocket(api: api, session: session)
        socket.onStatus = { [weak self] in self?.statusChanged($0) }
        socket.onEvent = { [weak self] in self?.handle($0) }
        socket.onCredentials = { [weak self] credentials in
            guard let self else { return }
            defaultModelName = credentials.modelName ?? defaultModelName
            attachmentLimits = credentials.attachmentLimits
        }
    }

    /// Sign-in check: bootstrap once without opening a socket, so a wrong password is never saved.
    nonisolated public static func verify(_ endpoint: GatewayEndpoint, session: URLSession = GatewayAPI.privateSession) async throws {
        _ = try await GatewayAPI(endpoint: endpoint, session: session).bootstrap()
    }

    public func connect() { socket.connect() }
    public func suspend() { socket.suspend() }
    public func resume() { socket.resume() }

    /// Signing out, so nothing of this gateway stays on the device.
    public func disconnect() {
        socket.disconnect()
        failPending(GatewayError.notConnected)
        api.forgetMedia()
    }

    public func statusUpdates() -> AsyncStream<ConnectionStatus> { statuses.subscribe(initial: status) }
    public func events() -> AsyncStream<InboundEvent> { inbound.subscribe() }

    public func sessions() async throws -> [SessionSummary] { try await api.sessions() }
    public func history(chatId: String, before cursor: String?) async throws -> HistoryPage {
        try await api.history(chatId: chatId, before: cursor)
    }
    public func commands() async throws -> [SlashCommand] { try await api.commands() }
    public func media(_ source: String) async throws -> Data { try await api.media(source) }
    public func download(_ source: String) async throws -> URL { try await api.download(source) }
    public func mediaURL(_ source: String) -> URL? { GatewayAPI.mediaURL(source, on: api.endpoint) }
    public func sidebarState() async throws -> SidebarState { try await api.sidebarState() }
    public func automationCounts() async throws -> [String: Int] { try await api.automationCounts() }
    public func defaultProjectPath() async throws -> String? { try await api.defaultProjectPath() }

    public func updateSidebarState(_ state: SidebarState) async throws -> SidebarState {
        let saved = try await request("sidebar.update", payload: ["state": state.document])
        return saved.map(SidebarState.init(document:)) ?? state
    }

    public func setArchived(_ keys: [String], archived: Bool) async throws {
        _ = try await request("sessions.archive", payload: ["keys": .array(keys.map(JSONValue.string)), "archived": .bool(archived)])
    }

    public func newChat() async throws -> String {
        guard pendingNewChat == nil else { throw GatewayError.rejected("A new topic is already being created") }
        let requestId = Self.requestId()
        // Wait before sending: `attached` can be handled before `send` returns.
        return try await withCheckedThrowingContinuation { continuation in
            pendingNewChat = (requestId, continuation)
            Task {
                do {
                    try await socket.send(.newChat(requestId: requestId))
                } catch {
                    settleNewChat(requestId, .failure(error))
                }
            }
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(15))
                self?.settleNewChat(requestId, .failure(GatewayError.timedOut))
            }
        }
    }

    public func attach(chatId: String) async throws {
        let id = UUID()
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            pendingAttaches[chatId, default: [:]][id] = continuation
            Task {
                do {
                    try await socket.send(.attach(chatId: chatId))
                } catch {
                    settleAttach(chatId, only: id, .failure(error))
                }
            }
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(15))
                self?.settleAttach(chatId, only: id, .failure(GatewayError.timedOut))
            }
        }
    }

    public func send(_ text: String, files: [OutgoingFile], chatId: String, turnId: String) async throws {
        let locale = Locale.preferredLanguages.first ?? "en"
        let media = try await uploaded(files)
        // Taken back while it uploaded, for instance because its topic was deleted.
        try Task.checkCancellation()
        try await socket.send(.message(chatId: chatId, content: text, turnId: turnId, locale: locale, media: media))
    }

    /// The gateway drops a connection's uploads with the connection, so a message on the next one can't name them.
    private func uploaded(_ files: [OutgoingFile]) async throws -> [UploadedFile] {
        guard !files.isEmpty else { return [] }
        guard status == .connected else { throw GatewayError.notConnected }
        guard let upload else { throw GatewayError.rejected("The gateway doesn't take files from this device") }
        var uploaded: [UploadedFile] = []
        for file in files {
            uploaded.append(UploadedFile(reference: try await api.upload(file, to: upload), name: file.name))
            guard self.upload == upload else { throw GatewayError.notConnected }
        }
        return uploaded
    }

    public func deleteChat(_ session: SessionSummary) async throws {
        try Self.checkDeleted(try await request("session.delete", payload: ["key": .string(session.key)]))
    }

    /// `deleted: false` alone means the chat was already gone. Automations that run in it would go
    /// with it, so the gateway holds it until they are confirmed, which the WebUI asks for.
    nonisolated static func checkDeleted(_ result: JSONValue?) throws {
        if result?["blocked_by_automations"] == .bool(true) {
            throw GatewayError.rejected("Automations run in this topic. Delete it in the WebUI to review them first.")
        }
    }

    private static func requestId() -> String { "ios-\(UUID().uuidString.lowercased())" }

    private func request(_ action: String, payload: [String: JSONValue]) async throws -> JSONValue? {
        let requestId = Self.requestId()
        return try await withCheckedThrowingContinuation { continuation in
            pendingRequests[requestId] = continuation
            Task {
                do {
                    try await socket.send(.request(requestId: requestId, action: action, payload: payload))
                } catch {
                    settleRequest(requestId, .failure(error))
                }
            }
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(20))
                self?.settleRequest(requestId, .failure(GatewayError.timedOut))
            }
        }
    }

    private func handle(_ event: InboundEvent) {
        switch event {
        case .ready(_, let upload):
            self.upload = upload
        case .attached(let chatId, let requestId):
            if let requestId, requestId == pendingNewChat?.requestId {
                settleNewChat(requestId, .success(chatId))
            } else {
                settleAttaches(chatId, .success(()))
            }
        case .error(let chatId, let detail, let turnId, let requestId):
            let failure = GatewayError.rejected(detail ?? "The gateway refused")
            if let requestId, requestId == pendingNewChat?.requestId {
                settleNewChat(requestId, .failure(failure))
            } else if let chatId, turnId == nil {
                // A turn's rejection names its turn; an attach's does not.
                settleAttaches(chatId, .failure(failure))
            }
        case .response(let response):
            if response.ok {
                settleRequest(response.requestId, .success(response.result))
            } else {
                settleRequest(response.requestId, .failure(GatewayError.rejected(response.error?.message ?? "Request failed")))
            }
        case .runtimeModelUpdated(let modelName):
            defaultModelName = modelName
        default:
            break
        }
        inbound.yield(event)
    }

    private func statusChanged(_ status: ConnectionStatus) {
        self.status = status
        if status != .connected {
            upload = nil
            failPending(GatewayError.notConnected)
        }
        statuses.yield(status)
    }

    /// Settles the pending `new_chat` only if it is still the one `requestId` names.
    private func settleNewChat(_ requestId: String, _ result: Result<String, any Error>) {
        guard let pending = pendingNewChat, pending.requestId == requestId else { return }
        pendingNewChat = nil
        pending.continuation.resume(with: result)
    }

    private func settleAttaches(_ chatId: String, _ result: Result<Void, any Error>) {
        guard let waiting = pendingAttaches.removeValue(forKey: chatId) else { return }
        for continuation in waiting.values { continuation.resume(with: result) }
    }

    /// A timeout or send failure settles only the caller that scheduled it.
    private func settleAttach(_ chatId: String, only id: UUID, _ result: Result<Void, any Error>) {
        guard let continuation = pendingAttaches[chatId]?.removeValue(forKey: id) else { return }
        if pendingAttaches[chatId]?.isEmpty == true { pendingAttaches[chatId] = nil }
        continuation.resume(with: result)
    }

    private func settleRequest(_ requestId: String, _ result: Result<JSONValue?, any Error>) {
        pendingRequests.removeValue(forKey: requestId)?.resume(with: result)
    }

    private func failPending(_ error: GatewayError) {
        if let pending = pendingNewChat { settleNewChat(pending.requestId, .failure(error)) }
        for chatId in pendingAttaches.keys { settleAttaches(chatId, .failure(error)) }
        for requestId in pendingRequests.keys { settleRequest(requestId, .failure(error)) }
    }
}

/// Multicast for `AsyncStream`: every subscriber gets every element from subscription on.
@MainActor
final class Broadcast<Element: Sendable> {
    private var continuations: [UUID: AsyncStream<Element>.Continuation] = [:]
    private let buffering: AsyncStream<Element>.Continuation.BufferingPolicy

    init(buffering: AsyncStream<Element>.Continuation.BufferingPolicy) {
        self.buffering = buffering
    }

    func subscribe(initial: Element? = nil) -> AsyncStream<Element> {
        let (stream, continuation) = AsyncStream.makeStream(of: Element.self, bufferingPolicy: buffering)
        let id = UUID()
        continuations[id] = continuation
        if let initial { continuation.yield(initial) }
        continuation.onTermination = { [weak self] _ in
            Task { @MainActor in self?.continuations[id] = nil }
        }
        return stream
    }

    func yield(_ element: Element) {
        for continuation in continuations.values { continuation.yield(element) }
    }
}
