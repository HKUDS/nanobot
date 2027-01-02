import Foundation

/// How a topic's turns differ from its model preset; nil follows the preset. The gateway keeps the
/// ones that came with the topic's last message, and replaces both at once.
public struct ModelOptions: Sendable, Hashable, Codable {
    public var reasoningEffort: String?
    /// The speed of a Codex preset. The app doesn't offer it, and only hands back what other clients chose.
    public var codexFastMode: JSONValue?

    public init(reasoningEffort: String? = nil, codexFastMode: JSONValue? = nil) {
        self.reasoningEffort = reasoningEffort
        self.codexFastMode = codexFastMode
    }

    var frame: JSONValue {
        ["reasoning_effort": reasoningEffort.map(JSONValue.string) ?? .null, "codex_fast_mode": codexFastMode ?? .null]
    }
}

/// What the agent's tools may touch while they work in a topic.
public enum AccessMode: String, Sendable, Hashable, CaseIterable, Codable {
    case restricted, full
}

/// A topic's project folder, and the access its tools have from there.
public struct WorkspaceScope: Sendable, Hashable, Codable {
    public var projectPath: String
    public var projectName: String
    public var access: AccessMode

    public init(projectPath: String, projectName: String = "", access: AccessMode) {
        self.projectPath = projectPath
        self.projectName = projectName
        self.access = access
    }

    private enum Keys: String, CodingKey { case projectPath, projectName, accessMode }

    public init(from decoder: any Decoder) throws {
        let fields = try decoder.container(keyedBy: Keys.self)
        projectPath = try fields.decodeIfPresent(String.self, forKey: .projectPath) ?? ""
        projectName = try fields.decodeIfPresent(String.self, forKey: .projectName) ?? ""
        // As in the WebUI, a mode this app doesn't know shows as the wider one, never as a limit.
        access = try fields.decodeIfPresent(String.self, forKey: .accessMode) == "restricted" ? .restricted : .full
    }

    public func encode(to encoder: any Encoder) throws {
        var fields = encoder.container(keyedBy: Keys.self)
        try fields.encode(projectPath, forKey: .projectPath)
        try fields.encode(projectName, forKey: .projectName)
        try fields.encode(access, forKey: .accessMode)
    }

    var frame: JSONValue {
        ["project_path": .string(projectPath), "access_mode": .string(access.rawValue)]
    }
}
