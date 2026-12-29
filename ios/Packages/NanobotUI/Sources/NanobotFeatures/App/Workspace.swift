import Foundation
import NanobotDesign
import NanobotModel
import NanobotProtocol
import Observation

/// A topic that has yet to start: its first message, and how it will run.
struct NewTopic {
    let message: MessageDraft
    let settings: TopicSettings
}

/// One signed-in gateway: its connection, the chat list, and the chats open on this device.
///
/// The only subscriber to the gateway's events; it routes each to the stores it concerns, so
/// ordering is the socket's order everywhere.
@MainActor @Observable
public final class Workspace {
    public let gateway: any GatewayService
    public let sessions: SessionsStore
    let models: ModelCatalog
    @ObservationIgnored private(set) var media: MediaStore!
    public private(set) var status: ConnectionStatus
    public private(set) var commands: [SlashCommand] = []
    /// The gateway's default model, kept current when the WebUI switches it.
    public private(set) var defaultModelName: String?
    public private(set) var isCreatingChat = false
    /// The topic being created is for the message in `newTopic`.
    private(set) var isStartingTopic = false
    /// The home screen's composer: a topic that starts with its first message.
    private(set) var newTopic: NewTopic!
    public var selection: String?
    public var toast: ToastMessage?

    @ObservationIgnored private var chats: [String: ChatStore] = [:]
    @ObservationIgnored private var tasks: [Task<Void, Never>] = []
    @ObservationIgnored private var isInBackground = false

    public init(gateway: any GatewayService) {
        self.gateway = gateway
        sessions = SessionsStore(gateway: gateway)
        models = ModelCatalog(gateway: gateway)
        status = gateway.status
        defaultModelName = gateway.defaultModelName
        media = MediaStore(gateway: gateway) { [weak self] message in self?.toast = message }
        newTopic = makeNewTopic()
        sessions.onListed = { [weak self] in
            guard let self else { return }
            for (chatId, chat) in chats {
                chat.settings.noteListed()
                if chat.deletedTitle != nil, sessions.session(for: chatId) != nil { chat.noteRestored() }
            }
        }
        sessions.onDeletedElsewhere = { [weak self] titles in self?.noteDeleted(titles) }
        let statuses = gateway.statusUpdates()
        let events = gateway.events()
        tasks = [
            Task { [weak self] in
                for await status in statuses { self?.statusChanged(status) }
            },
            Task { [weak self] in
                for await event in events { self?.route(event) }
            },
        ]
        gateway.connect()
        Task { await sessions.load() }
        Task { await loadCommands() }
        Task { await models.load() }
    }

    public var isConnected: Bool { status == .connected }
    var isDemo: Bool { gateway is DemoGateway }

    public func chat(for chatId: String) -> ChatStore {
        if let chat = chats[chatId] { return chat }
        let settings = TopicSettings(chatId: chatId, gateway: gateway, sessions: sessions, catalog: models, report: report)
        let chat = ChatStore(
            chatId: chatId, gateway: gateway, media: media, settings: settings, commands: commands, report: report,
            checkList: { [weak self] in await self?.sessions.load() }
        ) { [weak self] text in
            self?.sessions.noteSent(chatId: chatId, text: text)
        }
        chats[chatId] = chat
        return chat
    }

    public func newChat() async {
        guard !isCreatingChat else { return }
        isCreatingChat = true
        defer { isCreatingChat = false }
        do {
            let chatId = try await gateway.newChat(in: nil)
            sessions.insertNew(SessionSummary(key: "websocket:\(chatId)", chatId: chatId, lastActivity: .now))
            selection = chatId
        } catch {
            toast = ToastMessage("Couldn't start a topic. \(error.localizedDescription)")
        }
    }

    /// Starts a topic with the message in the home screen's composer, which keeps it if that fails.
    func startTopic(in project: TopicProject? = nil) async {
        let message = newTopic.message, settings = newTopic.settings
        guard !isCreatingChat, !message.isEmpty, !message.isPreparing else { return }
        // There is no turn to stop yet, and a topic that opens with it would be an empty one.
        if SlashCommand.lifecycle(of: message.text, in: commands) == "stop_active_turn" {
            message.text = ""
            return
        }
        isCreatingChat = true
        isStartingTopic = true
        defer {
            isCreatingChat = false
            isStartingTopic = false
        }
        let onScreen = selection
        let scope = settings.startingScope(in: project)
        do {
            let chatId = try await gateway.newChat(in: scope)
            var session = SessionSummary(
                key: "websocket:\(chatId)", chatId: chatId, lastActivity: .now,
                projectPath: scope?.projectPath ?? "", access: scope?.access)
            if let preset = settings.startingPreset {
                do {
                    session.modelPreset = try await gateway.selectPreset(preset, chatId: chatId)
                } catch {
                    // It would stay behind on the gateway, empty.
                    Task { [gateway, session] in try? await gateway.deleteChat(session) }
                    throw error
                }
            }
            sessions.insertNew(session)
            chat(for: chatId).begin(with: message, options: settings.startingOptions)
            newTopic = makeNewTopic()
            // Another topic opened meanwhile stays on screen.
            if selection == onScreen { selection = chatId }
        } catch GatewayError.rejected("workspace_scope_rejected") {
            toast = ToastMessage("Couldn't start a topic. The gateway didn't accept its folder or access.")
        } catch {
            toast = ToastMessage("Couldn't start a topic. \(error.localizedDescription)")
        }
    }

    private func makeNewTopic() -> NewTopic {
        NewTopic(
            message: MessageDraft(gateway: gateway, media: media, commands: commands, report: report),
            settings: TopicSettings(chatId: nil, gateway: gateway, sessions: sessions, catalog: models, report: report))
    }

    private var report: @MainActor (ToastMessage) -> Void { { [weak self] message in self?.toast = message } }

    /// The topic on screen was deleted by another client: a new one takes over what was being written.
    func carryOnElsewhere(from chat: ChatStore) async {
        await newChat()
        guard let selection, selection != chat.chatId else { return }
        chat.handDraft(to: self.chat(for: selection))
        chats[chat.chatId] = nil
    }

    /// The one on screen stays to be read; nothing leads back to the others.
    private func noteDeleted(_ titles: [String: String]) {
        for (chatId, title) in titles {
            chats[chatId]?.noteDeleted(title: title)
            if chatId != selection { chats[chatId] = nil }
        }
    }

    public func delete(_ session: SessionSummary) async {
        if selection == session.chatId { selection = nil }
        chats[session.chatId]?.stopSending()
        do {
            try await sessions.delete(session)
            // Only now: a topic the gateway keeps still has its draft.
            chats[session.chatId] = nil
        } catch {
            toast = ToastMessage("Couldn't delete the topic. \(error.localizedDescription)")
        }
    }

    public func delete(_ topics: [Topic]) async {
        for topic in topics { await delete(topic.session) }
    }

    public func setArchived(_ topics: [Topic], archived: Bool) async {
        if archived, let selection, topics.contains(where: { $0.id == selection }) { self.selection = nil }
        do {
            try await sessions.setArchived(topics.map(\.key), archived: archived)
        } catch {
            let action = archived ? "archive" : "restore"
            toast = ToastMessage("Couldn't \(action) \(topics.count == 1 ? "the topic" : "the topics"). \(error.localizedDescription)")
        }
    }

    public func setPinned(_ topic: Topic, _ pinned: Bool) async {
        do {
            try await sessions.setPinned(topic.key, pinned)
        } catch {
            toast = ToastMessage("Couldn't \(pinned ? "pin" : "unpin") the topic. \(error.localizedDescription)")
        }
    }

    public func rename(_ topic: Topic, to title: String) async {
        do {
            try await sessions.rename(topic.key, to: title)
        } catch {
            toast = ToastMessage("Couldn't rename the topic. \(error.localizedDescription)")
        }
    }

    func answer(_ recovery: RecoveryState, in chatId: String, by action: RecoveryAction) async {
        do {
            try await sessions.answer(recovery, in: chatId, by: action)
        } catch {
            toast = ToastMessage("Couldn't \(action.rawValue) the task. \(error.localizedDescription)")
        }
    }

    /// Going to the background: drop the socket rather than find it dead on return, but not under a
    /// message that's still going out. Returns once iOS may suspend the app.
    public func suspend() async {
        isInBackground = true
        for chat in chats.values { await chat.finishSending() }
        if isInBackground { gateway.suspend() }
    }

    /// Out of background time: what is still uploading returns to the composer.
    public func suspendNow() {
        gateway.suspend()
    }

    /// Back in the foreground: reconnect if needed; the new socket's `ready` catches up.
    public func resume() {
        isInBackground = false
        gateway.resume()
    }

    func close() {
        for task in tasks { task.cancel() }
        tasks = []
        for chat in chats.values { chat.stopSending() }
        media.clear()
        gateway.disconnect()
    }

    private func statusChanged(_ status: ConnectionStatus) {
        if self.status == .connected, status != .connected { sessions.noteDrop() }
        self.status = status
    }

    private func route(_ event: InboundEvent) {
        switch event {
        case .ready:
            // A new socket: reattach the topic on screen and refill what it missed. The others
            // reload when they open again, rather than all at once on every return to the app.
            defaultModelName = gateway.defaultModelName
            for (chatId, chat) in chats {
                if chatId == selection { chat.reconnected() } else { chat.markStale() }
            }
            Task { await sessions.load() }
            Task { await models.load() }
            if commands.isEmpty { Task { await loadCommands() } }
        case .runtimeModelUpdated(let modelName):
            defaultModelName = modelName
            Task { await models.load() }
        default:
            break
        }
        sessions.handle(event)
        if let chatId = event.chatId { chats[chatId]?.handle(event) }
    }

    private func loadCommands() async {
        guard let commands = try? await gateway.commands() else { return }
        self.commands = commands
        newTopic.message.commands = commands
        for chat in chats.values { chat.composing.commands = commands }
    }
}
