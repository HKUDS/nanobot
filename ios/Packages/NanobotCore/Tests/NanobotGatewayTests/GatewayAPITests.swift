import Foundation
import NanobotModel
import Testing
@testable import NanobotGateway

@Suite struct GatewayAPITests {
    @Test func appendsSingleUseTokenAndClientToBootstrapSocketURL() throws {
        let data = Data(#"{"ws_url":"wss://gateway.example.ts.net/","token":"tok","api_token":"api","model_name":"m"}"#.utf8)
        let credentials = try GatewayAPI.credentials(from: data, clientId: "ios-1")
        #expect(credentials.webSocketURL.absoluteString == "wss://gateway.example.ts.net/?token=tok&client_id=ios-1")
        #expect(credentials.apiToken == "api")
        #expect(credentials.modelName == "m")
    }

    @Test func rejectsNonWebSocketBootstrapURL() {
        let data = Data(#"{"ws_url":"https://gateway.example.ts.net/","token":"tok"}"#.utf8)
        #expect(throws: GatewayError.invalidResponse("ws_url")) {
            try GatewayAPI.credentials(from: data, clientId: "ios-1")
        }
    }

    @Test func listsWebSocketChatsWithTheirProjectAndArchive() throws {
        let data = Data("""
            {"sessions":[
              {"key":"websocket:a","title":"","preview":"hello","created_at":"2026-12-17T20:08:12.844402",
               "updated_at":"2026-12-17T20:24:08.557000","run_started_at":null,"archived":false,
               "recovery_state":{"status":"awaiting_user"},
               "workspace_scope":{"project_path":"/code/app","project_name":"app"},"handle":{"id":"h1","name":"peti"}},
              {"key":"websocket:b","title":"Old","created_at":"2026-12-13T15:17:53Z","archived":true},
              {"key":"telegram:42","title":"Elsewhere"},
              {"key":"websocket:c","title":"Busy","run_started_at":1797024102.8}
            ]}
            """.utf8)
        let sessions = try GatewayAPI.sessions(from: data)
        #expect(sessions.map(\.chatId) == ["a", "b", "c"])
        #expect(sessions[0].preview == "hello")
        #expect(sessions[0].needsAttention)
        #expect(sessions[0].projectPath == "/code/app")
        #expect(sessions[0].handle == "peti")
        #expect(sessions.map(\.archived) == [false, true, false])
        #expect(sessions.map(\.isRunning) == [false, false, true])
        #expect(sessions[2].runStartedAt == Date(timeIntervalSince1970: 1797024102.8))
        // Zone-less times are the gateway's local time, as the WebUI reads them.
        let local = DateComponents(
            calendar: Calendar(identifier: .gregorian), timeZone: .current,
            year: 2026, month: 12, day: 17, hour: 20, minute: 24, second: 8).date!
        #expect(abs(sessions[0].lastActivity!.timeIntervalSince(local) - 0.557) < 0.001)
        #expect(sessions[1].lastActivity == Date(timeIntervalSince1970: 1797175073))
    }

    @Test func decodesEventHistoryPages() throws {
        let data = Data("""
            {"schemaVersion":3,"projection":"events","page":{"has_more_before":true},"active_turn_id":"t","events":[
              {"event":"user_message","chat_id":"a","turn_id":"t","text":"hi","starts_turn":true},
              {"event":"stream_end","chat_id":"a","turn_id":"t","text":"hello"}
            ]}
            """.utf8)
        let page = try GatewayAPI.historyPage(from: data)
        #expect(page.hasMoreBefore)
        #expect(page.events.count == 2)
        #expect(Transcript(history: page.events, activeTurnId: page.activeTurnId).isWorking)
    }

    @Test func decodesTheCommandPalette() throws {
        let data = Data("""
            {"commands":[{"command":"/stop","title":"Stop task","description":"Stop the active task in this chat.",
              "icon":"square","arg_hint":"","lifecycle":"stop_active_turn","accepts_args":false},
             {"command":"/goal","title":"Goal","description":"Work toward a goal.","arg_hint":"<task>","accepts_args":true,
              "lifecycle":"agent_turn_with_args"}]}
            """.utf8)
        let commands = try GatewayAPI.commands(from: data)
        #expect(commands.map(\.command) == ["/stop", "/goal"])
        #expect(commands[0].lifecycle == "stop_active_turn")
        #expect(commands[1].argumentHint == "<task>")
        #expect(commands[1].acceptsArguments)
    }

    @Test func treatsAChatAlreadyGoneAsDeletedButNotOneAutomationsKeep() throws {
        try LiveGateway.checkDeleted(["deleted": true])
        try LiveGateway.checkDeleted(["deleted": false])
        #expect(throws: GatewayError.self) {
            try LiveGateway.checkDeleted(["deleted": false, "blocked_by_automations": true, "automations": []])
        }
    }
}
