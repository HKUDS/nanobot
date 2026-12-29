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
    /// By the cursor that asks for them.
    var earlierPages: [String: HistoryPage] = [:]
    private(set) var cursors: [String] = []
    var historyError: GatewayError?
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
    private var watchers: [AsyncStream<ConnectionStatus>.Continuation] = []
    func statusUpdates() -> AsyncStream<ConnectionStatus> {
        let (stream, continuation) = AsyncStream.makeStream(of: ConnectionStatus.self)
        watchers.append(continuation)
        continuation.yield(status)
        return stream
    }

    func change(to status: ConnectionStatus) {
        self.status = status
        for watcher in watchers { watcher.yield(status) }
    }

    func events() -> AsyncStream<InboundEvent> {
        let (stream, continuation) = AsyncStream.makeStream(of: InboundEvent.self)
        subscribers.append(continuation)
        return stream
    }

    func emit(_ event: InboundEvent) {
        for subscriber in subscribers { subscriber.yield(event) }
    }

    var listingError: GatewayError?
    func listing() async throws -> TopicListing {
        let listing = TopicListing(sessions: listed, sidebar: sidebar, defaultScope: defaultScopeListed)
        if holdsListings { await withCheckedContinuation { heldListings.append($0) } }
        if let listingError { throw listingError }
        return listing
    }

    /// What this device kept from an earlier launch.
    var savedTopics: TopicListing?
    var savedModels: ModelSettings?
    var savedPages: [String: HistoryPage] = [:]
    /// Runs while a saved page is being read.
    var duringSavedHistory: (@MainActor () async -> Void)?
    func savedListing() -> TopicListing? { savedTopics }
    func savedModelSettings() -> ModelSettings? { savedModels }
    func savedHistory(chatId: String) async -> HistoryPage? {
        await duringSavedHistory?()
        return savedPages[chatId]
    }

    func history(chatId: String, before cursor: String?) async throws -> HistoryPage {
        historyReads += 1
        if let cursor { cursors.append(cursor) }
        let page = cursor.map { earlierPages[$0] } ?? history[chatId]
        duringHistory?()
        if holdsHistory { await withCheckedContinuation { heldHistory.append($0) } }
        // As a request does when the task that made it is cancelled.
        try Task.checkCancellation()
        if let historyError { throw historyError }
        return page ?? HistoryPage(events: [])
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
    var defaultScopeListed: WorkspaceScope?
    var models = ModelSettings(presets: [], defaultPreset: "default")
    func modelSettings() async throws -> ModelSettings { models }
    /// By model.
    var catalog: [String: [String]] = [:]
    private(set) var catalogReads: [String] = []
    func efforts(of model: String, provider: String) async throws -> [String]? {
        catalogReads.append(model)
        return catalog[model]
    }
    var selectError: GatewayError?
    private(set) var selected: [(name: String, chatId: String)] = []
    /// Switches wait for `releaseSwitch()`.
    var holdsSwitches = false
    private var heldSwitch: CheckedContinuation<Void, Never>?
    func selectPreset(_ name: String, chatId: String) async throws -> String {
        if holdsSwitches { await withCheckedContinuation { heldSwitch = $0 } }
        if let selectError { throw selectError }
        selected.append((name, chatId))
        return name
    }
    func releaseSwitch() {
        heldSwitch?.resume()
        heldSwitch = nil
    }
    var recoverError: GatewayError?
    private(set) var recovered: [(id: String, action: RecoveryAction)] = []
    /// Answers wait for `releaseAnswer()`.
    var holdsAnswers = false
    private var heldAnswer: CheckedContinuation<Void, Never>?
    func recover(_ recoveryId: String, chatId: String, by action: RecoveryAction) async throws -> RecoveryState {
        recovered.append((recoveryId, action))
        if holdsAnswers { await withCheckedContinuation { heldAnswer = $0 } }
        if let recoverError { throw recoverError }
        return RecoveryState(status: action == .continue ? "resuming" : "recovered", recoveryId: recoveryId)
    }
    func releaseAnswer() {
        heldAnswer?.resume()
        heldAnswer = nil
    }
    var scopeError: GatewayError?
    private(set) var scopes: [WorkspaceScope] = []
    func setScope(_ scope: WorkspaceScope, chatId: String) async throws {
        if let scopeError { throw scopeError }
        scopes.append(scope)
    }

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
    var newChatError: GatewayError?
    /// New chats wait for `releaseNewChat()`.
    var holdsNewChats = false
    private var heldNewChat: CheckedContinuation<Void, Never>?
    private(set) var newChatScopes: [WorkspaceScope?] = []
    func newChat(in scope: WorkspaceScope?) async throws -> String {
        newChatScopes.append(scope)
        if holdsNewChats { await withCheckedContinuation { heldNewChat = $0 } }
        if let newChatError { throw newChatError }
        return "fresh"
    }
    func releaseNewChat() {
        heldNewChat?.resume()
        heldNewChat = nil
    }
    func attach(chatId: String) async throws { attached.append(chatId) }

    var attachmentLimits = AttachmentLimits()
    private(set) var sentFiles: [[String]] = []
    /// Messages with files wait for `releaseUpload(_:)`, as they do on a slow uplink.
    var holdsUploads = false
    private var heldUploads: [CheckedContinuation<Void, any Error>] = []

    private(set) var sentSettings: [TurnSettings] = []

    func send(_ text: String, files: [OutgoingFile], settings: TurnSettings, chatId: String, turnId: String) async throws {
        if holdsUploads, !files.isEmpty { try await withCheckedThrowingContinuation { heldUploads.append($0) } }
        try Task.checkCancellation()
        if let sendError { throw sendError }
        sent.append((text, chatId))
        sentTurnIds.append(turnId)
        sentSettings.append(settings)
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

/// Waits for what takes real time, however busy the machine is.
@MainActor
func eventually(_ condition: () -> Bool) async -> Bool {
    for _ in 0..<500 where !condition() { try? await Task.sleep(for: .milliseconds(10)) }
    return condition()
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
        #expect(chat.composing.suggestions.map(\.command) == ["/stop"])
    }
}

@MainActor
@Suite struct EarlierMessagesTests {
    private func turn(_ id: String) -> [InboundEvent] {
        [.userMessage(UserMessage(chatId: "a", text: "ask \(id)", turnId: id)),
         .streamEnd(StreamEnd(chatId: "a", text: "re \(id)", turnId: id)),
         .turnEnd(TurnEnd(chatId: "a", turnId: id, outcome: "completed"))]
    }

    private func texts(_ chat: ChatStore) -> [String] {
        chat.transcript.visibleRows.map {
            switch $0.content {
            case .user(let text), .assistant(let text): text
            default: "other"
            }
        }
    }

    /// A topic of five turns in three pages, the middle one with nothing to show.
    private func openTopic() async -> (FakeGateway, Workspace, ChatStore) {
        let gateway = FakeGateway()
        gateway.history["a"] = HistoryPage(events: turn("t4") + turn("t5"), beforeCursor: "p2", generation: "g")
        gateway.earlierPages["p2"] = HistoryPage(
            events: [.contextCompaction(chatId: "a", compactionId: "c1", phase: "failed")], beforeCursor: "p1", generation: "g")
        gateway.earlierPages["p1"] = HistoryPage(events: turn("t1") + turn("t2") + turn("t3"), generation: "g")
        let workspace = Workspace(gateway: gateway)
        workspace.selection = "a"
        let chat = workspace.chat(for: "a")
        await chat.open()
        return (gateway, workspace, chat)
    }

    private static let whole = (1...5).flatMap { ["ask t\($0)", "re t\($0)"] }

    @Test func readsBackToTheStartPastPagesWithNothingToShow() async {
        let (gateway, _, chat) = await openTopic()
        #expect(chat.earlier == .available)
        let shown = chat.transcript.rows
        await chat.loadEarlier()
        #expect(gateway.cursors == ["p2", "p1"])
        #expect(texts(chat) == Self.whole)
        #expect(Array(chat.transcript.rows.suffix(shown.count)) == shown)
        #expect(chat.earlier == .none)
        await chat.loadEarlier()
        #expect(gateway.cursors.count == 2)
    }

    @Test func aPageThatFailsToArriveCanBeAskedForAgain() async {
        let (gateway, _, chat) = await openTopic()
        gateway.historyError = .timedOut
        await chat.loadEarlier()
        #expect(chat.earlier == .failed)
        gateway.historyError = nil
        await chat.loadEarlier()
        #expect(texts(chat) == Self.whole)
    }

    @Test func aReloadKeepsEarlierPagesAndTheIdsOfTheirRows() async {
        let (gateway, _, chat) = await openTopic()
        await chat.loadEarlier()
        let ids = chat.transcript.rows.map(\.id)
        gateway.history["a"] = HistoryPage(events: turn("t5") + turn("t6"), beforeCursor: "p3", generation: "g")
        await chat.reload()
        #expect(texts(chat) == Self.whole + ["ask t6", "re t6"])
        #expect(Array(chat.transcript.rows.map(\.id).prefix(ids.count)) == ids)
        #expect(chat.earlier == .none, "still at the start, whatever the newest page says")
    }

    @Test func aReloadThatMeetsNothingShownStartsOver() async {
        let (gateway, _, chat) = await openTopic()
        await chat.loadEarlier()
        gateway.history["a"] = HistoryPage(events: turn("t9"), beforeCursor: "p8", generation: "g")
        await chat.reload()
        #expect(texts(chat) == ["ask t9", "re t9"])
        #expect(chat.earlier == .available)
    }

    /// A command sent while a turn runs is saved inside it, and answered in a turn of its own. A page
    /// that starts with the answer meets the rows shown there, not where the command was sent.
    @Test func aPageThatStartsWithALateAnswerHidesNothingBeforeIt() async {
        let gateway = FakeGateway()
        let running: [InboundEvent] = [
            .userMessage(UserMessage(chatId: "a", text: "research", turnId: "A", turnSeq: 1)),
            .streamEnd(StreamEnd(chatId: "a", text: "part 1", turnId: "A", turnSeq: 3, textFromSeq: 2)),
            .userMessage(UserMessage(chatId: "a", text: "/status", turnId: "B", turnSeq: 1)),
            .streamEnd(StreamEnd(chatId: "a", text: "the result", turnId: "A", turnSeq: 5, textFromSeq: 4)),
            .turnEnd(TurnEnd(chatId: "a", turnId: "A", turnSeq: 6, outcome: "completed")),
        ]
        let answer: [InboundEvent] = [
            .message(AgentMessage(chatId: "a", text: "all well", turnId: "B", turnSeq: 2)),
            .turnEnd(TurnEnd(chatId: "a", turnId: "B", turnSeq: 3, outcome: "completed")),
        ]
        gateway.history["a"] = HistoryPage(events: answer, beforeCursor: "p1", generation: "g")
        gateway.earlierPages["p1"] = HistoryPage(events: running, generation: "g")
        let workspace = Workspace(gateway: gateway)
        let chat = workspace.chat(for: "a")
        await chat.open()
        await chat.loadEarlier()
        let whole = ["research", "part 1", "/status", "the result", "all well"]
        #expect(texts(chat) == whole)
        let ids = chat.transcript.rows.map(\.id)
        await chat.reload()
        #expect(texts(chat) == whole)
        #expect(chat.transcript.rows.map(\.id) == ids)
    }

    /// More happened while away than one page holds, so the page can't stand on the rows shown.
    @Test func whatIsMissingWhileAwayIsNeverHidden() async {
        /// Sent, or still being written, when the page arrives: newer than what it doesn't reach.
        for sendsMeanwhile in [true, false] {
            let gateway = FakeGateway()
            gateway.history["a"] = HistoryPage(events: turn("t1") + turn("t2"), generation: "g")
            let workspace = Workspace(gateway: gateway)
            workspace.selection = "a"
            let chat = workspace.chat(for: "a")
            await chat.open()
            if !sendsMeanwhile { chat.handle(.delta(TextChunk(chatId: "a", text: "Hel", turnId: "t3", turnSeq: 2))) }
            gateway.history["a"] = HistoryPage(events: turn("t8") + turn("t9"), beforeCursor: "p7", generation: "g")
            gateway.holdsHistory = true
            chat.reconnected()
            await settle()
            if sendsMeanwhile { chat.draft = "hi"; chat.send() }
            await settle()
            gateway.releaseHistory(newestFirst: false)
            await settle()
            #expect(texts(chat) == ["ask t8", "re t8", "ask t9", "re t9"] + (sendsMeanwhile ? ["hi"] : []))
            #expect(chat.earlier == .available, "the rest can be read back")
            #expect(!chat.isWorking)
        }
    }

    /// The catch-up fails, turns go on, and a later refresh starts after what was missed, or within it.
    @Test func aRefreshAfterAFailedCatchUpDoesNotHideTheGap() async {
        for page in [["t5", "t6"], ["t4", "t5", "t6"]] {
            let gateway = FakeGateway()
            gateway.history["a"] = HistoryPage(events: turn("t1") + turn("t2"), generation: "g")
            let workspace = Workspace(gateway: gateway)
            workspace.selection = "a"
            let chat = workspace.chat(for: "a")
            await chat.open()
            gateway.historyError = .timedOut
            chat.reconnected()
            await settle()
            gateway.historyError = nil
            for event in turn("t5") + turn("t6") { chat.handle(event) }
            #expect(workspace.toast != nil)
            #expect(texts(chat).count == 8)
            gateway.history["a"] = HistoryPage(events: page.flatMap(turn), beforeCursor: "p", generation: "g")
            await chat.reload()
            #expect(texts(chat) == page.flatMap { ["ask \($0)", "re \($0)"] })
            #expect(chat.earlier == .available)
        }
    }

    @Test func aFailedCatchUpIsTriedAgain() async throws {
        let gateway = FakeGateway()
        gateway.history["a"] = HistoryPage(events: turn("t1"), generation: "g")
        let workspace = Workspace(gateway: gateway)
        workspace.selection = "a"
        let chat = workspace.chat(for: "a")
        chat.catchUpDelay = .milliseconds(5)
        await chat.open()
        gateway.history["a"] = HistoryPage(events: turn("t1") + turn("t2"), generation: "g")
        gateway.historyError = .timedOut
        chat.reconnected()
        for _ in 0..<200 where gateway.historyReads < 4 { try await Task.sleep(for: .milliseconds(5)) }
        #expect(gateway.historyReads >= 4)
        #expect(texts(chat) == ["ask t1", "re t1"])
        gateway.historyError = nil
        for _ in 0..<200 where texts(chat).count < 4 { try await Task.sleep(for: .milliseconds(5)) }
        #expect(texts(chat) == ["ask t1", "re t1", "ask t2", "re t2"])
        let reads = gateway.historyReads
        try await Task.sleep(for: .milliseconds(50))
        #expect(gateway.historyReads == reads, "and then no more")
    }

    @Test func pagesFromBeforeTheHistoryStartedOverAreDropped() async {
        let (gateway, _, chat) = await openTopic()
        gateway.holdsHistory = true
        let read = Task { await chat.loadEarlier() }
        await settle()
        gateway.holdsHistory = false
        gateway.history["a"] = HistoryPage(events: turn("n1"), generation: "new")
        await chat.reload()
        gateway.releaseHistory(newestFirst: false)
        await read.value
        #expect(texts(chat) == ["ask n1", "re n1"])
        #expect(chat.earlier == .none)
    }

    @Test func aTurnCutBetweenPagesIsWholeBeforeItShows() async {
        let (gateway, _, chat) = await openTopic()
        gateway.earlierPages["p2"] = HistoryPage(
            events: Array(turn("t3").dropFirst()), beforeCursor: "p1b", startsMidTurn: true, generation: "g")
        gateway.earlierPages["p1b"] = HistoryPage(
            events: turn("t1") + turn("t2") + turn("t3").prefix(1), generation: "g")
        await chat.loadEarlier()
        #expect(texts(chat) == Self.whole)
        #expect(chat.earlier == .none)
    }

    @Test func aPageArrivingMidAnswerLeavesTheAnswerGrowing() async {
        // The workspace routes the events, so it has to stay.
        let (gateway, workspace, chat) = await openTopic()
        gateway.emit(.delta(TextChunk(chatId: "a", text: "Hel", turnId: "t6")))
        await settle()
        await chat.loadEarlier()
        gateway.emit(.delta(TextChunk(chatId: "a", text: "lo", turnId: "t6")))
        await settle()
        #expect(texts(chat) == Self.whole + ["Hello"])
        #expect(chat.isWorking)
        #expect(workspace.selection == "a")
    }

    @Test func sharesTheWholeTopicWithoutLoadingItOnScreen() async throws {
        let (_, _, chat) = await openTopic()
        let text = try await chat.text()
        #expect(text.hasPrefix("You: ask t1\n\nnanobot: re t1\n\n"))
        #expect(text.hasSuffix("nanobot: re t5"))
        #expect(texts(chat).count == 4)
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

/// Another client deletes a topic this one shows.
@MainActor
@Suite struct DeletedElsewhereTests {
    private let gateway = FakeGateway()

    private func opened() async -> (Workspace, ChatStore) {
        gateway.listed = [SessionSummary(key: "websocket:c", chatId: "c", title: "Plan"),
                          SessionSummary(key: "websocket:d", chatId: "d", title: "Other")]
        gateway.history["c"] = HistoryPage(events: [.userMessage(UserMessage(chatId: "c", text: "hi", turnId: "t"))])
        let workspace = Workspace(gateway: gateway)
        await workspace.sessions.load()
        workspace.selection = "c"
        let chat = workspace.chat(for: "c")
        await chat.open()
        return (workspace, chat)
    }

    private func deleteElsewhere() {
        gateway.listed.removeAll { $0.chatId == "c" }
        gateway.history["c"] = HistoryPage(events: [], isMissing: true)
    }

    @Test func itsMessagesStayToBeReadButNothingBringsItBack() async {
        let (workspace, chat) = await opened()
        chat.draft = "one more thing"
        deleteElsewhere()
        await workspace.sessions.load()
        #expect(chat.deletedTitle == "Plan")
        #expect(chat.transcript.visibleRows.map(\.content) == [.user("hi")])
        chat.send()
        await settle()
        #expect(gateway.sent.isEmpty)
        #expect(chat.draft == "one more thing")
        await chat.reload()
        #expect(chat.transcript.visibleRows.count == 1)
    }

    @Test func theDraftGoesOnInANewTopic() async {
        let (workspace, chat) = await opened()
        chat.draft = "one more thing"
        deleteElsewhere()
        await workspace.sessions.load()
        await workspace.carryOnElsewhere(from: chat)
        #expect(workspace.selection == "fresh")
        #expect(workspace.chat(for: "fresh").draft == "one more thing")
    }

    /// After a reconnect the empty history can arrive before the list does.
    @Test func anEmptyHistoryAsksTheListBeforeItClearsTheScreen() async {
        let (workspace, chat) = await opened()
        deleteElsewhere()
        await chat.reload()
        withExtendedLifetime(workspace) {}
        #expect(chat.deletedTitle == "Plan")
        #expect(chat.transcript.visibleRows.count == 1)
    }

    @Test func aTopicStillListedIsOnlyEmpty() async {
        let (workspace, chat) = await opened()
        gateway.history["c"] = HistoryPage(events: [], isMissing: true)
        await chat.reload()
        withExtendedLifetime(workspace) {}
        #expect(chat.deletedTitle == nil)
        #expect(chat.transcript.visibleRows.isEmpty)
    }

    @Test func aTopicStartedAgainOpensAgain() async {
        let (workspace, chat) = await opened()
        deleteElsewhere()
        await workspace.sessions.load()
        gateway.listed.append(SessionSummary(key: "websocket:c", chatId: "c", title: "Back"))
        gateway.history["c"] = HistoryPage(events: [.userMessage(UserMessage(chatId: "c", text: "again", turnId: "u"))])
        await workspace.sessions.load()
        #expect(chat.deletedTitle == nil)
        #expect(await eventually { chat.transcript.visibleRows.map(\.content) == [.user("again")] })
    }

    /// Deleting here, and topics too new for the gateway to list, are no surprise.
    @Test func onlyOtherClientsDeletionsCount() async {
        let (workspace, _) = await opened()
        await workspace.newChat()
        let fresh = workspace.chat(for: "fresh")
        await workspace.sessions.load()
        #expect(fresh.deletedTitle == nil)
        var told: [String: String] = [:]
        workspace.sessions.onDeletedElsewhere = { told = $0 }
        await workspace.delete(SessionSummary(key: "websocket:d", chatId: "d"))
        gateway.listed.removeAll { $0.chatId == "d" }
        await workspace.sessions.load()
        #expect(told.isEmpty)
    }
}
