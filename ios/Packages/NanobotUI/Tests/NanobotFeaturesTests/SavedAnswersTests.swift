import Foundation
import NanobotModel
import NanobotProtocol
import Testing
@testable import NanobotFeatures

/// Opening on what this device kept, while the gateway's answer is on its way.
@MainActor
@Suite struct SavedAnswersTests {
    private func exchange(_ number: Int, answer: String? = nil) -> [InboundEvent] {
        let turn = "t\(number)"
        return [
            .userMessage(UserMessage(chatId: "c", text: "question \(number)", turnId: turn, turnSeq: 1)),
            .streamEnd(StreamEnd(chatId: "c", text: answer ?? "answer \(number)", turnId: turn, turnSeq: 4, streamId: "s", textFromSeq: 2)),
            .turnEnd(TurnEnd(chatId: "c", turnId: turn, turnSeq: 5, outcome: "completed")),
        ]
    }

    private func texts(_ chat: ChatStore) -> [String] {
        chat.transcript.visibleRows.compactMap { row in
            switch row.content {
            case .user(let text), .assistant(let text): text
            default: nil
            }
        }
    }

    @Test func theListOpensOnTheSavedTopicsAndCatchesUp() async {
        let gateway = FakeGateway()
        gateway.savedTopics = TopicListing(
            sessions: [SessionSummary(key: "websocket:a", chatId: "a", title: "Old title", isRunning: true, runStartedAt: .now)],
            sidebar: SidebarState(document: ["pinned_keys": ["websocket:a"]]))
        gateway.listed = [SessionSummary(key: "websocket:a", chatId: "a", title: "New title"),
                          SessionSummary(key: "websocket:b", chatId: "b", title: "Another")]
        gateway.holdsListings = true
        let sessions = Workspace(gateway: gateway).sessions
        // Before anything had a chance to run.
        #expect(sessions.title(for: "a") == "Old title")
        #expect(sessions.sidebar.pinnedKeys == ["websocket:a"])
        #expect(sessions.sessions.first?.isRunning == false)
        await settle()
        #expect(sessions.isUpdating)
        gateway.releaseListings()
        await settle()
        #expect(sessions.sessions.map(\.title) == ["New title", "Another"])
        #expect(!sessions.isUpdating)
        #expect(sessions.phase == .loaded)
    }

    @Test func theSavedListStaysWhenTheGatewayCannotBeReached() async {
        let gateway = FakeGateway()
        gateway.savedTopics = TopicListing(sessions: [SessionSummary(key: "websocket:a", chatId: "a", title: "Kept")])
        gateway.listingError = .timedOut
        let sessions = Workspace(gateway: gateway).sessions
        await settle()
        #expect(sessions.sessions.map(\.title) == ["Kept"])
        #expect(sessions.phase == .loading)
        #expect(!sessions.isUpdating)
    }

    @Test func theListSaysItIsUpdatingOnlyAfterTheSocketDropped() async {
        let gateway = FakeGateway()
        gateway.listed = [SessionSummary(key: "websocket:a", chatId: "a", title: "One")]
        let workspace = Workspace(gateway: gateway)
        await settle()
        gateway.holdsListings = true
        let quiet = Task { await workspace.sessions.load() }
        await settle()
        #expect(!workspace.sessions.isUpdating)
        gateway.releaseListings()
        await quiet.value

        gateway.change(to: .connecting)
        await settle()
        gateway.change(to: .connected)
        gateway.emit(.ready(chatId: "connection"))
        await settle()
        #expect(workspace.sessions.isUpdating)
        gateway.releaseListings()
        await settle()
        #expect(!workspace.sessions.isUpdating)
    }

    @Test func aTopicOpensOnItsSavedPageAndGrowsFromThere() async {
        let gateway = FakeGateway()
        gateway.savedPages["c"] = HistoryPage(events: exchange(1), generation: "g", activeTurnId: "t1")
        gateway.history["c"] = HistoryPage(events: exchange(1) + exchange(2), generation: "g")
        gateway.holdsHistory = true
        let chat = Workspace(gateway: gateway).chat(for: "c")
        let opening = Task { await chat.open() }
        await settle()
        #expect(texts(chat) == ["question 1", "answer 1"])
        #expect(chat.phase == .ready)
        #expect(chat.isUpdating)
        #expect(!chat.isWorking, "whether the turn still runs is the gateway's to say")
        let ids = chat.transcript.visibleRows.map(\.id)

        gateway.releaseHistory(newestFirst: false)
        await opening.value
        #expect(texts(chat) == ["question 1", "answer 1", "question 2", "answer 2"])
        #expect(Array(chat.transcript.visibleRows.map(\.id).prefix(2)) == ids, "the rows shown stay the same rows")
        #expect(!chat.isUpdating)
    }

    /// Too much happened since: what's in between would be missing without a sign.
    @Test func aPageThatDoesNotReachTheSavedOneStartsTheTopicOver() async {
        let gateway = FakeGateway()
        gateway.savedPages["c"] = HistoryPage(events: exchange(1), beforeCursor: "before 1", generation: "g")
        gateway.history["c"] = HistoryPage(events: exchange(9), beforeCursor: "before 9", generation: "g")
        gateway.earlierPages["before 9"] = HistoryPage(events: exchange(8), generation: "g")
        let chat = Workspace(gateway: gateway).chat(for: "c")
        await chat.open()
        #expect(texts(chat) == ["question 9", "answer 9"])
        await chat.loadEarlier()
        #expect(gateway.cursors == ["before 9"])
        #expect(texts(chat).first == "question 8")
    }

    @Test func anEditedTopicDropsTheSavedPage() async {
        let gateway = FakeGateway()
        gateway.savedPages["c"] = HistoryPage(events: exchange(1) + exchange(2), generation: "old")
        gateway.history["c"] = HistoryPage(events: exchange(2, answer: "edited"), generation: "new")
        let chat = Workspace(gateway: gateway).chat(for: "c")
        await chat.open()
        #expect(texts(chat) == ["question 2", "edited"])
    }

    @Test func withoutAConnectionTheSavedPageWaitsForOne() async {
        let gateway = FakeGateway()
        gateway.status = .connecting
        gateway.savedPages["c"] = HistoryPage(events: exchange(1), generation: "g")
        gateway.history["c"] = HistoryPage(events: exchange(1) + exchange(2), generation: "g")
        let workspace = Workspace(gateway: gateway)
        workspace.selection = "c"
        let chat = workspace.chat(for: "c")
        await chat.open()
        #expect(texts(chat) == ["question 1", "answer 1"])
        #expect(gateway.historyReads == 0)
        #expect(workspace.toast == nil)

        gateway.change(to: .connected)
        gateway.emit(.ready(chatId: "connection"))
        #expect(await eventually { texts(chat).count == 4 })
    }

    @Test func aFailedRefreshKeepsTheSavedPageAndTriesAgain() async {
        let gateway = FakeGateway()
        gateway.savedPages["c"] = HistoryPage(events: exchange(1), generation: "g")
        gateway.history["c"] = HistoryPage(events: exchange(1) + exchange(2), generation: "g")
        gateway.historyError = .timedOut
        let chat = Workspace(gateway: gateway).chat(for: "c")
        chat.catchUpDelay = .milliseconds(20)
        await chat.open()
        #expect(texts(chat) == ["question 1", "answer 1"])
        #expect(!chat.isUpdating)
        gateway.historyError = nil
        #expect(await eventually { texts(chat).count == 4 })
    }

    /// The socket can come up while the page is read from disk, and its load is already listening.
    @Test func whatArrivesWhileTheSavedPageIsReadIsNotLost() async {
        let gateway = FakeGateway()
        gateway.savedPages["c"] = HistoryPage(events: exchange(1), generation: "g")
        gateway.history["c"] = HistoryPage(
            events: exchange(1) + [.userMessage(UserMessage(chatId: "c", text: "question 2", turnId: "t2", turnSeq: 1))],
            generation: "g", activeTurnId: "t2")
        gateway.holdsHistory = true
        let workspace = Workspace(gateway: gateway)
        workspace.selection = "c"
        let chat = workspace.chat(for: "c")
        gateway.duringSavedHistory = {
            gateway.emit(.ready(chatId: "connection"))
            while gateway.historyReads == 0 { try? await Task.sleep(for: .milliseconds(1)) }
            gateway.emit(.delta(TextChunk(chatId: "c", text: "Hello", turnId: "t2", turnSeq: 2, streamId: "s")))
            try? await Task.sleep(for: .milliseconds(30))
        }
        let opening = Task { await chat.open() }
        while gateway.historyReads < 2 { try? await Task.sleep(for: .milliseconds(1)) }
        gateway.releaseHistory(newestFirst: false)
        await opening.value
        #expect(texts(chat) == ["question 1", "answer 1", "question 2", "Hello"])
        #expect(chat.isWorking)
    }

    @Test func aPromptSentOverTheSavedPageStays() async {
        let gateway = FakeGateway()
        gateway.savedPages["c"] = HistoryPage(events: exchange(1), generation: "g")
        gateway.history["c"] = HistoryPage(events: exchange(1) + exchange(2), generation: "g")
        gateway.holdsHistory = true
        let chat = Workspace(gateway: gateway).chat(for: "c")
        let opening = Task { await chat.open() }
        await settle()
        chat.draft = "next"
        chat.send()
        await settle()
        gateway.releaseHistory(newestFirst: false)
        await opening.value
        #expect(texts(chat) == ["question 1", "answer 1", "question 2", "answer 2", "next"])
        #expect(gateway.sent.map(\.text) == ["next"])
    }

    @Test func onlyATopicStartedHereCountsAsUnused() async {
        let gateway = FakeGateway()
        // Such as one that holds only a photo.
        gateway.listed = [SessionSummary(key: "websocket:photo", chatId: "photo")]
        let workspace = Workspace(gateway: gateway)
        await workspace.sessions.load()
        await workspace.newChat()
        #expect(workspace.sessions.isUnused("fresh"))
        #expect(!workspace.sessions.isUnused("photo"))
        workspace.sessions.noteSent(chatId: "fresh", text: "hi")
        #expect(!workspace.sessions.isUnused("fresh"))
    }

    @Test func theModelShowsBeforeTheGatewayNamesIt() {
        let gateway = FakeGateway()
        gateway.savedModels = ModelSettings(presets: [ModelPreset(name: "fast", model: "m")], defaultPreset: "fast")
        #expect(Workspace(gateway: gateway).chat(for: "c").settings.preset?.name == "fast")
    }
}
