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
    public var commands: [SlashCommand]

    @ObservationIgnored private let gateway: any GatewayService
    @ObservationIgnored private let report: @MainActor (ToastMessage) -> Void
    @ObservationIgnored private let onSend: @MainActor (String) -> Void
    /// Live events that arrive while history loads, applied on top of it.
    @ObservationIgnored private var pending: [InboundEvent]?
    /// Bumped by every load; only the newest may install its page.
    @ObservationIgnored private var loads = 0
    @ObservationIgnored private var hasOpened = false
    /// Prompts sent from here that no page has shown yet, oldest first. The gateway echoes a prompt
    /// to other devices only, so a page read before it saved one would otherwise lose it here.
    @ObservationIgnored private var unconfirmed: [(turnId: String, text: String)] = []
    /// Turns the gateway acknowledged with `message_accepted`, which it sends only after saving the prompt.
    @ObservationIgnored private var accepted: Set<String> = []
    /// The socket dropped since the last page: open streams lost chunks, and prompts may not have arrived.
    @ObservationIgnored private var missedLive = false
    /// Not subscribed on the current socket: the next `open()` reloads.
    @ObservationIgnored private var isStale = false

    init(
        chatId: String, gateway: any GatewayService, commands: [SlashCommand],
        report: @escaping @MainActor (ToastMessage) -> Void, onSend: @escaping @MainActor (String) -> Void
    ) {
        self.chatId = chatId
        self.gateway = gateway
        self.commands = commands
        self.report = report
        self.onSend = onSend
    }

    public var suggestions: [SlashCommand] { SlashCommand.suggestions(for: draft, in: commands) }

    public var hasDraft: Bool { !draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }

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
        guard !text.isEmpty else { return }
        draft = ""
        // As in the WebUI, a stop is the Stop button, not a message; everything else shows as sent.
        if SlashCommand.lifecycle(of: text, in: commands) == "stop_active_turn" {
            stop()
            return
        }
        let turnId = UUID().uuidString.lowercased()
        change { $0.appendLocalUser(text, turnId: turnId) }
        unconfirmed.append((turnId, text))
        sentCount += 1
        onSend(text)
        Task {
            do {
                try await gateway.send(text, chatId: chatId, turnId: turnId)
            } catch {
                withdraw(turnId, text)
                report(ToastMessage("Not sent. \(error.localizedDescription)"))
            }
        }
    }

    public func stop() {
        Task {
            do {
                try await gateway.send("/stop", chatId: chatId, turnId: UUID().uuidString.lowercased())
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
        missedLive = true
        reloadSoon()
    }

    /// A new socket this chat is not shown on: skip the reload until it opens again.
    func markStale() {
        guard hasOpened else { return }
        missedLive = true
        isStale = true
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
            if missedLive {
                // Neither acknowledged nor saved: the frame went down with the old socket.
                for prompt in unconfirmed where !accepted.contains(prompt.turnId) { withdraw(prompt.turnId, prompt.text) }
            }
            for prompt in unconfirmed { loaded.appendLocalUser(prompt.text, turnId: prompt.turnId) }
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
    private func forget(where isSettled: ((turnId: String, text: String)) -> Bool) {
        for prompt in unconfirmed where isSettled(prompt) { accepted.remove(prompt.turnId) }
        unconfirmed.removeAll(where: isSettled)
    }

    /// Takes back a prompt the gateway never got and returns it to the composer.
    private func withdraw(_ turnId: String, _ text: String) {
        unconfirmed.removeAll { $0.turnId == turnId }
        change { $0.discardLocalUser(turnId: turnId) }
        if draft.isEmpty { draft = text }
        if missedLive { report(ToastMessage("Your last message didn't reach the gateway, so it's back in the composer.")) }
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
