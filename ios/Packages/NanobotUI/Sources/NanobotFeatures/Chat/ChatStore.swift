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

    public let chatId: String
    public private(set) var transcript = Transcript()
    public private(set) var phase: Phase = .loading
    public private(set) var modelName: String?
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
    }

    /// Messages the socket hasn't taken, oldest first. They go one at a time: text sent right after
    /// a photo must not overtake its upload.
    private var outbox: [Prompt] = []
    @ObservationIgnored private var sender: Task<Void, Never>?

    @ObservationIgnored private let gateway: any GatewayService
    @ObservationIgnored private let media: MediaStore
    @ObservationIgnored private let report: @MainActor (ToastMessage) -> Void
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
    /// Not subscribed on the current socket: the next `open()` reloads.
    @ObservationIgnored private var isStale = false

    init(
        chatId: String, gateway: any GatewayService, media: MediaStore, commands: [SlashCommand],
        report: @escaping @MainActor (ToastMessage) -> Void, onSend: @escaping @MainActor (String) -> Void
    ) {
        self.chatId = chatId
        self.gateway = gateway
        self.media = media
        self.commands = commands
        self.report = report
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
        await Task { await load() }.value
    }

    public func reload() async { await load() }

    /// Start buffering now, so nothing between the reason to reload and the load itself is lost.
    private func reloadSoon() {
        if pending == nil { pending = [] }
        Task { await load() }
    }

    public func send() {
        let text = draft.trimmingCharacters(in: .whitespacesAndNewlines)
        guard hasDraft, !isPreparing else { return }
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
        let prompt = Prompt(turnId: UUID().uuidString.lowercased(), text: text, attachments: attachments)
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
                    prompt.text, files: prompt.attachments.compactMap(\.file), chatId: chatId, turnId: prompt.turnId)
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
                try await gateway.send("/stop", files: [], chatId: chatId, turnId: UUID().uuidString.lowercased())
            } catch {
                report(ToastMessage("Couldn't stop. \(error.localizedDescription)"))
            }
        }
    }

    func handle(_ event: InboundEvent) {
        switch event {
        case .turnModelUpdated(_, let name):
            modelName = name
        case .historyInvalidated:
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
        guard hasOpened else { return }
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
        atRisk.formUnion(unconfirmed.map(\.turnId).filter { !accepted.contains($0) })
    }

    private func load() async {
        loads += 1
        let load = loads
        let acceptedBefore = accepted
        // An unfinished earlier load's buffer carries on: this page is newer, and repeats are skipped.
        if pending == nil { pending = [] }
        if gateway.status == .connected {
            // Read history only once the socket is subscribed, so the page and the socket overlap
            // rather than leave a gap; `represents` drops the overlap.
            try? await gateway.attach(chatId: chatId)
        }
        do {
            let page = try await gateway.history(chatId: chatId)
            guard load == loads else { return }
            var loaded = Transcript(history: page.events, activeTurnId: page.activeTurnId)
            // Chunks already shown are older than anything buffered, and no page holds them.
            for event in transcript.openChunks where !loaded.represents(event) { loaded.apply(event) }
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
            } else {
                report(ToastMessage("Couldn't refresh this topic. \(error.localizedDescription)"))
            }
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

    private func change(_ update: (inout Transcript) -> Void) {
        update(&transcript)
        revision += 1
        if transcript.isWorking, workingSince == nil {
            workingSince = .now
        } else if !transcript.isWorking {
            workingSince = nil
        }
    }
}
