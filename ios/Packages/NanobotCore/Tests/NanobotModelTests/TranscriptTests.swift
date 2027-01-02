import CoreGraphics
import Foundation
import NanobotProtocol
import Testing
@testable import NanobotModel

private func events(_ json: String) throws -> [InboundEvent] {
    try Wire.decoder.decode([InboundEvent].self, from: Data(json.utf8))
}

private func contents(_ transcript: Transcript) -> [TranscriptRow.Content] {
    transcript.visibleRows.map(\.content)
}

@Suite struct TranscriptTests {
    @Test func streamsAnswerAndIgnoresRepeatedFinalMessage() throws {
        var transcript = Transcript()
        transcript.appendLocalUser("hi", turnId: "t")
        for event in try events("""
            [{"event":"message_accepted","chat_id":"c","turn_id":"t"},
             {"event":"delta","chat_id":"c","turn_id":"t","text":"Hel"},
             {"event":"delta","chat_id":"c","turn_id":"t","text":"lo"}]
            """) {
            transcript.apply(event)
        }
        #expect(transcript.isStreamingAnswer)
        transcript.apply(.streamEnd(StreamEnd(chatId: "c", turnId: "t")))
        transcript.apply(.message(AgentMessage(chatId: "c", text: "Hello", turnId: "t")))
        #expect(transcript.isWorking)
        #expect(contents(transcript) == [.user("hi"), .assistant("Hello")])
        transcript.apply(.turnEnd(TurnEnd(chatId: "c", turnId: "t")))
        #expect(!transcript.isWorking)
    }

    @Test func mergesToolPhasesByCallIdIntoOneActivityRow() throws {
        let transcript = Transcript(history: try events("""
            [{"event":"user_message","chat_id":"c","turn_id":"t","text":"list","starts_turn":true},
             {"event":"message","chat_id":"c","turn_id":"t","text":"","kind":"tool_hint",
              "tool_events":[{"phase":"start","call_id":"1","name":"exec","arguments":{"command":"ls"}},
                             {"phase":"start","call_id":"2","name":"read_file","arguments":{"path":"a.txt"}}]},
             {"event":"message","chat_id":"c","turn_id":"t","text":"","kind":"tool_hint",
              "tool_events":[{"phase":"end","call_id":"1","name":"exec","result":{"output":"a.txt"}},
                             {"phase":"error","call_id":"2","name":"read_file","error":"denied"}]},
             {"event":"stream_end","chat_id":"c","turn_id":"t","text":"Done"},
             {"event":"turn_end","chat_id":"c","turn_id":"t","outcome":"completed"}]
            """))
        let rows = contents(transcript)
        #expect(rows.count == 3)
        guard case .activity(let calls, _) = rows[1] else {
            Issue.record("expected activity, got \(rows[1])")
            return
        }
        #expect(calls.map(\.state) == [.done, .failed])
        #expect(calls[0].label == "Ran")
        #expect(calls[0].detail == "ls")
        #expect(calls[0].output == "a.txt")
        #expect(calls[1].detail == "denied")
        #expect(rows[2] == .assistant("Done"))
        #expect(!transcript.isWorking)
    }

    @Test func keepsAPhotoSentWithoutText() throws {
        let transcript = Transcript(history: try events("""
            [{"event":"user_message","chat_id":"c","turn_id":"t","text":"","starts_turn":true,
              "media_urls":[{"kind":"image","name":"cat.png","url":"/api/media/s/cat#nb-size=1200x800"}]}]
            """))
        #expect(contents(transcript) == [.user("")])
        #expect(transcript.visibleRows.first?.attachments == [
            MediaAttachment(kind: .image, name: "cat.png", source: "/api/media/s/cat#nb-size=1200x800"),
        ])
        #expect(transcript.visibleRows.first?.attachments.first?.size == CGSize(width: 1200, height: 800))
    }

    @Test func showsMediaTheAgentSendsWithoutText() throws {
        var transcript = Transcript()
        // Live items carry no kind; the name tells it, as in the WebUI.
        for event in try events("""
            [{"event":"message","chat_id":"c","turn_id":"t","text":"","media":["/m/plot.png","/m/report.pdf"],
              "media_urls":[{"url":"/api/media/s/plot","name":"plot.png"},{"url":"/api/media/s/report","name":"report.pdf"}]}]
            """) { transcript.apply(event) }
        #expect(transcript.visibleRows.map(\.attachments) == [[
            MediaAttachment(kind: .image, name: "plot.png", source: "/api/media/s/plot"),
            MediaAttachment(kind: .file, name: "report.pdf", source: "/api/media/s/report"),
        ]])
    }

    @Test func aFinalMessageAddsItsMediaToTheStreamedAnswer() throws {
        var transcript = Transcript()
        for event in try events("""
            [{"event":"delta","chat_id":"c","turn_id":"t","text":"Here it is"},
             {"event":"stream_end","chat_id":"c","turn_id":"t"},
             {"event":"message","chat_id":"c","turn_id":"t","text":"Here it is","media_urls":[{"url":"/api/media/s/a","name":"a.png"}]}]
            """) { transcript.apply(event) }
        #expect(contents(transcript) == [.assistant("Here it is")])
        #expect(transcript.visibleRows.first?.attachments.map(\.name) == ["a.png"])
    }

    @Test func mediaSentMidAnswerLeavesTheAnswerAlone() throws {
        var transcript = Transcript()
        for event in try events("""
            [{"event":"delta","chat_id":"c","turn_id":"t","text":"Working on it"},
             {"event":"message","chat_id":"c","turn_id":"t","text":"","media_urls":[{"url":"/api/media/s/a","name":"a.png"}]}]
            """) { transcript.apply(event) }
        #expect(contents(transcript) == [.assistant("Working on it"), .assistant("")])
        #expect(transcript.visibleRows.last?.attachments.map(\.name) == ["a.png"])
    }

    @Test func settlesCallsStillRunningWhenTheTurnEnds() {
        var transcript = Transcript()
        transcript.apply(.message(AgentMessage(
            chatId: "c", text: "", kind: "tool_hint",
            toolEvents: [ToolEvent(phase: "start", callId: "1", name: "exec")], turnId: "t")))
        transcript.apply(.turnEnd(TurnEnd(chatId: "c", turnId: "t", outcome: "cancelled")))
        guard case .activity(let calls, _) = transcript.rows[0].content else {
            Issue.record("expected activity")
            return
        }
        #expect(calls.map(\.state) == [.failed])
        #expect(!transcript.isWorking)
    }

    @Test func showsModelFailureAsNotice() throws {
        let transcript = Transcript(history: try events("""
            [{"event":"user_message","chat_id":"c","turn_id":"t","text":"hi","starts_turn":true},
             {"event":"stream_end","chat_id":"c","turn_id":"t"},
             {"event":"turn_end","chat_id":"c","turn_id":"t","outcome":"failed","failure_kind":"model",
              "failure_error_kind":"rate_limit"}]
            """))
        #expect(contents(transcript) == [
            .user("hi"),
            .notice(
                "Model provider rate limit reached. Check the provider configuration or service status, then try again.",
                isFailure: true),
        ])
    }

    @Test func showsContextWindowFailureWithTheTUIsCopy() throws {
        let transcript = Transcript(history: try events("""
            [{"event":"user_message","chat_id":"c","turn_id":"t","text":"hi","starts_turn":true},
             {"event":"turn_end","chat_id":"c","turn_id":"t","outcome":"failed","failure_kind":"model",
              "failure_error_kind":"context_window_exceeded"}]
            """))
        #expect(contents(transcript).last == .notice(
            "This request exceeds the model's context window. Shorten your input or start a new session with /new.",
            isFailure: true))
    }

    @Test func doesNotRepeatOwnPromptEchoedByAnotherClient() {
        var transcript = Transcript()
        transcript.appendLocalUser("hi", turnId: "t")
        transcript.apply(.userMessage(UserMessage(chatId: "c", text: "hi", turnId: "t", startsTurn: true)))
        transcript.apply(.userMessage(UserMessage(chatId: "c", text: "from laptop", turnId: "u", startsTurn: true)))
        #expect(contents(transcript) == [.user("hi"), .user("from laptop")])
        transcript.discardLocalUser(turnId: "t")
        #expect(contents(transcript) == [.user("from laptop")])
    }

    @Test func closesReasoningWhenTheAnswerStarts() {
        var transcript = Transcript()
        transcript.apply(.reasoningDelta(TextChunk(chatId: "c", text: "Let me ", turnId: "t")))
        transcript.apply(.reasoningDelta(TextChunk(chatId: "c", text: "check.", turnId: "t")))
        #expect(contents(transcript) == [.reasoning("Let me check.", isStreaming: true)])
        transcript.apply(.delta(TextChunk(chatId: "c", text: "Answer", turnId: "t")))
        #expect(contents(transcript) == [.reasoning("Let me check.", isStreaming: false), .assistant("Answer")])
    }

    /// One turn as the gateway saves it: chunks are not saved, their `*_end` carries the text.
    private static let savedTurn = """
        [{"event":"user_message","chat_id":"c","turn_id":"t","turn_seq":1,"text":"hi","starts_turn":true},
         {"event":"reasoning_end","chat_id":"c","turn_id":"t","turn_seq":3,"text":"Plan","text_from_seq":2},
         {"event":"file_edit","chat_id":"c","turn_id":"t","turn_seq":4,"edits":[{"path":"a.txt","added":1,"deleted":0}]},
         {"event":"stream_end","chat_id":"c","turn_id":"t","turn_seq":7,"stream_id":"s","text":"Hello world","text_from_seq":5},
         {"event":"turn_end","chat_id":"c","turn_id":"t","turn_seq":8,"outcome":"completed"}]
        """

    @Test func restoresSavedReasoningAndAnswers() throws {
        let transcript = Transcript(history: try events(Self.savedTurn))
        #expect(contents(transcript) == [
            .user("hi"), .reasoning("Plan", isStreaming: false),
            .fileEdits([FileEdit(path: "a.txt", added: 1, deleted: 0)]), .assistant("Hello world"),
        ])
    }

    @Test func recognizesLiveRepeatsOfItsHistoryPage() throws {
        let transcript = Transcript(history: try events(Self.savedTurn))
        for repeated in try events("""
            [{"event":"delta","chat_id":"c","turn_id":"t","turn_seq":5,"stream_id":"s","text":"Hello "},
             {"event":"delta","chat_id":"c","turn_id":"t","turn_seq":6,"stream_id":"s","text":"world"},
             {"event":"stream_end","chat_id":"c","turn_id":"t","turn_seq":7,"stream_id":"s","text_from_seq":5},
             {"event":"file_edit","chat_id":"c","turn_id":"t","turn_seq":4,"edits":[{"path":"a.txt"}]},
             {"event":"goal_status","chat_id":"c","status":"running","turn_id":"t"},
             {"event":"turn_end","chat_id":"c","turn_id":"t","turn_seq":8}]
            """) {
            #expect(transcript.represents(repeated), "\(repeated)")
        }
        for fresh in try events("""
            [{"event":"user_message","chat_id":"c","turn_id":"u","turn_seq":1,"text":"again"},
             {"event":"delta","chat_id":"c","turn_id":"u","turn_seq":2,"stream_id":"s2","text":"Sure"},
             {"event":"message_accepted","chat_id":"c","turn_id":"u","starts_turn":true}]
            """) {
            #expect(!transcript.represents(fresh), "\(fresh)")
        }
    }

    @Test func flagsAStreamWhoseStartItMissed() throws {
        var joinedLate = Transcript(history: [], activeTurnId: "t")
        for event in try events("""
            [{"event":"delta","chat_id":"c","turn_id":"t","turn_seq":6,"stream_id":"s","text":"world."},
             {"event":"stream_end","chat_id":"c","turn_id":"t","turn_seq":7,"stream_id":"s","text_from_seq":5}]
            """) {
            joinedLate.apply(event)
        }
        #expect(joinedLate.missedText)

        var sawAll = Transcript(history: [], activeTurnId: "t")
        for event in try events("""
            [{"event":"delta","chat_id":"c","turn_id":"t","turn_seq":5,"stream_id":"s","text":"Hello "},
             {"event":"delta","chat_id":"c","turn_id":"t","turn_seq":6,"stream_id":"s","text":"world."},
             {"event":"stream_end","chat_id":"c","turn_id":"t","turn_seq":7,"stream_id":"s","text_from_seq":5}]
            """) {
            sawAll.apply(event)
        }
        #expect(!sawAll.missedText)
        #expect(contents(sawAll) == [.assistant("Hello world.")])
        #expect(sawAll.openChunks.isEmpty, "an ended stream has nothing left to carry over")
    }

    @Test func keepsOpenStreamChunksForTheNextPage() {
        var transcript = Transcript(history: [], activeTurnId: "t")
        let chunk = InboundEvent.delta(TextChunk(chatId: "c", text: "Hel", turnId: "t", turnSeq: 4, streamId: "s"))
        transcript.apply(chunk)
        #expect(transcript.openChunks == [chunk])
    }

    private static func turn(_ id: String, answer: String = "Sure") -> [InboundEvent] {
        [.userMessage(UserMessage(chatId: "c", text: "ask \(id)", turnId: id)),
         .streamEnd(StreamEnd(chatId: "c", text: "\(answer) \(id)", turnId: id)),
         .turnEnd(TurnEnd(chatId: "c", turnId: id, outcome: "completed"))]
    }

    @Test func anEarlierPageGoesAboveWithoutTouchingWhatIsShown() throws {
        var transcript = Transcript(history: Self.turn("t3"))
        transcript.apply(.delta(TextChunk(chatId: "c", text: "Still ", turnId: "t4")))
        let shown = transcript.rows
        transcript.prepend(Transcript(history: Self.turn("t2")))
        transcript.prepend(Transcript(history: Self.turn("t1")))
        #expect(Array(transcript.rows.suffix(shown.count)) == shown)
        #expect(Set(transcript.rows.map(\.id)).count == transcript.rows.count)
        transcript.apply(.delta(TextChunk(chatId: "c", text: "writing", turnId: "t4")))
        #expect(contents(transcript) == [
            .user("ask t1"), .assistant("Sure t1"), .user("ask t2"), .assistant("Sure t2"), .user("ask t3"), .assistant("Sure t3"),
            .assistant("Still writing"),
        ])
        #expect(transcript.isWorking)
    }

    @Test func aToolRunCutBetweenPagesIsOneRowAgain() throws {
        func run(_ json: String) throws -> Transcript {
            Transcript(history: try events("""
                [{"event":"message","chat_id":"c","turn_id":"t","text":"","kind":"tool_hint","tool_events":[\(json)]}]
                """))
        }
        var transcript = try run("""
            {"phase":"end","call_id":"2","name":"exec","result":"ok"},{"phase":"end","call_id":"3","name":"exec"}
            """)
        let id = transcript.rows[0].id
        transcript.prepend(try run("""
            {"phase":"end","call_id":"1","name":"exec"},{"phase":"start","call_id":"2","name":"exec","arguments":{"command":"ls"}}
            """))
        #expect(transcript.rows.map(\.id) == [id])
        guard case .activity(let calls, _) = transcript.rows[0].content else { Issue.record("no activity"); return }
        #expect(calls.map(\.id) == ["1", "2", "3"])
        #expect(calls[1].arguments == ["command": "ls"])
        #expect(calls[1].result == "ok")
        #expect(calls.allSatisfy { $0.state == .done })
    }

    @Test func aNewerPageKeepsEarlierRowsAndTheIdsOfTheOnesItRepeats() throws {
        var shown = Transcript(history: Self.turn("t3"))
        shown.prepend(Transcript(history: Self.turn("t1") + Self.turn("t2")))
        shown.apply(.delta(TextChunk(chatId: "c", text: "Sure", turnId: "t4")))
        var page = Transcript(history: Self.turn("t3") + [.streamEnd(StreamEnd(chatId: "c", text: "Sure t4", turnId: "t4"))] + Self.turn("t5"))
        let met = page.replace(shown, keepingEarlier: true)
        #expect(met)
        #expect(contents(page) == [
            .user("ask t1"), .assistant("Sure t1"), .user("ask t2"), .assistant("Sure t2"), .user("ask t3"), .assistant("Sure t3"),
            .assistant("Sure t4"), .user("ask t5"), .assistant("Sure t5"),
        ])
        #expect(page.rows.prefix(shown.rows.count).map(\.id) == shown.rows.map(\.id))
        #expect(Set(page.rows.map(\.id)).count == page.rows.count)
        page.prepend(Transcript(history: Self.turn("t0")))
        #expect(Set(page.rows.map(\.id)).count == page.rows.count)
    }

    @Test func aNewerPageThatDoesNotReachWhatIsShownStandsAlone() throws {
        let shown = Transcript(history: Self.turn("t1"))
        var page = Transcript(history: Self.turn("t9"))
        let met = page.replace(shown, keepingEarlier: true)
        #expect(!met)
        #expect(contents(page) == [.user("ask t9"), .assistant("Sure t9")])
        #expect(Set(page.rows.map(\.id)).isDisjoint(with: shown.rows.map(\.id)))
    }

    @Test func onlyATurnMakesTheChatWork() {
        var transcript = Transcript()
        transcript.apply(.messageAccepted(MessageAccepted(chatId: "c", turnId: "h", startsTurn: false)))
        #expect(!transcript.isWorking, "commands such as /help run no turn")
        transcript.apply(.messageAccepted(MessageAccepted(chatId: "c", turnId: "s", startsTurn: false, activeTurnId: "t")))
        #expect(transcript.isWorking, "a turn already owns the chat")
    }

    @Test func withdrawsAPromptWhileReasoningStreams() {
        var transcript = Transcript()
        transcript.appendLocalUser("first", turnId: "a")
        transcript.apply(.reasoningDelta(TextChunk(chatId: "c", text: "Thinking", turnId: "a")))
        transcript.appendLocalUser("second", turnId: "b")
        transcript.apply(.reasoningDelta(TextChunk(chatId: "c", text: "More", turnId: "a")))
        transcript.discardLocalUser(turnId: "b")
        transcript.apply(.reasoningEnd(StreamEnd(chatId: "c", turnId: "a")))
        #expect(contents(transcript) == [
            .user("first"), .reasoning("Thinking", isStreaming: false), .reasoning("More", isStreaming: false),
        ])
    }
}

@Suite struct ActivityGraphTests {
    private func calls(_ batches: [String?]) -> [ToolCall] {
        batches.enumerated().map { ToolCall(id: "\($0.offset)", name: "exec", state: .done, batchId: $0.element) }
    }

    @Test func keepsSequentialCallsOnTheTrunk() {
        let graph = ActivityGraph(calls: calls([nil, "i1:b0", nil]))
        #expect(graph.laneCount == 1)
        #expect(graph.segments.map(\.lane) == [0, 0, 0])
    }

    @Test func fansParallelBatchOutAndJoinsAfterIt() {
        let graph = ActivityGraph(calls: calls([nil, "i1:b0", "i1:b0", "i1:b0", nil]))
        #expect(graph.laneCount == 3)
        #expect(graph.segments.map(\.lane) == [0, 0, 1, 2, 0])
        #expect(graph.segments[1].forks == [1, 2])
        #expect(graph.segments[2].passes == [1, 2])
        #expect(graph.segments[3].joins == [1, 2])
        #expect(graph.segments[4] == .init(lane: 0))
    }

    @Test func summarizesWhatARunDid() {
        let run = [
            ToolCall(id: "1", name: "exec", state: .done),
            ToolCall(id: "2", name: "read_file", state: .done),
            ToolCall(id: "3", name: "exec", state: .done),
            ToolCall(id: "4", name: "edit_file", state: .done),
        ]
        #expect(ToolCall.summary(of: run) == "Ran 2 commands, read a file, and edited a file")
        #expect(ToolCall.summary(of: [ToolCall(id: "1", name: "list_mcp_tools", state: .done)]) == "Used a tool")
    }

    @Test func sharesTheLastLaneBeyondTheCap() {
        let graph = ActivityGraph(calls: calls(Array(repeating: "b", count: 6)))
        #expect(graph.segments.map(\.lane) == [0, 1, 2, 3, 3, 3])
        #expect(graph.laneCount == ActivityGraph.maxSideLanes + 1)
    }
}

@Suite struct SessionTests {
    private static let now = Date(timeIntervalSince1970: 1_797_000_000)

    private static func topic(
        _ id: String, minutesAgo: Double, project: String = "", running: Bool = false, waiting: Bool = false,
        archived: Bool = false, title: String = ""
    ) -> SessionSummary {
        SessionSummary(
            key: "websocket:\(id)", chatId: id, title: title, preview: "about \(id)", lastActivity: now - minutesAgo * 60,
            isRunning: running, recovery: waiting ? RecoveryState(status: "awaiting_user", recoveryId: "r") : nil, archived: archived, projectPath: project)
    }

    @Test func arrangesTopicsLikeTheWebUIOverview() {
        let sidebar = SidebarState(document: .object([
            "pinned_keys": .array([.string("websocket:old")]),
            "title_overrides": .object(["websocket:new": .string("Renamed")]),
            "project_name_overrides": .object(["/code/app": .string("App")]),
        ]))
        let catalog = TopicCatalog(
            sessions: [
                Self.topic("new", minutesAgo: 1),
                Self.topic("old", minutesAgo: 600),
                Self.topic("busy", minutesAgo: 30, running: true),
                Self.topic("stuck", minutesAgo: 40, waiting: true),
                Self.topic("app", minutesAgo: 5, project: "/code/app/"),
                Self.topic("done", minutesAgo: 2, archived: true),
            ],
            sidebar: sidebar, automationCounts: ["websocket:old": 2], defaultProjectPath: "/home/workspace")
        #expect(catalog.open.map(\.id) == ["stuck", "busy", "old", "new", "app"])
        #expect(catalog.live.map(\.id) == ["stuck", "busy"])
        #expect(catalog.topic(for: "new")?.title == "Renamed")
        #expect(catalog.topic(for: "old")?.automationCount == 2)
        // Every project: live topics show only above the projects. The general project's running and
        // waiting topics put it first.
        let all = catalog.sections(in: .all)
        #expect(all.map(\.project.name) == ["Topics", "App"])
        #expect(all.map { $0.topics.map(\.id) } == [["old", "new"], ["app"]])
        #expect(all[0].archivedCount == 1)
        // One project: its live topics stay in it.
        #expect(catalog.sections(in: .project(TopicProject.generalId)).first?.topics.map(\.id) == ["stuck", "busy", "old", "new"])
        #expect(catalog.tabs(archived: false).map(\.name) == ["Topics", "App"])
        #expect(catalog.tabs(archived: true).map(\.name) == ["Topics"])
        #expect(catalog.archived(in: .all).map(\.id) == ["done"])
        #expect(catalog.sections(in: .all, matching: "Renamed").flatMap(\.topics).map(\.id) == ["new"])
    }

    @Test func ordersProjectsLikeTheWebUI() {
        let catalog = TopicCatalog(
            sessions: [
                // A pinned old topic sorts first in its project but does not make the project look old.
                Self.topic("pinned", minutesAgo: 900, project: "/code/api"),
                Self.topic("fresh", minutesAgo: 3, project: "/code/api"),
                Self.topic("app", minutesAgo: 5, project: "/code/app"),
                Self.topic("general", minutesAgo: 1),
            ],
            sidebar: SidebarState(document: .object(["pinned_keys": .array([.string("websocket:pinned")])])),
            automationCounts: [:], defaultProjectPath: "/home/workspace")
        // Without urgent topics, explicit projects come before the general one, newest first.
        #expect(catalog.sections(in: .all).map(\.project.name) == ["api", "app", "Topics"])
        let urgent = TopicCatalog(
            sessions: [Self.topic("app", minutesAgo: 5, project: "/code/app"), Self.topic("busy", minutesAgo: 60, running: true)],
            sidebar: SidebarState(), automationCounts: [:], defaultProjectPath: "/home/workspace")
        #expect(urgent.projects.map(\.project.name) == ["Topics", "app"])
    }

    @Test func pinsAndRenamesKeepTheRestOfTheSharedDocument() {
        let original = SidebarState(document: .object([
            "pinned_keys": .array([.string("a")]),
            "workbench": .object(["version": .number(1)]),
        ]))
        let changed = original.pinning("b", true).pinning("a", false).renaming("b", to: "  Plans ").renaming("c", to: " ")
        #expect(changed.pinnedKeys == ["b"])
        #expect(changed.titleOverrides == ["b": "Plans"])
        #expect(changed.document["workbench"] == .object(["version": .number(1)]))
        #expect(changed.renaming("b", to: "").titleOverrides.isEmpty)
    }

    @Test func titlesFallBackToAShortPreview() {
        let long = String(repeating: "word ", count: 20)
        #expect(TopicCatalog.title(of: SessionSummary(key: "k", chatId: "k", preview: "  two\nlines "), override: nil) == "two lines")
        #expect(TopicCatalog.title(of: SessionSummary(key: "k", chatId: "k", preview: long), override: nil).count == 58)
        #expect(TopicCatalog.title(of: SessionSummary(key: "k", chatId: "k"), override: nil) == "New topic")
    }

    @Test func formatsAgesAndElapsedTimeLikeTheWebUI() {
        let locale = Locale(identifier: "en_US")
        #expect(TopicAge.text(since: Self.now - 86_400 * 1.5, now: Self.now, locale: locale) == "yesterday")
        #expect(TopicAge.text(since: Self.now - 300, now: Self.now, locale: locale) == "5 min. ago")
        #expect(TopicAge.elapsed(since: Self.now - 187, now: Self.now) == "3m 07s")
        #expect(TopicAge.elapsed(since: Self.now - 3_960, now: Self.now) == "1h 6m")
    }

    @Test func suggestsCommandsOnlyWhileTypingOne() {
        let commands = [
            SlashCommand(command: "/stop", title: "Stop task", description: ""),
            SlashCommand(command: "/status", title: "Status", description: ""),
            SlashCommand(command: "/new", title: "New chat", description: ""),
        ]
        #expect(SlashCommand.suggestions(for: "/st", in: commands).map(\.command) == ["/stop", "/status"])
        #expect(SlashCommand.suggestions(for: "/stop now", in: commands).isEmpty)
        #expect(SlashCommand.suggestions(for: "hello", in: commands).isEmpty)
    }

    @Test func normalizesGatewayAddresses() {
        #expect(GatewayEndpoint.baseURL(from: " my-mac.tail.ts.net ")?.absoluteString == "https://my-mac.tail.ts.net")
        #expect(GatewayEndpoint.baseURL(from: "HTTP://127.0.0.1:8765/chat?x=1")?.absoluteString == "http://127.0.0.1:8765")
        #expect(GatewayEndpoint.baseURL(from: "ftp://host") == nil)
        #expect(GatewayEndpoint.baseURL(from: "") == nil)
    }

    /// The gateway echoes a prompt to other devices only; its answer to this one brings the saved files.
    @Test func aSentPhotoBecomesTheGatewaysCopyOnceItIsAccepted() {
        var transcript = Transcript()
        let local = MediaAttachment(kind: .image, name: "a.jpg", source: "draft:1")
        transcript.appendLocalUser("", attachments: [local], turnId: "t")
        #expect(transcript.visibleRows.map(\.attachments) == [[local]])

        transcript.apply(.messageAccepted(MessageAccepted(chatId: "c", turnId: "t", startsTurn: true)))
        #expect(transcript.rows[0].attachments == [local], "an answer without files changes nothing")
        let saved = MediaItem(kind: "image", name: "a.jpg", url: "/api/media/s/p#nb-size=4x3")
        transcript.apply(.messageAccepted(MessageAccepted(chatId: "c", turnId: "t", mediaUrls: [saved])))
        #expect(transcript.rows.count == 1)
        #expect(transcript.rows[0].attachments == [MediaAttachment(saved)])
    }
}
