import Foundation
import NanobotProtocol

/// How much of the model's context a topic fills.
public struct ContextUsage: Sendable, Equatable {
    public var tokens: Int
    public var window: Int
    /// Counted by the gateway after a compaction rather than reported by the model.
    public var isEstimate: Bool

    public init(tokens: Int, window: Int, isEstimate: Bool = false) {
        self.tokens = tokens
        self.window = window
        self.isEstimate = isEstimate
    }

    public var fraction: Double { window > 0 ? min(1, max(0, Double(tokens) / Double(window))) : 0 }
}

/// A model configuration kept on the gateway, which a topic picks by name.
public struct ModelPreset: Sendable, Equatable, Identifiable, Codable {
    public var name: String
    public var model: String
    public var provider: String
    /// The one that stands for the gateway's plain model settings. It has no name of its own.
    public var isDefault: Bool
    /// How much its turns think unless the topic says otherwise; nil leaves that to the model.
    public var effort: String?
    /// The levels its model takes. Empty if the topic can't change it.
    public var efforts: [String]
    /// Whether the provider can say more precisely which levels the model takes.
    public var hasCatalog: Bool

    public init(
        name: String, model: String, provider: String = "", isDefault: Bool = false, effort: String? = nil,
        efforts: [String] = [], hasCatalog: Bool = false
    ) {
        self.name = name
        self.model = model
        self.provider = provider
        self.isDefault = isDefault
        self.effort = effort
        self.efforts = efforts
        self.hasCatalog = hasCatalog
    }

    public var id: String { name }
    public var title: String { isDefault ? "Default" : name }
    public var modelName: String { Self.shortName(of: model) }

    /// `anthropic/claude-x` without its vendor.
    public static func shortName(of model: String) -> String {
        model.split(separator: "/").last.map(String.init) ?? model
    }
}

public struct ModelSettings: Sendable, Equatable, Codable {
    /// In the order the gateway falls back through them.
    public var presets: [ModelPreset]
    /// What topics use that haven't picked one.
    public var defaultPreset: String

    public init(presets: [ModelPreset], defaultPreset: String) {
        self.presets = presets
        self.defaultPreset = defaultPreset
    }

    /// The preset a topic uses; one that was since renamed or removed falls back to the default.
    public func preset(named name: String?) -> ModelPreset? {
        presets.first { $0.name == name } ?? presets.first { $0.name == defaultPreset }
    }

    /// What a topic can switch to, as the WebUI offers them: the plain settings only while it uses them.
    public func choices(using current: ModelPreset?) -> [ModelPreset] {
        let named = presets.filter { !$0.isDefault }
        guard let current, current.isDefault else { return named }
        return [current] + named
    }
}

/// How much a topic's turns think: the levels to pick from, named as in the WebUI.
public struct Thinking: Sendable, Equatable {
    /// nil leaves it to the model.
    public var selected: String?
    /// The levels in order, then any modes besides them.
    public var values: [String?]

    private static let scale = ["none", "minimal", "low", "medium", "high", "xhigh", "max"]

    /// nil if there is nothing to say about this model.
    public init?(preset: ModelPreset, options: ModelOptions) {
        let selected = options.reasoningEffort ?? preset.effort
        var known: [String] = []
        for value in preset.efforts + [preset.effort, selected].compactMap(\.self) where !known.contains(value) {
            known.append(value)
        }
        guard !known.isEmpty else { return nil }
        let levels = Self.scale.filter(known.contains)
        self.selected = selected
        values = levels + known.filter { !levels.contains($0) } + (preset.effort == nil ? [nil] : [])
    }

    public var canChange: Bool { values.count > 1 }

    public func name(of value: String?) -> String {
        switch value {
        case nil: values.contains("auto") ? "Default" : "Auto"
        case "none": "Off"
        case "minimal": "Minimal"
        case "low": "Light"
        case "medium": "Balanced"
        case "high": "Deep"
        case "xhigh": "Extra deep"
        case "max": "Maximum"
        case "auto": "Auto"
        case "ultra": "Ultra"
        case "persistent": "Persistent"
        case let other?: other
        }
    }

    public func help(for value: String?) -> String? {
        switch value {
        case nil, "auto": "The model decides when to think more"
        case "none": "Answers without extra thinking"
        case "minimal": "Brief reasoning for simple instructions"
        case "low": "Often faster for simple questions"
        case "medium": "Balances speed and depth for everyday tasks"
        case "high": "Analyzing complex problems may take longer"
        case "xhigh": "More thought for multi-step reasoning"
        case "max": "For tough problems that may take longer"
        default: nil
        }
    }
}

/// What a message changes about its topic, for choices the gateway may not have yet.
public struct TurnSettings: Sendable, Equatable {
    public var options: ModelOptions?
    public var scope: WorkspaceScope?

    public init(options: ModelOptions? = nil, scope: WorkspaceScope? = nil) {
        self.options = options
        self.scope = scope
    }
}
