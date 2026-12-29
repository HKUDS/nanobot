import Foundation
import NanobotModel
import NanobotProtocol
import Testing
@testable import NanobotFeatures

@MainActor
final class FakeGateway: GatewayService {
    let host = "gateway.test"
    var status: ConnectionStatus = .connected
    var defaultModelName: String? = "test/model"
    var listed: [SessionSummary] = []
    var history: [String: HistoryPage] = [:]
    var sendError: GatewayError?
    var deleteError: GatewayError?
    /// Deletes wait for `releaseDelete()`, to look at the list while the gateway works.
    var holdsDeletes = false
    private var heldDelete: CheckedContinuation<Void, Never>?
    private(set) var sent: [(text: String, chatId: String)] = []
    private(set) var sentTurnIds: [String] = []
    private(set) var attached: [String] = []
    private(set) var deleted: [String] = []
    private(set) var historyReads = 0
    /// Runs while a history read is in flight, as live events can.
    var duringHistory: (@MainActor () -> Void)?
    /// Reads and listings wait for `release…()`, to look at the stores meanwhile.
    var holdsHistory = false
    var holdsListings = false
    private var heldHistory: [CheckedContinuation<Void, Never>] = []
    private var heldListings: [CheckedContinuation<Void, Never>] = []
    private var subscribers: [AsyncStream<InboundEvent>.Continuation] = []

    func connect() {}
    private(set) var suspensions = 0
    func suspend() { suspensions += 1 }
    func resume() {}
    func disconnect() {}
    func statusUpdates() -> AsyncStream<ConnectionStatus> { AsyncStream { $0.yield(status) } }

    func events() -> AsyncStream<InboundEvent> {
        let (stream, continuation) = AsyncStream.makeStream(of: InboundEvent.self)
        subscribers.append(continuation)
        return stream
    }

    func emit(_ event: InboundEvent) {
        for subscriber in subscribers { subscriber.yield(event) }
    }

    func sessions() async throws -> [SessionSummary] {
        let listed = self.listed
        if holdsListings { await withCheckedContinuation { heldListings.append($0) } }
        return listed
    }

    func history(chatId: String) async throws -> HistoryPage {
        historyReads += 1
        let page = history[chatId] ?? HistoryPage(events: [])
        duringHistory?()
        if holdsHistory { await withCheckedContinuation { heldHistory.append($0) } }
        // As a request does when the task that made it is cancelled.
        try Task.checkCancellation()
        return page
    }

    func releaseHistory(newestFirst: Bool) {
        let held = newestFirst ? heldHistory.reversed() : heldHistory
        heldHistory = []
        for read in held { read.resume() }
    }

    func releaseListings() {
        for listing in heldListings { listing.resume() }
        heldListings = []
    }
    func commands() async throws -> [SlashCommand] {
        [SlashCommand(command: "/stop", title: "Stop", description: "", lifecycle: "stop_active_turn"),
         SlashCommand(command: "/help", title: "Help", description: "")]
    }
    var sidebar = SidebarState()
    var sidebarError: GatewayError?
    private(set) var archivedCalls: [(keys: [String], archived: Bool)] = []
    var archiveError: GatewayError?
    func sidebarState() async throws -> SidebarState { sidebar }
    func automationCounts() async throws -> [String: Int] { [:] }
    func defaultProjectPath() async throws -> String? { nil }

    func updateSidebarState(_ state: SidebarState) async throws -> SidebarState {
        if let sidebarError { throw sidebarError }
        sidebar = state
        return state
    }

    func setArchived(_ keys: [String], archived: Bool) async throws {
        if let archiveError { throw archiveError }
        archivedCalls.append((keys, archived))
        for index in listed.indices where keys.contains(listed[index].key) { listed[index].archived = archived }
    }
    var files: [String: Data] = [:]
    private(set) var mediaReads: [String] = []
    func mediaURL(_ source: String) -> URL? { URL(string: source) }
    func media(_ source: String) async throws -> Data {
        mediaReads.append(source)
        if holdsMedia { await withCheckedContinuation { heldMedia.append($0) } }
        if largeFiles.contains(source) { throw GatewayError.tooLarge }
        guard let data = files[source] else { throw GatewayError.http(404) }
        return data
    }
    /// Files `media` refuses, for which only `download` will do.
    var largeFiles: Set<String> = []
    private(set) var downloads: [String] = []
    /// Reads of files wait for `releaseMedia()`.
    var holdsMedia = false
    private var heldMedia: [CheckedContinuation<Void, Never>] = []
    func releaseMedia() {
        let held = heldMedia
        heldMedia = []
        for read in held { read.resume() }
    }
    func download(_ source: String) async throws -> URL {
        downloads.append(source)
        guard let data = files[source] else { throw GatewayError.http(404) }
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try data.write(to: file)
        return file
    }
    func newChat() async throws -> String { "fresh" }
    func attach(chatId: String) async throws { attached.append(chatId) }

    var attachmentLimits = AttachmentLimits()
    private(set) var sentFiles: [[String]] = []
    /// Messages with files wait for `releaseUpload(_:)`, as they do on a slow uplink.
    var holdsUploads = false
    private var heldUploads: [CheckedContinuation<Void, any Error>] = []

    func send(_ text: String, files: [OutgoingFile], chatId: String, turnId: String) async throws {
        if holdsUploads, !files.isEmpty { try await withCheckedThrowingContinuation { heldUploads.append($0) } }
        try Task.checkCancellation()
        if let sendError { throw sendError }
        sent.append((text, chatId))
        sentTurnIds.append(turnId)
        sentFiles.append(files.map(\.name))
    }

    func releaseUpload(_ result: Result<Void, any Error> = .success(())) {
        let held = heldUploads
        heldUploads = []
        for upload in held { upload.resume(with: result) }
    }

    func deleteChat(_ session: SessionSummary) async throws {
        if holdsDeletes { await withCheckedContinuation { heldDelete = $0 } }
        if let deleteError { throw deleteError }
        deleted.append(session.chatId)
    }

    func releaseDelete() {
        heldDelete?.resume()
        heldDelete = nil
    }
}

/// Lets queued main-actor tasks and stream deliveries run.
@MainActor
func settle() async {
    for _ in 0..<20 { await Task.yield() }
}

@MainActor
@Suite struct ChatStoreTests {
    @Test func loadsHistoryAndAttachesForLiveEvents() async {
        let gateway = FakeGateway()
        gateway.history["c"] = HistoryPage(events: [
            .userMessage(UserMessage(chatId: "c", text: "hi", turnId: "t")),
            .message(AgentMessage(chatId: "c", text: "hello", turnId: "t")),
        ])
        let workspace = Workspace(gateway: gateway)
        let chat = workspace.chat(for: "c")
        await chat.open()
        #expect(gateway.attached == ["c"])
        #expect(chat.phase == .ready)
        #expect(chat.transcript.visibleRows.map(\.content) == [.user("hi"), .assistant("hello")])

        gateway.emit(.delta(TextChunk(chatId: "c", text: "more", turnId: "u")))
        gateway.emit(.delta(TextChunk(chatId: "other", text: "not here", turnId: "v")))
        await settle()
        #expect(chat.transcript.visibleRows.last?.content == .assistant("more"))
        #expect(chat.workingSince != nil)
    }

    /// iOS cancels a screen's tasks while it's still coming in, when one topic replaces another.
    @Test func openingGoesOnWhenItsScreenCancelsIt() async {
        let gateway = FakeGateway()
        gateway.history["a"] = HistoryPage(events: [.userMessage(UserMessage(chatId: "a", text: "hi", turnId: "t"))])
        gateway.holdsHistory = true
        let workspace = Workspace(gateway: gateway)
        let chat = workspace.chat(for: "a")
        let screen = Task { await chat.open() }
        await settle()
        screen.cancel()
        gateway.releaseHistory(newestFirst: false)
        await screen.value
        #expect(chat.phase == .ready)
        #expect(chat.transcript.rows.count == 1)
    }

    @Test func showsPromptAtOnceAndRestoresItWhenSendingFails() async {
        let gateway = FakeGateway()
        let workspace = Workspace(gateway: gateway)
        let chat = workspace.chat(for: "c")
        await chat.open()

        chat.draft = "  run the tests "
        chat.send()
        #expect(chat.draft.isEmpty)
        #expect(chat.transcript.visibleRows.map(\.content) == [.user("run the tests")])
        await settle()
        #expect(gateway.sent.map(\.text) == ["run the tests"])

        gateway.sendError = .notConnected
        chat.draft = "again"
        chat.send()
        await settle()
        #expect(chat.draft == "again")
        #expect(chat.transcript.visibleRows.map(\.content) == [.user("run the tests")])
        #expect(workspace.toast != nil)
    }

    /// The page and the socket overlap: what the page holds must not appear twice.
    @Test func skipsLiveRepeatsOfTheLoadedPage() async {
        let gateway = FakeGateway()
        gateway.history["c"] = HistoryPage(events: [
            .userMessage(UserMessage(chatId: "c", text: "hi", turnId: "t", turnSeq: 1)),
            .streamEnd(StreamEnd(chatId: "c", text: "Hello world", turnId: "t", turnSeq: 4, streamId: "s", textFromSeq: 2)),
            .turnEnd(TurnEnd(chatId: "c", turnId: "t", turnSeq: 5, outcome: "completed")),
        ])
        gateway.duringHistory = {
            gateway.emit(.delta(TextChunk(chatId: "c", text: "Hello ", turnId: "t", turnSeq: 2, streamId: "s")))
            gateway.emit(.delta(TextChunk(chatId: "c", text: "world", turnId: "t", turnSeq: 3, streamId: "s")))
            gateway.emit(.streamEnd(StreamEnd(chatId: "c", turnId: "t", turnSeq: 4, streamId: "s", textFromSeq: 2)))
        }
        let workspace = Workspace(gateway: gateway)
        let chat = workspace.chat(for: "c")
        await chat.open()
        gateway.emit(.turnEnd(TurnEnd(chatId: "c", turnId: "t", turnSeq: 5, outcome: "completed")))
        await settle()
        #expect(chat.transcript.visibleRows.map(\.content) == [.user("hi"), .assistant("Hello world")])
        #expect(!chat.transcript.isWorking)
    }

    @Test func aReloadMidStreamKeepsTheTextShown() async {
        let gateway = FakeGateway()
        gateway.history["c"] = HistoryPage(
            events: [.userMessage(UserMessage(chatId: "c", text: "hi", turnId: "t", turnSeq: 1))], activeTurnId: "t")
        let workspace = Workspace(gateway: gateway)
        let chat = workspace.chat(for: "c")
        await chat.open()
        gateway.emit(.delta(TextChunk(chatId: "c", text: "Hello ", turnId: "t", turnSeq: 2, streamId: "s")))
        await settle()
        // Chunks are never saved, so the fresh page lacks them.
        await chat.reload()
        gateway.emit(.delta(TextChunk(chatId: "c", text: "world", turnId: "t", turnSeq: 3, streamId: "s")))
        await settle()
        #expect(chat.transcript.visibleRows.map(\.content) == [.user("hi"), .assistant("Hello world")])
    }

    /// Chunks sent while the socket was down are lost and never saved: the stream's end must bring
    /// the saved text, even though the chunks this device saw began where the stream did.
    @Test func aReconnectMidStreamReloadsTheSavedTextWhenTheStreamEnds() async {
        let gateway = FakeGateway()
        gateway.history["c"] = HistoryPage(
            events: [.userMessage(UserMessage(chatId: "c", text: "hi", turnId: "t", turnSeq: 1))], activeTurnId: "t")
        let workspace = Workspace(gateway: gateway)
        workspace.selection = "c"
        let chat = workspace.chat(for: "c")
        await chat.open()
        gateway.emit(.delta(TextChunk(chatId: "c", text: "Hello ", turnId: "t", turnSeq: 2, streamId: "s")))
        await settle()
        // The socket drops while "wo" (seq 3) is sent; a new one comes up.
        gateway.emit(.ready(chatId: "connection"))
        await settle()
        gateway.emit(.delta(TextChunk(chatId: "c", text: "rld", turnId: "t", turnSeq: 4, streamId: "s")))
        await settle()
        gateway.history["c"] = HistoryPage(events: [
            .userMessage(UserMessage(chatId: "c", text: "hi", turnId: "t", turnSeq: 1)),
            .streamEnd(StreamEnd(chatId: "c", text: "Hello world", turnId: "t", turnSeq: 5, streamId: "s", textFromSeq: 2)),
            .turnEnd(TurnEnd(chatId: "c", turnId: "t", turnSeq: 6, outcome: "completed")),
        ])
        gateway.emit(.streamEnd(StreamEnd(chatId: "c", turnId: "t", turnSeq: 5, streamId: "s", textFromSeq: 2)))
        await settle()
        #expect(chat.transcript.visibleRows.map(\.content) == [.user("hi"), .assistant("Hello world")])
    }

    /// The gateway echoes a prompt to other devices only, so a page read before it saved the prompt
    /// must not take the prompt off this one.
    @Test func aPromptSentDuringAReloadStaysShown() async throws {
        let gateway = FakeGateway()
        let workspace = Workspace(gateway: gateway)
        let chat = workspace.chat(for: "c")
        await chat.open()
        gateway.holdsHistory = true
        let reload = Task { await chat.reload() }
        await settle()
        chat.draft = "hello"
        chat.send()
        await settle()
        gateway.releaseHistory(newestFirst: false)
        await reload.value
        #expect(chat.transcript.visibleRows.map(\.content) == [.user("hello")])

        // Saved and acknowledged: from now on the page shows it, once.
        gateway.holdsHistory = false
        let turnId = try #require(gateway.sentTurnIds.last)
        gateway.emit(.messageAccepted(MessageAccepted(chatId: "c", turnId: turnId)))
        gateway.history["c"] = HistoryPage(events: [.userMessage(UserMessage(chatId: "c", text: "hello", turnId: turnId))])
        await settle()
        await chat.reload()
        #expect(chat.transcript.visibleRows.map(\.content) == [.user("hello")])
    }

    @Test func aPromptTheGatewayNeverGotReturnsToTheComposerAfterAReconnect() async {
        let gateway = FakeGateway()
        let workspace = Workspace(gateway: gateway)
        workspace.selection = "c"
        let chat = workspace.chat(for: "c")
        await chat.open()
        chat.draft = "lost"
        chat.send()
        await settle()
        // No `message_accepted` came before the socket dropped, and the new page lacks the prompt.
        gateway.emit(.ready(chatId: "connection"))
        await settle()
        #expect(chat.transcript.visibleRows.isEmpty)
        #expect(chat.draft == "lost")
        #expect(workspace.toast != nil)
    }

    /// As in the WebUI: `/stop` is the Stop button; anything else, commands and paths included, shows as sent.
    @Test func stopIsTheStopButtonAndEverythingElseShowsAsSent() async {
        let gateway = FakeGateway()
        let workspace = Workspace(gateway: gateway)
        await settle()
        let chat = workspace.chat(for: "c")
        await chat.open()
        for text in ["/stop", "/help", "/etc/hosts: what's in it?"] {
            chat.draft = text
            chat.send()
        }
        await settle()
        #expect(Set(gateway.sent.map(\.text)) == ["/stop", "/help", "/etc/hosts: what's in it?"])
        #expect(chat.transcript.visibleRows.map(\.content) == [.user("/help"), .user("/etc/hosts: what's in it?")])
    }

    @Test func reloadsWhenAStreamEndsWithoutItsStart() async {
        let gateway = FakeGateway()
        gateway.history["c"] = HistoryPage(events: [], activeTurnId: "t")
        let workspace = Workspace(gateway: gateway)
        let chat = workspace.chat(for: "c")
        await chat.open()
        // Joined late: the first chunk was seq 2, and the end says so.
        gateway.emit(.delta(TextChunk(chatId: "c", text: "world.", turnId: "t", turnSeq: 3, streamId: "s")))
        gateway.history["c"] = HistoryPage(events: [
            .streamEnd(StreamEnd(chatId: "c", text: "Hello world.", turnId: "t", turnSeq: 4, streamId: "s", textFromSeq: 2)),
        ], activeTurnId: "t")
        gateway.emit(.streamEnd(StreamEnd(chatId: "c", turnId: "t", turnSeq: 4, streamId: "s", textFromSeq: 2)))
        await settle()
        #expect(gateway.historyReads == 2)
        #expect(chat.transcript.visibleRows.map(\.content) == [.assistant("Hello world.")])
    }

    @Test func onlyTheNewestOfOverlappingLoadsInstallsItsPage() async {
        let gateway = FakeGateway()
        gateway.holdsHistory = true
        gateway.history["c"] = HistoryPage(events: [.userMessage(UserMessage(chatId: "c", text: "older", turnId: "a"))])
        let workspace = Workspace(gateway: gateway)
        let chat = workspace.chat(for: "c")
        let first = Task { await chat.open() }
        await settle()
        gateway.history["c"] = HistoryPage(events: [.userMessage(UserMessage(chatId: "c", text: "newer", turnId: "b"))])
        let second = Task { await chat.reload() }
        await settle()
        gateway.releaseHistory(newestFirst: true)
        await second.value
        await first.value
        #expect(chat.transcript.visibleRows.map(\.content) == [.user("newer")])
    }

    @Test func commandsLeaveTheChatIdle() async {
        let gateway = FakeGateway()
        gateway.listed = [SessionSummary(key: "websocket:c", chatId: "c", title: "Chat")]
        let workspace = Workspace(gateway: gateway)
        await workspace.sessions.load()
        let chat = workspace.chat(for: "c")
        await chat.open()
        chat.draft = "/help"
        chat.send()
        gateway.emit(.messageAccepted(MessageAccepted(chatId: "c", turnId: "h", startsTurn: false)))
        await settle()
        #expect(!chat.transcript.isWorking)
        #expect(workspace.sessions.session(for: "c")?.isRunning == false)
    }

    @Test func stopsWithTheGatewayCommandWithoutABubble() async {
        let gateway = FakeGateway()
        let workspace = Workspace(gateway: gateway)
        let chat = workspace.chat(for: "c")
        await chat.open()
        chat.stop()
        await settle()
        #expect(gateway.sent.map(\.text) == ["/stop"])
        #expect(chat.transcript.rows.isEmpty)
    }

    @Test func suggestsGatewayCommandsWhileTypingOne() async {
        let gateway = FakeGateway()
        let workspace = Workspace(gateway: gateway)
        await settle()
        let chat = workspace.chat(for: "c")
        chat.draft = "/st"
        #expect(chat.suggestions.map(\.command) == ["/stop"])
    }
}

@MainActor
@Suite struct WorkspaceTests {
    @Test func newChatIsListedAndSelectedBeforeItsFirstMessage() async {
        let gateway = FakeGateway()
        let workspace = Workspace(gateway: gateway)
        await workspace.newChat()
        #expect(workspace.selection == "fresh")
        #expect(workspace.sessions.title(for: "fresh") == "New topic")

        await workspace.sessions.load()
        #expect(workspace.sessions.session(for: "fresh") != nil, "kept until the gateway lists it")
    }

    @Test func turnsMarkChatsRunningInTheList() async {
        let gateway = FakeGateway()
        gateway.listed = [SessionSummary(key: "websocket:c", chatId: "c", title: "Chat")]
        let workspace = Workspace(gateway: gateway)
        await workspace.sessions.load()
        gateway.emit(.messageAccepted(MessageAccepted(chatId: "c", turnId: "t", startsTurn: true)))
        await settle()
        #expect(workspace.sessions.session(for: "c")?.isRunning == true)
        #expect(workspace.sessions.catalog.live.map(\.id) == ["c"])
        #expect(workspace.sessions.catalog.sections(in: .all).isEmpty, "shown once, above the projects")
        gateway.emit(.turnEnd(TurnEnd(chatId: "c", turnId: "t")))
        await settle()
        #expect(workspace.sessions.session(for: "c")?.isRunning == false)
    }

    @Test func archivingMovesTopicsAtOnceAndBackIfTheGatewayRefuses() async {
        let gateway = FakeGateway()
        let a = SessionSummary(key: "websocket:a", chatId: "a", title: "A")
        let b = SessionSummary(key: "websocket:b", chatId: "b", title: "B")
        gateway.listed = [a, b]
        let workspace = Workspace(gateway: gateway)
        await workspace.sessions.load()
        workspace.selection = "a"
        workspace.sessions.selection = ["websocket:a", "websocket:b"]
        let topics = workspace.sessions.catalog.open

        await workspace.setArchived(topics, archived: true)
        #expect(gateway.archivedCalls.map(\.keys) == [["websocket:a", "websocket:b"]])
        #expect(workspace.sessions.catalog.open.isEmpty)
        #expect(workspace.sessions.catalog.archived(in: .all).count == 2)
        #expect(workspace.sessions.selection.isEmpty)
        #expect(workspace.selection == nil, "an archived topic closes")

        gateway.archiveError = .rejected("No")
        await workspace.setArchived(workspace.sessions.catalog.archived(in: .all), archived: false)
        #expect(workspace.sessions.catalog.open.isEmpty, "moved back when refused")
        #expect(workspace.toast != nil)
    }

    @Test func pinsAndRenamesSaveTheSharedDocumentAndFollowOtherClients() async {
        let gateway = FakeGateway()
        gateway.listed = [SessionSummary(key: "websocket:c", chatId: "c", title: "Chat")]
        gateway.sidebar = SidebarState(document: .object(["view": .object(["sort": .string("updated_desc")])]))
        let workspace = Workspace(gateway: gateway)
        await workspace.sessions.load()
        let topic = try! #require(workspace.sessions.catalog.topic(for: "c"))

        await workspace.setPinned(topic, true)
        await workspace.rename(topic, to: "Plans")
        #expect(gateway.sidebar.pinnedKeys == ["websocket:c"])
        #expect(gateway.sidebar.document["view"] != nil, "fields the app does not use go back unchanged")
        #expect(workspace.sessions.catalog.topic(for: "c")?.title == "Plans")
        #expect(workspace.sessions.title(for: "c") == "Plans", "the open topic's title follows renames")
        #expect(workspace.sessions.catalog.topic(for: "c")?.pinned == true)

        gateway.emit(.sidebarStateUpdated(.object(["title_overrides": .object(["websocket:c": .string("From the WebUI")])])))
        await settle()
        #expect(workspace.sessions.catalog.topic(for: "c")?.title == "From the WebUI")

        gateway.sidebarError = .rejected("No")
        await workspace.rename(topic, to: "Lost")
        #expect(workspace.sessions.catalog.topic(for: "c")?.title == "From the WebUI", "restored when refused")
        #expect(workspace.toast != nil)
    }

    @Test func aNewSocketReattachesOnlyTheTopicOnScreen() async {
        let gateway = FakeGateway()
        let workspace = Workspace(gateway: gateway)
        await workspace.chat(for: "shown").open()
        let hidden = workspace.chat(for: "hidden")
        await hidden.open()
        workspace.selection = "shown"
        gateway.emit(.ready(chatId: "connection"))
        await settle()
        #expect(gateway.attached == ["shown", "hidden", "shown"])
        // The other topic catches up when it opens again.
        await hidden.open()
        #expect(gateway.attached == ["shown", "hidden", "shown", "hidden"])
    }

    @Test func aListingStartedBeforeAPinCannotUndoIt() async throws {
        let gateway = FakeGateway()
        gateway.listed = [SessionSummary(key: "websocket:c", chatId: "c", title: "Chat")]
        let workspace = Workspace(gateway: gateway)
        await workspace.sessions.load()
        let topic = try #require(workspace.sessions.catalog.topic(for: "c"))
        gateway.holdsListings = true
        // This listing reads the sidebar before the pin is saved, and finishes after.
        let stale = Task { await workspace.sessions.load() }
        await settle()
        await workspace.setPinned(topic, true)
        gateway.releaseListings()
        await stale.value
        #expect(workspace.sessions.catalog.topic(for: "c")?.pinned == true)
    }

    @Test func aListingStartedBeforeATurnCannotHideOrRestartIt() async {
        let gateway = FakeGateway()
        gateway.listed = [SessionSummary(key: "websocket:c", chatId: "c", title: "Chat")]
        let workspace = Workspace(gateway: gateway)
        await workspace.sessions.load()
        gateway.holdsListings = true
        // This listing is read before the turn starts, and finishes after.
        let beforeStart = Task { await workspace.sessions.load() }
        await settle()
        gateway.emit(.messageAccepted(MessageAccepted(chatId: "c", turnId: "t", startsTurn: true)))
        await settle()
        gateway.releaseListings()
        await beforeStart.value
        #expect(workspace.sessions.session(for: "c")?.isRunning == true, "still running")

        gateway.listed = [SessionSummary(key: "websocket:c", chatId: "c", title: "Chat", isRunning: true, runStartedAt: .now)]
        let beforeEnd = Task { await workspace.sessions.load() }
        await settle()
        gateway.emit(.turnEnd(TurnEnd(chatId: "c", turnId: "t")))
        await settle()
        gateway.releaseListings()
        await beforeEnd.value
        #expect(workspace.sessions.session(for: "c")?.isRunning == false, "still finished")
    }

    @Test func deletingTheOpenChatClearsTheSelection() async {
        let gateway = FakeGateway()
        let session = SessionSummary(key: "websocket:c", chatId: "c", title: "Chat")
        gateway.listed = [session]
        let workspace = Workspace(gateway: gateway)
        await workspace.sessions.load()
        workspace.selection = "c"
        await workspace.delete(session)
        #expect(gateway.deleted == ["c"])
        #expect(workspace.selection == nil)
        #expect(workspace.sessions.sessions.isEmpty)
    }

    @Test func deletingLeavesTheListAtOnceAndReturnsIfTheGatewayRefuses() async {
        let gateway = FakeGateway()
        let session = SessionSummary(key: "websocket:c", chatId: "c", title: "Chat")
        gateway.listed = [session]
        gateway.holdsDeletes = true
        gateway.deleteError = .rejected("Not allowed")
        let workspace = Workspace(gateway: gateway)
        await workspace.sessions.load()

        let deletion = Task { await workspace.delete(session) }
        await settle()
        #expect(workspace.sessions.sessions.isEmpty, "no bounce while the gateway works")
        await workspace.sessions.load()
        #expect(workspace.sessions.sessions.isEmpty, "a listing taken meanwhile does not restore it")

        gateway.releaseDelete()
        await deletion.value
        #expect(workspace.sessions.session(for: "c") != nil)
        #expect(workspace.toast != nil)
    }

    @Test func deletingAChatStartedHereStillReachesTheGateway() async {
        let gateway = FakeGateway()
        let workspace = Workspace(gateway: gateway)
        await workspace.newChat()
        guard let session = workspace.sessions.session(for: "fresh") else {
            Issue.record("new chat is not listed")
            return
        }
        await workspace.delete(session)
        #expect(gateway.deleted == ["fresh"], "its draft scope lives on the gateway")
        await workspace.sessions.load()
        #expect(workspace.sessions.session(for: "fresh") == nil)
    }

    @Test func aListingStartedBeforeADeleteDoesNotRestoreIt() async {
        let gateway = FakeGateway()
        let session = SessionSummary(key: "websocket:c", chatId: "c", title: "Chat")
        gateway.listed = [session]
        let workspace = Workspace(gateway: gateway)
        await workspace.sessions.load()

        gateway.holdsListings = true
        let stale = Task { await workspace.sessions.load() }
        await settle()
        await workspace.delete(session)
        gateway.releaseListings()
        await stale.value
        #expect(workspace.sessions.session(for: "c") == nil)

        gateway.holdsListings = false
        gateway.listed = []
        await workspace.sessions.load()
        #expect(workspace.sessions.sessions.isEmpty)
    }
}

@MainActor
@Suite struct AppStoreTests {
    @Test func savesCredentialsOnlyAfterTheGatewayAcceptsThem() async {
        let credentials = InMemoryCredentialStore()
        let rejecting = AppEnvironment(
            credentials: credentials, verify: { _ in throw GatewayError.unauthorized }, makeGateway: { _ in FakeGateway() })
        let app = AppStore(environment: rejecting)
        await app.signIn(address: "my-mac.tail.ts.net", password: "wrong")
        #expect(app.workspace == nil)
        #expect(credentials.load() == nil)
        #expect(app.signInError?.contains("password") == true)

        let accepting = AppEnvironment(credentials: credentials, verify: { _ in }, makeGateway: { _ in FakeGateway() })
        let signedIn = AppStore(environment: accepting)
        await signedIn.signIn(address: "my-mac.tail.ts.net", password: "right")
        #expect(signedIn.workspace != nil)
        #expect(credentials.load()?.baseURL.absoluteString == "https://my-mac.tail.ts.net")
        #expect(signedIn.lastAddress == "my-mac.tail.ts.net")

        signedIn.signOut()
        #expect(signedIn.workspace == nil)
        #expect(credentials.load() == nil)
    }

    @Test func rejectsAnAddressItCannotUse() async {
        let app = AppStore(environment: .demo)
        await app.signIn(address: "ftp://nope", password: "x")
        #expect(app.signInError?.hasPrefix("Enter the gateway address") == true)
    }
}
