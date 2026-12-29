import Foundation
import NanobotProtocol

/// Compact tool summaries, ported from the TUI's `rendering/tool-renderers.ts`.
extension ToolCall {
    public enum Kind: Sendable, Equatable {
        case shell, read, edit, search, web, agent, other
    }

    private static let shellTools: Set<String> = ["exec", "exec_command", "shell", "run_command"]
    private static let readTools: Set<String> = ["read_file", "read"]
    private static let editTools: Set<String> = ["write_file", "write", "edit_file", "apply_patch", "edit"]

    public var kind: Kind {
        if Self.shellTools.contains(name) { return .shell }
        if Self.readTools.contains(name) { return .read }
        if Self.editTools.contains(name) { return .edit }
        switch name {
        case "rg", "glob", "grep", "list_dir": return .search
        case "web_search", "web_fetch": return .web
        case "spawn", "spawn_agent": return .agent
        default: return .other
        }
    }

    public var label: String {
        switch kind {
        case .shell: return state == .done ? "Ran" : state == .failed ? "Command failed" : "Running"
        case .read: return state == .running ? "Reading" : "Read"
        case .edit: return state == .done ? "Edited" : state == .failed ? "Edit failed" : "Editing"
        case .agent: return state == .done ? "Delegated" : state == .failed ? "Delegation failed" : "Delegating"
        case .search:
            return name == "rg" ? (state == .done ? "Searched files" : state == .failed ? "Search failed" : "Searching files") : name
        case .web: return name == "web_search" ? "Searched web" : "Fetched"
        case .other: return Self.humanized(name)
        }
    }

    public var detail: String {
        if state == .failed, let error { return Self.compact(error) }
        let args = arguments ?? .object([:])
        switch kind {
        case .shell: return Self.compact(args["command"] ?? args["cmd"] ?? result?["output"])
        case .read, .edit: return Self.compact(args["path"] ?? args["file_path"] ?? result?["path"])
        case .agent: return Self.compact(args["label"] ?? args["task"], limit: 56)
        case .web: return Self.compact(args["query"] ?? args["q"] ?? args["url"])
        case .search:
            if case .array(let values) = args["args"] { return Self.compact(values.map(\.text).joined(separator: " ")) }
        case .other:
            break
        }
        if !args.isEmpty { return Self.compact(args) }
        return Self.compact(result)
    }

    /// Full text worth showing when a call is expanded: output, or the error that stopped it.
    public var output: String? {
        if let error, !error.isEmpty { return error }
        guard let result, !result.isEmpty else { return nil }
        if let text = result["output"]?.string ?? result["stdout"]?.string ?? result["content"]?.string ?? result.string {
            return text.isEmpty ? nil : text
        }
        return result.text
    }

    /// What a run of calls did, e.g. "Ran 3 commands, read 2 files, and edited a file".
    public static func summary(of calls: [ToolCall]) -> String {
        var order: [Kind] = []
        var counts: [Kind: Int] = [:]
        for call in calls {
            if counts[call.kind] == nil { order.append(call.kind) }
            counts[call.kind, default: 0] += 1
        }
        let phrases = order.enumerated().map { index, kind in
            let phrase = Self.phrase(kind, count: counts[kind] ?? 0)
            return index == 0 ? phrase : phrase.prefix(1).lowercased() + phrase.dropFirst()
        }
        return phrases.formatted(.list(type: .and))
    }

    private static func phrase(_ kind: Kind, count: Int) -> String {
        let one = count == 1
        switch kind {
        case .shell: return one ? "Ran a command" : "Ran \(count) commands"
        case .read: return one ? "Read a file" : "Read \(count) files"
        case .edit: return one ? "Edited a file" : "Edited \(count) files"
        case .search: return one ? "Ran a search" : "Ran \(count) searches"
        case .web: return one ? "Checked the web" : "Made \(count) web lookups"
        case .agent: return one ? "Delegated a task" : "Delegated \(count) tasks"
        case .other: return one ? "Used a tool" : "Used \(count) tools"
        }
    }

    static func compact(_ value: JSONValue?, limit: Int = 88) -> String {
        guard let value, !value.isEmpty else { return "" }
        return compact(value.text, limit: limit)
    }

    static func compact(_ text: String, limit: Int = 88) -> String {
        let line = text.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        return line.count > limit ? String(line.prefix(limit - 1)) + "…" : line
    }

    /// `list_mcp_tools` → "List mcp tools": readable without pretending to know the tool.
    static func humanized(_ name: String) -> String {
        let words = name.split(whereSeparator: { $0 == "_" || $0 == "-" || $0 == "." }).joined(separator: " ")
        return words.prefix(1).uppercased() + words.dropFirst()
    }
}

/// Turn failure copy, matching the TUI's `platform/turn-failure.ts` English lines.
enum TurnFailureText {
    static func line(for end: TurnEnd) -> String {
        line(kind: end.failureKind, errorKind: end.failureErrorKind, attempts: end.failureAttempts)
    }

    static func line(kind: String?, errorKind: String?, attempts: Int? = nil) -> String {
        guard kind == "model" else {
            return kind == "tool"
                ? "A tool failed before the request could finish"
                : "An internal error prevented the request from finishing"
        }
        switch errorKind {
        case "context_window_exceeded":
            return "This request exceeds the model's context window. Shorten your input or start a new session with /new."
        case "empty_final_response_length": return "The model reached its output limit before returning a final answer."
        case "empty_final_response": return "The model did not return a final reply."
        case "unsupported_image":
            return "Image input is off for this preset. Check the preset or select a model that supports images."
        case "billing":
            return "Model provider quota is unavailable. Add credit or check billing for the provider account, then try again."
        default:
            let reason = switch errorKind {
            case "connection": "Could not connect to the model provider"
            case "timeout": "Model provider request timed out"
            case "rate_limit": "Model provider rate limit reached"
            case "server": "Model provider service error"
            default: "Model provider request failed"
            }
            let retries = attempts.map { $0 > 0 ? " The request still failed on attempt \($0), so retries stopped." : "" } ?? ""
            return "\(reason).\(retries) Check the provider configuration or service status, then try again."
        }
    }
}
