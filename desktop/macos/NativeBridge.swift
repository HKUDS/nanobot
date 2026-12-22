import AppKit
import Foundation
import Network

struct NativeBridgeEndpoint: Sendable {
    let port: UInt16
    let token: String
}

struct NativeBridgeRequest: Sendable {
    let method: String
    let path: String
    let headers: [String: String]

    init?(_ data: Data) {
        guard let text = String(data: data, encoding: .utf8),
              let headerEnd = text.range(of: "\r\n\r\n")
        else { return nil }
        let lines = text[..<headerEnd.lowerBound].components(separatedBy: "\r\n")
        guard let requestLine = lines.first else { return nil }
        let parts = requestLine.split(separator: " ", omittingEmptySubsequences: true)
        guard parts.count == 3, parts[2].hasPrefix("HTTP/1.") else { return nil }

        var parsedHeaders: [String: String] = [:]
        for line in lines.dropFirst() {
            guard let colon = line.firstIndex(of: ":") else { return nil }
            let name = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let value = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            guard !name.isEmpty else { return nil }
            parsedHeaders[name] = value
        }
        method = String(parts[0]).uppercased()
        path = String(parts[1])
        headers = parsedHeaders
    }

    func isAuthorized(origin: String, token: String) -> Bool {
        headers["origin"] == origin
            && constantTimeEqual(headers["authorization"] ?? "", "Bearer \(token)")
    }
}

final class NativeBridge: @unchecked Sendable {
    typealias FolderPicker = @MainActor @Sendable () -> String?

    private let queue = DispatchQueue(label: "ai.nanobot.desktop.native-bridge")
    private let lock = NSLock()
    private let pickFolder: FolderPicker
    private var listener: NWListener?
    private var endpoint: NativeBridgeEndpoint?
    private var allowedOrigin: String?

    init(pickFolder: @escaping FolderPicker) {
        self.pickFolder = pickFolder
    }

    @MainActor
    convenience init() {
        self.init(pickFolder: { NativeFolderPicker.pick() })
    }

    func start(allowedOrigin: String) async throws -> NativeBridgeEndpoint {
        if let existing = currentEndpoint(for: allowedOrigin) { return existing }
        stop()

        let token = randomToken()
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        listener.newConnectionHandler = { [weak self] connection in
            self?.receive(connection, origin: allowedOrigin, token: token)
        }

        return try await withCheckedThrowingContinuation { continuation in
            let gate = OneShotGate()
            listener.stateUpdateHandler = { [weak self] state in
                switch state {
                case .ready:
                    guard let port = listener.port, gate.claim() else { return }
                    let endpoint = NativeBridgeEndpoint(port: port.rawValue, token: token)
                    self?.store(listener: listener, endpoint: endpoint, origin: allowedOrigin)
                    continuation.resume(returning: endpoint)
                case .failed(let error):
                    self?.clear(listener: listener)
                    if gate.claim() {
                        continuation.resume(throwing: DesktopError.runtime(
                            "Native folder picker bridge failed: \(error.localizedDescription)"
                        ))
                    }
                case .cancelled:
                    self?.clear(listener: listener)
                    if gate.claim() {
                        continuation.resume(throwing: DesktopError.runtime(
                            "Native folder picker bridge was cancelled during startup."
                        ))
                    }
                default:
                    break
                }
            }
            listener.start(queue: queue)
        }
    }

    func stop() {
        lock.lock()
        let active = listener
        listener = nil
        endpoint = nil
        allowedOrigin = nil
        lock.unlock()
        active?.cancel()
    }

    deinit { stop() }

    private func currentEndpoint(for origin: String) -> NativeBridgeEndpoint? {
        lock.lock()
        defer { lock.unlock() }
        return allowedOrigin == origin ? endpoint : nil
    }

    private func store(listener: NWListener, endpoint: NativeBridgeEndpoint, origin: String) {
        lock.lock()
        self.listener = listener
        self.endpoint = endpoint
        allowedOrigin = origin
        lock.unlock()
    }

    private func clear(listener failed: NWListener) {
        lock.lock()
        if listener === failed {
            listener = nil
            endpoint = nil
            allowedOrigin = nil
        }
        lock.unlock()
    }

    private func receive(_ connection: NWConnection, origin: String, token: String) {
        connection.start(queue: queue)
        receive(connection, buffer: Data(), origin: origin, token: token)
    }

    private func receive(
        _ connection: NWConnection,
        buffer: Data,
        origin: String,
        token: String
    ) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 4_096) {
            [weak self] data, _, complete, error in
            guard let self else { return connection.cancel() }
            var requestData = buffer
            if let data { requestData.append(data) }
            if requestData.count > 16_384 {
                return self.respond(connection, status: 431, body: ["error": "request too large"])
            }
            if requestData.range(of: Data("\r\n\r\n".utf8)) != nil {
                return self.handle(connection, data: requestData, origin: origin, token: token)
            }
            if complete || error != nil {
                return self.respond(connection, status: 400, body: ["error": "invalid request"])
            }
            self.receive(connection, buffer: requestData, origin: origin, token: token)
        }
    }

    private func handle(
        _ connection: NWConnection,
        data: Data,
        origin: String,
        token: String
    ) {
        guard let request = NativeBridgeRequest(data),
              request.path == "/v1/pick-folder",
              request.headers["origin"] == origin
        else {
            return respond(connection, status: 403, body: ["error": "forbidden"])
        }
        if request.method == "OPTIONS" {
            guard request.headers["access-control-request-method"] == "POST" else {
                return respond(connection, status: 405, body: ["error": "method not allowed"])
            }
            return respond(connection, status: 204, body: [:], origin: origin)
        }
        guard request.method == "POST" else {
            return respond(connection, status: 405, body: ["error": "method not allowed"])
        }
        guard request.isAuthorized(origin: origin, token: token) else {
            return respond(
                connection,
                status: 401,
                body: ["error": "unauthorized"],
                origin: origin
            )
        }

        Task { @MainActor [pickFolder] in
            let path = pickFolder()
            self.respond(
                connection,
                status: 200,
                body: ["path": path ?? NSNull()],
                origin: origin
            )
        }
    }

    private func respond(
        _ connection: NWConnection,
        status: Int,
        body: [String: Any],
        origin: String? = nil
    ) {
        let payload = status == 204
            ? Data()
            : (try? JSONSerialization.data(withJSONObject: body)) ?? Data("{}".utf8)
        let reason = switch status {
        case 200: "OK"
        case 204: "No Content"
        case 400: "Bad Request"
        case 401: "Unauthorized"
        case 403: "Forbidden"
        case 405: "Method Not Allowed"
        case 431: "Request Header Fields Too Large"
        default: "Error"
        }
        var headers = [
            "Cache-Control: no-store",
            "Connection: close",
            "Content-Length: \(payload.count)",
            "Content-Type: application/json; charset=utf-8",
            "X-Content-Type-Options: nosniff",
        ]
        if let origin {
            headers += [
                "Access-Control-Allow-Headers: Authorization",
                "Access-Control-Allow-Methods: POST, OPTIONS",
                "Access-Control-Allow-Origin: \(origin)",
                "Access-Control-Allow-Private-Network: true",
                "Vary: Origin",
            ]
        }
        let head = "HTTP/1.1 \(status) \(reason)\r\n\(headers.joined(separator: "\r\n"))\r\n\r\n"
        var response = Data(head.utf8)
        response.append(payload)
        connection.send(content: response, completion: .contentProcessed { _ in connection.cancel() })
    }
}

@MainActor
enum NativeFolderPicker {
    static func pick() -> String? {
        NSApplication.shared.activate(ignoringOtherApps: true)
        let panel = NSOpenPanel()
        panel.title = "Choose Project Folder"
        panel.message = "Choose the folder Nanobot should use for this project."
        panel.prompt = "Choose"
        panel.canChooseDirectories = true
        panel.canChooseFiles = false
        panel.allowsMultipleSelection = false
        panel.canCreateDirectories = true
        panel.resolvesAliases = true
        guard panel.runModal() == .OK, let url = panel.url else { return nil }
        return url.standardizedFileURL.path
    }
}

private func randomToken() -> String {
    Data((0..<32).map { _ in UInt8.random(in: .min ... .max) })
        .base64EncodedString()
        .replacingOccurrences(of: "+", with: "-")
        .replacingOccurrences(of: "/", with: "_")
        .replacingOccurrences(of: "=", with: "")
}

private func constantTimeEqual(_ lhs: String, _ rhs: String) -> Bool {
    let left = Array(lhs.utf8)
    let right = Array(rhs.utf8)
    guard left.count == right.count else { return false }
    var difference: UInt8 = 0
    for index in left.indices { difference |= left[index] ^ right[index] }
    return difference == 0
}

private final class OneShotGate: @unchecked Sendable {
    private let lock = NSLock()
    private var claimed = false

    func claim() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard !claimed else { return false }
        claimed = true
        return true
    }
}
