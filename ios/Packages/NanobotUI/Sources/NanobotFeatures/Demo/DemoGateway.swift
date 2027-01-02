import Foundation
import NanobotModel
import NanobotProtocol
import UIKit

/// A scripted gateway with made-up topics, for whoever has no gateway to connect to yet. Nothing it's
/// given leaves the device, and all of it is gone with the app. Previews and UI tests run on it as well.
@MainActor
public final class DemoGateway: GatewayService {
    public let host = "Demo"
    public private(set) var status: ConnectionStatus = .connected
    public let defaultModelName: String? = "anthropic/claude-sonnet-5-5"
    public let attachmentLimits = AttachmentLimits()

    private var list: [SessionSummary]
    private var sidebar = SidebarState(document: .object([
        "pinned_keys": .array([.string("websocket:brief")]),
    ]))
    private var histories: [String: [InboundEvent]]
    private var active: [String: String] = [:]
    private var subscribers: [UUID: AsyncStream<InboundEvent>.Continuation] = [:]
    private var played: Set<String> = []
    private var playing: [String: Task<Void, Never>] = [:]
    /// `NANOBOT_DEMO_FAIL_EARLIER=1`: the first page asked for while reading back doesn't arrive.
    private var failsEarlierPage = ProcessInfo.processInfo.environment["NANOBOT_DEMO_FAIL_EARLIER"] == "1"
    /// `NANOBOT_DEMO_SLOW=3`: the list and the newest page of a topic take three seconds, as on a poor connection.
    private let slowness = ProcessInfo.processInfo.environment["NANOBOT_DEMO_SLOW"].flatMap(Double.init)
    /// `NANOBOT_DEMO_DELETE=5`: another client deletes the topic being watched, five seconds after it opens.
    private let deletesAfter = ProcessInfo.processInfo.environment["NANOBOT_DEMO_DELETE"].flatMap(Double.init)
    /// `NANOBOT_DEMO_SAVED=1`: as if the app had shown everything before.
    private let isSaved = ProcessInfo.processInfo.environment["NANOBOT_DEMO_SAVED"] == "1"

    public init() {
        let now = Date.now
        func ago(_ minutes: Double) -> Date { now.addingTimeInterval(-minutes * 60) }
        list = [
            SessionSummary(key: "websocket:tests", chatId: "tests", title: "Speed up the WebUI test suite",
                           preview: "Found it: thread-view tests were waiting on real timers.", lastActivity: ago(12),
                           projectPath: "/Users/demo/code/nanobot", projectName: "nanobot", handle: "tavi",
                           access: .full, modelPreset: "deepseek-flash"),
            SessionSummary(key: "websocket:flaky", chatId: "flaky", title: "Flaky websocket reconnect test",
                           preview: "Running the test 50 times to catch the failure", lastActivity: ago(1), isRunning: true,
                           runStartedAt: ago(2.5), projectPath: "/Users/demo/code/nanobot", projectName: "nanobot", handle: "rook"),
            SessionSummary(key: "websocket:brief", chatId: "brief", title: "Morning briefing",
                           preview: "Three meetings today; the design review moved to 3 PM.", lastActivity: ago(190)),
            SessionSummary(key: "websocket:poster", chatId: "poster", title: "Poster for the Lantau trip",
                           preview: "Three directions, plus the agenda as a PDF.", lastActivity: ago(60 * 5)),
            SessionSummary(key: "websocket:duck", chatId: "duck", title: "SQLite or DuckDB for gateway logs?",
                           preview: "For append-heavy logs with ad-hoc analytics, DuckDB wins on scans.", lastActivity: ago(60 * 26)),
            SessionSummary(key: "websocket:long", chatId: "long", title: "A question a day",
                           preview: "Yes, botanically. In the kitchen it's a vegetable.", lastActivity: ago(60 * 24 * 2)),
            SessionSummary(key: "websocket:hike", chatId: "hike", title: "Weekend hike on Lantau",
                           preview: "Sunset Peak from Pak Kung Au: 3.5 hours with a ferry back from Mui Wo.", lastActivity: ago(60 * 24 * 3),
                           archived: true),
            SessionSummary(key: "websocket:notes", chatId: "notes", title: "Draft release notes for 0.5.1",
                           preview: "Model provider request failed.", lastActivity: ago(60 * 24 * 12),
                           recovery: RecoveryState(
                               status: "awaiting_user", recoveryId: "r1", reason: "model_request_failed", failureErrorKind: "server",
                               failureProvider: "anthropic", failureModel: "claude-sonnet-5-5",
                               failureDetail: "529 Overloaded. Please try again in a few minutes.")),
        ]
        histories = [
            "tests": Self.testsHistory,
            "flaky": Self.flakyHistory,
            "poster": Self.posterHistory,
            "duck": Self.duckHistory,
            "hike": Self.hikeHistory,
            "long": DemoLongTopic.history,
            "notes": [
                .userMessage(UserMessage(chatId: "notes", text: "Draft the release notes for 0.5.1 from the merged pull requests.", turnId: "n1")),
                Self.call("notes", "n-c1", "exec", ["command": "gh pr list --state merged --search 'milestone:0.5.1'"],
                          result: ["output": "38 pull requests"], turnId: "n1"),
                .turnEnd(TurnEnd(chatId: "notes", turnId: "n1", outcome: "failed", failureKind: "model", failureErrorKind: "server")),
            ],
            "brief": [
                .userMessage(UserMessage(chatId: "brief", text: "Morning! What's my day look like?", turnId: "b1")),
                .message(AgentMessage(chatId: "brief", text: """
                    Good morning. Three meetings today:

                    1. **Standup** at 9:30
                    2. **Design review** moved to **3 PM** (was 11)
                    3. **1:1 with Priya** at 4:30

                    Your flight to Tokyo on Friday is confirmed; check-in opens tomorrow at 8 AM.
                    """, turnId: "b1")),
                .turnEnd(TurnEnd(chatId: "brief", turnId: "b1", outcome: "completed")),
            ],
        ]
        active["flaky"] = "f1"
    }

    public func connect() {}
    public func suspend() {}
    public func resume() {}
    public func disconnect() {}

    public func statusUpdates() -> AsyncStream<ConnectionStatus> {
        AsyncStream { $0.yield(.connected) }
    }

    public func events() -> AsyncStream<InboundEvent> {
        let (stream, continuation) = AsyncStream.makeStream(of: InboundEvent.self)
        let id = UUID()
        subscribers[id] = continuation
        continuation.onTermination = { [weak self] _ in Task { @MainActor in self?.subscribers[id] = nil } }
        return stream
    }

    public func listing() async throws -> TopicListing {
        if let slowness { try await Task.sleep(for: .seconds(slowness)) }
        return listingNow
    }

    private var listingNow: TopicListing {
        TopicListing(
            sessions: list, sidebar: sidebar, automationCounts: ["websocket:brief": 1],
            defaultScope: WorkspaceScope(projectPath: "/Users/demo/.nanobot/workspace", access: .restricted))
    }

    public func savedListing() -> TopicListing? { isSaved ? listingNow : nil }
    public func savedModelSettings() -> ModelSettings? { isSaved ? models : nil }
    public func savedHistory(chatId: String) async -> HistoryPage? { isSaved ? newestPage(of: chatId) : nil }

    public func modelSettings() async throws -> ModelSettings { models }

    private var models: ModelSettings {
        ModelSettings(presets: [
            ModelPreset(name: "sonnet", model: "anthropic/claude-sonnet-5-5", provider: "anthropic", effort: "medium",
                        efforts: ["none", "low", "medium", "high", "max"]),
            ModelPreset(name: "deepseek-flash", model: "deepseek-flash", provider: "deepseek", effort: "high",
                        efforts: ["none", "high", "max"]),
            ModelPreset(name: "local", model: "qwen3-coder:30b", provider: "ollama"),
        ], defaultPreset: "sonnet")
    }

    public func efforts(of model: String, provider: String) async throws -> [String]? { nil }

    public func selectPreset(_ name: String, chatId: String) async throws -> String {
        try await Task.sleep(for: .milliseconds(300))
        update(chatId) { session in
            session.modelPreset = name
            session.modelOptions = ModelOptions()
        }
        return name
    }

    public func recover(_ recoveryId: String, chatId: String, by action: RecoveryAction) async throws -> RecoveryState {
        try await Task.sleep(for: .milliseconds(300))
        let state = action == .continue
            ? RecoveryState(status: "resuming", recoveryId: recoveryId, reason: "user_confirmed")
            : RecoveryState(status: "recovered", recoveryId: recoveryId, reason: "dismissed")
        update(chatId) { $0.recovery = state }
        emit(.recoveryState(chatId: chatId, state))
        if action == .continue { play(Self.reply(to: "go on", chatId: chatId, turnId: state.turnId), in: chatId) }
        return state
    }

    public func setScope(_ scope: WorkspaceScope, chatId: String) async throws {
        guard active[chatId] == nil else { throw GatewayError.rejected("chat_running") }
        update(chatId) { $0.access = scope.access }
    }

    private func update(_ chatId: String, _ change: (inout SessionSummary) -> Void) {
        if let index = list.firstIndex(where: { $0.chatId == chatId }) { change(&list[index]) }
    }

    public func updateSidebarState(_ state: SidebarState) async throws -> SidebarState {
        sidebar = state
        return state
    }

    public func setArchived(_ keys: [String], archived: Bool) async throws {
        for index in list.indices where keys.contains(list[index].key) { list[index].archived = archived }
    }

    public func history(chatId: String, before cursor: String?) async throws -> HistoryPage {
        try await Task.sleep(for: cursor == nil ? .seconds(slowness ?? 0.25) : .milliseconds(500))
        if cursor != nil, failsEarlierPage {
            failsEarlierPage = false
            throw GatewayError.timedOut
        }
        return cursor == nil ? newestPage(of: chatId) : DemoLongTopic.page(of: histories[chatId] ?? [], before: cursor)
    }

    private func newestPage(of chatId: String) -> HistoryPage {
        chatId == "long"
            ? DemoLongTopic.page(of: histories[chatId] ?? [], before: nil)
            : HistoryPage(events: histories[chatId] ?? [], activeTurnId: active[chatId])
    }

    public func commands() async throws -> [SlashCommand] {
        [
            SlashCommand(command: "/new", title: "New chat", description: "Start a new conversation."),
            SlashCommand(command: "/stop", title: "Stop task", description: "Stop the active task in this chat.",
                         lifecycle: "stop_active_turn"),
            SlashCommand(command: "/status", title: "Status", description: "Show model, context, and running tasks."),
            SlashCommand(command: "/goal", title: "Goal", description: "Work toward a goal until it is done.",
                         argumentHint: "<task>", acceptsArguments: true),
            SlashCommand(command: "/model", title: "Model", description: "Switch the model preset for this chat.",
                         argumentHint: "<preset>", acceptsArguments: true),
            SlashCommand(command: "/compact", title: "Compact", description: "Summarize earlier messages to free context."),
            SlashCommand(command: "/help", title: "Help", description: "List available commands."),
        ]
    }

    public func mediaURL(_ source: String) -> URL? {
        source.hasPrefix("/api/media/") ? Bundle.main.url(forResource: Self.resource(source), withExtension: "webp") : URL(string: source)
    }

    public func media(_ source: String) async throws -> Data {
        try await Task.sleep(for: .milliseconds(300))
        if source.hasPrefix("/api/media/demo/agenda") { return Self.agenda }
        guard let url = mediaURL(source), url.isFileURL else { throw GatewayError.http(404) }
        return try Data(contentsOf: url)
    }

    public func download(_ source: String) async throws -> URL {
        let file = FileManager.default.temporaryDirectory.appending(path: UUID().uuidString)
        try await media(source).write(to: file)
        return file
    }

    private static func resource(_ source: String) -> String {
        String(source.dropFirst("/api/media/demo/".count).prefix { $0 != "#" })
    }

    public func newChat(in scope: WorkspaceScope?) async throws -> String {
        try await Task.sleep(for: .milliseconds(200))
        let chatId = "demo-\(UUID().uuidString.prefix(6).lowercased())"
        emit(.attached(chatId: chatId, requestId: nil))
        return chatId
    }

    public func attach(chatId: String) async throws {
        if let deletesAfter, list.contains(where: { $0.chatId == chatId }) {
            Task {
                try? await Task.sleep(for: .seconds(deletesAfter))
                list.removeAll { $0.chatId == chatId }
                histories[chatId] = nil
                emit(.sessionsChanged)
            }
        }
        // The running demo chat keeps working once someone is watching.
        if chatId == "flaky", played.insert(chatId).inserted { play(Self.flakyContinuation, in: chatId) }
    }

    public func send(_ text: String, files: [OutgoingFile], settings: TurnSettings, chatId: String, turnId: String) async throws {
        if let options = settings.options { update(chatId) { $0.modelOptions = options } }
        if text == "/stop" {
            playing[chatId]?.cancel()
            finish(.turnEnd(TurnEnd(chatId: chatId, turnId: active[chatId] ?? turnId, outcome: "cancelled")), in: chatId)
            return
        }
        // Long enough to see a file on its way.
        if !files.isEmpty { try await Task.sleep(for: .seconds(2)) }
        if !list.contains(where: { $0.chatId == chatId }) {
            list.append(SessionSummary(
                key: "websocket:\(chatId)", chatId: chatId, title: text.isEmpty ? files.first?.name ?? "" : String(text.prefix(60)), lastActivity: .now))
        }
        if !text.isEmpty { histories[chatId, default: []].append(.userMessage(UserMessage(chatId: chatId, text: text, turnId: turnId))) }
        play(Self.reply(to: text, chatId: chatId, turnId: turnId), in: chatId)
    }

    public func deleteChat(_ session: SessionSummary) async throws {
        list.removeAll { $0.chatId == session.chatId }
    }

    private func emit(_ event: InboundEvent) {
        for continuation in subscribers.values { continuation.yield(event) }
    }

    private func play(_ script: [(Double, InboundEvent)], in chatId: String) {
        playing[chatId] = Task {
            for (delay, event) in script {
                guard (try? await Task.sleep(for: .seconds(delay))) != nil else { return }
                switch event {
                case .turnEnd:
                    finish(event, in: chatId)
                    continue
                case .messageAccepted(let accepted):
                    active[chatId] = accepted.turnId
                    update(chatId) { session in
                        session.isRunning = true
                        session.runStartedAt = .now
                        session.lastActivity = .now
                    }
                default:
                    histories[chatId, default: []].append(event)
                }
                emit(event)
            }
        }
    }

    private func finish(_ end: InboundEvent, in chatId: String) {
        histories[chatId, default: []].append(end)
        active[chatId] = nil
        update(chatId) { session in
            session.isRunning = false
            session.runStartedAt = nil
            session.lastActivity = .now
        }
        emit(end)
    }
}

extension DemoGateway {
    private static func call(
        _ chatId: String, _ id: String, _ name: String, _ arguments: JSONValue, phase: String = "end",
        result: JSONValue? = nil, batch: String? = nil, turnId: String = "t1"
    ) -> InboundEvent {
        .message(AgentMessage(
            chatId: chatId, text: "", kind: "tool_hint",
            toolEvents: [ToolEvent(phase: phase, callId: id, batchId: batch, name: name, arguments: arguments, result: result)],
            turnId: turnId))
    }

    static let testsHistory: [InboundEvent] = [
        .userMessage(UserMessage(chatId: "tests", text: "The WebUI tests take four minutes locally. Find what's slow and fix the worst offender.", turnId: "t1")),
        // Pages hold a stream's saved end, never its chunks.
        .reasoningEnd(StreamEnd(chatId: "tests", text: "Profile first, so the fix targets the real bottleneck. Bun can report per-file timings; then I'll read the slowest files side by side and look for real timers or repeated renders.", turnId: "t1")),
        call("tests", "c1", "exec", ["command": "bun test --reporter=junit --reporter-outfile=/tmp/webui.xml"],
             result: ["output": "412 pass\n0 fail\nRan 412 tests across 58 files. [243.18s]"]),
        call("tests", "c2", "read_file", ["path": "webui/src/tests/thread-view.test.tsx"], batch: "i2:b0"),
        call("tests", "c3", "read_file", ["path": "webui/src/tests/test-utils.tsx"], batch: "i2:b0"),
        call("tests", "c4", "rg", ["args": ["-n", "setTimeout", "webui/src/tests"]],
             result: ["output": "thread-view.test.tsx:88:  await new Promise(r => setTimeout(r, 5000))\nthread-view.test.tsx:141:  await new Promise(r => setTimeout(r, 5000))"],
             batch: "i2:b0"),
        call("tests", "c5", "exec", ["command": "bun test src/tests/thread-view.test.tsx"],
             result: ["output": "38 pass\n0 fail [142.07s]"]),
        call("tests", "c6", "edit_file", ["path": "webui/src/tests/thread-view.test.tsx"]),
        call("tests", "c7", "write_file", ["path": "webui/src/tests/test-utils/clock.ts"]),
        call("tests", "c8", "exec", ["command": "bun test"], result: ["output": "412 pass\n0 fail\nRan 412 tests across 58 files. [98.41s]"]),
        .fileEdit(FileEdits(chatId: "tests", edits: [
            FileEdit(callId: "c6", path: "webui/src/tests/thread-view.test.tsx", added: 18, deleted: 41, status: "done"),
            FileEdit(callId: "c7", path: "webui/src/tests/test-utils/clock.ts", added: 27, deleted: 0, status: "done", operation: "create"),
        ], turnId: "t1")),
        .message(AgentMessage(chatId: "tests", text: """
            Found it: **`thread-view.test.tsx`** was sleeping on real timers, 5 seconds at a time.

            ### What changed
            - Replaced the `setTimeout` waits with a fake clock in `test-utils/clock.ts`
            - Shared one rendered thread across the read-only cases

            | Suite | Before | After |
            |---|---|---|
            | thread-view | 142 s | 9 s |
            | Full run | 4 m 03 s | 1 m 38 s |

            ```ts
            const clock = installFakeClock()
            await clock.advance(5_000)
            ```

            Most of what's left is Vite startup. Want me to look at that next?
            """, turnId: "t1")),
        .turnEnd(TurnEnd(chatId: "tests", turnId: "t1", outcome: "completed", latencyMs: 96_000,
                         usage: TurnUsage(contextTokens: 43_210), contextWindowTokens: 128_000)),
    ]

    /// Pictures from the app's own style artwork, so the demo needs no files of its own.
    static let posterHistory: [InboundEvent] = [
        .userMessage(UserMessage(
            chatId: "poster", text: "",
            mediaUrls: [MediaItem(kind: "image", name: "ridge.webp", url: "/api/media/demo/sunset-light#nb-size=1920x1200")],
            turnId: "p1")),
        .userMessage(UserMessage(chatId: "poster", text: "Make a trip poster from this photo, and put the agenda in a PDF.", turnId: "p2")),
        .streamEnd(StreamEnd(chatId: "poster", text: """
            I'd go with the evening version, since the ridges read well behind type:

            ![Evening ridges](/api/media/demo/sunset-dark#nb-size=1920x1200)

            The other two directions and the agenda are below.
            """, turnId: "p2")),
        .message(AgentMessage(chatId: "poster", text: "", mediaUrls: [
            MediaItem(name: "portrait.webp", url: "/api/media/demo/sunset-light-portrait"),
            MediaItem(name: "canopy.webp", url: "/api/media/demo/paper-canopy"),
            MediaItem(name: "agenda.pdf", url: "/api/media/demo/agenda"),
            MediaItem(name: "first draft.key", url: ""),
        ], turnId: "p2")),
        .turnEnd(TurnEnd(chatId: "poster", turnId: "p2", outcome: "completed")),
    ]

    static let agenda: Data = UIGraphicsPDFRenderer(bounds: CGRect(x: 0, y: 0, width: 420, height: 594)).pdfData { page in
        page.beginPage()
        let text = "Lantau, Saturday\n\n09:00  Ferry from Central\n10:30  Pak Kung Au\n14:00  Sunset Peak"
        text.draw(in: CGRect(x: 40, y: 48, width: 340, height: 500), withAttributes: [.font: UIFont.systemFont(ofSize: 20)])
    }

    static let flakyHistory: [InboundEvent] = [
        .userMessage(UserMessage(chatId: "flaky", text: "The websocket reconnect test fails about 1 in 10 runs on CI. Can you find out why?", turnId: "f1")),
        call("flaky", "f-c1", "exec", ["command": "pytest tests/channels/test_websocket_reconnect.py --count 50 -x"],
             phase: "start", turnId: "f1"),
    ]

    static let flakyContinuation: [(Double, InboundEvent)] = [
        (2.5, call("flaky", "f-c1", "exec", ["command": "pytest tests/channels/test_websocket_reconnect.py --count 50 -x"],
                   result: ["output": "FAILED test_reconnect_resumes_stream[37] - AssertionError: missed delta"], turnId: "f1")),
        (0.8, call("flaky", "f-c2", "read_file", ["path": "nanobot/channels/websocket.py"], phase: "start", batch: "i2:b0", turnId: "f1")),
        (0.1, call("flaky", "f-c3", "read_file", ["path": "tests/channels/test_websocket_reconnect.py"], phase: "start", batch: "i2:b0", turnId: "f1")),
        (1.4, call("flaky", "f-c2", "read_file", ["path": "nanobot/channels/websocket.py"], batch: "i2:b0", turnId: "f1")),
        (0.3, call("flaky", "f-c3", "read_file", ["path": "tests/channels/test_websocket_reconnect.py"], batch: "i2:b0", turnId: "f1")),
        (2.0, call("flaky", "f-c4", "edit_file", ["path": "nanobot/channels/websocket.py"], turnId: "f1")),
        (0.5, call("flaky", "f-c5", "exec", ["command": "pytest tests/channels/test_websocket_reconnect.py --count 200"], phase: "start", turnId: "f1")),
        (14, call("flaky", "f-c5", "exec", ["command": "pytest tests/channels/test_websocket_reconnect.py --count 200"],
                  result: ["output": "200 passed in 13.61s"], turnId: "f1")),
        (0.8, .streamEnd(StreamEnd(chatId: "flaky", text: """
            It's a race. After a reconnect, the client asked for the missed text **before** it listened for new text, so a \
            chunk sent in between was lost.

            I swapped the two steps in `nanobot/channels/websocket.py`. The test then passed 200 times in a row.
            """, turnId: "f1"))),
        (0.1, .turnEnd(TurnEnd(chatId: "flaky", turnId: "f1", outcome: "completed"))),
    ]

    static let duckHistory: [InboundEvent] = [
        .userMessage(UserMessage(chatId: "duck", text: "I want to query a few months of gateway logs. SQLite or DuckDB?", turnId: "d1")),
        call("duck", "d-c1", "web_search", ["query": "DuckDB vs SQLite log analytics append"], result: ["output": "5 results"], turnId: "d1"),
        .message(AgentMessage(chatId: "duck", text: """
            For append-heavy logs with ad-hoc analytics, **DuckDB** wins on scans.

            | | SQLite | DuckDB |
            |---|---|---|
            | Stores data by | row | column |
            | Best at | many small writes | large scans and sums |
            | Writers at once | one | one process |

            Keep writing the log files as you do now, and let DuckDB read them where they are:

            ```sql
            SELECT level, count(*) FROM read_json('logs/*.jsonl') GROUP BY level;
            ```
            """, turnId: "d1")),
        .turnEnd(TurnEnd(chatId: "duck", turnId: "d1", outcome: "completed")),
    ]

    static let hikeHistory: [InboundEvent] = [
        .userMessage(UserMessage(chatId: "hike", text: "Find a half-day hike on Lantau with a view, ending near a ferry.", turnId: "h1")),
        call("hike", "h-c1", "web_search", ["query": "Sunset Peak Pak Kung Au Mui Wo hike"], result: ["output": "4 results"], turnId: "h1"),
        .message(AgentMessage(chatId: "hike", text: """
            **Sunset Peak from Pak Kung Au**, about 3.5 hours with a ferry back from Mui Wo.

            1. Take the bus to Pak Kung Au
            2. Climb the stone steps to Sunset Peak
            3. Walk down to Mui Wo, where the ferry leaves for Central

            There's little shade on the way, so bring water and start early.
            """, turnId: "h1")),
        .turnEnd(TurnEnd(chatId: "hike", turnId: "h1", outcome: "completed")),
    ]

    static func reply(to text: String, chatId: String, turnId: String) -> [(Double, InboundEvent)] {
        var script: [(Double, InboundEvent)] = [
            (0.2, .messageAccepted(MessageAccepted(chatId: chatId, turnId: turnId, startsTurn: true))),
            (0.6, .reasoningDelta(TextChunk(chatId: chatId, text: "The user asked: \(text). ", turnId: turnId))),
            (0.5, .reasoningDelta(TextChunk(chatId: chatId, text: "A quick look at the workspace first, then a short answer.", turnId: turnId))),
            (0.4, .reasoningEnd(StreamEnd(chatId: chatId, turnId: turnId))),
            (0.2, call(chatId, "\(turnId)-1", "exec", ["command": "ls ~/.nanobot/workspace"], phase: "start", turnId: turnId)),
            (0.9, call(chatId, "\(turnId)-1", "exec", ["command": "ls ~/.nanobot/workspace"],
                       result: ["output": "AGENTS.md\nmemory\nskills\nsessions"], turnId: turnId)),
        ]
        let answer = "This is the **demo gateway**, so nothing ran for real. Connected to your own gateway, this is where nanobot streams its answer, with tools and file changes shown above as they happen."
        // Long enough in the long topic to scroll away from while it's written.
        let text = chatId == "long" ? Array(repeating: answer, count: 4).joined(separator: "\n\n") : answer
        for word in text.split(separator: " ", omittingEmptySubsequences: false) {
            script.append((0.05, .delta(TextChunk(chatId: chatId, text: word + " ", turnId: turnId))))
        }
        script.append((0.2, .streamEnd(StreamEnd(chatId: chatId, turnId: turnId))))
        script.append((0.1, .turnEnd(TurnEnd(
            chatId: chatId, turnId: turnId, outcome: "completed", usage: TurnUsage(contextTokens: 98_400),
            contextWindowTokens: 128_000))))
        return script
    }
}
