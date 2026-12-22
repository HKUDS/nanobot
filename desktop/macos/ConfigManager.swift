import Foundation
import Security

struct WebUIConnection: Equatable, Sendable {
    let endpoints: DesktopEndpoints
    let secret: String

    var isCurrent: Bool { (try? ConfigManager().webUIConnection()) == self }

    func requireCurrent() throws {
        guard isCurrent else {
            throw DesktopError.invalidConfig("Desktop gateway configuration changed. Please retry.")
        }
    }

    func browserURL(nativeBridge: NativeBridgeEndpoint? = nil) throws -> URL {
        try WebUIBrowserURL.build(baseURL: endpoints.webUIURL, bootstrapSecret: secret, nativeBridge: nativeBridge)
    }
}

struct ConfigManager: Sendable {
    private let runner: ProcessRunner

    init(runner: ProcessRunner = ProcessRunner()) {
        self.runner = runner
    }

    func ensureConfig(nanobot: URL) async throws {
        try AppPaths.ensureDirectories()
        let isNew = try !AppPaths.hasConfig()
        let original = isNew ? try await createInitialConfig(nanobot: nanobot) : try loadConfig()
        try updateDesktopFields(original, isNew: isNew)
        _ = try webUIConnection()
    }

    // Read the endpoint and its credentials from the same revision of the config.
    func webUIConnection() throws -> WebUIConnection {
        guard try AppPaths.hasConfig() else {
            return WebUIConnection(endpoints: try endpoints(), secret: "")
        }
        let root = try loadConfig()
        let websocket = try section("websocket", in: section("channels", in: root))
        let gateway = try section("gateway", in: root)
        return WebUIConnection(
            endpoints: try endpoints(websocket: websocket, gateway: gateway),
            secret: try secret(in: websocket) ?? ""
        )
    }

    private func secret(in websocket: [String: Any]) throws -> String? {
        for key in ["tokenIssueSecret", "token"] {
            if let value = try string(key, in: websocket),
               !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return value }
        }
        return nil
    }

    private func createInitialConfig(nanobot: URL) async throws -> [String: Any] {
        let temporary = AppPaths.config
            .deletingLastPathComponent()
            .appendingPathComponent(".config.\(UUID().uuidString).onboard.tmp")
        defer { try? FileManager.default.removeItem(at: temporary) }
        guard let layout = AppPaths.activeLayout() else {
            throw DesktopError.runtime("Cannot create config without an active runtime.")
        }
        let result = try await runner.run(
            nanobot,
            arguments: ["onboard", "--config", temporary.path, "--workspace", AppPaths.workspace.path],
            label: "nanobot onboard",
            environment: RuntimeEnvironment.make(for: layout)
        )
        guard result.succeeded, try AppPaths.hasConfig(at: temporary) else {
            throw DesktopError.process(
                "nanobot onboard failed with exit code \(result.exitCode).\n\(result.standardError)"
            )
        }
        return try loadConfig(from: temporary)
    }

    private func updateDesktopFields(_ original: [String: Any], isNew: Bool) throws {
        var root = original
        let defaultsForDesktop = try endpoints()

        var agents = try section("agents", in: root)
        var defaults = try section("defaults", in: agents)
        if isNew && ((defaults["workspace"] as? String)?.isEmpty != false) {
            defaults["workspace"] = AppPaths.workspace.path
        }
        // Model selection belongs to the WebUI's Choose your AI flow.
        // Keep onboard defaults and any user-provided model configuration intact.
        agents["defaults"] = defaults
        root["agents"] = agents

        var channels = try section("channels", in: root)
        var websocket = try section("websocket", in: channels)
        websocket["enabled"] = true
        try ensureEndpoint(
            object: &websocket,
            host: defaultsForDesktop.webUIHost,
            port: defaultsForDesktop.webUIPort,
            isNew: isNew
        )
        websocket["websocketRequiresToken"] = true
        if try secret(in: websocket) == nil { websocket["tokenIssueSecret"] = try secureToken() }
        if websocket["allowFrom"] == nil { websocket["allowFrom"] = ["*"] }
        guard websocket["allowFrom"] is [Any] else {
            throw DesktopError.invalidConfig("WebSocket allowFrom must be an array.")
        }
        channels["websocket"] = websocket
        root["channels"] = channels

        var gateway = try section("gateway", in: root)
        try ensureEndpoint(
            object: &gateway,
            host: defaultsForDesktop.gatewayHost,
            port: defaultsForDesktop.gatewayPort,
            isNew: isNew
        )
        root["gateway"] = gateway

        guard isNew || !NSDictionary(dictionary: original).isEqual(to: root) else { return }
        let data = try JSONSerialization.data(
            withJSONObject: root,
            options: [.prettyPrinted, .sortedKeys, .withoutEscapingSlashes]
        ) + Data([0x0A])
        try AtomicFile.write(data, to: AppPaths.config, overwrite: !isNew)
    }

    private func ensureEndpoint(
        object: inout [String: Any],
        host: String,
        port: Int,
        isNew: Bool
    ) throws {
        if isNew {
            object["host"] = host
            object["port"] = port
            return
        }
        if let existing = try string("host", in: object), !existing.isEmpty {
            guard DesktopEndpoints.isLoopback(existing) else {
                throw DesktopError.invalidConfig("Nanobot Desktop refuses non-loopback host '\(existing)'.")
            }
        } else {
            object["host"] = host
        }
        if try configuredPort(object) == nil { object["port"] = port }
    }

    private func endpoints(websocket: [String: Any] = [:], gateway: [String: Any] = [:]) throws -> DesktopEndpoints {
        let host = environment("NANOBOT_DESKTOP_HOST")
        let endpoints = try DesktopEndpoints(
            webUIHost: host ?? string("host", in: websocket) ?? "127.0.0.1",
            webUIPort: port("NANOBOT_DESKTOP_WEBUI_PORT", in: websocket, fallback: AppPaths.defaultPorts.webUI),
            gatewayHost: host ?? string("host", in: gateway) ?? "127.0.0.1",
            gatewayPort: port("NANOBOT_DESKTOP_GATEWAY_PORT", in: gateway, fallback: AppPaths.defaultPorts.gateway)
        )
        try endpoints.validate()
        return endpoints
    }

    private func port(_ key: String, in object: [String: Any], fallback: Int) throws -> Int {
        guard let raw = environment(key) else { return try configuredPort(object) ?? fallback }
        guard let value = Int(raw) else { throw DesktopError.invalidConfig("Invalid port in \(key)") }
        return value
    }

    private func configuredPort(_ object: [String: Any]) throws -> Int? {
        guard let raw = object["port"] else { return nil }
        guard let number = raw as? NSNumber, CFGetTypeID(number) != CFBooleanGetTypeID(),
              let port = Int(exactly: number), (1...65535).contains(port) else {
            throw DesktopError.invalidConfig("Desktop port must be an integer between 1 and 65535.")
        }
        return port
    }

    private func loadConfig(from url: URL = AppPaths.config) throws -> [String: Any] {
        let object = try JSONSerialization.jsonObject(with: Data(contentsOf: url))
        guard let root = object as? [String: Any] else {
            throw DesktopError.invalidConfig("Nanobot config must be a JSON object: \(AppPaths.config.path)")
        }
        return root
    }

    private func section(_ key: String, in object: [String: Any]) throws -> [String: Any] {
        guard let value = object[key] else { return [:] }
        guard let section = value as? [String: Any] else {
            throw DesktopError.invalidConfig("Desktop config field '\(key)' must be a JSON object.")
        }
        return section
    }

    private func string(_ key: String, in object: [String: Any]) throws -> String? {
        guard let value = object[key], !(value is NSNull) else { return nil }
        guard let text = value as? String else {
            throw DesktopError.invalidConfig("Desktop config field '\(key)' must be a string.")
        }
        return text
    }

    private func environment(_ key: String) -> String? {
        let value = ProcessInfo.processInfo.environment[key]
        return value?.isEmpty == false ? value : nil
    }

    private func secureToken() throws -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            throw DesktopError.runtime("Could not generate the WebUI bootstrap secret.")
        }
        return Data(bytes).base64EncodedString()
            .replacingOccurrences(of: "+", with: "-")
            .replacingOccurrences(of: "/", with: "_")
            .replacingOccurrences(of: "=", with: "")
    }
}
