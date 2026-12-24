import Foundation

final class GatewayManager: Sendable {
    enum ProcessStatus: Equatable {
        case stopped
        case running(port: Int?, webUIPort: Int? = nil)

        init?(_ output: String) {
            let lines = output.split(whereSeparator: \.isNewline)
                .map { $0.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() }
            switch lines.filter({ $0.hasPrefix("running:") }) {
            case ["running: no"]:
                self = .stopped
            case ["running: yes"]:
                let ports = lines.compactMap { line -> Int? in
                    if let match = line.prefixMatch(of: #/health endpoint \(([0-9]+)\):/#) {
                        return Int(match.1)
                    }
                    return line.hasPrefix("port: ") ? Int(line.dropFirst(6)) : nil
                }
                let web = lines.filter { $0.hasPrefix("webui endpoint (") }
                var webUIPort: Int?
                if let line = web.first {
                    guard web.count == 1, let match = line.prefixMatch(of: #/webui endpoint \(([0-9]+)\):/#),
                          let port = Int(match.1) else { return nil }
                    webUIPort = port
                }
                self = .running(port: ports.count == 1 ? ports[0] : nil, webUIPort: webUIPort)
            default:
                return nil
            }
        }
    }

    private let runtime: RuntimeManager
    private let runner: ProcessRunner
    private let config: ConfigManager

    init(runtime: RuntimeManager = RuntimeManager()) {
        let runner = ProcessRunner()
        self.runtime = runtime
        self.runner = runner
        config = ConfigManager(runner: runner)
    }

    @discardableResult
    func start(progress: (@Sendable (String) -> Void)? = nil) async throws -> WebUIConnection {
        let layout = try await runtime.bootstrap(progress: progress)
        let connection = try config.webUIConnection()
        let endpoints = connection.endpoints
        if try await !managedGatewayIsRunning(layout, endpoints: endpoints) {
            try connection.requireCurrent()
            guard endpoints.webUIPort != endpoints.gatewayPort,
                  LocalPorts.available(endpoints.webUIPort), LocalPorts.available(endpoints.gatewayPort) else {
                let message = "nanobot Desktop ports are already in use. Change Desktop's configured ports and try again. Other services were left running."
                try? markStopped(error: message)
                throw DesktopError.process(message)
            }

            let result = try await runGateway(["--port", String(endpoints.gatewayPort), "--background"], in: layout)
            guard result.succeeded else {
                let detail = result.standardOutput + result.standardError
                try? markStopped(error: "Gateway start failed (exit \(result.exitCode)).")
                throw DesktopError.process("Gateway start failed.\n\(detail)")
            }
        }
        // Keep ownership on failure without overwriting the last successful start.
        var state = DesktopState.load()
        if !state.gatewayWasRunning {
            state.gatewayWasRunning = true
            try state.save()
        }
        try await waitFor(endpoints.healthURL, label: "gateway health", connection: connection)
        try await waitFor(endpoints.webUIURL, label: "WebUI", connection: connection)
        state = try confirmRunning(connection)
        state.lastSuccessfulStart = Date()
        state.lastError = nil
        try state.save()
        return connection
    }

    func stop() async throws {
        // Only the private config selects a process. The saved flag can lag a launch.
        guard try AppPaths.hasConfig() || DesktopState.load().gatewayWasRunning else { return }
        guard let layout = AppPaths.activeLayout(),
              FileManager.default.isExecutableFile(atPath: layout.nanobot.path) else {
            throw DesktopError.runtime("Could not confirm that nanobot stopped: the bundled runtime is unavailable.")
        }
        let result = try await runGateway(["stop"], in: layout)
        guard result.succeeded, ProcessStatus(result.standardOutput) == .stopped else {
            throw DesktopError.process("Gateway stop was not confirmed.\n\(result.standardError)")
        }
        try markStopped(error: nil)
    }

    func restart(progress: (@Sendable (String) -> Void)? = nil) async throws {
        try await stop()
        try await start(progress: progress)
    }

    func isHealthy() async -> Bool {
        await healthyConnection(checkWebUI: false) != nil
    }

    func healthyConnection(checkWebUI: Bool) async -> WebUIConnection? {
        guard DesktopState.load().gatewayWasRunning, let layout = AppPaths.activeLayout(),
              let connection = try? config.webUIConnection(),
              (try? await managedGatewayIsRunning(layout, endpoints: connection.endpoints)) == true,
              await Self.isReady(connection.endpoints.healthURL) else { return nil }
        if checkWebUI, !(await Self.isReady(connection.endpoints.webUIURL)) { return nil }
        guard (try? confirmRunning(connection)) != nil else { return nil }
        return connection
    }

    private func managedGatewayIsRunning(_ layout: RuntimeLayout, endpoints: DesktopEndpoints) async throws -> Bool {
        let result = try await runGateway(["status"], in: layout)
        guard result.succeeded, let status = ProcessStatus(result.standardOutput) else {
            throw DesktopError.process("Gateway status failed.\n\(result.standardError)")
        }
        guard case let .running(port, webUIPort) = status else { return false }
        guard port == endpoints.gatewayPort, webUIPort == nil || webUIPort == endpoints.webUIPort else {
            throw DesktopError.process("The Desktop gateway is running on a different port. Stop it before changing its configured ports.")
        }
        return true
    }

    private func runGateway(_ arguments: [String], in layout: RuntimeLayout) async throws -> ProcessResult {
        guard try AppPaths.hasConfig() else {
            throw DesktopError.invalidConfig("The desktop gateway configuration is missing.")
        }
        return try await runner.run(
            layout.nanobot,
            arguments: ["gateway"] + arguments + ["--config", AppPaths.config.path],
            label: "nanobot gateway",
            environment: RuntimeEnvironment.make(for: layout, startingGateway: arguments.contains("--background"))
        )
    }

    static func isReady(_ url: URL) async -> Bool {
        let request = URLRequest(url: url, timeoutInterval: 1)
        return (try? await LocalGatewayResponse.read(request, headersOnly: true)) != nil
    }

    private func waitFor(_ url: URL, label: String, connection: WebUIConnection) async throws {
        let deadline = Date().addingTimeInterval(30)
        while Date() < deadline {
            if await Self.isReady(url) { return }
            try confirmRunning(connection)
            try await Task.sleep(nanoseconds: 350_000_000)
        }
        throw DesktopError.process("Timed out waiting for \(label): \(url.absoluteString)")
    }

    // A separate stop command can complete while the host is awaiting a probe.
    @discardableResult
    func confirmRunning(_ connection: WebUIConnection) throws -> DesktopState {
        try connection.requireCurrent()
        let state = DesktopState.load()
        guard state.gatewayWasRunning else { throw DesktopError.process("The desktop gateway stopped.") }
        return state
    }

    private func markStopped(error: String?) throws {
        var state = DesktopState.load()
        state.gatewayWasRunning = false
        state.lastError = error
        try state.save()
    }
}
