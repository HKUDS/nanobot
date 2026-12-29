import Foundation
import NanobotModel
import NanobotProtocol

public struct GatewayCredentials: Sendable, Equatable {
    /// Carries a single-use token: bootstrap again before every connection.
    public var webSocketURL: URL
    public var apiToken: String
    public var modelName: String?
}

/// Bootstrap and REST with the short-lived API token; a 401 re-runs bootstrap once.
public actor GatewayAPI {
    public let endpoint: GatewayEndpoint
    private let session: URLSession
    private var apiToken: String?
    /// The bootstrap in flight: callers that need a token meanwhile wait for it instead of starting their own.
    private var bootstrapping: Task<GatewayCredentials, any Error>?

    public init(endpoint: GatewayEndpoint, session: URLSession = GatewayAPI.privateSession) {
        self.endpoint = endpoint
        self.session = session
    }

    /// Keeps nothing on disk: the shared session would cache the topic list, titles and all, beyond sign-out.
    public static let privateSession: URLSession = {
        let configuration = URLSessionConfiguration.default
        configuration.urlCache = nil
        configuration.httpCookieStorage = nil
        return URLSession(configuration: configuration)
    }()

    public func bootstrap() async throws -> GatewayCredentials {
        if let bootstrapping { return try await bootstrapping.value }
        var request = URLRequest(url: url("/webui/bootstrap"), timeoutInterval: 15)
        request.setValue(endpoint.secret, forHTTPHeaderField: "X-Nanobot-Auth")
        let task = Task { try Self.credentials(from: await load(request), clientId: endpoint.clientId) }
        bootstrapping = task
        defer { bootstrapping = nil }
        let credentials = try await task.value
        apiToken = credentials.apiToken
        return credentials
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

    public func defaultProjectPath() async throws -> String? {
        struct Payload: Decodable {
            struct Scope: Decodable { var projectPath: String? }
            var defaultScope: Scope?
        }
        return try Wire.decoder.decode(Payload.self, from: await get("/api/workspaces")).defaultScope?.projectPath
    }

    public func history(chatId: String) async throws -> HistoryPage {
        let key = "websocket:\(chatId)".addingPercentEncoding(withAllowedCharacters: .alphanumerics) ?? ""
        do {
            return try Self.historyPage(from: await get("/api/sessions/\(key)/webui-thread?limit=120&direction=latest"))
        } catch GatewayError.http(404) {
            return HistoryPage(events: [])
        }
    }

    public func commands() async throws -> [SlashCommand] {
        try Self.commands(from: await get("/api/commands"))
    }

    private func get(_ path: String) async throws -> Data {
        if apiToken == nil { _ = try await bootstrap() }
        do {
            return try await load(authorized(path))
        } catch GatewayError.unauthorized {
            _ = try await bootstrap()
            return try await load(authorized(path))
        }
    }

    private func authorized(_ path: String) -> URLRequest {
        var request = URLRequest(url: url(path), timeoutInterval: 20)
        request.setValue("Bearer \(apiToken ?? "")", forHTTPHeaderField: "Authorization")
        return request
    }

    private func url(_ path: String) -> URL {
        URL(string: path, relativeTo: endpoint.baseURL)?.absoluteURL ?? endpoint.baseURL
    }

    private func load(_ request: URLRequest) async throws -> Data {
        let (data, response) = try await session.data(for: request, delegate: SameHostRedirects.shared)
        guard let status = (response as? HTTPURLResponse)?.statusCode else {
            throw GatewayError.invalidResponse("not HTTP")
        }
        if status == 401 { throw GatewayError.unauthorized }
        guard (200..<300).contains(status) else { throw GatewayError.http(status) }
        return data
    }
}

extension GatewayAPI {
    static func credentials(from data: Data, clientId: String) throws -> GatewayCredentials {
        struct Payload: Decodable {
            var wsUrl: String
            var token: String?
            var apiToken: String?
            var modelName: String?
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
        return GatewayCredentials(
            webSocketURL: url, apiToken: payload.apiToken ?? "",
            modelName: payload.modelName.flatMap { $0.isEmpty ? nil : $0 })
    }

    static func sessions(from data: Data) throws -> [SessionSummary] {
        struct Payload: Decodable {
            struct Recovery: Decodable { var status: String? }
            struct Scope: Decodable { var projectPath: String?; var projectName: String? }
            struct Handle: Decodable { var name: String? }
            struct Session: Decodable {
                var key: String
                var title: String?
                var preview: String?
                var createdAt: String?
                var updatedAt: String?
                var runStartedAt: Double?
                var archived: Bool?
                var recoveryState: Recovery?
                var workspaceScope: Scope?
                var handle: Handle?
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
                needsAttention: session.recoveryState?.status == "awaiting_user",
                archived: session.archived == true,
                projectPath: session.workspaceScope?.projectPath ?? "",
                projectName: session.workspaceScope?.projectName ?? "",
                handle: session.handle?.name ?? ""
            )
        }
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

    static func historyPage(from data: Data) throws -> HistoryPage {
        struct Payload: Decodable {
            struct Page: Decodable { var hasMoreBefore: Bool? }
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
        return HistoryPage(
            events: events, hasMoreBefore: payload.page?.hasMoreBefore == true, activeTurnId: payload.activeTurnId)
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
