import Foundation
import NanobotModel
import NanobotProtocol
import Testing
@testable import NanobotGateway

@Suite struct SavedAnswersTests {
    private let parent = FileManager.default.temporaryDirectory.appending(path: "saved-\(UUID().uuidString)")
    private let home = URL(string: "https://home.test")!

    /// Unprotected, or nothing could be written while the Mac running the tests is locked.
    private func saved(for gateway: URL? = nil, pagesLimit: Int = .max) -> SavedAnswers {
        SavedAnswers(for: gateway ?? home, in: parent, pagesLimit: pagesLimit, protection: [])
    }

    private func listing(_ chatIds: String...) -> TopicListing {
        TopicListing(sessions: chatIds.map { SessionSummary(key: "websocket:\($0)", chatId: $0) })
    }

    private var filesLeft: [String] {
        let files = FileManager.default.enumerator(at: parent, includingPropertiesForKeys: [.isRegularFileKey])
        return (files?.allObjects as? [URL] ?? []).filter { !$0.hasDirectoryPath }.map(\.lastPathComponent)
    }

    @Test func theNextLaunchReadsWhatThisOneSaved() {
        let topics = TopicListing(
            sessions: [SessionSummary(
                key: "websocket:a", chatId: "a", title: "Plan", preview: "First", lastActivity: Date(timeIntervalSince1970: 1_798_000_000.25),
                isRunning: true, runStartedAt: .distantPast, recovery: RecoveryState(status: "awaiting_user", recoveryId: "r"), archived: true, projectPath: "/code/x",
                projectName: "x", handle: "tavi", access: .restricted, modelPreset: "fast",
                modelOptions: ModelOptions(reasoningEffort: "high", codexFastMode: true))],
            // Fields this app doesn't use go back to the gateway, so they have to come back unchanged.
            sidebar: SidebarState(document: ["pinned_keys": ["websocket:a"], "split": .null, "wide": true, "width": .number(1), "ratio": .number(0.5)]),
            automationCounts: ["websocket:a": 2], defaultScope: WorkspaceScope(projectPath: "/w", projectName: "w", access: .full))
        let models = ModelSettings(
            presets: [ModelPreset(name: "fast", model: "m", provider: "p", effort: "low", efforts: ["low"], hasCatalog: true)],
            defaultPreset: "fast")
        let first = saved()
        first.save(topics)
        first.save(models)
        first.save(SavedAnswers.Page(etag: "\"1\"", body: Data("{}".utf8)), of: "a")
        let next = saved()
        #expect(next.topics == topics)
        #expect(next.modelSettings == models)
        #expect(next.page(of: "a")?.etag == "\"1\"")
        #expect(next.page(of: "a")?.body == Data("{}".utf8))
        #expect(next.page(of: "b") == nil)
    }

    @Test func aTopicGoneFromTheListTakesItsPageAlong() {
        let saved = saved()
        for chatId in ["a", "b"] { saved.save(SavedAnswers.Page(body: Data(chatId.utf8)), of: chatId) }
        saved.save(listing("b"))
        #expect(saved.page(of: "a") == nil)
        #expect(saved.page(of: "b") != nil)
    }

    @Test func thePagesSavedLongestAgoMakeRoom() throws {
        let saved = saved(pagesLimit: 5_000)
        for chatId in ["old", "new", "newest"] {
            saved.save(SavedAnswers.Page(body: Data(repeating: 1, count: 2_000)), of: chatId)
            Thread.sleep(forTimeInterval: 0.02)
        }
        saved.save(listing("old", "new", "newest"))
        #expect(saved.page(of: "old") == nil)
        #expect(saved.page(of: "new") != nil)
        #expect(saved.page(of: "newest") != nil)
    }

    @Test func signingOutLeavesNothingEvenForAnswersStillOnTheirWay() {
        let saved = saved()
        saved.save(listing("a"))
        saved.save(SavedAnswers.Page(body: Data("x".utf8)), of: "a")
        #expect(filesLeft.count == 2)
        saved.close()
        saved.save(listing("a"))
        saved.save(SavedAnswers.Page(body: Data("x".utf8)), of: "a")
        #expect(filesLeft.isEmpty)
    }

    @Test func anotherGatewaySeesNothingAndClearsWhatWasLeft() {
        saved().save(listing("a"))
        let other = saved(for: URL(string: "https://work.test")!)
        #expect(other.topics == nil)
        #expect(filesLeft.isEmpty)
    }

    @Test func whatCannotBeReadCountsAsNothing() throws {
        saved().save(listing("a"))
        let file = try #require(FileManager.default.enumerator(at: parent, includingPropertiesForKeys: nil)?.allObjects
            .compactMap { $0 as? URL }.first { $0.lastPathComponent == "topics.json" })
        try Data("{\"sessions\":7}".utf8).write(to: file)
        #expect(saved().topics == nil)
    }

    @Test func aPageThatHasNotChangedIsNotSentAgain() async throws {
        func page(_ text: String) -> Data {
            Data(#"{"schemaVersion":1,"projection":"events","events":[{"event":"message","chat_id":"c","text":"\#(text)"}]}"#.utf8)
        }
        let path = "https://pages.test" + GatewayAPI.historyPath(chatId: "c", before: nil)
        StubServer.answers.withLock {
            $0["https://pages.test/webui/bootstrap"] = .init(
                chunks: [Data(#"{"ws_url":"wss://pages.test/","token":"once","api_token":"the token"}"#.utf8)])
            $0[path] = .init(headers: ["ETag": "\"1\""], chunks: [page("first")])
        }
        let kept = saved()
        let api = GatewayAPI(
            endpoint: GatewayEndpoint(baseURL: URL(string: "https://pages.test")!, credential: .password("s"), clientId: "c"),
            session: StubServer.session(), mediaSession: StubServer.session(), saved: kept)
        func asked() -> String? { StubServer.asked.withLock { $0[path]?["If-None-Match"] } }

        #expect(await api.savedHistory(chatId: "c") == nil)
        let first = try await api.history(chatId: "c")
        #expect(asked() == nil)
        #expect(await api.savedHistory(chatId: "c") == first)

        StubServer.answers.withLock { $0[path] = .init(status: 304) }
        #expect(try await api.history(chatId: "c") == first)
        #expect(asked() == "\"1\"")

        StubServer.answers.withLock { $0[path] = .init(headers: ["ETag": "\"2\""], chunks: [page("second")]) }
        let second = try await api.history(chatId: "c")
        #expect(second != first)
        #expect(await api.savedHistory(chatId: "c") == second)

        StubServer.answers.withLock { $0[path] = .init(status: 404) }
        #expect(try await api.history(chatId: "c").events.isEmpty)
        #expect(await api.savedHistory(chatId: "c") == nil)
    }
}
