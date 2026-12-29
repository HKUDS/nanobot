import Foundation
import NanobotModel
import NanobotProtocol
import Observation

/// The topic list: the gateway's chats with the WebUI's shared pins and renames, kept fresh by
/// live events between reloads.
@MainActor @Observable
public final class SessionsStore {
    public enum Phase: Equatable {
        case loading
        case loaded
        case failed(String)
    }

    /// Every chat, archived ones included.
    public private(set) var sessions: [SessionSummary] = []
    public private(set) var phase: Phase = .loading
    public private(set) var sidebar = SidebarState()
    public private(set) var automationCounts: [String: Int] = [:]
    /// Where topics start out.
    public private(set) var defaultScope: WorkspaceScope?
    /// The list shown can be out of date, and the gateway's answer is on its way.
    public private(set) var isUpdating = false
    public var query = ""
    public var scope: TopicScope = .all
    public var showsArchive = false
    /// Chat keys picked for a batch action.
    public var selection: Set<String> = []

    /// Runs whenever a newer list is in.
    @ObservationIgnored var onListed: @MainActor () -> Void = {}
    /// Runs when topics are gone from the list that weren't deleted here, with the titles they had.
    @ObservationIgnored var onDeletedElsewhere: @MainActor ([String: String]) -> Void = { _ in }
    @ObservationIgnored private let gateway: any GatewayService
    /// Chats created here that the gateway does not list until their first message.
    @ObservationIgnored private var created: [String: SessionSummary] = [:]
    /// Removed from the list already; a listing taken before the gateway finishes must not restore them.
    @ObservationIgnored private var deleting: Set<String> = []
    /// Deleted chats, by the number of listings started before the gateway confirmed: those may still hold them.
    @ObservationIgnored private var deletedAfter: [String: Int] = [:]
    /// Archive changes the gateway has not confirmed, by chat key.
    @ObservationIgnored private var archiving: [String: Bool] = [:]
    /// Confirmed archive changes, with the number of listings started before the gateway confirmed:
    /// those may still show the old state.
    @ObservationIgnored private var archivedAfter: [String: (archived: Bool, listing: Int)] = [:]
    /// Run state from the gateway's events, with the number of listings started before each event:
    /// those listings predate it and must not undo it.
    @ObservationIgnored private var runAfter: [String: (running: Bool, startedAt: Date?, listing: Int)] = [:]
    /// The same for turns that broke off.
    @ObservationIgnored private var recoveryAfter: [String: (state: RecoveryState, listing: Int)] = [:]
    /// Answered here, by recovery id: nothing more to ask while the gateway acts on it.
    private var answered: Set<String> = []
    @ObservationIgnored private var listingsStarted = 0
    @ObservationIgnored private var listingShown = 0
    @ObservationIgnored private var refresh: Task<Void, Never>?
    /// The list is from before the app opened, or from before the socket dropped.
    @ObservationIgnored private var isBehind = true
    /// Sidebar edits not yet saved: a broadcast of an older document must not undo them.
    @ObservationIgnored private var sidebarWrites = 0
    /// Listings started before the last sidebar save was confirmed, which may hold the older document.
    @ObservationIgnored private var sidebarSavedAfter = 0

    init(gateway: any GatewayService) {
        self.gateway = gateway
        guard let saved = gateway.savedListing() else { return }
        sessions = saved.sessions.map { session in
            // Most turns have ended since; the gateway says which haven't.
            var session = session
            session.isRunning = false
            session.runStartedAt = nil
            return session
        }
        sidebar = saved.sidebar
        automationCounts = saved.automationCounts
        defaultScope = saved.defaultScope
    }

    public var catalog: TopicCatalog {
        TopicCatalog(
            sessions: sessions, sidebar: sidebar, automationCounts: automationCounts,
            defaultProjectPath: defaultScope?.projectPath)
    }

    public func session(for chatId: String) -> SessionSummary? {
        sessions.first { $0.chatId == chatId }
    }

    /// Started here, with nothing said in it yet, so there is nothing to wait for either.
    func isUnused(_ chatId: String) -> Bool { created[chatId]?.preview.isEmpty == true }

    /// The title the list shows, so a rename in any client shows here too.
    public func title(for chatId: String) -> String {
        guard let session = session(for: chatId) else { return "New topic" }
        return TopicCatalog.title(of: session, override: sidebar.titleOverrides[session.key])
    }

    public func load() async {
        listingsStarted += 1
        let listing = listingsStarted
        if isBehind, !sessions.isEmpty { isUpdating = true }
        // A newer listing under way goes on updating.
        defer { if listing == listingsStarted { isUpdating = false } }
        do {
            let loaded = try await gateway.listing()
            // Listings can finish out of order; an older one must not replace a newer one.
            guard listing > listingShown else { return }
            listingShown = listing
            isBehind = false
            isUpdating = false
            if sidebarWrites == 0, listing > sidebarSavedAfter { sidebar = loaded.sidebar }
            automationCounts = loaded.automationCounts
            defaultScope = loaded.defaultScope
            let listed = loaded.sessions
            deletedAfter = deletedAfter.filter { $0.value >= listing }
            archivedAfter = archivedAfter.filter { $0.value.listing >= listing }
            runAfter = runAfter.filter { $0.value.listing >= listing }
            recoveryAfter = recoveryAfter.filter { $0.value.listing >= listing }
            let known = Set(listed.map(\.chatId))
            created = created.filter { !known.contains($0.key) }
            // One deleted here left the list at once, so it isn't among these.
            let gone = sessions.map(\.chatId).filter { !known.contains($0) && created[$0] == nil }
            let titles = Dictionary(gone.map { ($0, title(for: $0)) }) { first, _ in first }
            sessions = (listed + created.values).compactMap { session in
                guard !deleting.contains(session.chatId), deletedAfter[session.chatId] == nil else { return nil }
                var session = session
                if let archived = archiving[session.key] ?? archivedAfter[session.key]?.archived { session.archived = archived }
                if let run = runAfter[session.chatId] {
                    session.isRunning = run.running
                    session.runStartedAt = run.startedAt
                }
                if let recovery = recoveryAfter[session.chatId] { session.recovery = recovery.state }
                return session
            }
            selection.formIntersection(sessions.map(\.key))
            phase = .loaded
            if !titles.isEmpty { onDeletedElsewhere(titles) }
            onListed()
        } catch {
            if sessions.isEmpty { phase = .failed(error.localizedDescription) }
        }
    }

    /// The socket dropped, and with it whatever would have kept the list current.
    func noteDrop() { isBehind = true }

    /// Leaves the list at once; returns it if the gateway refuses.
    func delete(_ session: SessionSummary) async throws {
        let chatId = session.chatId
        sessions.removeAll { $0.chatId == chatId }
        selection.remove(session.key)
        let created = self.created.removeValue(forKey: chatId)
        deleting.insert(chatId)
        defer { deleting.remove(chatId) }
        do {
            // Even an unlisted chat has a draft scope on the gateway, which delete discards.
            try await gateway.deleteChat(session)
            deletedAfter[chatId] = listingsStarted
        } catch {
            if let created { self.created[chatId] = created }
            if self.session(for: chatId) == nil { sessions.append(session) }
            throw error
        }
    }

    /// Moves at once; moves back if the gateway refuses.
    func setArchived(_ keys: [String], archived: Bool) async throws {
        let keys = keys.filter { key in sessions.contains { $0.key == key && $0.archived != archived } }
        guard !keys.isEmpty else { return }
        for key in keys { archiving[key] = archived }
        mark(keys, archived: archived)
        selection.subtract(keys)
        defer { for key in keys { archiving[key] = nil } }
        do {
            try await gateway.setArchived(keys, archived: archived)
            for key in keys { archivedAfter[key] = (archived, listingsStarted) }
        } catch {
            mark(keys, archived: !archived)
            throw error
        }
    }

    func setPinned(_ key: String, _ pinned: Bool) async throws {
        try await saveSidebar(sidebar.pinning(key, pinned))
    }

    func rename(_ key: String, to title: String) async throws {
        try await saveSidebar(sidebar.renaming(key, to: title))
    }

    func insertNew(_ session: SessionSummary) {
        created[session.chatId] = session
        sessions.append(session)
    }

    /// Show a sent prompt in the list before the gateway's next listing confirms it. Whether it runs
    /// is the gateway's to say, with `message_accepted`: commands such as `/help` do not.
    func noteSent(chatId: String, text: String) {
        update(chatId) { session in
            if session.title.isEmpty && session.preview.isEmpty { session.preview = text }
            session.lastActivity = .now
        }
    }

    func handle(_ event: InboundEvent) {
        switch event {
        case .messageAccepted(let accepted):
            if accepted.runsTurn {
                update(accepted.chatId) { session in
                    session.isRunning = true
                    if session.runStartedAt == nil { session.runStartedAt = .now }
                }
                noteRun(accepted.chatId)
            }
        case .goalStatus(let chatId, let running, _):
            update(chatId) { $0.isRunning = running }
            noteRun(chatId)
            refreshSoon()
        case .turnEnd(let end):
            update(end.chatId) { session in
                session.isRunning = false
                session.runStartedAt = nil
            }
            noteRun(end.chatId)
            refreshSoon()
        case .recoveryState(let chatId, let state):
            noteRecovery(chatId, state)
            refreshSoon()
        case .sessionUpdated, .userMessage, .sessionsChanged:
            refreshSoon()
        case .sidebarStateUpdated(let document):
            if sidebarWrites == 0 { sidebar = SidebarState(document: document) }
        default:
            break
        }
    }

    /// The topic's turn that broke off, while someone has to say how it goes on.
    func interruption(in chatId: String) -> RecoveryState? {
        guard let recovery = session(for: chatId)?.recovery, recovery.needsDecision, !answered.contains(recovery.recoveryId) else { return nil }
        return recovery
    }

    /// Asks no more at once; asks again if the gateway refuses, unless it was answered elsewhere meanwhile.
    func answer(_ recovery: RecoveryState, in chatId: String, by action: RecoveryAction) async throws {
        guard answered.insert(recovery.recoveryId).inserted else { return }
        defer { answered.remove(recovery.recoveryId) }
        do {
            let state = try await gateway.recover(recovery.recoveryId, chatId: chatId, by: action)
            // Its events may have said so already, and more since.
            if session(for: chatId)?.recovery == recovery { noteRecovery(chatId, state) }
        } catch {
            await load()
            if session(for: chatId)?.recovery == recovery { throw error }
        }
    }

    private func noteRecovery(_ chatId: String, _ state: RecoveryState) {
        update(chatId) { $0.recovery = state }
        recoveryAfter[chatId] = (state, listingsStarted)
    }

    /// Shows the edit at once and keeps it unless the gateway refuses; the gateway's saved
    /// document then replaces it, as other clients will see it.
    private func saveSidebar(_ next: SidebarState) async throws {
        let previous = sidebar
        sidebar = next
        sidebarWrites += 1
        defer { sidebarWrites -= 1 }
        do {
            let saved = try await gateway.updateSidebarState(next)
            sidebarSavedAfter = listingsStarted
            if sidebarWrites == 1 { sidebar = saved }
        } catch {
            if sidebar == next { sidebar = previous }
            throw error
        }
    }

    private func mark(_ keys: [String], archived: Bool) {
        let keys = Set(keys)
        for index in sessions.indices where keys.contains(sessions[index].key) {
            sessions[index].archived = archived
        }
    }

    /// Listings already under way were read before this run state; they must not undo it.
    private func noteRun(_ chatId: String) {
        guard let session = sessions.first(where: { $0.chatId == chatId }) else { return }
        runAfter[chatId] = (session.isRunning, session.runStartedAt, listingsStarted)
    }

    private func update(_ chatId: String, _ change: (inout SessionSummary) -> Void) {
        guard let index = sessions.firstIndex(where: { $0.chatId == chatId }) else { return }
        change(&sessions[index])
        if created[chatId] != nil { created[chatId] = sessions[index] }
    }

    /// Bursts of events coalesce into one listing.
    func refreshSoon() {
        refresh?.cancel()
        refresh = Task {
            try? await Task.sleep(for: .milliseconds(600))
            guard !Task.isCancelled else { return }
            await load()
        }
    }
}
