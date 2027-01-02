import Foundation
import NanobotDesign
import NanobotModel
import NanobotProtocol
import Observation

/// The gateway's model presets, shared by every topic.
@MainActor @Observable
final class ModelCatalog {
    private(set) var settings: ModelSettings?
    /// The levels providers named, by preset. They beat the ones in the settings, which can be a guess.
    private var efforts: [String: [String]] = [:]

    @ObservationIgnored private let gateway: any GatewayService
    @ObservationIgnored private var loads = 0
    @ObservationIgnored private var asked: Set<String> = []

    init(gateway: any GatewayService) {
        self.gateway = gateway
        settings = gateway.savedModelSettings()
    }

    func load() async {
        loads += 1
        let load = loads
        guard let settings = try? await gateway.modelSettings(), load == loads else { return }
        // A preset can now stand for another model.
        for preset in settings.presets where preset != self.settings?.presets.first(where: { $0.name == preset.name }) {
            efforts[preset.name] = nil
            asked.remove(preset.name)
        }
        if settings != self.settings { self.settings = settings }
    }

    func preset(named name: String?) -> ModelPreset? {
        guard var preset = settings?.preset(named: name) else { return nil }
        if let efforts = efforts[preset.name] { preset.efforts = efforts }
        return preset
    }

    /// Once per preset: the gateway asks the provider, which can take a while and name hundreds of models.
    func loadEfforts(of preset: ModelPreset) async {
        guard preset.hasCatalog, asked.insert(preset.name).inserted else { return }
        do {
            let known = try await gateway.efforts(of: preset.model, provider: preset.provider)
            guard let known, asked.contains(preset.name) else { return }
            efforts[preset.name] = known.filter { !$0.isEmpty }
        } catch {
            asked.remove(preset.name)
        }
    }
}

/// How one topic runs: its model, how much that thinks, and what its tools may touch.
///
/// The gateway's list of topics says what holds. A choice made here shows over it until the list has
/// caught up, and goes along with messages until then, as the gateway only keeps some of them that way.
@MainActor @Observable
public final class TopicSettings {
    private struct Choice<Value: Equatable> {
        var value: Value
        /// What the gateway may still list from before it: what it listed then, and earlier choices on
        /// their way. Anything else it lists is this choice, or a newer one from another client.
        var older: [Value]
        /// The gateway has it, or a message is bringing it.
        var isOut: Bool

        /// nil if the gateway holds `value` anyway.
        init?(_ value: Value, listed: Value, after previous: Choice?, isOut: Bool) {
            older = [listed] + (previous?.older ?? [])
            if let previous, previous.isOut { older.append(previous.value) }
            if older.allSatisfy({ $0 == value }) { return nil }
            self.value = value
            self.isOut = isOut
        }
    }

    /// nil for a topic that has yet to start. What's chosen for it stays here until it does.
    let chatId: String?
    /// A switch of models on its way. Messages wait for it, or they'd run on the old one.
    private(set) var switching: String?
    private(set) var isChangingAccess = false

    private var presetChoice: Choice<String?>?
    private var optionsChoice: Choice<ModelOptions>?
    private var accessChoice: Choice<AccessMode?>?

    @ObservationIgnored private let gateway: any GatewayService
    @ObservationIgnored private let sessions: SessionsStore
    @ObservationIgnored private let catalog: ModelCatalog
    @ObservationIgnored private let report: @MainActor (ToastMessage) -> Void

    init(
        chatId: String?, gateway: any GatewayService, sessions: SessionsStore, catalog: ModelCatalog,
        report: @escaping @MainActor (ToastMessage) -> Void
    ) {
        self.chatId = chatId
        self.gateway = gateway
        self.sessions = sessions
        self.catalog = catalog
        self.report = report
    }

    private var listed: SessionSummary? { chatId.flatMap(sessions.session(for:)) }

    /// nil until the gateway's presets have loaded.
    var preset: ModelPreset? {
        catalog.preset(named: switching ?? (presetChoice.map(\.value) ?? listed?.modelPreset))
    }

    var presets: [ModelPreset] { catalog.settings?.choices(using: preset) ?? [] }

    var thinking: Thinking? {
        preset.flatMap { Thinking(preset: $0, options: switching == nil ? options : ModelOptions()) }
    }

    /// nil while it's unknown where the topic works.
    var access: AccessMode? { scope?.access }

    /// What a message sent now has to bring along.
    func forMessage() -> TurnSettings {
        optionsChoice?.isOut = true
        return TurnSettings(options: optionsChoice?.value, scope: accessChoice == nil ? nil : scope)
    }

    /// What was chosen for a topic that has yet to start; nil where it follows the gateway.
    var startingPreset: String? { presetChoice?.value }
    var startingOptions: ModelOptions? { optionsChoice?.value }

    func startingScope(in project: TopicProject?) -> WorkspaceScope? {
        // Like the WebUI, the narrower access where the gateway hasn't said which is its default.
        if let project { return WorkspaceScope(projectPath: project.path, access: access ?? .restricted) }
        return accessChoice == nil ? nil : scope
    }

    private var options: ModelOptions { optionsChoice?.value ?? listed?.modelOptions ?? ModelOptions() }

    private var scope: WorkspaceScope? {
        let path = listed.map(\.projectPath).flatMap { $0.isEmpty ? nil : $0 } ?? sessions.defaultScope?.projectPath
        let mode = accessChoice?.value ?? listed?.access ?? sessions.defaultScope?.access
        guard let path, let mode else { return nil }
        return WorkspaceScope(projectPath: path, access: mode)
    }

    func loadEfforts() async {
        if let preset { await catalog.loadEfforts(of: preset) }
    }

    func selectPreset(_ name: String) async {
        guard switching == nil, name != preset?.name else { return }
        guard let chatId else {
            presetChoice = Choice(name, listed: catalog.settings?.defaultPreset, after: nil, isOut: false)
            optionsChoice = nil
            return
        }
        switching = name
        defer { switching = nil }
        do {
            let selected = try await gateway.selectPreset(name, chatId: chatId)
            presetChoice = Choice(selected, listed: listed?.modelPreset, after: presetChoice, isOut: true)
            // The gateway dropped the topic's own options along with the old model.
            choose(ModelOptions(), isOut: true)
            sessions.refreshSoon()
        } catch {
            report(ToastMessage("Couldn't switch models. \(error.localizedDescription)"))
        }
    }

    /// Kept here until a message brings it to the gateway.
    func selectThinking(_ effort: String?) {
        var options = options
        options.reasoningEffort = effort
        choose(options, isOut: false)
    }

    func selectAccess(_ mode: AccessMode) async {
        guard !isChangingAccess, var scope, scope.access != mode else { return }
        guard let chatId else {
            accessChoice = Choice(mode, listed: sessions.defaultScope?.access, after: nil, isOut: false)
            return
        }
        isChangingAccess = true
        defer { isChangingAccess = false }
        scope.access = mode
        do {
            try await gateway.setScope(scope, chatId: chatId)
            accessChoice = Choice(mode, listed: listed?.access, after: accessChoice, isOut: true)
            sessions.refreshSoon()
        } catch GatewayError.rejected("chat_running") {
            report(ToastMessage("Access can change once nanobot has finished"))
        } catch {
            report(ToastMessage("Couldn't change access. \(error.localizedDescription)"))
        }
    }

    /// The gateway listed its topics again.
    func noteListed() {
        guard let listed else { return }
        if let choice = presetChoice, !choice.older.contains(listed.modelPreset) { presetChoice = nil }
        if let choice = optionsChoice, !choice.older.contains(listed.modelOptions) { optionsChoice = nil }
        if let choice = accessChoice, !choice.older.contains(listed.access) { accessChoice = nil }
    }

    /// `isOut` if the gateway has them already; otherwise the next message brings them.
    func choose(_ options: ModelOptions, isOut: Bool = false) {
        optionsChoice = Choice(options, listed: listed?.modelOptions ?? ModelOptions(), after: optionsChoice, isOut: isOut)
    }
}
