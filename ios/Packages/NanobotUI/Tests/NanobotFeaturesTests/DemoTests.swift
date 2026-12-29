import Foundation
import NanobotModel
import NanobotProtocol
import Testing
@testable import NanobotFeatures

@MainActor
@Suite struct DemoTests {
    @Test func theDemoNeedsNoSignInAndSavesNone() {
        let credentials = InMemoryCredentialStore()
        let app = AppStore(environment: AppEnvironment(credentials: credentials, verify: { _ in }, makeGateway: { _ in FakeGateway() }))
        app.startDemo()
        #expect(app.workspace?.isDemo == true)
        #expect(credentials.load() == nil)
        app.signOut()
        #expect(app.workspace == nil)
    }

    @Test func everyTopicHasSomethingToRead() async throws {
        let demo = DemoGateway()
        for session in try await demo.listing().sessions {
            #expect(try await !demo.history(chatId: session.chatId, before: nil).events.isEmpty, "\(session.title)")
        }
    }

    @Test func aNewTopicIsListedAndKeepsItsMessages() async throws {
        let demo = DemoGateway()
        let chatId = try await demo.newChat(in: nil)
        try await demo.send("What can you do?", files: [], settings: TurnSettings(), chatId: chatId, turnId: "t")
        #expect(try await demo.listing().sessions.contains { $0.chatId == chatId && $0.title == "What can you do?" })
        guard case .userMessage(let message) = try await demo.history(chatId: chatId, before: nil).events.first else {
            return #expect(Bool(false), "the message is gone")
        }
        #expect(message.text == "What can you do?")
    }

    @Test func stoppingEndsTheTask() async throws {
        let demo = DemoGateway()
        let events = demo.events()
        let heard = Task {
            var all: [InboundEvent] = []
            for await event in events { all.append(event) }
            return all
        }
        try await demo.send("Go on", files: [], settings: TurnSettings(), chatId: "tests", turnId: "t")
        try await Task.sleep(for: .seconds(1))
        #expect(try await demo.listing().sessions.first { $0.chatId == "tests" }?.isRunning == true)
        try await demo.send("/stop", files: [], settings: TurnSettings(), chatId: "tests", turnId: "s")
        #expect(try await demo.listing().sessions.first { $0.chatId == "tests" }?.isRunning == false)
        // The next step would have come by now.
        try await Task.sleep(for: .seconds(1))
        heard.cancel()
        guard case .turnEnd(let end) = await heard.value.last else { return #expect(Bool(false), "it went on after it was stopped") }
        #expect(end.turnId == "t" && end.outcome == "cancelled")
    }
}
