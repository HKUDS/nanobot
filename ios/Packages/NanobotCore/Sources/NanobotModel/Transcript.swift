import Foundation
import NanobotProtocol

public struct ToolCall: Sendable, Equatable, Identifiable {
    public enum State: Sendable, Equatable { case running, done, failed }

    public var id: String
    public var name: String
    public var arguments: JSONValue?
    public var result: JSONValue?
    public var error: String?
    public var state: State
    public var batchId: String?

    public init(
        id: String, name: String, arguments: JSONValue? = nil, result: JSONValue? = nil, error: String? = nil,
        state: State, batchId: String? = nil
    ) {
        self.id = id
        self.name = name
        self.arguments = arguments
        self.result = result
        self.error = error
        self.state = state
        self.batchId = batchId
    }
}

public struct TranscriptRow: Sendable, Equatable, Identifiable {
    public enum Content: Sendable, Equatable {
        case user(String)
        case assistant(String)
        case reasoning(String, isStreaming: Bool)
        /// One uninterrupted run of tool calls and progress lines.
        case activity(calls: [ToolCall], notes: [String])
        case fileEdits([FileEdit])
        case notice(String, isFailure: Bool)
    }

    /// Stays the same for as long as the row is shown, through reloads and pages added above it.
    public internal(set) var id: Int
    public var content: Content
    /// Files sent with a message, by the user or the agent.
    public var attachments: [MediaAttachment]
    public var turnId: String?
    /// What started the row, the same live and in every page that holds it.
    var origin: Origin?

    enum Origin: Hashable, Sendable {
        case prompt(turnId: String)
        case event(TurnPosition)
        case compaction(String)
    }

    public init(id: Int, content: Content, attachments: [MediaAttachment] = [], turnId: String? = nil) {
        self.id = id
        self.content = content
        self.attachments = attachments
        self.turnId = turnId
    }
}

/// Projects gateway events onto display rows, for history pages and the live stream alike.
///
/// This follows the TUI transcript (`tui/src/client/api.ts` `fetchHistory` and `app/app.ts`);
/// the gateway remains the owner of what happened, this only decides how it is grouped.
///
/// A history page and the socket overlap: the gateway saves an event before sending it, so live
/// frames that arrive after a page can repeat it. Saved events keep their `turn_seq`, so the page
/// remembers what it covers and `represents(_:)` names the repeats. Chunks are never saved; a saved
/// `*_end` stands for its chunks from `text_from_seq` on.
public struct Transcript: Sendable, Equatable {
    public private(set) var rows: [TranscriptRow] = []
    public private(set) var isWorking = false
    /// A stream ended whose start this transcript never saw, and the end did not bring its text:
    /// a fresh history page has it.
    public private(set) var missedText = false
    /// Chunks of streams still open. No page holds them, so a reload must carry them over.
    public private(set) var openChunks: [InboundEvent] = []

    /// Ids run up from here for new rows, and down from `firstId` for earlier ones, so a row keeps its
    /// id however much is added on either side.
    /// How full the model's context was at the newest point that says; nil if none does.
    public private(set) var context: ContextUsage?
    /// What `context` was last read from, even if that was "unknown"; nil if nothing has said yet.
    private var contextSource: ContextSource?
    private var nextId = 0
    private var firstId = 0
    /// Ids of rows this transcript took the place of, for when the same rows come back.
    private var spareIds = SpareIds()
    /// What the event being applied starts, if it starts a row.
    private var origin: TranscriptRow.Origin?
    /// Something is missing right above this row: what the socket missed while it was down.
    private var gap: Int?
    private var stream: Segment?
    private var lastAnswer: Segment?
    private var reasoning: Segment?
    private var saved = Coverage()

    private struct Segment: Sendable, Equatable {
        var row: Int
        var turnId: String?
        var streamId: String?
        /// `turn_seq` of the first chunk this transcript saw, to compare with `text_from_seq`.
        var startSeq: Int?
        /// The socket dropped while this stream was open, so chunks sent meanwhile are lost.
        var hasGap = false
    }

    private struct SpareIds: Sendable {
        private var byOrigin: [TranscriptRow.Origin: Int] = [:]
        /// In order, for rows whose events carry no position: the nth of a role is the same row.
        private var byRole: [Slot: [Int]] = [:]
        private var taken: Set<Int> = []

        /// Rows without text or files aren't shown, so they never stand for one that is.
        private struct Slot: Hashable, Sendable {
            var role: TranscriptRow.Role
            var isVisible: Bool

            init(_ row: TranscriptRow) { (role, isVisible) = (row.role, Transcript.isVisible(row)) }
        }

        init(_ rows: ArraySlice<TranscriptRow> = []) {
            for row in rows {
                if let origin = row.origin { byOrigin[origin] = row.id }
                byRole[Slot(row), default: []].append(row.id)
            }
        }

        /// The id of the row that began with the same event.
        mutating func take(sameAs row: TranscriptRow) -> Int? {
            guard let origin = row.origin, let id = byOrigin[origin], taken.insert(id).inserted else { return nil }
            return id
        }

        /// The id of the next row that can only be this one.
        mutating func take(like row: TranscriptRow) -> Int? {
            guard let id = byRole[Slot(row)]?.first(where: { !taken.contains($0) }) else { return nil }
            taken.insert(id)
            return id
        }
    }

    private enum Phase: Sendable { case answer, reasoning }

    /// What a history page holds.
    private struct Coverage: Sendable, Equatable {
        struct Text: Sendable, Equatable {
            var turnId: String
            var phase: Phase
            var streamId: String?
            var from: Int?
            var through: Int
        }

        var positions: Set<TurnPosition> = []
        var texts: [Text] = []
        var endedTurns: Set<String> = []
        var compactions: Set<String> = []

        mutating func record(_ event: InboundEvent) {
            if let position = event.position { positions.insert(position) }
            switch event {
            case .streamEnd(let end): recordText(end, phase: .answer)
            case .reasoningEnd(let end): recordText(end, phase: .reasoning)
            case .turnEnd(let end): if let turnId = end.turnId { endedTurns.insert(turnId) }
            case .contextCompaction(_, let id, let phase, _): compactions.insert("\(id)\u{0}\(phase)")
            default: break
            }
        }

        private mutating func recordText(_ end: StreamEnd, phase: Phase) {
            guard let turnId = end.turnId, let through = end.turnSeq else { return }
            texts.append(Text(turnId: turnId, phase: phase, streamId: end.streamId, from: end.textFromSeq, through: through))
        }

        func covers(_ chunk: TextChunk, phase: Phase) -> Bool {
            guard let turnId = chunk.turnId, let seq = chunk.turnSeq else { return false }
            if endedTurns.contains(turnId) { return true }
            return texts.contains {
                $0.turnId == turnId && $0.phase == phase && $0.streamId == chunk.streamId
                    && ($0.from ?? 0) <= seq && seq < $0.through
            }
        }

        func covers(_ event: InboundEvent) -> Bool {
            switch event {
            case .delta(let chunk): return covers(chunk, phase: .answer)
            case .reasoningDelta(let chunk): return covers(chunk, phase: .reasoning)
            // Signs of a turn at work mean nothing once the page shows it ended.
            case .messageAccepted(let accepted):
                return endedTurns.contains(accepted.activeTurnId ?? accepted.turnId)
            case .goalStatus(_, _, let turnId):
                return turnId.map(endedTurns.contains) ?? false
            case .contextCompaction(_, let id, let phase, _):
                return compactions.contains("\(id)\u{0}\(phase)")
            case .recoveryState(_, let state):
                return endedTurns.contains(state.turnId)
            default:
                return event.position.map(positions.contains) ?? false
            }
        }
    }

    public init() {}

    public init(history: [InboundEvent], activeTurnId: String? = nil) {
        for event in history {
            apply(event)
            saved.record(event)
        }
        isWorking = activeTurnId != nil
        if !isWorking { closeReasoning() }
        missedText = false
    }

    public static func == (lhs: Transcript, rhs: Transcript) -> Bool {
        lhs.rows == rhs.rows && lhs.isWorking == rhs.isWorking
    }

    /// Rows worth drawing: an assistant row stays hidden until it has text or files.
    public var visibleRows: [TranscriptRow] { rows.filter(Self.isVisible) }

    public var hasVisibleRows: Bool { rows.contains(where: Self.isVisible) }

    fileprivate static func isVisible(_ row: TranscriptRow) -> Bool {
        if case .assistant(let text) = row.content { !isBlank(text) || !row.attachments.isEmpty } else { true }
    }

    /// Runs for every row on every update, so it stops at the first letter and copies nothing.
    private static func isBlank(_ text: String) -> Bool { text.allSatisfy(\.isWhitespace) }

    /// Whether the newest output is a live stream, so a separate working indicator would repeat it.
    public var isStreamingAnswer: Bool { isWorking && stream != nil }

    /// Whether the history page this transcript was built from already holds `event`.
    public func represents(_ event: InboundEvent) -> Bool {
        saved.covers(event)
    }

    /// Whether the history page goes on past `event` in the same turn.
    public func goesPast(_ event: InboundEvent) -> Bool {
        guard let position = event.position else { return false }
        return saved.positions.contains { $0.turnId == position.turnId && $0.turnSeq > position.turnSeq }
    }

    /// Whether a prompt with this turn is shown, saved or still local.
    public func containsUser(turnId: String) -> Bool {
        rows.contains { $0.turnId == turnId && $0.isUser }
    }

    private struct ContextSource {
        var turnId: String?
    }

    private mutating func noteContext(_ usage: TurnUsage?, window: Int?, turnId: String?) {
        guard let tokens = usage?.contextTokens, let window, window > 0 else { return }
        context = ContextUsage(tokens: tokens, window: window)
        contextSource = ContextSource(turnId: turnId)
    }

    private mutating func takeContext(of other: Transcript) {
        context = other.context
        contextSource = other.contextSource
    }

    /// Adds the page before this one above it.
    public mutating func prepend(_ page: Transcript) {
        var page = page
        if contextSource == nil { takeContext(of: page) }
        // Its last turn may go on in the rows below, but nothing in it still runs.
        page.settleRunningCalls(failed: false)
        var earlier = page.rows
        // A turn too long for one page is cut anywhere, even inside a run of tool calls.
        if let last = earlier.last, let first = rows.first, last.turnId == first.turnId,
           case .activity(var calls, let notes) = last.content, case .activity(let laterCalls, let laterNotes) = first.content {
            for call in laterCalls { Self.merge(call, into: &calls) }
            rows[0].content = .activity(calls: calls, notes: notes + laterNotes)
            earlier.removeLast()
        }
        firstId -= earlier.count
        for index in earlier.indices { earlier[index].id = firstId + index }
        insertAbove(earlier)
    }

    /// Takes the place of `shown`, which was built from an older page. Rows both hold keep their ids.
    ///
    /// With `keepingEarlier`, the rows from before this page stay above it, but only if its first row is
    /// among those shown: sharing some later row, or just a turn, can leave messages missing in between
    /// that nothing would ever load. Call it before adding anything to the page. Returns whether any stayed.
    public mutating func replace(_ shown: Transcript, keepingEarlier: Bool) -> Bool {
        // Pages leave out the requests of a turn that's still running, so what those said is newer.
        if let source = shown.contextSource {
            let isRunning = source.turnId.map { turnId in
                !saved.endedTurns.contains(turnId) && rows.contains { $0.turnId == turnId }
            }
            if contextSource == nil || isRunning == true { takeContext(of: shown) }
        }
        var start: Int?
        if keepingEarlier, let first = rows.firstIndex(where: { $0.origin != nil }),
           var index = shown.rows.firstIndex(where: { $0.origin == rows[first].origin }), index < shown.gap ?? .max {
            // Nothing names a few notices; the ones right before it are in this page too.
            for _ in 0..<first where index > 0 && shown.rows[index - 1].origin == nil { index -= 1 }
            start = index
        }
        nextId = shown.nextId
        firstId = shown.firstId
        spareIds = SpareIds(shown.rows[(start ?? 0)...])
        // Exact matches first, so that no other row takes their ids.
        let exact = rows.map { spareIds.take(sameAs: $0) }
        for index in rows.indices { rows[index].id = exact[index] ?? spareIds.take(like: rows[index]) ?? newId() }
        guard let start, start > 0 else { return false }
        insertAbove(Array(shown.rows[..<start]))
        return true
    }

    private mutating func newId() -> Int {
        defer { nextId += 1 }
        return nextId
    }

    private mutating func insertAbove(_ earlier: [TranscriptRow]) {
        rows.insert(contentsOf: earlier, at: 0)
        stream?.row += earlier.count
        lastAnswer?.row += earlier.count
        reasoning?.row += earlier.count
        if let gap { self.gap = gap + earlier.count }
    }

    /// The socket dropped: whatever comes next, something may be missing before it until a page covers it.
    public mutating func noteDrop() {
        if gap == nil { gap = rows.count }
    }

    /// The socket dropped while streams were open: no page holds their chunks and the ones sent
    /// meanwhile are gone, so each open stream's end must bring the saved text instead.
    public mutating func markGap() {
        stream?.hasGap = true
        reasoning?.hasGap = true
    }

    /// Show a sent prompt immediately; the gateway confirms it with `message_accepted`.
    public mutating func appendLocalUser(_ text: String, attachments: [MediaAttachment] = [], turnId: String) {
        closeTurnSegments()
        origin = .prompt(turnId: turnId)
        append(.user(text), attachments: attachments, turnId: turnId)
    }

    /// Withdraw a prompt the socket never accepted, so it can return to the composer.
    public mutating func discardLocalUser(turnId: String) {
        // Close segments while their row positions are still valid; the next event starts fresh ones.
        closeTurnSegments()
        lastAnswer = nil
        rows.removeAll { $0.turnId == turnId && $0.isUser }
    }

    public mutating func apply(_ event: InboundEvent) {
        trackOpenChunks(event)
        origin = Self.origin(of: event)
        switch event {
        case .messageAccepted(let accepted):
            if accepted.runsTurn { isWorking = true }
            // From here on the gateway's copies stand for this device's, as they do in history.
            if let media = accepted.mediaUrls, !media.isEmpty,
               let row = rows.firstIndex(where: { $0.turnId == accepted.turnId && $0.isUser }) {
                rows[row].attachments = media.map(MediaAttachment.init)
            }
        case .userMessage(let message):
            let attachments = (message.mediaUrls ?? []).map(MediaAttachment.init)
            guard !Self.isBlank(message.text) || !attachments.isEmpty else { return }
            if let turnId = message.turnId, rows.contains(where: { $0.turnId == turnId && $0.isUser }) { return }
            closeTurnSegments()
            append(.user(message.text), attachments: attachments, turnId: message.turnId)
        case .goalStatus(_, let running, _):
            isWorking = running
        case .delta(let chunk):
            isWorking = true
            closeReasoning()
            appendAnswer(chunk)
        case .streamEnd(let end):
            endAnswer(end)
        case .reasoningDelta(let chunk):
            isWorking = true
            if let current = reasoning, case .reasoning(let previous, _) = rows[current.row].content {
                rows[current.row].content = .reasoning(previous + chunk.text, isStreaming: true)
            } else {
                let row = append(.reasoning(chunk.text, isStreaming: true), turnId: chunk.turnId)
                reasoning = Segment(row: row, turnId: chunk.turnId, streamId: chunk.streamId, startSeq: chunk.turnSeq)
            }
        case .reasoningEnd(let end):
            endReasoning(end)
        case .message(let message):
            applyMessage(message)
        case .fileEdit(let batch):
            guard !batch.edits.isEmpty else { return }
            if let last = rows.indices.last, rows[last].turnId == batch.turnId, case .fileEdits(let previous) = rows[last].content {
                rows[last].content = .fileEdits(Self.merge(previous, batch.edits))
            } else {
                append(.fileEdits(batch.edits), turnId: batch.turnId)
            }
        case .turnEnd(let end):
            if end.outcome == "failed" {
                append(.notice(TurnFailureText.line(for: end), isFailure: true), turnId: end.turnId)
            }
            settleRunningCalls(failed: end.outcome == "failed" || end.outcome == "cancelled" || end.outcome == "interrupted")
            closeTurnSegments()
            lastAnswer = nil
            isWorking = false
            noteContext(end.usage, window: end.contextWindowTokens, turnId: end.turnId)
        case .turnFailureNotice(let failure):
            append(.notice(TurnFailureText.line(kind: failure.failureKind, errorKind: failure.failureErrorKind),
                           isFailure: true), turnId: nil)
        case .modelRequest(let request):
            noteContext(request.usage, window: request.contextWindowTokens, turnId: request.turnId)
        case .contextCompaction(_, _, let phase, let snapshot):
            if phase == "succeeded" {
                // Without the gateway's estimate nobody knows what is left, only that it's less than before.
                context = snapshot.map {
                    ContextUsage(tokens: $0.estimatedTokens, window: $0.contextWindowTokens, isEstimate: true)
                }
                contextSource = ContextSource(turnId: nil)
                append(.notice("Earlier messages were summarized to free up context", isFailure: false), turnId: nil)
            }
        case .recoveryState(_, let state):
            // As in the WebUI. A new message supersedes the interrupted turn, and runs by itself.
            if state.isResuming { isWorking = true } else if state.reason != "superseded" { isWorking = false }
        case .error(_, let detail, let turnId, _):
            append(.notice(detail ?? "The gateway rejected the request", isFailure: true), turnId: turnId)
        case .ready, .attached, .historyInvalidated, .sessionUpdated, .turnModelUpdated, .runtimeModelUpdated,
             .retryStatus, .response, .sidebarStateUpdated, .sessionsChanged, .unknown:
            break
        }
    }

    private static func origin(of event: InboundEvent) -> TranscriptRow.Origin? {
        switch event {
        case .userMessage(let message): message.turnId.map { .prompt(turnId: $0) }
        case .contextCompaction(_, let id, _, _): .compaction(id)
        // A saved end stands for its chunks, and the row began with the first of them.
        case .streamEnd(let end), .reasoningEnd(let end):
            end.turnId.flatMap { turnId in
                (end.textFromSeq ?? end.turnSeq).map { .event(TurnPosition(turnId: turnId, turnSeq: $0)) }
            }
        default: event.position.map { .event($0) }
        }
    }

    private mutating func trackOpenChunks(_ event: InboundEvent) {
        switch event {
        case .delta, .reasoningDelta:
            openChunks.append(event)
        case .streamEnd(let end):
            openChunks.removeAll { if case .delta(let chunk) = $0 { chunk.turnId == end.turnId && chunk.streamId == end.streamId } else { false } }
        case .reasoningEnd(let end):
            openChunks.removeAll {
                if case .reasoningDelta(let chunk) = $0 { chunk.turnId == end.turnId && chunk.streamId == end.streamId } else { false }
            }
        case .turnEnd(let end):
            openChunks.removeAll { $0.position?.turnId == end.turnId }
        default:
            break
        }
    }

    private mutating func endAnswer(_ end: StreamEnd) {
        if let current = stream {
            if let text = end.text {
                rows[current.row].content = .assistant(text)
            } else if Self.missedStart(of: current, before: end) {
                missText(in: current.row)
            }
            lastAnswer = current
        } else if let text = end.text, !text.isEmpty {
            // A saved end carries the text its chunks streamed.
            let row = append(.assistant(text), turnId: end.turnId)
            lastAnswer = Segment(row: row, turnId: end.turnId, streamId: end.streamId)
        } else if end.textFromSeq != nil {
            missText(in: nil)
        }
        if end.resuming != true || end.mergeNext != true { stream = nil }
    }

    private mutating func endReasoning(_ end: StreamEnd) {
        let text = end.text.flatMap { $0.isEmpty ? nil : $0 }
        if let current = reasoning {
            if let text {
                rows[current.row].content = .reasoning(text, isStreaming: false)
            } else if Self.missedStart(of: current, before: end) {
                missText(in: current.row)
            }
        } else if let text {
            append(.reasoning(text, isStreaming: false), turnId: end.turnId)
        } else if end.textFromSeq != nil {
            missText(in: nil)
        }
        closeReasoning()
    }

    /// A row lacks its beginning, or is missing altogether. Only a page that covers it makes it whole, so
    /// none that starts further down may join these rows.
    private mutating func missText(in row: Int?) {
        missedText = true
        let end = row.map { $0 + 1 } ?? rows.count
        gap = min(gap ?? end, end)
    }

    private static func missedStart(of segment: Segment, before end: StreamEnd) -> Bool {
        if segment.hasGap { return true }
        guard let from = end.textFromSeq, let start = segment.startSeq else { return false }
        return start > from
    }

    private mutating func applyMessage(_ message: AgentMessage) {
        if message.kind == "reasoning" { return }
        if message.isActivity {
            isWorking = true
            closeReasoning()
            appendActivity(message)
            return
        }
        let attachments = (message.mediaUrls ?? []).map(MediaAttachment.init)
        // Files without text are a message of their own, not a new version of the answer.
        if message.sideChannel == true || message.renderAs == "text" || (Self.isBlank(message.text) && !attachments.isEmpty) {
            append(.assistant(message.text), attachments: attachments, turnId: message.turnId)
            return
        }
        // A final message can repeat the answer already delivered by the stream.
        if let current = stream, current.turnId == message.turnId {
            rows[current.row].content = .assistant(message.text)
            rows[current.row].attachments += attachments
            lastAnswer = current
        } else if let answer = lastAnswer, answer.turnId == message.turnId,
                  rows[answer.row].content == .assistant(message.text) {
            rows[answer.row].attachments += attachments
            return
        } else {
            let row = append(.assistant(message.text), attachments: attachments, turnId: message.turnId)
            lastAnswer = Segment(row: row, turnId: message.turnId)
        }
        stream = nil
    }

    private mutating func appendAnswer(_ chunk: TextChunk) {
        if let current = stream, current.turnId == chunk.turnId, current.streamId == chunk.streamId,
           case .assistant(let previous) = rows[current.row].content {
            rows[current.row].content = .assistant(previous + chunk.text)
        } else {
            let row = append(.assistant(chunk.text), turnId: chunk.turnId)
            stream = Segment(row: row, turnId: chunk.turnId, streamId: chunk.streamId, startSeq: chunk.turnSeq)
        }
    }

    private mutating func appendActivity(_ message: AgentMessage) {
        let row: Int
        // One turn's calls never join another's: a page can start between them.
        if let last = rows.indices.last, rows[last].turnId == message.turnId, case .activity = rows[last].content, stream == nil {
            row = last
        } else {
            row = append(.activity(calls: [], notes: []), turnId: message.turnId)
        }
        guard case .activity(var calls, var notes) = rows[row].content else { return }
        let events = message.toolEvents ?? []
        if events.isEmpty {
            let note = message.text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !note.isEmpty, notes.last != note { notes.append(note) }
        }
        for event in events {
            let id = event.callId.flatMap { $0.isEmpty ? nil : $0 } ?? "\(rows[row].id)-\(calls.count)"
            let call = ToolCall(
                id: id,
                name: event.name ?? "tool",
                arguments: event.arguments,
                result: event.result,
                error: event.error.flatMap { $0.isEmpty ? nil : $0.text },
                state: event.phase == "error" ? .failed : event.phase == "end" ? .done : .running,
                batchId: event.batchId
            )
            Self.merge(call, into: &calls)
        }
        rows[row].content = .activity(calls: calls, notes: notes)
    }

    /// Adds a call, or what a later event says about one already there.
    private static func merge(_ call: ToolCall, into calls: inout [ToolCall]) {
        guard let index = calls.firstIndex(where: { $0.id == call.id }) else {
            calls.append(call)
            return
        }
        let previous = calls[index]
        calls[index] = call
        calls[index].arguments = call.arguments ?? previous.arguments
        calls[index].result = call.result ?? previous.result
        calls[index].batchId = call.batchId ?? previous.batchId
    }

    /// A turn that ended cannot leave calls spinning; unfinished ones stopped with it.
    private mutating func settleRunningCalls(failed: Bool) {
        for index in rows.indices {
            guard case .activity(var calls, let notes) = rows[index].content,
                  calls.contains(where: { $0.state == .running }) else { continue }
            for call in calls.indices where calls[call].state == .running {
                calls[call].state = failed ? .failed : .done
            }
            rows[index].content = .activity(calls: calls, notes: notes)
        }
    }

    private mutating func closeReasoning() {
        if let current = reasoning, case .reasoning(let text, _) = rows[current.row].content {
            rows[current.row].content = .reasoning(text, isStreaming: false)
        }
        reasoning = nil
    }

    private mutating func closeTurnSegments() {
        stream = nil
        closeReasoning()
    }

    @discardableResult
    private mutating func append(
        _ content: TranscriptRow.Content, attachments: [MediaAttachment] = [], turnId: String?
    ) -> Int {
        var row = TranscriptRow(id: 0, content: content, attachments: attachments, turnId: turnId)
        row.origin = origin
        // An event can start more than one row; only the first is named after it.
        origin = nil
        row.id = spareIds.take(sameAs: row) ?? spareIds.take(like: row) ?? newId()
        rows.append(row)
        return rows.count - 1
    }

    private static func merge(_ previous: [FileEdit], _ next: [FileEdit]) -> [FileEdit] {
        var merged = previous
        for edit in next {
            if let index = merged.firstIndex(where: { $0.path == edit.path && $0.callId == edit.callId }) {
                merged[index] = edit
            } else {
                merged.append(edit)
            }
        }
        return merged
    }
}

extension TranscriptRow {
    /// What a row is within its turn. The nth of a role is the same row in every page that holds it.
    struct Role: Hashable {
        enum Kind { case user, assistant, reasoning, activity, fileEdits, notice }

        var turnId: String?
        var kind: Kind
    }

    var role: Role {
        let kind: Role.Kind = switch content {
        case .user: .user
        case .assistant: .assistant
        case .reasoning: .reasoning
        case .activity: .activity
        case .fileEdits: .fileEdits
        case .notice: .notice
        }
        return Role(turnId: turnId, kind: kind)
    }

    var isUser: Bool { role.kind == .user }
}
