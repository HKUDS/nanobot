import Foundation
import NanobotProtocol

/// The WebUI's list preferences (`nanobot/webui/sidebar_state.py`): pins, renames and project
/// names, shared by every client of the gateway. Each write replaces the whole document, so the
/// fields this app does not use, such as split panes, go back unchanged.
public struct SidebarState: Sendable, Equatable, Codable {
    public private(set) var document: JSONValue

    public init(document: JSONValue = .object([:])) {
        self.document = document
    }

    public var pinnedKeys: [String] {
        guard case .array(let values)? = document["pinned_keys"] else { return [] }
        return values.compactMap(\.string)
    }

    public var titleOverrides: [String: String] { strings("title_overrides") }
    public var projectNameOverrides: [String: String] { strings("project_name_overrides") }

    /// The WebUI appends new pins.
    public func pinning(_ key: String, _ pinned: Bool) -> SidebarState {
        var keys = pinnedKeys.filter { $0 != key }
        if pinned { keys.append(key) }
        return setting("pinned_keys", .array(keys.map(JSONValue.string)))
    }

    /// An empty title removes the override, so the gateway's own title shows again.
    public func renaming(_ key: String, to title: String) -> SidebarState {
        var titles = titleOverrides
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        titles[key] = trimmed.isEmpty ? nil : trimmed
        return setting("title_overrides", .object(titles.mapValues(JSONValue.string)))
    }

    private func strings(_ field: String) -> [String: String] {
        guard case .object(let fields)? = document[field] else { return [:] }
        return fields.compactMapValues(\.string)
    }

    private func setting(_ field: String, _ value: JSONValue) -> SidebarState {
        var fields: [String: JSONValue] = if case .object(let fields) = document { fields } else { [:] }
        fields[field] = value
        return SidebarState(document: .object(fields))
    }
}

/// A topic's live state, as the WebUI's status dot shows it.
public enum TopicAttention: Int, Sendable, Comparable {
    /// The last turn ended waiting on the user.
    case recovery
    case running
    case idle

    public static func < (lhs: TopicAttention, rhs: TopicAttention) -> Bool { lhs.rawValue < rhs.rawValue }
}

/// Where topics group: the gateway's default workspace is the general project, every other folder
/// its own. Mirrors `resolveProjectIdentity` in `webui/src/lib/session-intelligence.ts`.
public struct TopicProject: Sendable, Hashable, Identifiable {
    public static let generalId = "general"

    public var id: String
    public var name: String
    public var path: String
    public var isGeneral: Bool

    public init(id: String, name: String, path: String, isGeneral: Bool) {
        self.id = id
        self.name = name
        self.path = path
        self.isGeneral = isGeneral
    }
}

/// A chat as the list shows it: the WebUI's `EnrichedSession`.
public struct Topic: Sendable, Equatable, Identifiable {
    public var session: SessionSummary
    public var title: String
    public var project: TopicProject
    public var attention: TopicAttention
    public var pinned: Bool
    /// Automations that run in this chat; deleting it would remove them.
    public var automationCount: Int

    public var id: String { session.chatId }
    public var key: String { session.key }
    public var isLive: Bool { attention != .idle }
}

/// The list's scope: every project, or one.
public enum TopicScope: Sendable, Hashable {
    case all
    case project(String)
}

/// The chat list arranged the way the WebUI's overview arranges it: live topics first, then one
/// section per project, each sorted by attention, pin and recency.
public struct TopicCatalog: Sendable, Equatable {
    public struct Section: Sendable, Equatable, Identifiable {
        public var project: TopicProject
        public var topics: [Topic]
        public var archivedCount: Int
        public var id: String { project.id }
    }

    public private(set) var open: [Topic] = []
    public private(set) var archived: [Topic] = []
    public private(set) var projects: [Section] = []

    public init() {}

    public init(
        sessions: [SessionSummary], sidebar: SidebarState, automationCounts: [String: Int],
        defaultProjectPath: String?, generalName: String = "Topics"
    ) {
        let pinned = Set(sidebar.pinnedKeys)
        let titles = sidebar.titleOverrides
        let projectNames = sidebar.projectNameOverrides
        let topics = sessions.map { session in
            Topic(
                session: session,
                title: Self.title(of: session, override: titles[session.key]),
                project: Self.project(of: session, defaultPath: defaultProjectPath, names: projectNames, generalName: generalName),
                attention: session.needsAttention ? .recovery : session.isRunning ? .running : .idle,
                pinned: pinned.contains(session.key),
                automationCount: automationCounts[session.key] ?? 0
            )
        }
        open = topics.filter { !$0.session.archived }.sorted(by: Self.byAttentionAndRecency)
        archived = topics.filter(\.session.archived).sorted { Self.recency($0) > Self.recency($1) }
        var sections: [String: Section] = [:]
        var order: [String] = []
        for topic in open + archived {
            let id = topic.project.id
            if sections[id] == nil {
                sections[id] = Section(project: topic.project, topics: [], archivedCount: 0)
                order.append(id)
            }
            if topic.session.archived { sections[id]?.archivedCount += 1 } else { sections[id]?.topics.append(topic) }
        }
        projects = order.compactMap { sections[$0] }.sorted(by: Self.byUrgencyAndRecency)
    }

    /// The WebUI's project order (`session-intelligence.ts`): urgent projects first, then explicit
    /// projects ahead of the general one, then latest activity, then name.
    static func byUrgencyAndRecency(_ lhs: Section, _ rhs: Section) -> Bool {
        func urgency(_ section: Section) -> Int {
            section.topics.reduce(0) { $0 + ($1.attention == .recovery ? 100 : $1.attention == .running ? 10 : 0) }
        }
        func latest(_ section: Section) -> Date { section.topics.map(recency).max() ?? .distantPast }
        if urgency(lhs) != urgency(rhs) { return urgency(lhs) > urgency(rhs) }
        if lhs.project.isGeneral != rhs.project.isGeneral { return rhs.project.isGeneral }
        if latest(lhs) != latest(rhs) { return latest(lhs) > latest(rhs) }
        return lhs.project.name.localizedStandardCompare(rhs.project.name) == .orderedAscending
    }

    /// Running and waiting topics, shown above the projects when the scope is every project.
    public var live: [Topic] { open.filter(\.isLive) }

    /// Projects that get a tab: those with open topics, or archived ones while browsing the archive.
    public func tabs(archived showingArchive: Bool) -> [TopicProject] {
        projects.filter { showingArchive ? $0.archivedCount > 0 : !$0.topics.isEmpty }.map(\.project)
    }

    /// Project sections for a scope. With every project in view, live topics show only above them.
    public func sections(in scope: TopicScope, matching query: String = "") -> [Section] {
        let liveKeys = scope == .all ? Set(live.map(\.key)) : []
        return projects.compactMap { section in
            if case .project(let id) = scope, section.project.id != id { return nil }
            var section = section
            section.topics = section.topics.filter { !liveKeys.contains($0.key) && Self.matches($0, query) }
            return section.topics.isEmpty ? nil : section
        }
    }

    /// The project a topic started under a scope belongs to; nil is the general one, as for every project.
    public func startingProject(in scope: TopicScope) -> TopicProject? {
        guard case .project(let id) = scope, let project = projects.first(where: { $0.project.id == id })?.project,
              !project.isGeneral, !project.path.isEmpty else { return nil }
        return project
    }

    public func live(matching query: String = "") -> [Topic] {
        live.filter { Self.matches($0, query) }
    }

    public func archived(in scope: TopicScope, matching query: String = "") -> [Topic] {
        archived.filter { topic in
            if case .project(let id) = scope, topic.project.id != id { return false }
            return Self.matches(topic, query)
        }
    }

    public func topic(for chatId: String) -> Topic? {
        open.first { $0.id == chatId } ?? archived.first { $0.id == chatId }
    }

    /// The WebUI's title: a shared rename, else the gateway's title, else a one-line preview.
    public static func title(of session: SessionSummary, override: String?) -> String {
        if let override = override?.trimmingCharacters(in: .whitespacesAndNewlines), !override.isEmpty { return override }
        let title = session.title.trimmingCharacters(in: .whitespacesAndNewlines)
        if !title.isEmpty { return title }
        let preview = session.preview.split(whereSeparator: \.isWhitespace).joined(separator: " ")
        if preview.isEmpty { return "New topic" }
        return preview.count <= 60 ? preview : String(preview.prefix(57)) + "…"
    }

    static func project(
        of session: SessionSummary, defaultPath: String?, names: [String: String], generalName: String
    ) -> TopicProject {
        let path = session.projectPath.trimmingCharacters(in: .whitespacesAndNewlines)
        let normalized = normalize(path)
        if normalized.isEmpty || normalized == normalize(defaultPath ?? "") {
            return TopicProject(id: TopicProject.generalId, name: generalName, path: defaultPath ?? "", isGeneral: true)
        }
        let override = names[normalized]?.trimmingCharacters(in: .whitespacesAndNewlines)
        let named = session.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        let name = [override, named].compactMap { $0 }.first { !$0.isEmpty }
            ?? (normalized as NSString).lastPathComponent
        return TopicProject(id: "project:\(normalized)", name: name, path: path, isGeneral: false)
    }

    /// The WebUI compares folders without trailing slashes.
    static func normalize(_ path: String) -> String {
        var path = path.trimmingCharacters(in: .whitespacesAndNewlines)
        while path.count > 1, path.hasSuffix("/") { path.removeLast() }
        return path
    }

    static func recency(_ topic: Topic) -> Date { topic.session.lastActivity ?? .distantPast }

    static func byAttentionAndRecency(_ lhs: Topic, _ rhs: Topic) -> Bool {
        if lhs.attention != rhs.attention { return lhs.attention < rhs.attention }
        if lhs.pinned != rhs.pinned { return lhs.pinned }
        return recency(lhs) > recency(rhs)
    }

    static func matches(_ topic: Topic, _ query: String) -> Bool {
        let needle = query.trimmingCharacters(in: .whitespacesAndNewlines)
        return needle.isEmpty || topic.title.localizedStandardContains(needle)
            || topic.session.preview.localizedStandardContains(needle)
    }
}

/// The WebUI's compact ages: "now", "5 min. ago", "yesterday", "3 days ago", "2 mo. ago".
public enum TopicAge {
    public static func text(since date: Date?, now: Date = .now, locale: Locale = .current) -> String {
        guard let date else { return "" }
        let formatter = RelativeDateTimeFormatter()
        formatter.locale = locale
        formatter.unitsStyle = .short
        formatter.dateTimeStyle = .named
        let minutes = max(0, Int(now.timeIntervalSince(date) / 60))
        if minutes == 0 { return formatter.localizedString(from: DateComponents(second: 0)) }
        if minutes < 60 { return formatter.localizedString(from: DateComponents(minute: -minutes)) }
        let hours = minutes / 60
        if hours < 24 { return formatter.localizedString(from: DateComponents(hour: -hours)) }
        let days = hours / 24
        if days < 30 { return formatter.localizedString(from: DateComponents(day: -days)) }
        if days < 365 { return formatter.localizedString(from: DateComponents(month: -(days / 30))) }
        return formatter.localizedString(from: DateComponents(year: -(days / 365)))
    }

    /// A running topic's elapsed time, as `formatElapsedDuration`: "42s", "3m 07s", "1h 5m".
    public static func elapsed(since start: Date?, now: Date = .now) -> String {
        guard let start else { return "" }
        let total = max(0, Int(now.timeIntervalSince(start)))
        let (hours, minutes, seconds) = (total / 3600, total % 3600 / 60, total % 60)
        if hours > 0 { return "\(hours)h \(minutes)m" }
        if minutes > 0 { return "\(minutes)m " + String(format: "%02d", seconds) + "s" }
        return "\(seconds)s"
    }
}
