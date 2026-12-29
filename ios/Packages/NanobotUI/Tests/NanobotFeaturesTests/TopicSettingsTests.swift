import Foundation
import NanobotModel
import NanobotProtocol
import Testing
@testable import NanobotFeatures

@MainActor
@Suite struct TopicSettingsTests {
    private let gateway = FakeGateway()

    init() {
        gateway.models = ModelSettings(presets: [
            ModelPreset(name: "default", model: "vendor/plain", isDefault: true),
            ModelPreset(name: "fast", model: "vendor/fast", provider: "p", effort: "low", efforts: ["low", "high"], hasCatalog: true),
            ModelPreset(name: "smart", model: "vendor/smart", provider: "p", efforts: ["low", "high"]),
        ], defaultPreset: "smart")
        gateway.defaultScopeListed = WorkspaceScope(projectPath: "/work", access: .restricted)
        gateway.listed = [topic()]
    }

    private func topic(
        preset: String? = nil, effort: String? = nil, access: AccessMode = .restricted
    ) -> SessionSummary {
        SessionSummary(
            key: "websocket:c", chatId: "c", projectPath: "/code", access: access, modelPreset: preset,
            modelOptions: ModelOptions(reasoningEffort: effort))
    }

    private func open() async -> (Workspace, ChatStore) {
        let workspace = Workspace(gateway: gateway)
        await workspace.models.load()
        await workspace.sessions.load()
        let chat = workspace.chat(for: "c")
        await chat.open()
        return (workspace, chat)
    }

    private func send(_ text: String, in chat: ChatStore) async {
        chat.draft = text
        chat.send()
        await settle()
    }

    @Test func aTopicWithoutAPresetFollowsTheGatewaysDefault() async {
        let (_, chat) = await open()
        #expect(chat.settings.preset?.name == "smart")
        // The plain settings are offered only while a topic uses them.
        #expect(chat.settings.presets.map(\.name) == ["fast", "smart"])
        #expect(chat.settings.access == .restricted)
        await send("hi", in: chat)
        #expect(gateway.sentSettings == [TurnSettings()], "nothing was changed, so nothing goes along")
    }

    @Test func messagesBringAThinkingChoiceUntilTheGatewayListsIt() async {
        let (workspace, chat) = await open()
        chat.settings.selectThinking("high")
        #expect(chat.settings.thinking?.selected == "high")
        await workspace.sessions.load()
        #expect(chat.settings.thinking?.selected == "high", "a list from before any message doesn't undo it")
        await send("one", in: chat)
        #expect(gateway.sentSettings.last?.options == ModelOptions(reasoningEffort: "high"))

        gateway.listed = [topic(effort: "high")]
        await workspace.sessions.load()
        await send("two", in: chat)
        #expect(gateway.sentSettings.last == TurnSettings())
        // Now another client changes it.
        gateway.listed = [topic(effort: "low")]
        await workspace.sessions.load()
        #expect(chat.settings.thinking?.selected == "low")
    }

    /// The list can still show the first of two quick choices.
    @Test func aNewerChoiceOutlastsAnOlderOneTheGatewayLists() async {
        let (workspace, chat) = await open()
        chat.settings.selectThinking("high")
        await send("one", in: chat)
        chat.settings.selectThinking("low")
        gateway.listed = [topic(effort: "high")]
        await workspace.sessions.load()
        #expect(chat.settings.thinking?.selected == "low")
        await send("two", in: chat)
        #expect(gateway.sentSettings.last?.options == ModelOptions(reasoningEffort: "low"))
    }

    @Test func pickingTheOldLevelAgainStillTellsTheGatewayAfterAMessage() async {
        let (workspace, chat) = await open()
        chat.settings.selectThinking("high")
        chat.settings.selectThinking(nil)
        await send("one", in: chat)
        #expect(gateway.sentSettings.last == TurnSettings(), "nothing had gone out yet")

        chat.settings.selectThinking("high")
        await send("two", in: chat)
        chat.settings.selectThinking(nil)
        gateway.listed = [topic(effort: "high")]
        await workspace.sessions.load()
        #expect(chat.settings.thinking?.selected == nil)
        await send("three", in: chat)
        #expect(gateway.sentSettings.last?.options == ModelOptions())
    }

    @Test func switchingModelsHoldsMessagesAndDropsTheTopicsOptions() async {
        gateway.listed = [topic(effort: "high")]
        gateway.holdsSwitches = true
        let (workspace, chat) = await open()
        #expect(chat.settings.thinking?.selected == "high")
        let switching = Task { await chat.settings.selectPreset("fast") }
        await settle()
        #expect(chat.settings.preset?.name == "fast")
        #expect(chat.settings.thinking?.selected == "low", "the new preset's own")
        await send("too early", in: chat)
        #expect(gateway.sent.isEmpty)
        #expect(chat.draft == "too early")

        gateway.releaseSwitch()
        await switching.value
        #expect(chat.settings.preset?.name == "fast")
        chat.send()
        await settle()
        #expect(gateway.sentSettings.last?.options == ModelOptions())
        gateway.listed = [topic(preset: "fast")]
        await workspace.sessions.load()
        #expect(chat.settings.preset?.name == "fast")
        #expect(chat.settings.forMessage() == TurnSettings())
    }

    @Test func aRefusedSwitchKeepsTheModel() async {
        gateway.selectError = .rejected("Preset not found")
        let (workspace, chat) = await open()
        await chat.settings.selectPreset("fast")
        #expect(chat.settings.preset?.name == "smart")
        #expect(chat.settings.switching == nil)
        #expect(workspace.toast?.text.contains("Preset not found") == true)
    }

    @Test func accessKeepsTheTopicsProjectAndGoesAlongUntilListed() async {
        let (workspace, chat) = await open()
        await chat.settings.selectAccess(.full)
        #expect(gateway.scopes == [WorkspaceScope(projectPath: "/code", access: .full)])
        await send("one", in: chat)
        #expect(gateway.sentSettings.last?.scope == WorkspaceScope(projectPath: "/code", access: .full))
        gateway.listed = [topic(access: .full)]
        await workspace.sessions.load()
        #expect(chat.settings.access == .full)
        await send("two", in: chat)
        #expect(gateway.sentSettings.last == TurnSettings())
    }

    @Test func aRefusedAccessChangeShowsWhatStillHolds() async {
        gateway.scopeError = .rejected("chat_running")
        let (workspace, chat) = await open()
        await chat.settings.selectAccess(.full)
        #expect(chat.settings.access == .restricted)
        #expect(workspace.toast?.text == "Access can change once nanobot has finished")
        #expect(chat.settings.forMessage() == TurnSettings())
    }

    /// A topic the gateway doesn't list until its first message.
    @Test func aNewTopicStartsFromTheGatewaysDefaults() async {
        let (workspace, _) = await open()
        await workspace.newChat()
        let chat = workspace.chat(for: "fresh")
        #expect(chat.settings.access == .restricted)
        await chat.settings.selectAccess(.full)
        await chat.settings.selectPreset("fast")
        await workspace.sessions.load()
        #expect(chat.settings.preset?.name == "fast")
        await send("hi", in: chat)
        #expect(gateway.sentSettings.last?.scope == WorkspaceScope(projectPath: "/work", access: .full))
    }

    @Test func aProvidersLevelsReplaceTheSettingsGuessAndAreAskedForOnce() async {
        gateway.listed = [topic(preset: "fast")]
        gateway.catalog["vendor/fast"] = ["none", "low", "max"]
        let (_, chat) = await open()
        await chat.settings.loadEfforts()
        await chat.settings.loadEfforts()
        #expect(gateway.catalogReads == ["vendor/fast"])
        #expect(chat.settings.thinking?.values == ["none", "low", "max"])
    }
}
