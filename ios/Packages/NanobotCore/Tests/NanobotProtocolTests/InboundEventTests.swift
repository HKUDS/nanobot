import Foundation
import Testing
@testable import NanobotProtocol

private func event(_ json: String) throws -> InboundEvent {
    try InboundEvent.decode(Data(json.utf8))
}

private func frame(_ envelope: OutboundEnvelope) throws -> [String: Any] {
    try JSONSerialization.jsonObject(with: envelope.encoded()) as? [String: Any] ?? [:]
}

@Suite struct InboundEventTests {
    /// The same fixtures are proved against real Python projections in
    /// `tests/webui/test_notification_contract.py` and decoded by the WebUI tests.
    @Test func decodesSharedNotificationFixtures() throws {
        var root = URL(filePath: #filePath)
        while root.lastPathComponent != "ios" { root.deleteLastPathComponent() }
        let data = try Data(contentsOf: root.deletingLastPathComponent().appending(path: "packages/client-events/fixtures.json"))
        let events = try Wire.decoder.decode([InboundEvent].self, from: data)
        #expect(!events.isEmpty)
        for decoded in events {
            switch decoded {
            case .contextCompaction(let chatId, _, _, _), .recoveryState(let chatId, _), .retryStatus(let chatId, _, _):
                #expect(chatId == "chat")
            default:
                Issue.record("unexpected decoding \(decoded)")
            }
        }
        let recoveries = events.compactMap { if case .recoveryState(_, let state) = $0 { state } else { nil } }
        #expect(recoveries.map(\.needsDecision) == [false, true, true, false, true])
        #expect(recoveries[1].canContinue == false)
        #expect(recoveries[2] == RecoveryState(
            status: "awaiting_user", recoveryId: "r2", reason: "model_request_failed", failureErrorKind: "connection",
            replyPreserved: true))
        #expect(recoveries[0].isResuming)
    }

    @Test func readsARecoveryStateFromAReply() throws {
        let reply = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"status":"resuming","recovery_id":"r","attempts":1}"#.utf8))
        #expect(try RecoveryState(document: reply) == RecoveryState(status: "resuming", recoveryId: "r"))
    }

    @Test func decodesSharedListChanges() throws {
        let update = try event(#"{"event":"sidebar_state_updated","state":{"pinned_keys":["websocket:a"],"title_overrides":{"websocket:a":"Plans"}}}"#)
        guard case .sidebarStateUpdated(let state) = update else {
            Issue.record("decoded \(update)")
            return
        }
        // The document goes back to the gateway as it came, so its keys must stay snake_case.
        #expect(state["pinned_keys"] == .array([.string("websocket:a")]))
        #expect(try event(#"{"event":"sessions_changed"}"#) == .sessionsChanged)
    }

    @Test func decodesTurnLifecycle() throws {
        #expect(try event(#"{"event":"message_accepted","chat_id":"c","turn_id":"t","starts_turn":true}"#)
            == .messageAccepted(MessageAccepted(chatId: "c", turnId: "t", startsTurn: true)))
        // A command answered inline: accepted, but no turn runs.
        let command = try event(#"{"event":"message_accepted","chat_id":"c","turn_id":"h","starts_turn":false}"#)
        guard case .messageAccepted(let accepted) = command else { Issue.record("\(command)"); return }
        #expect(!accepted.runsTurn)
        #expect(try event(#"{"event":"goal_status","chat_id":"c","status":"running","turn_id":"t"}"#)
            == .goalStatus(chatId: "c", running: true, turnId: "t"))
        #expect(try event(#"{"event":"turn_model_updated","chat_id":"c","model_name":"anthropic/claude"}"#)
            == .turnModelUpdated(chatId: "c", modelName: "anthropic/claude"))
        let end = try event("""
            {"event":"turn_end","chat_id":"c","turn_id":"t","latency_ms":1816,"outcome":"failed",
             "failure_kind":"model","failure_error_kind":"unknown","usage":{"prompt_tokens":0}}
            """)
        #expect(end == .turnEnd(TurnEnd(
            chatId: "c", turnId: "t", outcome: "failed", failureKind: "model", failureErrorKind: "unknown",
            latencyMs: 1816, usage: TurnUsage())))
    }

    /// Shapes from a live gateway trace: every turn event carries its place in the turn.
    @Test func decodesTurnPositionsAndStreamBounds() throws {
        let delta = try event("""
            {"event":"delta","chat_id":"c","text":"Hel","stream_id":"websocket:c:1:0","turn_id":"t","turn_seq":4}
            """)
        #expect(delta == .delta(TextChunk(chatId: "c", text: "Hel", turnId: "t", turnSeq: 4, streamId: "websocket:c:1:0")))
        #expect(delta.position == TurnPosition(turnId: "t", turnSeq: 4))
        let end = try event("""
            {"event":"stream_end","chat_id":"c","stream_id":"websocket:c:1:0","response_sources":[],
             "turn_id":"t","turn_phase":"answer","turn_seq":6,"text_from_seq":4}
            """)
        #expect(end == .streamEnd(StreamEnd(chatId: "c", turnId: "t", turnSeq: 6, streamId: "websocket:c:1:0", textFromSeq: 4)))
        let reasoning = try event(#"{"event":"reasoning_end","chat_id":"c","text":"Plan","turn_id":"t","turn_seq":3}"#)
        #expect(reasoning == .reasoningEnd(StreamEnd(chatId: "c", text: "Plan", turnId: "t", turnSeq: 3)))
        let ended = try event(#"{"event":"turn_end","chat_id":"c","turn_id":"t","turn_seq":7,"outcome":"completed"}"#)
        #expect(ended.position == TurnPosition(turnId: "t", turnSeq: 7))
    }

    @Test func decodesTheNewChatItAskedFor() throws {
        #expect(try event(#"{"event":"attached","chat_id":"c","request_id":"r","live_turn_ids":[]}"#)
            == .attached(chatId: "c", requestId: "r"))
        #expect(try event(#"{"event":"attached","chat_id":"c"}"#) == .attached(chatId: "c", requestId: nil))
        #expect(try event(#"{"event":"error","detail":"command_unavailable","chat_id":"c","request_id":"r"}"#)
            == .error(chatId: "c", detail: "command_unavailable", turnId: nil, requestId: "r"))
        #expect(try frame(.newChat(requestId: "r"))["request_id"] as? String == "r")
        #expect(try frame(.newChat(requestId: "r"))["workspace_scope"] == nil, "the gateway's default")
        let scoped = try frame(.newChat(requestId: "r", scope: WorkspaceScope(projectPath: "/code", access: .full)))
        #expect(scoped["workspace_scope"] as? [String: String] == ["project_path": "/code", "access_mode": "full"])
    }

    @Test func decodesToolEventsFromProgressMessages() throws {
        let decoded = try event("""
            {"event":"message","chat_id":"c","text":"exec(\\"ls\\")","kind":"tool_hint","turn_id":"t",
             "tool_events":[{"version":1,"phase":"end","call_id":"call-1","batch_id":"i1:b0","name":"exec",
             "arguments":{"command":"ls","timeout":30},"result":{"output":"a\\nb","exit_code":0},
             "error":null,"files":[],"embeds":[]}]}
            """)
        guard case .message(let message) = decoded, let tool = message.toolEvents?.first else {
            Issue.record("expected a tool message")
            return
        }
        #expect(message.isActivity)
        #expect(tool.callId == "call-1")
        #expect(tool.batchId == "i1:b0")
        #expect(tool.arguments?["command"] == "ls")
        #expect(tool.result?["exit_code"] == .number(0))
    }

    @Test func decodesMutationResponses() throws {
        #expect(try event(#"{"event":"webui_response","request_id":"r","ok":true,"result":{"deleted":true}}"#)
            == .response(WebUIResponse(requestId: "r", ok: true, result: ["deleted": true], error: nil)))
        let failed = try event(#"{"event":"webui_response","request_id":"r","ok":false,"error":{"status":404,"message":"gone"}}"#)
        #expect(failed == .response(WebUIResponse(requestId: "r", ok: false, result: nil, error: .init(status: 404, message: "gone"))))
    }

    @Test func toleratesEventsThisClientDoesNotRender() throws {
        #expect(try event(#"{"event":"goal_state","chat_id":"c","goal_state":{"active":false}}"#) == .unknown("goal_state"))
    }

    @Test func rejectsKnownEventsMissingRequiredFields() {
        #expect(throws: DecodingError.self) { try event(#"{"event":"delta","chat_id":"c"}"#) }
    }

    @Test func addsLocaleOnlyToSlashCommands() throws {
        #expect(try frame(.message(chatId: "c", content: " /stop", turnId: "t", locale: "en"))["locale"] as? String == "en")
        let plain = try frame(.message(chatId: "c", content: "hello", turnId: "t", locale: "en"))
        #expect(plain["locale"] == nil)
        #expect(plain["webui"] as? Bool == true)
    }

    @Test func encodesMutationRequests() throws {
        let request = try frame(.request(requestId: "r", action: "session.delete", payload: ["key": "websocket:c"]))
        #expect(request["type"] as? String == "webui_request")
        #expect(request["action"] as? String == "session.delete")
        #expect((request["payload"] as? [String: Any])?["key"] as? String == "websocket:c")
    }

    @Test func tellsHiddenCommandsFromTurns() throws {
        let reply = try event("""
            {"event":"message","chat_id":"c","text":"Switched","turn_id":"webui-system:1","turn_seq":2,
             "command_result":{"command":"/model","switched_preset":"fast"}}
            """)
        #expect(reply.isHiddenCommand)
        guard case .message(let message) = reply else { return #expect(Bool(false)) }
        #expect(message.commandResult?.switchedPreset == "fast")
        #expect(try event(#"{"event":"turn_end","chat_id":"c","turn_id":"webui-system:1"}"#).isHiddenCommand)
        #expect(try event(#"{"event":"message_accepted","chat_id":"c","turn_id":"webui-system:1"}"#).isHiddenCommand)
        #expect(try event(#"{"event":"error","chat_id":"c","turn_id":"webui-system:1","detail":"no"}"#).isHiddenCommand)
        #expect(try !event(#"{"event":"turn_end","chat_id":"c","turn_id":"t"}"#).isHiddenCommand)
        #expect(try !event(#"{"event":"sessions_changed"}"#).isHiddenCommand)
    }

    @Test func readsHowFullTheContextIs() throws {
        guard case .turnEnd(let end) = try event("""
            {"event":"turn_end","chat_id":"c","turn_id":"t","usage":{"context_tokens":1200,"prompt_tokens":3000},
             "context_window_tokens":128000}
            """) else { return #expect(Bool(false)) }
        #expect(end.usage?.contextTokens == 1200)
        #expect(end.contextWindowTokens == 128_000)
        #expect(try event("""
            {"event":"model_request","chat_id":"c","turn_id":"t","request_id":"r","run_id":"x","sequence":1,"phase":"started",
             "request_usage":null,"round_usages":[]}
            """) == .modelRequest(ModelRequest(chatId: "c", turnId: "t")))
    }

    @Test func aMessageBringsOnlyTheSettingsThatChanged() throws {
        let plain = OutboundEnvelope.message(chatId: "c", content: "hi", turnId: "t", locale: nil)
        #expect(plain.frame["model_options"] == nil)
        #expect(plain.frame["workspace_scope"] == nil)
        let changed = OutboundEnvelope.message(
            chatId: "c", content: "hi", turnId: "t", locale: nil, options: ModelOptions(reasoningEffort: "high"),
            scope: WorkspaceScope(projectPath: "/code", access: .full))
        #expect(changed.frame["model_options"] == ["reasoning_effort": "high", "codex_fast_mode": .null])
        #expect(changed.frame["workspace_scope"] == ["project_path": "/code", "access_mode": "full"])
        #expect(try frame(.setWorkspaceScope(chatId: "c", scope: WorkspaceScope(projectPath: "/code", access: .restricted)))["type"]
            as? String == "set_workspace_scope")
    }

    @Test func readyNamesWhereToUploadUnlessTheClientMayNot() throws {
        #expect(try InboundEvent.decode(Data(#"{"event":"ready","chat_id":"c","upload":{"path":"/api/attachments","token":"t"}}"#.utf8))
            == .ready(chatId: "c", upload: UploadTarget(path: "/api/attachments", token: "t")))
        #expect(try InboundEvent.decode(Data(#"{"event":"ready","chat_id":"c"}"#.utf8)) == .ready(chatId: "c"))
    }

    @Test func aMessageNamesItsUploads() throws {
        let plain = OutboundEnvelope.message(chatId: "c", content: "hi", turnId: "t", locale: nil)
        #expect(plain.frame["media"] == nil)
        let photo = OutboundEnvelope.message(
            chatId: "c", content: "", turnId: "t", locale: nil, media: [UploadedFile(reference: "r", name: "a.jpg")])
        #expect(photo.frame["media"] == [["reference": "r", "name": "a.jpg"]])
    }
}
