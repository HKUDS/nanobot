import AppKit
import Foundation
import ServiceManagement

struct MainStatus: Decodable {
    let current, latest, status: String
    let target: String?
    var lines: [String] { ["Current: \(current)", "Latest main: \(latest)", status] }
}

@MainActor
final class DesktopController: ObservableObject {
    private enum Activity {
        case idle, operating, quitPending, quitting
    }

    @Published private(set) var status = "Starting..."
    @Published private(set) var isRunning = false
    @Published private var activity = Activity.idle
    @Published private(set) var startAtLogin = SMAppService.mainApp.status == .enabled
    @Published private(set) var hasLegacyTerminalCommand = false
    var isBusy: Bool { activity != .idle }
    @Published private(set) var mainStatus = MainStatus(current: "—", latest: "—", status: "Checking main…", target: nil)
    private var checkingMain = false
    private var nextMainCheck = Date.distantPast

    private let gateway = GatewayManager()
    private let nativeBridge = NativeBridge()
    private let terminalAccess = TerminalAccess()
    private let runtime = RuntimeManager()
    private let desktopWindow = DesktopWindowController()
    private var monitor: Task<Void, Never>?
    private var quitObserver: NSObjectProtocol?
    private var operationGeneration = 0
    private var terminalProbeRunning = false

    init() {
        guard CommandMode.current == nil, AppInstallation.current == .ready else { return }
        do {
            try AppPaths.validateProfile()
            hasLegacyTerminalCommand = TerminalRegistration().hasLegacyReceipt
            try terminalAccess.start { [weak self] operation in
                guard let self, !self.isBusy, !self.terminalProbeRunning else {
                    return TerminalReply(instanceId: "", state: "busy")
                }
                self.terminalProbeRunning = true
                defer { self.terminalProbeRunning = false }
                let generation = self.operationGeneration
                let connection = await self.gateway.healthyConnection(checkWebUI: true)
                var terminal: TerminalTUIConnection?
                var supportsTUI = false
                if let connection, operation != "webui" {
                    do {
                        terminal = try await TerminalTUIConnection.fetch(connection, credentials: operation == "tui")
                        supportsTUI = true
                    } catch { /* An older/incompatible engine remains WebUI-only. */ }
                }
                guard !self.isBusy, generation == self.operationGeneration else {
                    return TerminalReply(instanceId: "", state: "busy")
                }
                guard let connection, (try? self.gateway.confirmRunning(connection)) != nil else {
                    return TerminalReply(instanceId: "", state: "unavailable")
                }
                return TerminalReply(
                    instanceId: "", state: "ready",
                    capabilities: supportsTUI ? ["webui", "tui"] : ["webui"],
                    webuiUrl: operation == "webui" ? try? connection.browserURL().absoluteString : nil,
                    tui: terminal
                )
            }
        } catch {
            AppLog.error("Terminal access unavailable", error)
        }
        if AppPaths.isBeta { DesktopOpenRequestBroker.shared.beta = self }
        quitObserver = NotificationCenter.default.addObserver(
            forName: .nanobotQuitRequested,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.prepareToQuit() }
        }
        Task { [self] in
            if AppPaths.isBeta, FileManager.default.fileExists(atPath: AppPaths.mainUpdates.path) {
                activity = .operating
                do { _ = try await runtime.localMain("recover") }
                catch {
                    status = error.localizedDescription
                    AppLog.error("Local beta recovery", error)
                    activity = .idle
                    return
                }
                activity = .idle
            }
            DesktopOpenRequestBroker.shared.installHandler { [weak self] in self?.openDesktop() }
            await restore()
        }
        monitor = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 5_000_000_000)
                await self?.refreshStatus()
            }
        }
    }

    deinit {
        monitor?.cancel()
        if let quitObserver { NotificationCenter.default.removeObserver(quitObserver) }
    }

    func openDesktop() {
        perform("Opening Nanobot...") { [gateway, nativeBridge, desktopWindow] progress in
            let connection = try await gateway.start(progress: progress)
            let origin = connection.endpoints.webUIOrigin
            let bridge = try await nativeBridge.start(allowedOrigin: origin)
            try gateway.confirmRunning(connection)
            try desktopWindow.open(connection.browserURL(nativeBridge: bridge), allowedOrigin: origin)
        }
    }

    func openBrowser() {
        perform("Opening Nanobot in browser...") { [gateway] progress in
            let connection = try await gateway.start(progress: progress)
            guard NSWorkspace.shared.open(try connection.browserURL()) else {
                throw DesktopError.process("The default browser could not open the nanobot WebUI.")
            }
        }
    }

    func start() {
        perform("Starting Nanobot...") { [gateway] progress in
            try await gateway.start(progress: progress)
        }
    }

    func stop() {
        perform("Stopping Nanobot...") { [gateway, nativeBridge, desktopWindow] _ in
            desktopWindow.hideToMenuBar()
            nativeBridge.stop()
            try await gateway.stop()
        }
    }

    func restart() {
        perform("Restarting Nanobot...") { [gateway, desktopWindow] progress in
            desktopWindow.markContentStale()
            try await gateway.restart(progress: progress)
        }
    }

    func verifyRuntime() {
        perform("Verifying Nanobot...") { [runtime] progress in
            try await runtime.bootstrap(force: true, progress: progress)
        }
    }

    func checkMain() {
        guard !isBusy, !checkingMain, Date() >= nextMainCheck else { return }
        checkingMain = true
        mainStatus = MainStatus(current: mainStatus.current, latest: "—", status: "Checking main…", target: nil)
        Task {
            defer { checkingMain = false }
            do {
                let result = try await runtime.localMain("status")
                mainStatus = try JSONDecoder().decode(MainStatus.self, from: Data(result.utf8))
                nextMainCheck = Date().addingTimeInterval(30)
            } catch {
                AppLog.error("Checking main", error)
                mainStatus = MainStatus(current: mainStatus.current, latest: "—", status: "Check failed · reopen to retry", target: nil)
            }
        }
    }

    func updateMain() {
        guard !isBusy, let target = mainStatus.target else { return }
        let building = "Building \(mainStatus.latest)…"
        mainStatus = MainStatus(current: mainStatus.current, latest: mainStatus.latest, status: building, target: nil)
        perform(building) { [self] _ in
            defer { nextMainCheck = .distantPast }
            let alert = NSAlert()
            alert.messageText = "Update to main"
            do {
                alert.informativeText = try await runtime.localMain(expected: target)
                desktopWindow.reloadAfterUpdate()
            } catch {
                alert.informativeText = error.localizedDescription
                alert.runModal()
                throw error
            }
            alert.runModal()
        }
    }

    func toggleStartAtLogin() {
        do {
            if SMAppService.mainApp.status == .enabled {
                try SMAppService.mainApp.unregister()
            } else {
                try SMAppService.mainApp.register()
            }
            startAtLogin = SMAppService.mainApp.status == .enabled
        } catch {
            status = "Login item failed: \(error.localizedDescription)"
        }
    }

    func openLogs() {
        try? AppPaths.ensureDirectories()
        NSWorkspace.shared.open(AppPaths.logs)
    }

    func removeTerminalCommand() {
        let registration = TerminalRegistration()
        do {
            let removed = try registration.remove()
            hasLegacyTerminalCommand = registration.hasLegacyReceipt
            showTerminalMessage(removed ? "Desktop's old shortcut was removed. Your CLI and PATH were left unchanged." : "No old Desktop shortcut was found.")
        } catch { showTerminalMessage(error.localizedDescription) }
    }

    private func showTerminalMessage(_ message: String) {
        let alert = NSAlert()
        alert.messageText = "Desktop Terminal Shortcut"
        alert.informativeText = message
        alert.runModal()
    }

    func openData() {
        try? AppPaths.ensureDirectories()
        NSWorkspace.shared.open(AppPaths.data)
    }

    func quit() {
        NSApplication.shared.terminate(nil)
    }

    private func prepareToQuit() {
        switch activity {
        case .operating: activity = .quitPending; return
        case .quitPending, .quitting: return
        case .idle: activity = .quitting
        }
        operationGeneration += 1
        status = "Stopping nanobot..."
        Task {
            do {
                try await gateway.stop()
            } catch {
                AppLog.error("Gateway stop during quit failed", error)
                activity = .idle
                status = "Could not quit nanobot. Please try again."
                // Keep the host and its window alive while shutdown is unconfirmed.
                NSApplication.shared.reply(toApplicationShouldTerminate: false)
                return
            }
            terminalAccess.stop()
            nativeBridge.stop()
            desktopWindow.closeForQuit()
            NSApplication.shared.reply(toApplicationShouldTerminate: true)
        }
    }

    private func restore() async {
        await refreshStatus()
        if DesktopState.load().gatewayWasRunning {
            start()
        } else if AppPaths.activeLayout() == nil {
            status = "Nanobot installation is incomplete"
        }
    }

    private func refreshStatus() async {
        guard !isBusy else { return }
        let generation = operationGeneration
        let running = await gateway.isHealthy()
        guard !isBusy, generation == operationGeneration else { return }
        isRunning = running
        status = isRunning ? "nanobot is running" : "nanobot is stopped"
        startAtLogin = SMAppService.mainApp.status == .enabled
    }

    private func perform(
        _ pendingStatus: String,
        operation: @escaping (@escaping @Sendable (String) -> Void) async throws -> Void
    ) {
        guard !isBusy else { return }
        activity = .operating
        status = pendingStatus
        operationGeneration += 1
        let generation = operationGeneration
        Task { [self] in
            var failure: String?
            do {
                try await operation { [weak self] message in
                    Task { @MainActor in
                        guard let self, self.isBusy, generation == self.operationGeneration else { return }
                        self.status = message
                    }
                }
            } catch {
                AppLog.error("Operation failed", error)
                failure = error.localizedDescription
            }
            isRunning = await gateway.isHealthy()
            status = failure ?? (isRunning ? "nanobot is running" : "Ready")
            let shouldQuit = activity == .quitPending
            activity = .idle
            if shouldQuit { prepareToQuit() }
        }
    }
}
