import Foundation
import NanobotModel
import NanobotProtocol
import Network
import Synchronization
import Testing
@testable import NanobotGateway

/// A WebSocket on this Mac that says it's ready and remembers what it hears.
private final class SocketServer: Sendable {
    let heard = Mutex<[String]>([])
    private let listener: NWListener
    private let queue = DispatchQueue(label: "socket-server")

    init() throws {
        let parameters = NWParameters.tcp
        parameters.requiredInterfaceType = .loopback
        parameters.defaultProtocolStack.applicationProtocols.insert(NWProtocolWebSocket.Options(), at: 0)
        listener = try NWListener(using: parameters)
    }

    func start() async -> UInt16 {
        listener.newConnectionHandler = { [self] connection in
            connection.start(queue: queue)
            let text = NWConnection.ContentContext(identifier: "text", metadata: [NWProtocolWebSocket.Metadata(opcode: .text)])
            connection.send(content: Data(#"{"event":"ready","chat_id":"c","client_id":"c"}"#.utf8), contentContext: text, completion: .idempotent)
            listen(to: connection)
        }
        await withCheckedContinuation { continuation in
            listener.stateUpdateHandler = { [listener] state in
                guard case .ready = state else { return }
                listener.stateUpdateHandler = nil
                continuation.resume()
            }
            listener.start(queue: queue)
        }
        return listener.port?.rawValue ?? 0
    }

    private func listen(to connection: NWConnection) {
        connection.receiveMessage { [self] data, _, _, error in
            if let data, !data.isEmpty { heard.withLock { $0.append(String(decoding: data, as: UTF8.self)) } }
            if error == nil { listen(to: connection) }
        }
    }
}

@MainActor
@Suite struct SignOutTests {
    private func heard(signingOutWith credential: GatewayCredential, at host: String) async throws -> [String] {
        let server = try SocketServer()
        let port = await server.start()
        StubServer.answers.withLock {
            $0["https://\(host)/webui/bootstrap"] = .init(chunks: [Data(
                #"{"token":"t","api_token":"a","ws_url":"ws://127.0.0.1:\#(port)/"}"#.utf8)])
        }
        let gateway = LiveGateway(
            endpoint: GatewayEndpoint(baseURL: URL(string: "https://\(host)")!, credential: credential, clientId: "c"),
            session: StubServer.session())
        gateway.connect()
        for _ in 0..<100 where gateway.status != .connected { try await Task.sleep(for: .milliseconds(50)) }
        try #require(gateway.status == .connected)
        gateway.disconnect()
        for _ in 0..<20 where server.heard.withLock(\.isEmpty) { try await Task.sleep(for: .milliseconds(50)) }
        return server.heard.withLock(\.self)
    }

    @Test func aPairedDeviceLeavesTheGatewaysList() async throws {
        let heard = try await heard(signingOutWith: .device(id: "dev_1", secret: "s"), at: "leave-device.test")
        let request = try #require(heard.last.flatMap { try? JSONDecoder().decode(JSONValue.self, from: Data($0.utf8)) })
        guard case .object(let frame) = request else { return #expect(Bool(false), "not an object") }
        #expect(frame["type"] == "webui_request")
        #expect(frame["action"] == "mobile_devices.delete")
        #expect(frame["payload"] == ["device_id": "dev_1"])
    }

    /// The password is every client's, so there's nothing to take back.
    @Test func aPasswordSignInSaysNothing() async throws {
        #expect(try await heard(signingOutWith: .password("p"), at: "leave-password.test").isEmpty)
    }
}
