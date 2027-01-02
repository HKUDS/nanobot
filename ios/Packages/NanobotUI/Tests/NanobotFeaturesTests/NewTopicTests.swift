import Foundation
import NanobotModel
import NanobotProtocol
import Testing
@testable import NanobotFeatures

/// The home screen's composer, where a topic starts with its first message.
@MainActor
@Suite struct NewTopicTests {
    private let gateway = FakeGateway()

    init() {
        gateway.models = ModelSettings(presets: [
            ModelPreset(name: "fast", model: "vendor/fast", efforts: ["low", "high"]),
            ModelPreset(name: "smart", model: "vendor/smart", efforts: ["low", "high"]),
        ], defaultPreset: "smart")
        gateway.defaultScopeListed = WorkspaceScope(projectPath: "/work", access: .restricted)
        gateway.listed = [
            SessionSummary(key: "websocket:c", chatId: "c", title: "Fix the build", projectPath: "/code/app", projectName: "app"),
            SessionSummary(key: "websocket:g", chatId: "g", title: "Hello", projectPath: "/work"),
        ]
    }

    private func open() async -> Workspace {
        let workspace = Workspace(gateway: gateway)
        await workspace.models.load()
        await workspace.sessions.load()
        await settle()
        return workspace
    }

    private func texts(_ chat: ChatStore) -> [String] {
        chat.transcript.visibleRows.compactMap { if case .user(let text) = $0.content { text } else { nil } }
    }

    @Test func theFirstMessageStartsTheTopicAndOpensIt() async {
        let workspace = await open()
        workspace.newTopic.message.text = " hi "
        await workspace.startTopic()
        await settle()
        #expect(gateway.newChatScopes == [nil], "the gateway's own folder and access")
        #expect(gateway.sent.map(\.text) == ["hi"])
        #expect(gateway.sent.map(\.chatId) == ["fresh"])
        #expect(gateway.sentSettings == [TurnSettings()])
        #expect(workspace.selection == "fresh")
        #expect(workspace.sessions.session(for: "fresh")?.preview == "hi")
        #expect(workspace.newTopic.message.isEmpty, "ready for the next one")

        let chat = workspace.chat(for: "fresh")
        #expect(chat.composing.isEmpty)
        #expect(texts(chat) == ["hi"], "there before its screen loads the topic")
        await chat.open()
        #expect(texts(chat) == ["hi"], "and only once after")
    }

    @Test func aTopicStartsWithWhatWasChosenForIt() async {
        let workspace = await open()
        let settings = workspace.newTopic.settings
        #expect(settings.preset?.name == "smart")
        #expect(settings.access == .restricted)
        await settings.selectPreset("fast")
        settings.selectThinking("high")
        await settings.selectAccess(.full)
        #expect(settings.preset?.name == "fast")
        #expect(settings.thinking?.selected == "high")
        #expect(settings.access == .full)
        #expect(gateway.newChatScopes.isEmpty && gateway.scopes.isEmpty, "nothing on the gateway yet")

        workspace.newTopic.message.text = "go"
        await workspace.startTopic()
        await settle()
        #expect(gateway.newChatScopes == [WorkspaceScope(projectPath: "/work", access: .full)])
        #expect(gateway.selected.map(\.name) == ["fast"])
        #expect(gateway.sentSettings == [TurnSettings(options: ModelOptions(reasoningEffort: "high"))])
        let chat = workspace.chat(for: "fresh")
        #expect(chat.settings.preset?.name == "fast")
        #expect(chat.settings.thinking?.selected == "high")
        #expect(chat.settings.access == .full)
        #expect(workspace.newTopic.settings.preset?.name == "smart", "the next one follows the gateway again")
        #expect(workspace.newTopic.settings.access == .restricted)
    }

    @Test func goingBackToTheGatewaysOwnSettingsChoosesNothing() async {
        let workspace = await open()
        let settings = workspace.newTopic.settings
        await settings.selectPreset("fast")
        await settings.selectPreset("smart")
        await settings.selectAccess(.full)
        await settings.selectAccess(.restricted)
        workspace.newTopic.message.text = "go"
        await workspace.startTopic()
        #expect(gateway.newChatScopes == [nil])
        #expect(gateway.selected.isEmpty)
    }

    @Test func aProjectsTabStartsTheTopicThere() async throws {
        let workspace = await open()
        let catalog = workspace.sessions.catalog
        let app = try #require(catalog.projects.first { $0.project.name == "app" }?.project)
        let general = try #require(catalog.projects.first { $0.project.isGeneral }?.project)
        #expect(catalog.startingProject(in: .all) == nil)
        #expect(catalog.startingProject(in: .project(general.id)) == nil)
        #expect(catalog.startingProject(in: .project(app.id)) == app)

        workspace.newTopic.message.text = "go"
        await workspace.startTopic(in: app)
        #expect(gateway.newChatScopes == [WorkspaceScope(projectPath: "/code/app", access: .restricted)])
        let shown = workspace.sessions.catalog.projects.first { $0.project.id == app.id }?.topics.map(\.id)
        #expect(shown?.contains("fresh") == true, "listed in its project at once")

        // Without a default to go by, still in the project the composer names.
        gateway.defaultScopeListed = nil
        let other = await open()
        other.newTopic.message.text = "go"
        await other.startTopic(in: app)
        #expect(gateway.newChatScopes.last == WorkspaceScope(projectPath: "/code/app", access: .restricted))
    }

    @Test func aTopicThatCannotStartKeepsItsMessage() async {
        let workspace = await open()
        gateway.newChatError = .timedOut
        workspace.newTopic.message.text = "go"
        await workspace.startTopic()
        #expect(workspace.newTopic.message.text == "go")
        #expect(workspace.selection == nil)
        #expect(workspace.toast != nil)
        #expect(!workspace.isStartingTopic)

        // Its model can be refused too, once the topic is there.
        gateway.newChatError = nil
        gateway.selectError = .rejected("no such preset")
        await workspace.newTopic.settings.selectPreset("fast")
        await workspace.startTopic()
        await settle()
        #expect(workspace.newTopic.message.text == "go")
        #expect(gateway.sent.isEmpty)
        #expect(gateway.deleted == ["fresh"], "the empty topic doesn't stay behind")
        #expect(workspace.sessions.session(for: "fresh") == nil)
    }

    @Test func aTopicOpenedMeanwhileStaysOnScreen() async {
        let workspace = await open()
        gateway.holdsNewChats = true
        workspace.newTopic.message.text = "go"
        let start = Task { await workspace.startTopic() }
        await settle()
        #expect(workspace.isStartingTopic)
        await workspace.startTopic()
        #expect(gateway.newChatScopes.count == 1, "a second tap starts nothing")
        workspace.selection = "c"
        gateway.releaseNewChat()
        await start.value
        await settle()
        #expect(workspace.selection == "c")
        #expect(gateway.sent.map(\.chatId) == ["fresh"], "sent all the same")
    }

    @Test func thereIsNothingToStopBeforeATopicStarts() async {
        let workspace = await open()
        workspace.newTopic.message.text = "/stop"
        await workspace.startTopic()
        #expect(gateway.newChatScopes.isEmpty)
        #expect(workspace.newTopic.message.isEmpty)
    }
}
