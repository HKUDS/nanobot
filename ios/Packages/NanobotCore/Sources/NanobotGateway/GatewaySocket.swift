import Foundation
import NanobotModel
import NanobotProtocol
import OSLog

/// One WebSocket to the gateway, multiplexing chats by `chat_id`.
///
/// Mirrors the TUI client: every connection bootstraps fresh credentials, `ready` marks the
/// connection usable, and drops reconnect with capped exponential backoff.
@MainActor
final class GatewaySocket {
    var onEvent: ((InboundEvent) -> Void)?
    var onStatus: ((ConnectionStatus) -> Void)?
    var onCredentials: ((GatewayCredentials) -> Void)?
    private(set) var status: ConnectionStatus = .connecting

    private let api: GatewayAPI
    private let session: URLSession
    private var socket: URLSessionWebSocketTask?
    private var generation = 0
    private var attempt = 0
    private var closedByClient = true
    private var isSuspended = false
    private var reconnect: Task<Void, Never>?
    private let log = Logger(subsystem: "wiki.nanobot.ios", category: "gateway")

    init(api: GatewayAPI, session: URLSession) {
        self.api = api
        self.session = session
    }

    func connect() {
        closedByClient = false
        isSuspended = false
        attempt = 0
        open()
    }

    /// A suspended app's socket can die without an error reaching us, so it would still look
    /// connected on return; close it while we can and let `resume()` open a fresh one.
    func suspend() {
        guard !closedByClient, !isSuspended else { return }
        isSuspended = true
        close()
        report(.connecting)
    }

    func resume() {
        guard !closedByClient else { return }
        let hasFailed = if case .failed = status { true } else { false }
        // Otherwise it is connected, or a connection is already opening.
        guard isSuspended || reconnect != nil || hasFailed else { return }
        isSuspended = false
        attempt = 0
        open()
    }

    /// For good. `farewell` still goes out if there's a connection, but nothing is heard anymore.
    func disconnect(saying farewell: OutboundEnvelope? = nil) {
        closedByClient = true
        if status == .connected, let last = socket, let farewell, let data = try? farewell.encoded() {
            socket = nil
            Task {
                // The gateway hangs up once it's done; closing first could cut it short.
                let patience = Task {
                    try? await Task.sleep(for: .seconds(5))
                    last.cancel(with: .goingAway, reason: nil)
                }
                try? await last.send(.string(String(decoding: data, as: UTF8.self)))
                while (try? await last.receive()) != nil {}
                patience.cancel()
            }
        }
        close()
    }

    private func close() {
        reconnect?.cancel()
        reconnect = nil
        generation += 1
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
    }

    func send(_ envelope: OutboundEnvelope) async throws {
        guard let socket, status == .connected else { throw GatewayError.notConnected }
        try await socket.send(.string(String(decoding: try envelope.encoded(), as: UTF8.self)))
    }

    private func open() {
        close()
        let current = generation
        if attempt == 0 { report(.connecting) }
        Task {
            do {
                let credentials = try await api.bootstrap()
                guard current == generation, !closedByClient else { return }
                onCredentials?(credentials)
                let socket = session.webSocketTask(with: credentials.webSocketURL)
                socket.maximumMessageSize = 16 << 20
                self.socket = socket
                socket.resume()
                while true {
                    let message = try await socket.receive()
                    guard current == generation else { return }
                    handle(message)
                }
            } catch {
                guard current == generation, !closedByClient, !isSuspended else { return }
                socket = nil
                if let error = error as? GatewayError, !error.isRetryable {
                    report(.failed(error.localizedDescription))
                    return
                }
                scheduleReconnect(after: error)
            }
        }
    }

    private func handle(_ message: URLSessionWebSocketTask.Message) {
        let data: Data
        switch message {
        case .string(let text): data = Data(text.utf8)
        case .data(let bytes): data = bytes
        @unknown default: return
        }
        let event: InboundEvent
        do {
            event = try InboundEvent.decode(data)
        } catch {
            // One malformed frame should not drop the conversation.
            log.error("dropped invalid gateway event: \(error.localizedDescription, privacy: .public)")
            return
        }
        if case .ready = event {
            attempt = 0
            report(.connected)
        }
        onEvent?(event)
    }

    private func scheduleReconnect(after error: any Error) {
        let delay = min(8.0, 0.5 * pow(2, Double(min(attempt, 4))))
        attempt += 1
        report(.reconnecting(Self.reason(for: error)))
        reconnect?.cancel()
        reconnect = Task {
            try? await Task.sleep(for: .seconds(delay))
            guard !Task.isCancelled, !closedByClient, !isSuspended else { return }
            reconnect = nil
            open()
        }
    }

    private func report(_ status: ConnectionStatus) {
        guard status != self.status else { return }
        self.status = status
        onStatus?(status)
    }

    /// Credential-safe reason: never echo URLs, which carry tokens.
    static func reason(for error: any Error) -> String {
        if let error = error as? GatewayError { return error.localizedDescription }
        switch (error as? URLError)?.code {
        case .cannotConnectToHost?: return "Connection refused"
        case .timedOut?: return "Connection timed out"
        case .cannotFindHost?, .dnsLookupFailed?: return "Host not found"
        case .notConnectedToInternet?, .networkConnectionLost?: return "Network unavailable"
        case .secureConnectionFailed?, .serverCertificateUntrusted?, .serverCertificateHasBadDate?:
            return "Secure connection failed"
        default: return "Connection closed"
        }
    }
}
