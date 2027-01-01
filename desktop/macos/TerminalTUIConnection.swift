import Foundation

struct TerminalTUIConnection: Codable, Sendable {
    let protocolVersion: Int
    let gatewayId: String
    let apiUrl: String
    let wsUrl: String
    let wsToken: String
    let apiToken: String

    static func fetch(_ connection: WebUIConnection, credentials: Bool) async throws -> TerminalTUIConnection? {
        var origin = URLComponents(url: connection.endpoints.webUIURL, resolvingAgainstBaseURL: false)!
        let secret = connection.secret.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !secret.isEmpty else { throw DesktopError.runtime("Terminal authentication unavailable.") }
        origin.fragment = nil
        origin.query = nil
        if origin.host == "localhost" { origin.host = "127.0.0.1" }
        guard origin.scheme == "http", ["127.0.0.1", "[::1]", "::1"].contains(origin.host ?? ""),
              origin.port != 0, origin.user == nil, origin.password == nil else {
            throw DesktopError.runtime("Invalid terminal endpoint.")
        }
        origin.path = ""
        let apiURL = origin.url!.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        origin.path = credentials ? "/webui/bootstrap" : "/webui/terminal"
        var request = URLRequest(url: origin.url!)
        request.timeoutInterval = 3
        request.setValue(secret, forHTTPHeaderField: "X-Nanobot-Auth")
        let data = try await LocalGatewayResponse.read(request)
        let value = try JSONSerialization.jsonObject(with: data) as? [String: Any]
        let terminal = credentials ? value?["terminal"] as? [String: Any] : value
        guard terminal?["protocolVersion"] as? Int == 1,
              let id = terminal?["gatewayId"] as? String, UUID(uuidString: id) != nil else {
            throw DesktopError.runtime("Unsupported terminal protocol.")
        }
        guard credentials else { return nil }
        guard let ws = value?["ws_url"] as? String, let wsURL = URLComponents(string: ws),
              wsURL.scheme == "ws", wsURL.host == origin.host, (wsURL.port ?? 80) == (origin.port ?? 80),
              wsURL.user == nil, wsURL.password == nil, wsURL.query == nil, wsURL.fragment == nil,
              let token = value?["token"] as? String, !token.isEmpty,
              let apiToken = value?["api_token"] as? String, !apiToken.isEmpty else {
            throw DesktopError.runtime("Invalid terminal handshake.")
        }
        return Self(protocolVersion: 1, gatewayId: id, apiUrl: apiURL, wsUrl: ws, wsToken: token, apiToken: apiToken)
    }
}

final class LocalGatewayResponse: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    static func read(_ request: URLRequest, headersOnly: Bool = false) async throws -> Data {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.connectionProxyDictionary = [:]
        let session = URLSession(configuration: configuration, delegate: LocalGatewayResponse(), delegateQueue: nil)
        defer { session.invalidateAndCancel() }
        let (bytes, response) = try await session.bytes(for: request)
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw DesktopError.runtime("Local gateway request failed.")
        }
        if headersOnly { return Data() }
        var data = Data()
        for try await byte in bytes {
            guard data.count < 8192 else { throw DesktopError.runtime("Local gateway response too large.") }
            data.append(byte)
        }
        return data
    }

    func urlSession(_ session: URLSession, task: URLSessionTask,
                    willPerformHTTPRedirection response: HTTPURLResponse, newRequest request: URLRequest,
                    completionHandler: @escaping @Sendable (URLRequest?) -> Void) {
        completionHandler(nil)
    }
}
