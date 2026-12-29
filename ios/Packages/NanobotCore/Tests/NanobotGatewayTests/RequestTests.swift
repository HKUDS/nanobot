import Foundation
import NanobotModel
import Synchronization
import Testing
@testable import NanobotGateway

/// Answers in place of the network, and remembers what it was asked.
private final class StubServer: URLProtocol, @unchecked Sendable {
    struct Answer: Sendable { var status = 200; var headers: [String: String] = [:]; var chunks: [Data] = [] }
    static let answers = Mutex<[String: Answer]>([:])
    static let asked = Mutex<[String: [String: String]]>([:])

    static func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubServer.self]
        return URLSession(configuration: configuration)
    }

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        guard let url = request.url, let client else { return }
        Self.asked.withLock { $0[url.absoluteString] = request.allHTTPHeaderFields ?? [:] }
        let answer = Self.answers.withLock { $0[url.absoluteString] } ?? Answer(status: 404)
        let response = HTTPURLResponse(url: url, statusCode: answer.status, httpVersion: "HTTP/1.1", headerFields: answer.headers)!
        if let location = answer.headers["Location"].flatMap(URL.init(string:)) {
            var next = request
            next.url = location
            client.urlProtocol(self, wasRedirectedTo: next, redirectResponse: response)
        }
        client.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
        for chunk in answer.chunks { client.urlProtocol(self, didLoad: chunk) }
        client.urlProtocolDidFinishLoading(self)
    }
}

@Suite struct RequestTests {
    private func api(_ base: String) -> GatewayAPI {
        GatewayAPI(
            endpoint: GatewayEndpoint(baseURL: URL(string: base)!, secret: "the password", clientId: "c"),
            session: StubServer.session())
    }

    @Test func thePasswordDoesNotFollowARedirectToAnotherHost() async {
        StubServer.answers.withLock {
            $0["https://home.test/webui/bootstrap"] = .init(status: 307, headers: ["Location": "https://login.test/start"])
        }
        await #expect(throws: GatewayError.http(307)) { try await api("https://home.test").bootstrap() }
        #expect(StubServer.asked.withLock { $0["https://home.test/webui/bootstrap"]?["X-Nanobot-Auth"] } == "the password")
        #expect(StubServer.asked.withLock { $0["https://login.test/start"] } == nil)
    }

    @Test func redirectsStayOnTheHostAndNeverLoseTheirEncryption() {
        func allows(_ old: String, _ new: String) -> Bool { SameHostRedirects.allows(from: URL(string: old), to: URL(string: new)) }
        #expect(allows("http://home.test/a", "https://home.test/a"))
        #expect(allows("https://home.test/a", "https://HOME.test:8443/b"))
        #expect(allows("http://home.test/a", "http://home.test/b"))
        #expect(!allows("https://home.test/a", "http://home.test/a"))
        #expect(!allows("https://home.test/a", "https://home.test.evil/a"))
        #expect(!allows("https://home.test/a", "https://evil.test/home.test"))
    }
}
