import Foundation

/// Gateway → client frames this app understands, shared by the live socket and history pages.
///
/// The gateway owns these shapes (`nanobot/webui/outbound_wire.py`); unknown events decode to
/// `.unknown` so a newer gateway can add events without breaking the client.
public enum InboundEvent: Sendable, Equatable {
    /// `upload` is where this connection may send files; the gateway forgets both together.
    case ready(chatId: String, upload: UploadTarget? = nil)
    /// `requestId` echoes the `new_chat` that created the chat; an `attach` gets none.
    case attached(chatId: String, requestId: String?)
    case messageAccepted(MessageAccepted)
    case userMessage(UserMessage)
    case message(AgentMessage)
    case delta(TextChunk)
    case streamEnd(StreamEnd)
    case reasoningDelta(TextChunk)
    case reasoningEnd(StreamEnd)
    case fileEdit(FileEdits)
    case turnEnd(TurnEnd)
    case goalStatus(chatId: String, running: Bool, turnId: String?)
    case historyInvalidated(chatId: String)
    case sessionUpdated(chatId: String)
    case turnModelUpdated(chatId: String, modelName: String)
    case runtimeModelUpdated(modelName: String)
    case turnFailureNotice(TurnFailure)
    case contextCompaction(chatId: String, compactionId: String, phase: String)
    case retryStatus(chatId: String, state: String, errorKind: String)
    case recoveryState(chatId: String, status: String, recoveryId: String)
    case response(WebUIResponse)
    /// Another client changed the shared list preferences; carries the whole saved document.
    case sidebarStateUpdated(JSONValue)
    /// Chats were archived, restored or deleted elsewhere: list them again.
    case sessionsChanged
    case error(chatId: String?, detail: String?, turnId: String?, requestId: String?)
    case unknown(String)

    public var chatId: String? {
        switch self {
        case .ready(let chatId, _), .attached(let chatId, _), .goalStatus(let chatId, _, _),
             .historyInvalidated(let chatId), .sessionUpdated(let chatId), .turnModelUpdated(let chatId, _),
             .contextCompaction(let chatId, _, _), .retryStatus(let chatId, _, _), .recoveryState(let chatId, _, _):
            chatId
        case .messageAccepted(let accepted): accepted.chatId
        case .userMessage(let message): message.chatId
        case .message(let message): message.chatId
        case .delta(let chunk), .reasoningDelta(let chunk): chunk.chatId
        case .streamEnd(let end), .reasoningEnd(let end): end.chatId
        case .fileEdit(let edits): edits.chatId
        case .turnEnd(let end): end.chatId
        case .turnFailureNotice(let failure): failure.chatId
        case .error(let chatId, _, _, _): chatId
        case .runtimeModelUpdated, .response, .sidebarStateUpdated, .sessionsChanged, .unknown: nil
        }
    }

    /// Where the gateway put this event in its turn. Saved history carries the same position as the
    /// live frame, which is how a client tells a replayed event from a new one.
    public var position: TurnPosition? {
        let turnId: String?, turnSeq: Int?
        switch self {
        case .userMessage(let message): (turnId, turnSeq) = (message.turnId, message.turnSeq)
        case .message(let message): (turnId, turnSeq) = (message.turnId, message.turnSeq)
        case .delta(let chunk), .reasoningDelta(let chunk): (turnId, turnSeq) = (chunk.turnId, chunk.turnSeq)
        case .streamEnd(let end), .reasoningEnd(let end): (turnId, turnSeq) = (end.turnId, end.turnSeq)
        case .fileEdit(let edits): (turnId, turnSeq) = (edits.turnId, edits.turnSeq)
        case .turnEnd(let end): (turnId, turnSeq) = (end.turnId, end.turnSeq)
        default: return nil
        }
        guard let turnId, let turnSeq else { return nil }
        return TurnPosition(turnId: turnId, turnSeq: turnSeq)
    }

    public static func decode(_ data: Data) throws -> InboundEvent {
        try Wire.decoder.decode(InboundEvent.self, from: data)
    }
}

/// One event's place in a turn: `turn_seq` counts the turn's events in the order the gateway made them.
public struct TurnPosition: Sendable, Hashable {
    public var turnId: String
    public var turnSeq: Int

    public init(turnId: String, turnSeq: Int) {
        self.turnId = turnId
        self.turnSeq = turnSeq
    }
}

public struct UploadTarget: Sendable, Equatable, Decodable {
    public var path: String
    public var token: String

    public init(path: String, token: String) {
        self.path = path
        self.token = token
    }
}

/// The gateway took a message. It runs as a turn only when `startsTurn` is set or a turn already
/// owns the chat (`activeTurnId`); commands such as `/help` are answered inline and run none.
public struct MessageAccepted: Sendable, Equatable, Decodable {
    public var chatId: String
    public var turnId: String
    public var startsTurn: Bool?
    public var activeTurnId: String?
    /// The files that came with it, as the gateway saved them.
    public var mediaUrls: [MediaItem]?

    public init(
        chatId: String, turnId: String, startsTurn: Bool? = nil, activeTurnId: String? = nil, mediaUrls: [MediaItem]? = nil
    ) {
        self.chatId = chatId
        self.turnId = turnId
        self.startsTurn = startsTurn
        self.activeTurnId = activeTurnId
        self.mediaUrls = mediaUrls
    }

    public var runsTurn: Bool { startsTurn == true || activeTurnId != nil }
}

/// A file sent with a message. `url` is a path the gateway signed, so fetching it needs no token;
/// it is empty once the file is gone. Live agent messages leave `kind` out.
public struct MediaItem: Sendable, Equatable, Decodable {
    public var kind: String?
    public var name: String?
    public var url: String?

    public init(kind: String? = nil, name: String? = nil, url: String? = nil) {
        self.kind = kind
        self.name = name
        self.url = url
    }
}

public struct UserMessage: Sendable, Equatable, Decodable {
    public var chatId: String
    public var text: String
    public var mediaUrls: [MediaItem]?
    public var turnId: String?
    public var turnSeq: Int?
    public var startsTurn: Bool?

    public init(
        chatId: String, text: String, mediaUrls: [MediaItem]? = nil, turnId: String? = nil, turnSeq: Int? = nil,
        startsTurn: Bool? = nil
    ) {
        self.chatId = chatId
        self.text = text
        self.mediaUrls = mediaUrls
        self.turnId = turnId
        self.turnSeq = turnSeq
        self.startsTurn = startsTurn
    }
}

/// A `delta` or `reasoning_delta`. Never saved: history has only the `*_end` that completes it.
public struct TextChunk: Sendable, Equatable, Decodable {
    public var chatId: String
    public var text: String
    public var turnId: String?
    public var turnSeq: Int?
    public var streamId: String?

    public init(chatId: String, text: String, turnId: String? = nil, turnSeq: Int? = nil, streamId: String? = nil) {
        self.chatId = chatId
        self.text = text
        self.turnId = turnId
        self.turnSeq = turnSeq
        self.streamId = streamId
    }
}

public struct AgentMessage: Sendable, Equatable, Decodable {
    public var chatId: String
    public var text: String
    public var mediaUrls: [MediaItem]?
    /// `tool_hint` and `progress` are activity, `reasoning` is thinking; neither is answer text.
    public var kind: String?
    public var toolEvents: [ToolEvent]?
    public var sideChannel: Bool?
    public var renderAs: String?
    public var turnId: String?
    public var turnSeq: Int?

    public init(
        chatId: String, text: String, mediaUrls: [MediaItem]? = nil, kind: String? = nil, toolEvents: [ToolEvent]? = nil,
        sideChannel: Bool? = nil, renderAs: String? = nil, turnId: String? = nil, turnSeq: Int? = nil
    ) {
        self.chatId = chatId
        self.text = text
        self.mediaUrls = mediaUrls
        self.kind = kind
        self.toolEvents = toolEvents
        self.sideChannel = sideChannel
        self.renderAs = renderAs
        self.turnId = turnId
        self.turnSeq = turnSeq
    }

    public var isActivity: Bool { kind == "tool_hint" || kind == "progress" }
}

/// One phase of one tool call; `start` and `end`/`error` share a `call_id`.
public struct ToolEvent: Sendable, Equatable, Decodable {
    public var phase: String?
    public var callId: String?
    /// Calls the gateway ran concurrently in one batch (`nanobot/agent/tools/execution.py`).
    public var batchId: String?
    public var name: String?
    public var arguments: JSONValue?
    public var result: JSONValue?
    public var error: JSONValue?
    public var errorCode: String?

    public init(
        phase: String? = nil, callId: String? = nil, batchId: String? = nil, name: String? = nil,
        arguments: JSONValue? = nil, result: JSONValue? = nil, error: JSONValue? = nil, errorCode: String? = nil
    ) {
        self.phase = phase
        self.callId = callId
        self.batchId = batchId
        self.name = name
        self.arguments = arguments
        self.result = result
        self.error = error
        self.errorCode = errorCode
    }
}

/// A `stream_end` or `reasoning_end`. Saved, it carries the whole text; live, usually none.
public struct StreamEnd: Sendable, Equatable, Decodable {
    public var chatId: String
    public var text: String?
    public var resuming: Bool?
    public var mergeNext: Bool?
    public var turnId: String?
    public var turnSeq: Int?
    public var streamId: String?
    /// The `turn_seq` of the stream's first chunk: whoever saw it later missed the start.
    public var textFromSeq: Int?

    public init(
        chatId: String, text: String? = nil, resuming: Bool? = nil, mergeNext: Bool? = nil, turnId: String? = nil,
        turnSeq: Int? = nil, streamId: String? = nil, textFromSeq: Int? = nil
    ) {
        self.chatId = chatId
        self.text = text
        self.resuming = resuming
        self.mergeNext = mergeNext
        self.turnId = turnId
        self.turnSeq = turnSeq
        self.streamId = streamId
        self.textFromSeq = textFromSeq
    }
}

public struct FileEdits: Sendable, Equatable, Decodable {
    public var chatId: String
    public var edits: [FileEdit]
    public var turnId: String?
    public var turnSeq: Int?

    public init(chatId: String, edits: [FileEdit], turnId: String? = nil, turnSeq: Int? = nil) {
        self.chatId = chatId
        self.edits = edits
        self.turnId = turnId
        self.turnSeq = turnSeq
    }
}

public struct FileEdit: Sendable, Equatable, Decodable {
    public var callId: String?
    public var path: String?
    public var added: Int?
    public var deleted: Int?
    public var status: String?
    public var operation: String?

    public init(
        callId: String? = nil, path: String? = nil, added: Int? = nil, deleted: Int? = nil,
        status: String? = nil, operation: String? = nil
    ) {
        self.callId = callId
        self.path = path
        self.added = added
        self.deleted = deleted
        self.status = status
        self.operation = operation
    }
}

public struct TurnEnd: Sendable, Equatable, Decodable {
    public var chatId: String
    public var turnId: String?
    public var turnSeq: Int?
    public var outcome: String?
    public var failureKind: String?
    public var failureErrorKind: String?
    public var failureAttempts: Int?
    public var latencyMs: Int?

    public init(
        chatId: String, turnId: String? = nil, turnSeq: Int? = nil, outcome: String? = nil, failureKind: String? = nil,
        failureErrorKind: String? = nil, failureAttempts: Int? = nil, latencyMs: Int? = nil
    ) {
        self.chatId = chatId
        self.turnId = turnId
        self.turnSeq = turnSeq
        self.outcome = outcome
        self.failureKind = failureKind
        self.failureErrorKind = failureErrorKind
        self.failureAttempts = failureAttempts
        self.latencyMs = latencyMs
    }
}

public struct TurnFailure: Sendable, Equatable, Decodable {
    public var chatId: String
    public var failureKind: String
    public var failureErrorKind: String?
}

/// Reply to a `webui_request` mutation, correlated by `request_id`.
public struct WebUIResponse: Sendable, Equatable, Decodable {
    public struct Failure: Sendable, Equatable, Decodable {
        public var status: Int
        public var message: String
    }

    public var requestId: String
    public var ok: Bool
    public var result: JSONValue?
    public var error: Failure?
}

extension InboundEvent: Decodable {
    private enum Head: String, CodingKey { case event }

    private struct Chat: Decodable {
        var chatId: String
        var requestId: String?
    }

    private struct Ready: Decodable {
        var chatId: String
        var upload: UploadTarget?
    }

    private struct Status: Decodable {
        var chatId: String
        var status: String
        var turnId: String?
    }

    private struct Model: Decodable {
        var chatId: String?
        var modelName: String
    }

    private struct Compaction: Decodable {
        var chatId: String
        var compactionId: String
        var phase: String
    }

    private struct Retry: Decodable {
        var chatId: String
        var state: String
        var errorKind: String
    }

    private struct Recovery: Decodable {
        var chatId: String
        var status: String
        var recoveryId: String
    }

    private struct SidebarUpdate: Decodable {
        var state: JSONValue
    }

    private struct Failure: Decodable {
        var chatId: String?
        var detail: String?
        var reason: String?
        var turnId: String?
        var requestId: String?
    }

    public init(from decoder: any Decoder) throws {
        let name = try decoder.container(keyedBy: Head.self).decode(String.self, forKey: .event)
        switch name {
        case "ready":
            let ready = try Ready(from: decoder)
            self = .ready(chatId: ready.chatId, upload: ready.upload)
        case "attached":
            let chat = try Chat(from: decoder)
            self = .attached(chatId: chat.chatId, requestId: chat.requestId)
        case "message_accepted":
            self = .messageAccepted(try MessageAccepted(from: decoder))
        case "user_message":
            self = .userMessage(try UserMessage(from: decoder))
        case "message":
            self = .message(try AgentMessage(from: decoder))
        case "delta":
            self = .delta(try TextChunk(from: decoder))
        case "stream_end":
            self = .streamEnd(try StreamEnd(from: decoder))
        case "reasoning_delta":
            self = .reasoningDelta(try TextChunk(from: decoder))
        case "reasoning_end":
            self = .reasoningEnd(try StreamEnd(from: decoder))
        case "file_edit":
            self = .fileEdit(try FileEdits(from: decoder))
        case "turn_end":
            self = .turnEnd(try TurnEnd(from: decoder))
        case "goal_status":
            let status = try Status(from: decoder)
            self = .goalStatus(chatId: status.chatId, running: status.status == "running", turnId: status.turnId)
        case "history_invalidated":
            self = .historyInvalidated(chatId: try Chat(from: decoder).chatId)
        case "session_updated":
            self = .sessionUpdated(chatId: try Chat(from: decoder).chatId)
        case "turn_model_updated":
            let model = try Model(from: decoder)
            guard let chatId = model.chatId else {
                throw DecodingError.dataCorrupted(.init(
                    codingPath: decoder.codingPath, debugDescription: "turn_model_updated needs chat_id"))
            }
            self = .turnModelUpdated(chatId: chatId, modelName: model.modelName)
        case "runtime_model_updated":
            self = .runtimeModelUpdated(modelName: try Model(from: decoder).modelName)
        case "turn_failure_notice":
            self = .turnFailureNotice(try TurnFailure(from: decoder))
        case "context_compaction":
            let compaction = try Compaction(from: decoder)
            self = .contextCompaction(
                chatId: compaction.chatId, compactionId: compaction.compactionId, phase: compaction.phase)
        case "retry_status":
            let retry = try Retry(from: decoder)
            self = .retryStatus(chatId: retry.chatId, state: retry.state, errorKind: retry.errorKind)
        case "recovery_state":
            let recovery = try Recovery(from: decoder)
            self = .recoveryState(chatId: recovery.chatId, status: recovery.status, recoveryId: recovery.recoveryId)
        case "webui_response":
            self = .response(try WebUIResponse(from: decoder))
        case "sidebar_state_updated":
            self = .sidebarStateUpdated(try SidebarUpdate(from: decoder).state)
        case "sessions_changed":
            self = .sessionsChanged
        case "error":
            let failure = try Failure(from: decoder)
            self = .error(
                chatId: failure.chatId, detail: failure.reason ?? failure.detail, turnId: failure.turnId,
                requestId: failure.requestId)
        default:
            self = .unknown(name)
        }
    }
}
