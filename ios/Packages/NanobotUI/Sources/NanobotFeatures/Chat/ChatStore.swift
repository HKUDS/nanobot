import Foundation
import NanobotDesign
import NanobotModel
import NanobotProtocol
import Observation

/// One chat on this device: its transcript, draft, and the turn in progress.
@MainActor @Observable
public final class ChatStore {
    public enum Phase: Equatable {
        case loading
        case ready
        case failed(String)
    }

    /// What comes before the first row shown.
    public enum Earlier: Equatable {
        /// Nothing: this is the start of the topic.
        case none
        case available
        case loading
        case failed
    }

    public let chatId: String
    public private(set) var transcript = Transcript()
    /// Kept apart from the transcript, which changes with every word: a view that reads only these
    /// is drawn again only when they change.
    public private(set) var isWorking = false
    public private(set) var hasRows = false
    public private(set) var phase: Phase = .loading
    /// What's shown can be out of date, and the gateway's answer is on its way.
    public private(set) var isUpdating = false
    public private(set) var earlier: Earlier = .none
    /// The title it had when another client deleted it; nil while it exists.
    public private(set) var deletedTitle: String?
    public private(set) var context: ContextUsage?
    /// Its model, thinking and access.
    let settings: TopicSettings
    public private(set) var workingSince: Date?
    /// Bumps on every transcript change, so the view can follow the newest output.
    public private(set) var revision = 0
    /// Haptic triggers.
    public private(set) var sentCount = 0
    public private(set) var finishedCount = 0
    public var draft = ""
    /// Files the next message will carry, in the order they were picked.
    public private(set) var attachments: [DraftAttachment] = []
    public var commands: [SlashCommand]

    /// A message on its way, as it was in the composer.
    private struct Prompt {
        var turnId: String
        var text: String
        var attachments: [DraftAttachment]
        /// As they were when it was sent, whatever changes while it waits.
        var settings: TurnSettings
    }

    /// Messages the socket hasn't taken, oldest first. They go one at a time: text sent right after
    /// a photo must not overtake its upload.
    private var outbox: [Prompt] = []
    @ObservationIgnored private var sender: Task<Void, Never>?

    @ObservationIgnored private let gateway: any GatewayService
    @ObservationIgnored private let media: MediaStore
    @ObservationIgnored private let report: @MainActor (ToastMessage) -> Void
    /// Asks for the list of topics, which says whether this one was deleted.
    @ObservationIgnored private let checkList: @MainActor () async -> Void
    @ObservationIgnored private let onSend: @MainActor (String) -> Void
    /// Live events that arrive while history loads, applied on top of it.
    @ObservationIgnored private var pending: [InboundEvent]?
    /// Bumped by every load; only the newest may install its page.
    @ObservationIgnored private var loads = 0
    @ObservationIgnored private var hasOpened = false
    /// Prompts sent from here that no page has shown yet, oldest first. The gateway echoes a prompt
    /// to other devices only, so a page read before it saved one would otherwise lose it here.
    @ObservationIgnored private var unconfirmed: [Prompt] = []
    /// Turns the gateway acknowledged with `message_accepted`, which it sends only after saving the prompt.
    @ObservationIgnored private var accepted: Set<String> = []
    /// The socket dropped since the last page: open streams lost chunks, and prompts may not have arrived.
    @ObservationIgnored private var missedLive = false
    /// Unconfirmed when the socket dropped. Unless the next page shows them, they went down with it.
    @ObservationIgnored private var atRisk: Set<String> = []
    /// Catch-ups that failed in a row, and how long to wait after the first.
    @ObservationIgnored private var failedCatchUps = 0
    @ObservationIgnored var catchUpDelay = Duration.seconds(2)
    /// Not subscribed on the current socket: the next `open()` reloads.
    @ObservationIgnored private var isStale = false
    /// Asks for the page before the first row shown; nil at the start of the topic.
    @ObservationIgnored private var earlierCursor: String?
    @ObservationIgnored private var generation: String?
    /// The gateway had messages here before.
    @ObservationIgnored private var hasShownPage = false
    /// Pages were added above the newest one, so a reload has more to keep than it brings.
    @ObservationIgnored private var hasEarlierPages = false

    init(
        chatId: String, gateway: any GatewayService, media: MediaStore, settings: TopicSettings,
        commands: [SlashCommand], report: @escaping @MainActor (ToastMessage) -> Void,
        checkList: @escaping @MainActor () async -> Void, onSend: @escaping @MainActor (String) -> Void
    ) {
        self.chatId = chatId
        self.gateway = gateway
        self.media = media
        self.settings = settings
        self.commands = commands
        self.report = report
        self.checkList = checkList
        self.onSend = onSend
    }

    public var suggestions: [SlashCommand] { SlashCommand.suggestions(for: draft, in: commands) }

    public var hasDraft: Bool {
        !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !attachments.isEmpty
    }

    /// Files are still being read or shrunk; the message waits for them.
    public var isPreparing: Bool { attachments.contains { $0.file == nil } }

    /// How many more files other than videos the next message can carry.
    var freeSlots: Int { max(0, gateway.attachmentLimits.count - attachments.count { $0.attachment.kind != .video }) }

    /// Whether this message is uploading, or waiting for one that is.
    func isUploading(turnId: String?) -> Bool {
        outbox.contains { !$0.attachments.isEmpty } && outbox.contains { $0.turnId == turnId }
    }

    /// Adds picked files to the draft. Each shows at once and is ready once it has been read.
    func attach(_ picks: [PickedFile]) {
        var free = freeSlots
        for pick in picks {
            if pick.kind != .video {
                guard free > 0 else {
                    report(ToastMessage(gateway.attachmentLimits.countProblem))
                    break
                }
                free -= 1
            }
            let waiting = DraftAttachment(attachment: MediaAttachment(kind: pick.kind, name: pick.name, source: nil))
            attachments.append(waiting)
            Task { await prepare(pick, for: waiting.id) }
        }
    }

    func detach(_ id: DraftAttachment.ID) {
        guard let index = attachments.firstIndex(where: { $0.id == id }) else { return }
        media.discard(attachments.remove(at: index))
    }

    private func prepare(_ pick: PickedFile, for id: DraftAttachment.ID) async {
        do {
            let limits = gateway.attachmentLimits
            var ready = try await media.prepare(pick, limits: limits)
            guard let index = attachments.firstIndex(where: { $0.id == id }) else {
                media.discard(ready)
                return
            }
            ready.id = id
            if let problem = limits.problem(with: attachments.compactMap(\.file) + [ready.file].compactMap(\.self)) {
                media.discard(ready)
                throw PreparationError.tooLarge(problem)
            }
            attachments[index] = ready
        } catch {
            // Taken out meanwhile: nobody is waiting for it.
            guard attachments.contains(where: { $0.id == id }) else { return }
            attachments.removeAll { $0.id == id }
            report(ToastMessage(error.localizedDescription))
        }
    }

    /// Opening twice is harmless: views call this from `.task`. The load doesn't end with theirs: when a
    /// topic replaces another on a phone, iOS cancels the tasks of a screen that is still coming in.
    public func open() async {
        guard !hasOpened || isStale else { return }
        hasOpened = true
        isStale = false
        await Task {
            await showSaved()
            // Without a connection only the next one can bring news, and it reloads the topic on screen.
            if hasRows, gateway.status != .connected { return }
            await load()
        }.value
    }

    /// Shows the topic as this device kept it, until the gateway answers. From there on it's as if the
    /// socket had dropped back then: the next page takes over from these rows, or starts the topic over.
    private func showSaved() async {
        guard phase == .loading, transcript.rows.isEmpty, let page = await gateway.savedHistory(chatId: chatId) else { return }
        // Not its active turn: whether that still runs is the gateway's to say.
        let saved = await Self.project(page)
        guard phase == .loading, transcript.rows.isEmpty, saved.hasVisibleRows else { return }
        earlierCursor = page.beforeCursor
        generation = page.generation
        earlier = earlierCursor == nil ? .none : .available
        hasShownPage = true
        change { $0 = saved }
        // Not `noteDrop()`: a load that a new socket started meanwhile keeps what it has buffered.
        missedLive = true
        transcript.noteDrop()
        phase = .ready
    }

    public func reload() async { await load() }

    /// Adds the page before what's shown. Harmless to repeat: only one read runs at a time.
    func loadEarlier(keeping place: ReadingPlace? = nil) async {
        guard earlier == .available || earlier == .failed, let start = earlierCursor else { return }
        earlier = .loading
        var cursor: String? = start
        do {
            // Some pages hold nothing to show, only what the gateway did between turns.
            while let before = cursor {
                let page = try await wholePage(before: before)
                let rows = await Self.project(page)
                await place?.readyForMore()
                // A reload meanwhile can start the topic elsewhere; this page belongs before the old start.
                guard earlierCursor == before else { return }
                guard page.generation == generation else {
                    earlier = .failed
                    await load()
                    return
                }
                cursor = page.beforeCursor
                earlierCursor = cursor
                hasEarlierPages = true
                guard rows.hasVisibleRows || cursor == nil else { continue }
                let insert = {
                    self.earlier = cursor == nil ? .none : .available
                    self.transcript.prepend(rows)
                    self.noteChange()
                }
                if let place { place.keep(adding: rows.rows.count, to: transcript.rows.count, insert) } else { insert() }
                return
            }
        } catch {
            if earlierCursor == cursor { earlier = .failed }
        }
    }

    /// Off the main actor: a page can hold thousands of tool calls, and the reader may be scrolling.
    @concurrent private nonisolated static func project(
        _ page: HistoryPage, activeTurnId: String? = nil
    ) async -> Transcript {
        Transcript(history: page.events, activeTurnId: activeTurnId)
    }

    /// The page before `cursor`, or the newest, with the whole of its first turn. The gateway cuts a
    /// turn too long for one page, and only whole turns can be fitted to the rows already shown.
    private func wholePage(before cursor: String?) async throws -> HistoryPage {
        var page = try await gateway.history(chatId: chatId, before: cursor)
        while page.startsMidTurn, let start = page.beforeCursor {
            let earlier = try await gateway.history(chatId: chatId, before: start)
            guard earlier.generation == page.generation else { break }
            page.events = earlier.events + page.events
            page.beforeCursor = earlier.beforeCursor
            page.startsMidTurn = earlier.startsMidTurn
        }
        return page
    }

    /// Start buffering now, so nothing between the reason to reload and the load itself is lost.
    private func reloadSoon() {
        if pending == nil { pending = [] }
        Task { await load() }
    }

    public func send() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard hasDraft, !isPreparing, settings.switching == nil, deletedTitle == nil else { return }
        // As in the WebUI, a stop is the Stop button, not a message; everything else shows as sent.
        if SlashCommand.lifecycle(of: text, in: commands) == "stop_active_turn" {
            draft = ""
            stop()
            return
        }
        // Files that came back from an unsent message can be too many together with newer ones.
        if let problem = gateway.attachmentLimits.problem(with: attachments.compactMap(\.file)) {
            report(ToastMessage(problem))
            return
        }
        let prompt = Prompt(
            turnId: UUID().uuidString.lowercased(), text: text, attachments: attachments, settings: settings.forMessage())
        draft = ""
        attachments = []
        show(prompt)
        unconfirmed.append(prompt)
        outbox.append(prompt)
        sentCount += 1
        let first = prompt.attachments.first?.attachment
        onSend(text.isEmpty ? first?.kind == .image ? "Photo" : first?.name ?? "" : text)
        sendNext()
    }

    private func show(_ prompt: Prompt) {
        change { $0.appendLocalUser(prompt.text, attachments: prompt.attachments.map(\.attachment), turnId: prompt.turnId) }
    }

    private func sendNext() {
        guard sender == nil, let prompt = outbox.first else { return }
        sender = Task {
            var failure: (any Error)?
            do {
                try await gateway.send(
                    prompt.text, files: prompt.attachments.compactMap(\.file), settings: prompt.settings,
                    chatId: chatId, turnId: prompt.turnId)
            } catch {
                failure = error
            }
            // Withdrawn meanwhile, and the next one is already on its way.
            guard !Task.isCancelled else { return }
            sender = nil
            if let failure {
                // Whatever waited behind it was written to follow it, so it comes back too.
                withdraw(outbox, "Not sent. \(failure.localizedDescription)")
            } else {
                outbox.removeAll { $0.turnId == prompt.turnId }
            }
            sendNext()
        }
    }

    /// Another client deleted the topic. What's shown stays to be read, but nothing goes out any more: the
    /// gateway would start the topic again for it, without anything that was said before.
    func noteDeleted(title: String) {
        deletedTitle = title
        // Whatever is still loading is empty by now.
        loads += 1
        pending = nil
        isUpdating = false
        earlier = .none
        if transcript.isWorking { change { $0.apply(.turnEnd(TurnEnd(chatId: chatId, outcome: "cancelled"))) } }
        stopSending()
    }

    /// Another client wrote to the topic after it was deleted, so the gateway started it again.
    func noteRestored() {
        deletedTitle = nil
        reloadSoon()
    }

    func handDraft(to other: ChatStore) {
        other.draft = draft
        other.attachments = attachments
        draft = ""
        attachments = []
    }

    /// The topic is being deleted, or its gateway signed out of. What hasn't gone out stays here: the
    /// gateway would start the topic again for it.
    func stopSending() {
        withdraw(outbox, nil)
    }

    /// Returns once nothing is left to send.
    func finishSending() async {
        while let sender { await sender.value }
    }

    public func stop() {
        Task {
            do {
                try await gateway.send(
                    "/stop", files: [], settings: TurnSettings(), chatId: chatId, turnId: UUID().uuidString.lowercased())
            } catch {
                report(ToastMessage("Couldn't stop. \(error.localizedDescription)"))
            }
        }
    }

    func handle(_ event: InboundEvent) {
        guard deletedTitle == nil else { return }
        switch event {
        case .historyInvalidated:
            // What was buffered belongs to the history that's gone.
            pending = []
            reloadSoon()
            return
        case .messageAccepted(let message) where unconfirmed.contains(where: { $0.turnId == message.turnId }):
            accepted.insert(message.turnId)
            if let prompt = unconfirmed.first(where: { $0.turnId == message.turnId }) {
                media.adopt(prompt.attachments.map(\.attachment), as: (message.mediaUrls ?? []).map(MediaAttachment.init))
            }
        case .error(_, _, let turnId?, _):
            forget { $0.turnId == turnId }
        default:
            break
        }
        if pending != nil {
            pending?.append(event)
            return
        }
        // The socket can repeat what the page already showed.
        guard !transcript.represents(event) else { return }
        let missedBefore = transcript.missedText
        change { $0.apply(event) }
        if case .turnEnd(let end) = event {
            // Saved before its turn ended, so every later page shows it.
            forget { $0.turnId == end.turnId }
            if end.outcome == "completed" { finishedCount += 1 }
        }
        if transcript.missedText, !missedBefore { reloadSoon() }
    }

    /// A new socket: catch up on what the old one missed.
    func reconnected() {
        guard hasOpened, deletedTitle == nil else { return }
        noteDrop()
        reloadSoon()
    }

    /// A new socket this chat is not shown on: skip the reload until it opens again.
    func markStale() {
        guard hasOpened else { return }
        noteDrop()
        isStale = true
    }

    private func noteDrop() {
        missedLive = true
        transcript.noteDrop()
        // The next page holds what was saved of these, and by then the topic may have been edited.
        if pending != nil { pending = [] }
        atRisk.formUnion(unconfirmed.map(\.turnId).filter { !accepted.contains($0) })
    }

    private func load() async {
        guard deletedTitle == nil else { return }
        loads += 1
        let load = loads
        let acceptedBefore = accepted
        // An unfinished earlier load's buffer carries on: this page is newer, and repeats are skipped.
        if pending == nil { pending = [] }
        isUpdating = missedLive && hasRows
        defer { if load == loads { isUpdating = false } }
        if gateway.status == .connected {
            // Read history only once the socket is subscribed, so the page and the socket overlap
            // rather than leave a gap; `represents` drops the overlap.
            try? await gateway.attach(chatId: chatId)
        }
        do {
            let page = hasEarlierPages ? try await wholePage(before: nil) : try await gateway.history(chatId: chatId, before: nil)
            guard load == loads else { return }
            if page.isMissing, hasShownPage {
                // Most likely deleted. An empty page would take away what's being read before the list says so.
                await checkList()
                guard load == loads else { return }
            }
            var loaded = await Self.project(page, activeTurnId: page.activeTurnId)
            guard load == loads else { return }
            // On the page alone: what's added to it below may be newer than messages it doesn't reach.
            let keepsEarlier = loaded.replace(
                transcript, keepingEarlier: page.generation == generation && !page.startsMidTurn)
            // Chunks already shown are older than anything buffered, and no page holds them, unless their
            // turn has ended meanwhile, or gone on to where a page that holds only its end begins.
            for event in transcript.openChunks
            where event.position?.turnId == page.activeTurnId && !loaded.represents(event)
                && !(page.startsMidTurn && loaded.goesPast(event)) { loaded.apply(event) }
            if missedLive { loaded.markGap() }
            // Acknowledged before this page was asked for, so it shows them unless the gateway keeps
            // none of it, as for `/model`. The rest may be newer than the page and stay shown.
            forget { loaded.containsUser(turnId: $0.turnId) || acceptedBefore.contains($0.turnId) }
            // Neither acknowledged nor saved: the frame went down with the old socket.
            withdraw(
                unconfirmed.filter { atRisk.contains($0.turnId) && !accepted.contains($0.turnId) },
                "Your last message didn't reach the gateway, so it's back in the composer.")
            atRisk = []
            for prompt in unconfirmed {
                loaded.appendLocalUser(prompt.text, attachments: prompt.attachments.map(\.attachment), turnId: prompt.turnId)
            }
            for event in pending ?? [] where !loaded.represents(event) { loaded.apply(event) }
            pending = nil
            missedLive = false
            failedCatchUps = 0
            if !keepsEarlier {
                earlierCursor = page.beforeCursor
                hasEarlierPages = false
                earlier = earlierCursor == nil ? .none : .available
            } else if earlier == .failed {
                earlier = .available
            }
            generation = page.generation
            hasShownPage = !page.events.isEmpty
            change { $0 = loaded }
            phase = .ready
            // A stream that ended while this page loaded can still lack its start; the next page has it.
            if loaded.missedText { reloadSoon() }
        } catch {
            guard load == loads else { return }
            let missed = pending ?? []
            pending = nil
            change { transcript in
                for event in missed where !transcript.represents(event) { transcript.apply(event) }
            }
            if transcript.rows.isEmpty {
                phase = .failed(error.localizedDescription)
                return
            }
            // One notice is enough for a catch-up that goes on trying.
            if failedCatchUps == 0 { report(ToastMessage("Couldn't refresh this topic. \(error.localizedDescription)")) }
            if needsCatchUp { catchUpLater() }
        }
    }

    /// Something was missed while the socket was down, or an answer lacks its beginning.
    private var needsCatchUp: Bool { missedLive || transcript.missedText }

    /// Only a page can bring what was missed, so try again, less and less often.
    private func catchUpLater() {
        let load = loads
        let delay = catchUpDelay * (1 << min(failedCatchUps, 5))
        failedCatchUps += 1
        Task {
            try? await Task.sleep(for: delay)
            // Another load took over, or a new socket will: each catches up by itself.
            guard load == loads, needsCatchUp, !isStale, gateway.status == .connected else { return }
            await self.load()
        }
    }

    /// Stops tracking prompts the gateway has settled: saved, refused, or never kept.
    private func forget(where isSettled: (Prompt) -> Bool) {
        for prompt in unconfirmed where isSettled(prompt) { accepted.remove(prompt.turnId) }
        unconfirmed.removeAll(where: isSettled)
    }

    /// Takes back messages the gateway never got and returns them to the composer, ahead of what's there now.
    private func withdraw(_ prompts: [Prompt], _ reason: String?) {
        let turnIds = Set(prompts.map(\.turnId))
        // Settled ones stay where they are.
        let prompts = unconfirmed.filter { turnIds.contains($0.turnId) }
        if let current = outbox.first, turnIds.contains(current.turnId) {
            sender?.cancel()
            sender = nil
        }
        outbox.removeAll { turnIds.contains($0.turnId) }
        guard !prompts.isEmpty else { return }
        unconfirmed.removeAll { turnIds.contains($0.turnId) }
        change { for turnId in turnIds { $0.discardLocalUser(turnId: turnId) } }
        draft = (prompts.map(\.text) + [draft]).filter { !$0.isEmpty }.joined(separator: "\n\n")
        attachments = prompts.flatMap(\.attachments) + attachments
        if let reason { report(ToastMessage(reason)) }
        sendNext()
    }

    /// The whole topic as text, however much of it is loaded.
    func text() async throws -> String {
        var rows = transcript.visibleRows
        var cursor = earlierCursor
        while let before = cursor {
            let page = try await wholePage(before: before)
            rows = await Self.project(page).visibleRows + rows
            cursor = page.beforeCursor
        }
        return rows.compactMap { row in
            let files = row.attachments.map { "[\($0.name.isEmpty ? $0.kind.rawValue : $0.name)]" }
            func line(_ speaker: String, _ text: String) -> String {
                "\(speaker): " + ([text] + files).filter { !$0.isEmpty }.joined(separator: "\n")
            }
            return switch row.content {
            case .user(let text): line("You", text)
            case .assistant(let text): line("nanobot", text)
            default: nil
            }
        }
        .joined(separator: "\n\n")
    }

    private func change(_ update: (inout Transcript) -> Void) {
        update(&transcript)
        revision += 1
        noteChange()
    }

    private func noteChange() {
        if isWorking != transcript.isWorking { isWorking = transcript.isWorking }
        if context != transcript.context { context = transcript.context }
        if hasRows != transcript.hasVisibleRows { hasRows = transcript.hasVisibleRows }
        if transcript.isWorking, workingSince == nil {
            workingSince = .now
        } else if !transcript.isWorking {
            workingSince = nil
        }
    }
}
