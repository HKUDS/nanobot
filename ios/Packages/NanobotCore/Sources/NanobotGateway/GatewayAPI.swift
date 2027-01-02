import Foundation
import NanobotModel
import NanobotProtocol
import Synchronization

public struct GatewayCredentials: Sendable, Equatable {
    /// Carries a single-use token: bootstrap again before every connection.
    public var webSocketURL: URL
    public var apiToken: String
    public var modelName: String?
    public var attachmentLimits = AttachmentLimits()
}

/// Bootstrap and REST with the short-lived API token; a 401 re-runs bootstrap once.
public actor GatewayAPI {
    public let endpoint: GatewayEndpoint
    private let session: URLSession
    private let mediaSession: URLSession
    private let saved: SavedAnswers?
    private var apiToken: String?
    /// Signed out: nothing more may load, or it would stay on the device.
    private let isClosed = Mutex(false)
    /// What an image or another file may take up in memory. Anything larger only goes to disk.
    private static let mediaLimit = 64 << 20
    /// The bootstrap in flight: callers that need a token meanwhile wait for it instead of starting their own.
    private var bootstrapping: Task<GatewayCredentials, any Error>?

    /// `mediaSession` defaults to one that keeps what it loads on disk, as the gateway's cache headers allow.
    init(
        endpoint: GatewayEndpoint, session: URLSession = GatewayAPI.privateSession, mediaSession: URLSession? = nil,
        saved: SavedAnswers? = nil
    ) {
        self.endpoint = endpoint
        self.session = session
        self.saved = saved
        self.mediaSession = mediaSession ?? Self.cachingSession()
    }

    /// Keeps nothing on disk by itself: the shared session would cache the topic list, titles and all, beyond
    /// sign-out. `SavedAnswers` keeps what the app opens on, and goes with the sign-in.
    public static let privateSession: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        return URLSession(configuration: configuration)
    }()

    private static func cachingSession() -> URLSession {
        let configuration = URLSessionConfiguration.default
        // Images an answer links from the web set cookies, and would see them again next time.
        configuration.httpCookieStorage = nil
        // The shared cache skips files over half a megabyte, which most photos are. It keeps a file
        // only up to 5% of its size, so this one holds the largest the gateway accepts (20 MB).
        configuration.urlCache = URLCache(
            memoryCapacity: 8 << 20, diskCapacity: 512 << 20,
            directory: URL.cachesDirectory.appending(path: "media", directoryHint: .isDirectory))
        return URLSession(configuration: configuration)
    }

    public func bootstrap() async throws -> GatewayCredentials {
        if let bootstrapping { return try await bootstrapping.value }
        var request = URLRequest(url: url("/webui/bootstrap"), timeoutInterval: 15)
        switch endpoint.credential {
        case .password(let password):
            request.setValue(password, forHTTPHeaderField: "X-Nanobot-Auth")
        case .device(let id, let secret):
            request.setValue(id, forHTTPHeaderField: "X-Nanobot-Device-Id")
            request.setValue(secret, forHTTPHeaderField: "X-Nanobot-Device-Secret")
        }
        let task = Task {
            let credentials = try Self.credentials(from: await signIn(request), clientId: endpoint.clientId)
            // Here rather than below: whoever waits for this task can go on before the one that started it.
            apiToken = credentials.apiToken
            return credentials
        }
        bootstrapping = task
        defer { bootstrapping = nil }
        return try await task.value
    }

    private func signIn(_ request: URLRequest) async throws -> Data {
        do {
            return try await load(request)
        } catch GatewayError.unauthorized {
            // A device's secret can't be mistyped, so the gateway must have forgotten it.
            if case .device = endpoint.credential { throw GatewayError.deviceRemoved }
            throw GatewayError.unauthorized
        }
    }

    /// WebSocket chats only, archived ones included: other channels' sessions are not attachable here.
    public func sessions() async throws -> [SessionSummary] {
        try Self.sessions(from: await get("/api/sessions"))
    }

    public func sidebarState() async throws -> SidebarState {
        SidebarState(document: try JSONDecoder().decode(JSONValue.self, from: await get("/api/webui/sidebar-state")))
    }

    public func automationCounts() async throws -> [String: Int] {
        struct Payload: Decodable { var counts: [String: Int] }
        return try JSONDecoder().decode(Payload.self, from: await get("/api/webui/automations/counts")).counts
    }

    public func defaultScope() async throws -> WorkspaceScope? {
        struct Payload: Decodable { var defaultScope: WorkspaceScope? }
        return try Wire.decoder.decode(Payload.self, from: await get("/api/workspaces")).defaultScope
    }

    public func modelSettings() async throws -> ModelSettings {
        try Self.modelSettings(from: await get("/api/settings"))
    }

    public func efforts(of model: String, provider: String) async throws -> [String]? {
        let name = provider.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
        return try Self.efforts(of: model, from: await get("/api/settings/provider-models?provider=\(name)"))
    }

    /// Keeps the newest page. If that's still the one kept, the gateway only says so and sends nothing.
    public func history(chatId: String, before cursor: String? = nil) async throws -> HistoryPage {
        let path = Self.historyPath(chatId: chatId, before: cursor)
        do {
            guard cursor == nil, let saved else { return try Self.historyPage(from: await get(path)) }
            if let kept = saved.page(of: chatId), let etag = kept.etag, let page = try? Self.historyPage(from: kept.body) {
                guard let newer = try await getIfChanged(path, from: etag) else { return page }
                return try keep(newer, of: chatId, in: saved)
            }
            return try keep(await getTagged(path), of: chatId, in: saved)
        } catch GatewayError.http(404) {
            saved?.removePage(of: chatId)
            return HistoryPage(events: [], isMissing: true)
        }
    }

    private func keep(_ answer: SavedAnswers.Page, of chatId: String, in saved: SavedAnswers) throws -> HistoryPage {
        let page = try Self.historyPage(from: answer.body)
        saved.save(answer, of: chatId)
        return page
    }

    /// The newest page as this device kept it.
    @concurrent nonisolated func savedHistory(chatId: String) async -> HistoryPage? {
        guard let kept = saved?.page(of: chatId) else { return nil }
        return try? Self.historyPage(from: kept.body)
    }

    public func commands() async throws -> [SlashCommand] {
        try Self.commands(from: await get("/api/commands"))
    }

    /// Sent without credentials: the gateway signs its media paths, and other addresses must not see any.
    public func media(_ source: String) async throws -> Data {
        do {
            let (data, response) = try await LimitedLoad.data(for: mediaRequest(source), in: mediaSession, limit: Self.mediaLimit)
            try Self.checkStatus(response)
            return data
        } catch is LimitedLoad.TooLarge {
            throw GatewayError.tooLarge
        }
    }

    /// As `media`, but to a temporary file, whatever its size. The caller moves it away or removes it.
    public func download(_ source: String) async throws -> URL {
        let (file, response) = try await mediaSession.download(for: mediaRequest(source))
        do {
            try Self.checkStatus(response)
        } catch {
            try? FileManager.default.removeItem(at: file)
            throw error
        }
        return file
    }

    private func mediaRequest(_ source: String) throws -> URLRequest {
        guard !isClosed.withLock({ $0 }) else { throw GatewayError.notConnected }
        guard let url = Self.mediaURL(source, on: endpoint) else { throw GatewayError.http(404) }
        return URLRequest(url: url, timeoutInterval: 30)
    }

    private static func checkStatus(_ response: URLResponse) throws {
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw GatewayError.invalidResponse("not HTTP") }
        guard (200..<300).contains(status) else { throw GatewayError.http(status) }
    }

    /// Hands over one file and returns the reference a message on the same connection can claim it by.
    func upload(_ file: OutgoingFile, to target: UploadTarget) async throws -> String {
        // Idle time, not total: a large file may take minutes on a phone's uplink.
        var request = URLRequest(url: url(target.path), timeoutInterval: 60)
        request.httpMethod = "POST"
        request.setValue("Bearer \(target.token)", forHTTPHeaderField: "Authorization")
        request.setValue(file.mimeType, forHTTPHeaderField: "Content-Type")
        request.setValue(
            file.name.addingPercentEncoding(withAllowedCharacters: .alphanumerics), forHTTPHeaderField: "X-Attachment-Name")
        let (data, response) = try await session.upload(for: request, fromFile: file.url, delegate: SameHostRedirects.shared)
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw GatewayError.invalidResponse("not HTTP") }
        return try Self.reference(from: data, status: status)
    }

    /// Drops everything this device kept, as sign-out must.
    public nonisolated func forgetEverything() {
        isClosed.withLock { $0 = true }
        saved?.close()
        let session = mediaSession
        // One still loading would be saved after the rest is gone.
        session.getAllTasks { tasks in
            for task in tasks { task.cancel() }
            session.configuration.urlCache?.removeAllCachedResponses()
        }
        // Earlier versions left the topic list here.
        URLCache.shared.removeAllCachedResponses()
    }

    /// A path the gateway signed, or a web address. The fragment is a note to clients, not part of the address.
    static func mediaURL(_ source: String, on endpoint: GatewayEndpoint) -> URL? {
        let address = String(source.prefix { $0 != "#" })
        if address.hasPrefix("/api/media/") { return URL(string: address, relativeTo: endpoint.baseURL)?.absoluteURL }
        guard let url = URL(string: address), let scheme = url.scheme?.lowercased(), url.host()?.isEmpty == false,
              scheme == "https" || scheme == "http" else { return nil }
        return url
    }

    private func get(_ path: String) async throws -> Data { try await getTagged(path).body }

    /// nil if the answer is still the one `etag` names.
    private func getIfChanged(_ path: String, from etag: String) async throws -> SavedAnswers.Page? {
        do {
            return try await getTagged(path, unless: etag)
        } catch GatewayError.http(304) {
            return nil
        }
    }

    private func getTagged(_ path: String, unless etag: String? = nil) async throws -> SavedAnswers.Page {
        if apiToken == nil { _ = try await bootstrap() }
        do {
            return try await loadTagged(authorized(path, unless: etag))
        } catch GatewayError.unauthorized {
            _ = try await bootstrap()
            return try await loadTagged(authorized(path, unless: etag))
        }
    }

    private func authorized(_ path: String, unless etag: String?) -> URLRequest {
        var request = URLRequest(url: url(path), timeoutInterval: 20)
        request.setValue("Bearer \(apiToken ?? "")", forHTTPHeaderField: "Authorization")
        request.setValue(etag, forHTTPHeaderField: "If-None-Match")
        return request
    }

    private func url(_ path: String) -> URL {
        URL(string: path, relativeTo: endpoint.baseURL)?.absoluteURL ?? endpoint.baseURL
    }

    private func load(_ request: URLRequest) async throws -> Data { try await loadTagged(request).body }

    private func loadTagged(_ request: URLRequest) async throws -> SavedAnswers.Page {
        let (data, response) = try await session.data(for: request, delegate: SameHostRedirects.shared)
        guard let response = response as? HTTPURLResponse else { throw GatewayError.invalidResponse("not HTTP") }
        let status = response.statusCode
        if status == 401 { throw GatewayError.unauthorized }
        guard (200..<300).contains(status) else { throw GatewayError.http(status) }
        return SavedAnswers.Page(etag: response.value(forHTTPHeaderField: "ETag"), body: data)
    }
}

extension GatewayAPI {
    static func reference(from data: Data, status: Int) throws -> String {
        struct Payload: Decodable { var reference: String?; var error: String? }
        let payload = try? JSONDecoder().decode(Payload.self, from: data)
        // The token lives as long as its connection, so this is a dropped connection, not a wrong password.
        if status == 401 { throw GatewayError.notConnected }
        guard (200..<300).contains(status) else {
            throw payload?.error.map(GatewayError.rejected) ?? GatewayError.http(status)
        }
        guard let reference = payload?.reference else { throw GatewayError.invalidResponse("upload") }
        return reference
    }

    static func credentials(from data: Data, clientId: String) throws -> GatewayCredentials {
        struct Payload: Decodable {
            var wsUrl: String
            var token: String?
            var apiToken: String?
            var modelName: String?
            var limits: Limits?

            struct Limits: Decodable {
                struct Attachments: Decodable { var maxCount: Int?; var maxFileBytes: Int?; var maxTotalBytes: Int? }
                var attachments: Attachments?
            }
        }
        let payload = try Wire.decoder.decode(Payload.self, from: data)
        guard var components = URLComponents(string: payload.wsUrl),
              components.scheme == "ws" || components.scheme == "wss" else {
            throw GatewayError.invalidResponse("ws_url")
        }
        var query = components.queryItems ?? []
        if let token = payload.token, !token.isEmpty { query.append(URLQueryItem(name: "token", value: token)) }
        query.append(URLQueryItem(name: "client_id", value: clientId))
        components.queryItems = query
        guard let url = components.url else { throw GatewayError.invalidResponse("ws_url") }
        let announced = payload.limits?.attachments, known = AttachmentLimits()
        return GatewayCredentials(
            webSocketURL: url, apiToken: payload.apiToken ?? "",
            modelName: payload.modelName.flatMap { $0.isEmpty ? nil : $0 },
            attachmentLimits: AttachmentLimits(
                count: announced?.maxCount ?? known.count, fileBytes: announced?.maxFileBytes ?? known.fileBytes,
                totalBytes: announced?.maxTotalBytes ?? known.totalBytes))
    }

    static func sessions(from data: Data) throws -> [SessionSummary] {
        struct Payload: Decodable {
            struct Handle: Decodable { var name: String? }
            struct Session: Decodable {
                var key: String
                var title: String?
                var preview: String?
                var createdAt: String?
                var updatedAt: String?
                var runStartedAt: Double?
                var archived: Bool?
                var recoveryState: RecoveryState?
                var workspaceScope: WorkspaceScope?
                var handle: Handle?
                var modelPreset: String?
                var modelOptions: ModelOptions?
            }
            var sessions: [Session]
        }
        return try Wire.decoder.decode(Payload.self, from: data).sessions.compactMap { session in
            guard session.key.hasPrefix("websocket:") else { return nil }
            let chatId = String(session.key.dropFirst("websocket:".count))
            guard !chatId.isEmpty else { return nil }
            return SessionSummary(
                key: session.key,
                chatId: chatId,
                title: session.title ?? "",
                preview: session.preview ?? "",
                lastActivity: timestamp(session.updatedAt) ?? timestamp(session.createdAt),
                isRunning: session.runStartedAt != nil,
                runStartedAt: session.runStartedAt.map { Date(timeIntervalSince1970: $0) },
                recovery: session.recoveryState,
                archived: session.archived == true,
                projectPath: session.workspaceScope?.projectPath ?? "",
                projectName: session.workspaceScope?.projectName ?? "",
                handle: session.handle?.name ?? "",
                access: session.workspaceScope?.access,
                modelPreset: session.modelPreset,
                modelOptions: session.modelOptions ?? ModelOptions()
            )
        }
    }

    static func modelSettings(from data: Data) throws -> ModelSettings {
        struct Payload: Decodable {
            struct Agent: Decodable { var modelPreset: String? }
            struct Preset: Decodable {
                struct Options: Decodable {
                    struct Effort: Decodable { var values: [String]? }
                    var reasoningEffort: Effort?
                }
                var name: String
                var model: String?
                var provider: String?
                var resolvedProvider: String?
                var isDefault: Bool?
                var reasoningEffort: String?
                var modelOptions: Options?
            }
            struct Provider: Decodable { var name: String; var configured: Bool?; var modelCatalog: String? }
            var agent: Agent
            var modelPresets: [Preset]
            var modelCallOrder: [String]?
            var providers: [Provider]?
        }
        let payload = try Wire.decoder.decode(Payload.self, from: data)
        let order = payload.modelCallOrder ?? []
        let presets = payload.modelPresets.map { preset in
            let provider = preset.resolvedProvider ?? preset.provider ?? ""
            let efforts = preset.modelOptions?.reasoningEffort?.values ?? []
            return ModelPreset(
                name: preset.name, model: preset.model ?? "", provider: provider, isDefault: preset.isDefault == true,
                effort: preset.reasoningEffort, efforts: efforts,
                // No levels here means the preset fixes them, whatever the model can do.
                hasCatalog: !efforts.isEmpty && payload.providers?.contains {
                    $0.name == provider && $0.configured == true && $0.modelCatalog != "unsupported"
                } == true)
        }
        // A stable sort: presets outside the order keep the one they came in.
        let ranked = presets.enumerated().sorted { left, right in
            (order.firstIndex(of: left.element.name) ?? .max, left.offset) < (order.firstIndex(of: right.element.name) ?? .max, right.offset)
        }
        return ModelSettings(presets: ranked.map(\.element), defaultPreset: payload.agent.modelPreset ?? "default")
    }

    static func efforts(of model: String, from data: Data) throws -> [String]? {
        struct Payload: Decodable {
            struct Model: Decodable { var id: String; var reasoningEfforts: [String]? }
            var provider: String?
            var models: [Model]
        }
        let payload = try Wire.decoder.decode(Payload.self, from: data)
        // Codex presets may carry the provider in front of the model's name.
        func key(_ id: String) -> String {
            payload.provider == "openai_codex" ? id.lowercased().replacing(/^openai[-_]codex\//, with: "") : id
        }
        return payload.models.first { key($0.id) == key(model) }?.reasoningEfforts
    }

    /// The gateway writes local times without a zone (`datetime.now().isoformat()`), which the
    /// WebUI reads as local time too; an explicit zone wins when present.
    static func timestamp(_ text: String?) -> Date? {
        guard let text, !text.isEmpty else { return nil }
        if let date = try? Date(text, strategy: .iso8601) { return date }
        let parts = text.split(separator: ".", maxSplits: 1)
        let formatter = DateFormatter()
        formatter.locale = Locale(identifier: "en_US_POSIX")
        formatter.timeZone = .current
        formatter.dateFormat = "yyyy-MM-dd'T'HH:mm:ss"
        guard let whole = formatter.date(from: String(parts[0])) else { return nil }
        let fraction = parts.count > 1 ? Double("0." + parts[1].prefix(while: \.isNumber)) ?? 0 : 0
        return whole.addingTimeInterval(fraction)
    }

    static func historyPath(chatId: String, before cursor: String?) -> String {
        func escaped(_ text: String) -> String { text.addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? "" }
        let place = cursor.map { "before=\(escaped($0))" } ?? "direction=latest"
        return "/api/sessions/\(escaped("websocket:\(chatId)"))/webui-thread?limit=120&\(place)"
    }

    static func historyPage(from data: Data) throws -> HistoryPage {
        struct Payload: Decodable {
            struct Page: Decodable {
                struct Range: Decodable { var start: Int }
                var beforeCursor: String?
                var hasMoreBefore: Bool?
                var historyGeneration: String?
                /// Only in a page that holds part of a turn.
                var recordRange: Range?
            }
            var schemaVersion: Int
            var projection: String?
            var events: [InboundEvent]?
            var page: Page?
            var activeTurnId: String?
        }
        let payload = try Wire.decoder.decode(Payload.self, from: data)
        guard payload.projection == "events", let events = payload.events else {
            throw GatewayError.invalidResponse("history projection")
        }
        let page = payload.page
        return HistoryPage(
            events: events, beforeCursor: page?.hasMoreBefore == true ? page?.beforeCursor : nil,
            startsMidTurn: (page?.recordRange?.start ?? 0) > 0, generation: page?.historyGeneration,
            activeTurnId: payload.activeTurnId)
    }

    static func commands(from data: Data) throws -> [SlashCommand] {
        struct Payload: Decodable {
            struct Command: Decodable {
                var command: String
                var title: String?
                var description: String?
                var argHint: String?
                var acceptsArgs: Bool?
                var lifecycle: String
            }
            var commands: [Command]
        }
        return try Wire.decoder.decode(Payload.self, from: data).commands.map {
            SlashCommand(
                command: $0.command, title: $0.title ?? $0.command, description: $0.description ?? "",
                argumentHint: $0.argHint ?? "", acceptsArguments: $0.acceptsArgs == true, lifecycle: $0.lifecycle)
        }
    }
}
