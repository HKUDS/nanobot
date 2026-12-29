import NanobotModel
import NanobotProtocol
import Testing

@Suite struct ModelSettingsTests {
    @Test func offersLevelsInOrderWithTheModelsOwnChoiceLast() throws {
        let preset = ModelPreset(name: "p", model: "m", efforts: ["max", "low", "ultra", "none"])
        let thinking = try #require(Thinking(preset: preset, options: ModelOptions()))
        #expect(thinking.selected == nil)
        #expect(thinking.values == ["none", "low", "max", "ultra", nil])
        #expect(thinking.values.map(thinking.name) == ["Off", "Light", "Maximum", "Ultra", "Auto"])
    }

    @Test func keepsAPresetsLevelEvenIfItsModelDoesNotNameIt() throws {
        let fixed = ModelPreset(name: "p", model: "m", effort: "high")
        let thinking = try #require(Thinking(preset: fixed, options: ModelOptions()))
        #expect(thinking.values == ["high"])
        #expect(!thinking.canChange)
        #expect(Thinking(preset: ModelPreset(name: "p", model: "m"), options: ModelOptions()) == nil)
        let changed = try #require(Thinking(
            preset: ModelPreset(name: "p", model: "m", effort: "low", efforts: ["low", "high"]),
            options: ModelOptions(reasoningEffort: "high")))
        #expect(changed.selected == "high")
        #expect(changed.values == ["low", "high"])
    }

    private func turnEnd(_ turnId: String, _ tokens: Int?) -> InboundEvent {
        .turnEnd(TurnEnd(
            chatId: "c", turnId: turnId, outcome: "completed", usage: TurnUsage(contextTokens: tokens), contextWindowTokens: 100))
    }

    @Test func followsTheContextThroughTurnsRequestsAndCompactions() {
        var transcript = Transcript(history: [turnEnd("a", 40), turnEnd("b", nil)])
        #expect(transcript.context == ContextUsage(tokens: 40, window: 100))
        transcript.apply(.modelRequest(ModelRequest(
            chatId: "c", turnId: "d", usage: TurnUsage(contextTokens: 90), contextWindowTokens: 100)))
        #expect(transcript.context?.tokens == 90)
        transcript.apply(.contextCompaction(
            chatId: "c", compactionId: "1", phase: "succeeded",
            snapshot: ContextSnapshot(estimatedTokens: 12, contextWindowTokens: 100)))
        #expect(transcript.context == ContextUsage(tokens: 12, window: 100, isEstimate: true))
        transcript.apply(.contextCompaction(chatId: "c", compactionId: "2", phase: "succeeded"))
        #expect(transcript.context == nil)
        // What an older page says is out of date.
        transcript.prepend(Transcript(history: [turnEnd("0", 70)]))
        #expect(transcript.context == nil)
    }

    /// A page leaves out the running turn's requests, so refreshing must not turn the meter back.
    @Test func aRefreshKeepsWhatTheRunningTurnSaid() {
        let page: [InboundEvent] = [turnEnd("a", 40), .userMessage(UserMessage(chatId: "c", text: "go", turnId: "b"))]
        var shown = Transcript(history: page, activeTurnId: "b")
        shown.apply(.modelRequest(ModelRequest(
            chatId: "c", turnId: "b", usage: TurnUsage(contextTokens: 60), contextWindowTokens: 100)))
        var refreshed = Transcript(history: page, activeTurnId: "b")
        _ = refreshed.replace(shown, keepingEarlier: true)
        #expect(refreshed.context?.tokens == 60)
        var finished = Transcript(history: page + [turnEnd("b", 65)])
        _ = finished.replace(shown, keepingEarlier: true)
        #expect(finished.context?.tokens == 65)
    }
}
