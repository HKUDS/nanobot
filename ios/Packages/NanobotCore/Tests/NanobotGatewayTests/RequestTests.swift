import Foundation
import NanobotModel
import Synchronization
import Testing
@testable import NanobotGateway

/// Answers in place of the network, and remembers what it was asked.
final class StubServer: URLProtocol, @unchecked Sendable {
    struct Answer: Sendable {
        var status = 200
        var headers: [String: String] = [:]
        var chunks: [Data] = []
        /// Seconds until it answers.
        var delay = 0.0
    }
    static let answers = Mutex<[String: Answer]>([:])
    static let asked = Mutex<[String: [String: String]]>([:])

    static func session() -> URLSession {
        let configuration = URLSessionConfiguration.ephemeral
        configuration.protocolClasses = [StubServer.self]
        return URLSession(configuration: configuration)
    }

    /// All but this Mac, where a test may run a socket: URLSession asks here about those as well, as http.
    override class func canInit(with request: URLRequest) -> Bool { request.url?.host() != "127.0.0.1" }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func stopLoading() {}

    override func startLoading() {
        guard let url = request.url, let client else { return }
        Self.asked.withLock { $0[url.absoluteString] = request.allHTTPHeaderFields ?? [:] }
        let answer = Self.answers.withLock { $0[url.absoluteString] } ?? Answer(status: 404)
        if answer.delay > 0 { Thread.sleep(forTimeInterval: answer.delay) }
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
            endpoint: GatewayEndpoint(baseURL: URL(string: base)!, credential: .password("the password"), clientId: "c"),
            session: StubServer.session(), mediaSession: StubServer.session())
    }

    @Test func thePasswordDoesNotFollowARedirectToAnotherHost() async {
        StubServer.answers.withLock {
            $0["https://home.test/webui/bootstrap"] = .init(status: 307, headers: ["Location": "https://login.test/start"])
        }
        await #expect(throws: GatewayError.http(307)) { try await api("https://home.test").bootstrap() }
        #expect(StubServer.asked.withLock { $0["https://home.test/webui/bootstrap"]?["X-Nanobot-Auth"] } == "the password")
        #expect(StubServer.asked.withLock { $0["https://login.test/start"] } == nil)
    }

    /// At launch the socket and the lists ask at the same time, and only one of them signs in.
    @Test func requestsThatWaitForTheSignInUseItsToken() async throws {
        StubServer.answers.withLock {
            $0["https://launch.test/webui/bootstrap"] = .init(
                chunks: [Data(#"{"ws_url":"wss://launch.test/","token":"once","api_token":"the token"}"#.utf8)], delay: 0.2)
            $0["https://launch.test/api/commands"] = .init(chunks: [Data(#"{"commands":[]}"#.utf8)])
        }
        let api = api("https://launch.test")
        async let socket = api.bootstrap()
        try await Task.sleep(for: .milliseconds(50))
        async let list = api.commands()
        _ = try await (socket, list)
        #expect(StubServer.asked.withLock { $0["https://launch.test/api/commands"]?["Authorization"] } == "Bearer the token")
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

    @Test func aFileTooLargeForMemoryIsRefusedWhateverItSaysAboutItself() async throws {
        let ten = Data(repeating: 1, count: 10)
        StubServer.answers.withLock {
            $0["https://web.test/fits"] = .init(chunks: [ten, ten])
            $0["https://web.test/silent"] = .init(chunks: [ten, ten, ten])
            $0["https://web.test/says"] = .init(headers: ["Content-Length": "9999"], chunks: [ten])
        }
        func load(_ path: String) async throws -> Int {
            try await LimitedLoad.data(
                for: URLRequest(url: URL(string: "https://web.test/\(path)")!), in: StubServer.session(), limit: 20).0.count
        }
        #expect(try await load("fits") == 20)
        await #expect(throws: LimitedLoad.TooLarge.self) { try await load("silent") }
        await #expect(throws: LimitedLoad.TooLarge.self) { try await load("says") }
    }

    @Test func nothingLoadsOnceSignedOut() async throws {
        StubServer.answers.withLock { $0["https://home.test/api/media/s/p"] = .init(chunks: [Data("x".utf8)]) }
        let api = api("https://home.test")
        #expect(try await api.media("/api/media/s/p") == Data("x".utf8))
        api.forgetEverything()
        await #expect(throws: GatewayError.notConnected) { try await api.media("/api/media/s/p") }
        await #expect(throws: GatewayError.notConnected) { try await api.download("/api/media/s/p") }
    }
}
