import Foundation

/// A file the gateway holds for this connection, until a message claims it.
public struct UploadedFile: Sendable, Equatable {
    public var reference: String
    public var name: String

    public init(reference: String, name: String) {
        self.reference = reference
        self.name = name
    }
}

/// Client → gateway frames, matching the TUI's `OutboundEvent` subset this app sends.
public enum OutboundEnvelope: Sendable, Equatable {
    /// `requestId` comes back on the `attached` (or `error`) that answers it.
    /// Without a `scope` the chat works in the gateway's default folder, with its default access.
    case newChat(requestId: String, scope: WorkspaceScope? = nil)
    case attach(chatId: String)
    /// `locale` lets the gateway localize slash-command replies.
    /// `options` and `scope` go along only when they were changed here and the gateway may not have them yet.
    case message(
        chatId: String, content: String, turnId: String, locale: String?, media: [UploadedFile] = [],
        options: ModelOptions? = nil, scope: WorkspaceScope? = nil)
    /// Answered by a `session_updated` that carries the scope, or by an `error`.
    case setWorkspaceScope(chatId: String, scope: WorkspaceScope)
    /// An allowlisted mutation (`session.delete`, …) answered by a `webui_response`.
    case request(requestId: String, action: String, payload: [String: JSONValue])

    public func encoded() throws -> Data {
        try Wire.encoder.encode(frame)
    }

    var frame: JSONValue {
        switch self {
        case .newChat(let requestId, let scope):
            var frame: [String: JSONValue] = ["type": "new_chat", "request_id": .string(requestId)]
            if let scope { frame["workspace_scope"] = scope.frame }
            return .object(frame)
        case .attach(let chatId):
            return ["type": "attach", "chat_id": .string(chatId)]
        case .message(let chatId, let content, let turnId, let locale, let media, let options, let scope):
            var frame: [String: JSONValue] = [
                "type": "message", "chat_id": .string(chatId), "content": .string(content),
                "turn_id": .string(turnId), "webui": true,
            ]
            if let locale, content.drop(while: \.isWhitespace).hasPrefix("/") { frame["locale"] = .string(locale) }
            if !media.isEmpty {
                frame["media"] = .array(media.map { ["reference": .string($0.reference), "name": .string($0.name)] })
            }
            if let options { frame["model_options"] = options.frame }
            if let scope { frame["workspace_scope"] = scope.frame }
            return .object(frame)
        case .setWorkspaceScope(let chatId, let scope):
            return ["type": "set_workspace_scope", "chat_id": .string(chatId), "workspace_scope": scope.frame]
        case .request(let requestId, let action, let payload):
            return [
                "type": "webui_request", "request_id": .string(requestId), "action": .string(action),
                "payload": .object(payload),
            ]
        }
    }
}
