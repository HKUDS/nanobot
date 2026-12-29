import Foundation
import NanobotModel
import NanobotProtocol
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
               "recovery_state":{"status":"awaiting_user","recovery_id":"r","reason":"loop_guard","attempts":1},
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
        #expect(sessions[0].recovery == RecoveryState(status: "awaiting_user", recoveryId: "r", reason: "loop_guard"))
        #expect(sessions[1].recovery == nil)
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

    @Test func readsATopicsModelAndAccess() throws {
        let sessions = try GatewayAPI.sessions(from: Data("""
            {"sessions":[
              {"key":"websocket:a","model_preset":"fast","model_options":{"reasoning_effort":"high","codex_fast_mode":"ultrafast"},
               "workspace_scope":{"project_path":"/code","project_name":"code","access_mode":"restricted","restrict_to_workspace":true}},
              {"key":"websocket:b","model_preset":null,"model_options":{"reasoning_effort":null,"codex_fast_mode":null},
               "workspace_scope":{"project_path":"/code","access_mode":"full"}},
              {"key":"websocket:c"}
            ]}
            """.utf8))
        #expect(sessions.map(\.modelPreset) == ["fast", nil, nil])
        #expect(sessions[0].modelOptions == ModelOptions(reasoningEffort: "high", codexFastMode: "ultrafast"))
        #expect(sessions[1].modelOptions == ModelOptions())
        #expect(sessions.map(\.access) == [.restricted, .full, nil])
    }

    @Test func readsPresetsInTheirCallOrder() throws {
        let settings = try GatewayAPI.modelSettings(from: Data("""
            {"agent":{"model_preset":"b"},"model_call_order":["b","a"],
             "providers":[{"name":"p","configured":true,"model_catalog":"openai_models"},
                          {"name":"q","configured":true,"model_catalog":"unsupported"}],
             "model_presets":[
              {"name":"default","is_default":true,"model":"v/plain","provider":"auto","resolved_provider":"q",
               "reasoning_effort":null,"model_options":{"reasoning_effort":{"default":null,"values":["low"]}}},
              {"name":"a","is_default":false,"model":"v/a","provider":"p","resolved_provider":"p",
               "reasoning_effort":"high","model_options":{"reasoning_effort":{"default":"high","values":["low","high"]}}},
              {"name":"b","is_default":false,"model":"v/b","provider":"p","resolved_provider":"p",
               "reasoning_effort":"high","model_options":{"reasoning_effort":{"default":"high","values":[]}}}
            ]}
            """.utf8))
        #expect(settings.presets.map(\.name) == ["b", "a", "default"])
        #expect(settings.presets.map(\.hasCatalog) == [false, true, false])
        #expect(settings.presets[1].efforts == ["low", "high"])
        #expect(settings.preset(named: "gone")?.name == "b")
        #expect(settings.choices(using: settings.presets[2]).map(\.title) == ["Default", "b", "a"])
    }

    @Test func findsAModelsLevelsInItsProvidersList() throws {
        let plain = Data(#"{"provider":"p","models":[{"id":"v/a","reasoning_efforts":["low"]},{"id":"v/b"}]}"#.utf8)
        #expect(try GatewayAPI.efforts(of: "v/a", from: plain) == ["low"])
        #expect(try GatewayAPI.efforts(of: "v/b", from: plain) == nil)
        let codex = Data(#"{"provider":"openai_codex","models":[{"id":"gpt-x","reasoning_efforts":["high"]}]}"#.utf8)
        #expect(try GatewayAPI.efforts(of: "openai-codex/GPT-X", from: codex) == ["high"])
    }

    @Test func decodesEventHistoryPages() throws {
        let data = Data("""
            {"schemaVersion":3,"projection":"events","page":{"has_more_before":true,"before_cursor":"eyJiIjoxfQ",
             "history_generation":"g1","record_range":{"turn":4,"start":12,"end":80}},"active_turn_id":"t","events":[
              {"event":"user_message","chat_id":"a","turn_id":"t","text":"hi","starts_turn":true},
              {"event":"stream_end","chat_id":"a","turn_id":"t","text":"hello"}
            ]}
            """.utf8)
        let page = try GatewayAPI.historyPage(from: data)
        #expect(page.beforeCursor == "eyJiIjoxfQ")
        #expect(page.startsMidTurn)
        #expect(page.generation == "g1")
        #expect(page.events.count == 2)
        #expect(Transcript(history: page.events, activeTurnId: page.activeTurnId).isWorking)
    }

    @Test func asksForTheNewestPageOrTheOneBeforeACursor() {
        #expect(GatewayAPI.historyPath(chatId: "a-1", before: nil)
            == "/api/sessions/websocket%3Aa%2D1/webui-thread?limit=120&direction=latest")
        #expect(GatewayAPI.historyPath(chatId: "a-1", before: "eyJ_-")
            == "/api/sessions/websocket%3Aa%2D1/webui-thread?limit=120&before=eyJ%5F%2D")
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

    @Test func resolvesSignedPathsAgainstTheGatewayAndWebAddressesAsTheyAre() throws {
        let endpoint = GatewayEndpoint(baseURL: try #require(URL(string: "https://mac.example.ts.net:8443")), credential: .password("s"), clientId: "c")
        func url(_ source: String) -> String? { GatewayAPI.mediaURL(source, on: endpoint)?.absoluteString }
        #expect(url("/api/media/sig/payload#nb-size=10x20") == "https://mac.example.ts.net:8443/api/media/sig/payload")
        #expect(url("https://example.com/a.png?v=1") == "https://example.com/a.png?v=1")
        for source in ["/api/sessions", "//evil.example/api/media/a/b", "file:///etc/hosts", "data:image/png;base64,AA", ""] {
            #expect(url(source) == nil, "\(source)")
        }
    }

    @Test func takesTheGatewaysAttachmentLimitsAndFallsBackToItsDefaults() throws {
        func limits(_ json: String) throws -> AttachmentLimits {
            try GatewayAPI.credentials(from: Data(json.utf8), clientId: "c").attachmentLimits
        }
        #expect(try limits(#"{"ws_url":"wss://g.example/"}"#) == AttachmentLimits())
        #expect(try limits("""
            {"ws_url":"wss://g.example/","limits":{"message":{"max_text_bytes":65536},
             "attachments":{"max_count":2,"max_file_bytes":1000,"max_total_bytes":1500}}}
            """) == AttachmentLimits(count: 2, fileBytes: 1_000, totalBytes: 1_500))
    }

    @Test func readsAnUploadsReferenceOrTheGatewaysReason() throws {
        #expect(try GatewayAPI.reference(from: Data(#"{"reference":"r"}"#.utf8), status: 201) == "r")
        #expect(throws: GatewayError.rejected("Unsupported attachment MIME")) {
            try GatewayAPI.reference(from: Data(#"{"error":"Unsupported attachment MIME"}"#.utf8), status: 400)
        }
        #expect(throws: GatewayError.notConnected) { try GatewayAPI.reference(from: Data(), status: 401) }
        #expect(throws: GatewayError.http(502)) { try GatewayAPI.reference(from: Data("bad gateway".utf8), status: 502) }
    }
}
