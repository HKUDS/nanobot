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
    private let saved: SavedAnswers
    /// What `saved` holds, to write it only when it changes: every event brings a new listing.
    private var savedTopics: TopicListing?
    private var savedModels: ModelSettings?
    /// The last save, off the main actor. Each waits for the one before, so none replaces a newer one.
    private var saving: Task<Void, Never>?
    private let socket: GatewaySocket
    private let statuses = Broadcast<ConnectionStatus>(buffering: .bufferingNewest(1))
    private let inbound = Broadcast<InboundEvent>(buffering: .unbounded)
    /// Attaches waiting for their `attached`, by chat and then by caller.
    private var pendingAttaches: [String: [UUID: CheckedContinuation<Void, any Error>]] = [:]
    private var pendingNewChat: (requestId: String, continuation: CheckedContinuation<String, any Error>)?
    private var pendingRequests: [String: CheckedContinuation<JSONValue?, any Error>] = [:]
    /// Hidden commands waiting for their reply, by turn.
    private var pendingCommands: [String: CheckedContinuation<AgentMessage, any Error>] = [:]
    /// One change of scope per chat: the gateway names only the chat when it answers.
    private var pendingScopes: [String: (id: UUID, continuation: CheckedContinuation<Void, any Error>)] = [:]

    public init(endpoint: GatewayEndpoint, session: URLSession = GatewayAPI.privateSession) {
        host = endpoint.baseURL.host() ?? endpoint.baseURL.absoluteString
        saved = SavedAnswers(for: endpoint.baseURL)
        savedTopics = saved.topics
        savedModels = saved.modelSettings
        api = GatewayAPI(endpoint: endpoint, session: session, saved: saved)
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

    /// Uses up `invitation` for a sign-in of this device's own. Its owner has to allow that on the computer;
    /// `onAsked` is called when they've been asked.
    nonisolated public static func pair(
        _ invitation: PairingInvitation, deviceName: String, model: String, session: URLSession = GatewayAPI.privateSession,
        onAsked: @Sendable () async -> Void
    ) async throws -> SavedGateway {
        try await Pairing.redeem(invitation, deviceName: deviceName, model: model, session: session, onAsked: onAsked)
    }

    public func connect() { socket.connect() }
    public func suspend() { socket.suspend() }
    public func resume() { socket.resume() }

    /// Signing out, so nothing of this gateway stays on the device. A paired device also leaves the gateway's
    /// list, if it can be told; without a connection, it has to be removed there by hand.
    public func disconnect() {
        if case .device(let id, _) = api.endpoint.credential {
            socket.disconnect(saying: .request(
                requestId: Self.requestId(), action: "mobile_devices.delete", payload: ["device_id": .string(id)]))
        } else {
            socket.disconnect()
        }
        failPending(GatewayError.notConnected)
        api.forgetEverything()
    }

    public func statusUpdates() -> AsyncStream<ConnectionStatus> { statuses.subscribe(initial: status) }
    public func events() -> AsyncStream<InboundEvent> { inbound.subscribe() }

    public func savedListing() -> TopicListing? { savedTopics }
    public func savedModelSettings() -> ModelSettings? { savedModels }
    public func savedHistory(chatId: String) async -> HistoryPage? { await api.savedHistory(chatId: chatId) }

    public func listing() async throws -> TopicListing {
        async let sessions = api.sessions()
        async let sidebar = api.sidebarState()
        async let counts = api.automationCounts()
        async let scope = api.defaultScope()
        let listing = try await TopicListing(
            sessions: sessions, sidebar: sidebar, automationCounts: counts, defaultScope: scope)
        if listing != savedTopics {
            savedTopics = listing
            save { $0.save(listing) }
        }
        return listing
    }

    public func modelSettings() async throws -> ModelSettings {
        let settings = try await api.modelSettings()
        if settings != savedModels {
            savedModels = settings
            save { $0.save(settings) }
        }
        return settings
    }

    public func history(chatId: String, before cursor: String?) async throws -> HistoryPage {
        try await api.history(chatId: chatId, before: cursor)
    }
    public func commands() async throws -> [SlashCommand] { try await api.commands() }
    public func media(_ source: String) async throws -> Data { try await api.media(source) }
    public func download(_ source: String) async throws -> URL { try await api.download(source) }
    public func mediaURL(_ source: String) -> URL? { GatewayAPI.mediaURL(source, on: api.endpoint) }
    public func efforts(of model: String, provider: String) async throws -> [String]? {
        try await api.efforts(of: model, provider: provider)
    }

    private func save(_ write: @escaping @Sendable (SavedAnswers) -> Void) {
        saving = Task.detached { [saved, saving] in
            await saving?.value
            write(saved)
        }
    }

    public func updateSidebarState(_ state: SidebarState) async throws -> SidebarState {
        let saved = try await request("sidebar.update", payload: ["state": state.document])
        return saved.map(SidebarState.init(document:)) ?? state
    }

    public func setArchived(_ keys: [String], archived: Bool) async throws {
        _ = try await request("sessions.archive", payload: ["keys": .array(keys.map(JSONValue.string)), "archived": .bool(archived)])
    }

    public func newChat(in scope: WorkspaceScope?) async throws -> String {
        guard pendingNewChat == nil else { throw GatewayError.rejected("A new topic is already being created") }
        let requestId = Self.requestId()
        // Wait before sending: `attached` can be handled before `send` returns.
        return try await withCheckedThrowingContinuation { continuation in
            pendingNewChat = (requestId, continuation)
            Task {
                do {
                    try await socket.send(.newChat(requestId: requestId, scope: scope))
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

    public func selectPreset(_ name: String, chatId: String) async throws -> String {
        let turnId = InboundEvent.hiddenCommandPrefix + UUID().uuidString.lowercased()
        let reply = try await withCheckedThrowingContinuation { continuation in
            pendingCommands[turnId] = continuation
            Task {
                do {
                    let locale = Locale.preferredLanguages.first ?? "en"
                    try await socket.send(.message(chatId: chatId, content: "/model \(name)", turnId: turnId, locale: locale))
                } catch {
                    settleCommand(turnId, .failure(error))
                }
            }
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(15))
                self?.settleCommand(turnId, .failure(GatewayError.timedOut))
            }
        }
        // Without a result the text says what went wrong.
        guard let preset = reply.commandResult?.switchedPreset, !preset.isEmpty else {
            throw GatewayError.rejected(reply.text.isEmpty ? "The gateway kept the model it had" : reply.text)
        }
        return preset
    }

    public func recover(_ recoveryId: String, chatId: String, by action: RecoveryAction) async throws -> RecoveryState {
        let state = try await request(
            "recovery.\(action.rawValue)", payload: ["chat_id": .string(chatId), "recovery_id": .string(recoveryId)])
        guard let state, let recovery = try? RecoveryState(document: state) else {
            throw GatewayError.invalidResponse("recovery state")
        }
        return recovery
    }

    public func setScope(_ scope: WorkspaceScope, chatId: String) async throws {
        guard pendingScopes[chatId] == nil else { throw GatewayError.rejected("Its access is already being changed") }
        let id = UUID()
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, any Error>) in
            pendingScopes[chatId] = (id, continuation)
            Task {
                do {
                    try await socket.send(.setWorkspaceScope(chatId: chatId, scope: scope))
                } catch {
                    settleScope(chatId, only: id, .failure(error))
                }
            }
            Task { [weak self] in
                try? await Task.sleep(for: .seconds(15))
                self?.settleScope(chatId, only: id, .failure(GatewayError.timedOut))
            }
        }
    }

    public func send(
        _ text: String, files: [OutgoingFile], settings: TurnSettings, chatId: String, turnId: String
    ) async throws {
        let locale = Locale.preferredLanguages.first ?? "en"
        let media = try await uploaded(files)
        // Taken back while it uploaded, for instance because its topic was deleted.
        try Task.checkCancellation()
        try await socket.send(.message(chatId: chatId, content: text, turnId: turnId, locale: locale, media: media,
            options: settings.options, scope: settings.scope))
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
        saved.removePage(of: session.chatId)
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
        if event.isHiddenCommand {
            // Whoever sent it, its reply is no message. Lists refresh with the `session_updated` that follows.
            switch event {
            case .message(let reply): if let turnId = reply.turnId { settleCommand(turnId, .success(reply)) }
            case .error(_, let detail, let turnId?, _):
                settleCommand(turnId, .failure(GatewayError.rejected(detail ?? "The gateway refused")))
            case .turnEnd(let end):
                if let turnId = end.turnId { settleCommand(turnId, .failure(GatewayError.invalidResponse("no reply"))) }
            default: break
            }
            return
        }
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
            } else if let chatId, turnId == nil, requestId == nil, let pending = pendingScopes[chatId] {
                // The caller reports it; it's no part of the conversation.
                settleScope(chatId, only: pending.id, .failure(failure))
                return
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
        case .sessionUpdated(let chatId, let scope):
            if scope != nil, let pending = pendingScopes[chatId] { settleScope(chatId, only: pending.id, .success(())) }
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

    private func settleCommand(_ turnId: String, _ result: Result<AgentMessage, any Error>) {
        pendingCommands.removeValue(forKey: turnId)?.resume(with: result)
    }

    private func settleScope(_ chatId: String, only id: UUID, _ result: Result<Void, any Error>) {
        guard let pending = pendingScopes[chatId], pending.id == id else { return }
        pendingScopes[chatId] = nil
        pending.continuation.resume(with: result)
    }

    private func failPending(_ error: GatewayError) {
        if let pending = pendingNewChat { settleNewChat(pending.requestId, .failure(error)) }
        for chatId in pendingAttaches.keys { settleAttaches(chatId, .failure(error)) }
        for requestId in pendingRequests.keys { settleRequest(requestId, .failure(error)) }
        for turnId in pendingCommands.keys { settleCommand(turnId, .failure(error)) }
        for (chatId, pending) in pendingScopes { settleScope(chatId, only: pending.id, .failure(error)) }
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
