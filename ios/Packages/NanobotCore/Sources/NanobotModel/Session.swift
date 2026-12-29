import Foundation
import NanobotProtocol

public struct SessionSummary: Sendable, Equatable, Identifiable, Hashable, Codable {
    public var key: String
    public var chatId: String
    public var title: String
    public var preview: String
    /// The gateway's `updated_at`, else `created_at`: what the WebUI ages a topic by.
    public var lastActivity: Date?
    public var isRunning: Bool
    /// When the running turn started, for the list's elapsed time.
    public var runStartedAt: Date?
    /// The last turn that broke off, and whether it has been carried on since; nil if none did.
    public var recovery: RecoveryState?
    public var archived: Bool
    /// The chat's project folder; empty or the gateway's default workspace means the general project.
    public var projectPath: String
    public var projectName: String
    /// The gateway's short name for the chat, shown as `@name`.
    public var handle: String
    /// nil where the gateway doesn't say, as for a topic it doesn't list yet: its default applies.
    public var access: AccessMode?
    /// nil follows the gateway's default preset.
    public var modelPreset: String?
    public var modelOptions: ModelOptions

    public init(
        key: String, chatId: String, title: String = "", preview: String = "", lastActivity: Date? = nil,
        isRunning: Bool = false, runStartedAt: Date? = nil, recovery: RecoveryState? = nil, archived: Bool = false,
        projectPath: String = "", projectName: String = "", handle: String = "",
        access: AccessMode? = nil, modelPreset: String? = nil, modelOptions: ModelOptions = ModelOptions()
    ) {
        self.key = key
        self.chatId = chatId
        self.title = title
        self.preview = preview
        self.lastActivity = lastActivity
        self.isRunning = isRunning
        self.runStartedAt = runStartedAt
        self.recovery = recovery
        self.archived = archived
        self.projectPath = projectPath
        self.projectName = projectName
        self.handle = handle
        self.access = access
        self.modelPreset = modelPreset
        self.modelOptions = modelOptions
    }

    public var id: String { chatId }
    /// It waits on the user, e.g. after a failed model request.
    public var needsAttention: Bool { recovery?.needsDecision == true }
}

/// Everything the list of topics shows, read together: no partial lists, as in the WebUI.
public struct TopicListing: Sendable, Equatable, Codable {
    /// Every WebSocket chat, archived ones included.
    public var sessions: [SessionSummary]
    /// Pins, renames and project names, shared with the WebUI.
    public var sidebar: SidebarState
    /// Automations per chat key.
    public var automationCounts: [String: Int]
    /// Where topics start out: the gateway's default workspace, whose chats form the general project.
    public var defaultScope: WorkspaceScope?

    public init(
        sessions: [SessionSummary] = [], sidebar: SidebarState = SidebarState(), automationCounts: [String: Int] = [:],
        defaultScope: WorkspaceScope? = nil
    ) {
        self.sessions = sessions
        self.sidebar = sidebar
        self.automationCounts = automationCounts
        self.defaultScope = defaultScope
    }
}

public struct HistoryPage: Sendable, Equatable {
    public var events: [InboundEvent]
    /// Asks for the page before this one; nil at the start of the topic.
    public var beforeCursor: String?
    /// The first turn was too long for one page, so its beginning is in the page before.
    public var startsMidTurn: Bool
    /// Changes when the gateway starts the topic's history over: pages from before no longer fit.
    public var generation: String?
    /// The gateway's running turn, if any: history alone cannot say whether a turn is still live.
    public var activeTurnId: String?
    /// The gateway has nothing under this name: the topic was deleted, or nothing was said in it yet.
    public var isMissing: Bool

    public init(
        events: [InboundEvent], beforeCursor: String? = nil, startsMidTurn: Bool = false, generation: String? = nil,
        activeTurnId: String? = nil, isMissing: Bool = false
    ) {
        self.events = events
        self.beforeCursor = beforeCursor
        self.startsMidTurn = startsMidTurn
        self.generation = generation
        self.activeTurnId = activeTurnId
        self.isMissing = isMissing
    }
}

/// A gateway slash command, as `/api/commands` publishes it.
public struct SlashCommand: Sendable, Equatable, Identifiable, Hashable {
    public var command: String
    public var title: String
    public var description: String
    public var argumentHint: String
    public var acceptsArguments: Bool
    /// How the gateway runs it: `side_channel`, `agent_turn`, `agent_turn_with_args`,
    /// `finalize_active_turn` or `stop_active_turn`.
    public var lifecycle: String

    public init(
        command: String, title: String, description: String, argumentHint: String = "", acceptsArguments: Bool = false,
        lifecycle: String = "side_channel"
    ) {
        self.command = command
        self.title = title
        self.description = description
        self.argumentHint = argumentHint
        self.acceptsArguments = acceptsArguments
        self.lifecycle = lifecycle
    }

    public var id: String { command }

    /// The lifecycle the gateway will give `text`, resolved as the WebUI does
    /// (`webui/src/lib/slash-command.ts`): nil for ordinary text, paths and unknown names included.
    public static func lifecycle(of text: String, in commands: [SlashCommand]) -> String? {
        let parts = text.split(whereSeparator: \.isWhitespace)
        guard let head = parts.first else { return nil }
        let name = head.replacing(/@[A-Za-z0-9_]+$/, with: "").lowercased()
        let hasArguments = parts.count > 1
        guard let command = commands.first(where: { $0.command == name }),
              !hasArguments || command.acceptsArguments else { return nil }
        if command.lifecycle == "agent_turn_with_args" { return hasArguments ? "agent_turn" : "side_channel" }
        return command.lifecycle
    }

    /// Commands matching a draft that is still only `/prefix`.
    public static func suggestions(for draft: String, in commands: [SlashCommand]) -> [SlashCommand] {
        guard draft.hasPrefix("/"), !draft.contains(where: \.isWhitespace) else { return [] }
        let prefix = draft.lowercased()
        return commands.filter { $0.command.lowercased().hasPrefix(prefix) && $0.command.lowercased() != prefix }
    }
}
