import Darwin
import Foundation

// Exercises production modules without XCTest or a user's running Nanobot.
@main
struct GatewaySmoke {
    static func require(_ value: Bool, _ message: String) throws {
        if !value { throw DesktopError.runtime(message) }
    }

    static func verifyPortAfterConnectionClose() throws {
        let server = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard server >= 0 else { throw DesktopError.runtime("Cannot create restart fixture") }
        var serverOpen = true
        defer { if serverOpen { Darwin.close(server) } }
        var reuse: Int32 = 1
        try require(setsockopt(server, SOL_SOCKET, SO_REUSEADDR, &reuse,
                               socklen_t(MemoryLayout.size(ofValue: reuse))) == 0, "Cannot set reuse address")
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(server, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        try require(bound == 0 && Darwin.listen(server, 1) == 0, "Cannot listen for restart fixture")
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let inspected = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { getsockname(server, $0, &length) }
        }
        try require(inspected == 0, "Cannot inspect restart fixture port")
        let port = Int(UInt16(bigEndian: address.sin_port))
        try require(!LocalPorts.available(port), "A reusable live listener must still block startup")
        let client = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard client >= 0 else { throw DesktopError.runtime("Cannot create fixture client") }
        var clientOpen = true
        defer { if clientOpen { Darwin.close(client) } }
        let connected = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.connect(client, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        try require(connected == 0, "Cannot connect fixture client")
        let accepted = Darwin.accept(server, nil, nil)
        try require(accepted >= 0, "Cannot accept fixture connection")
        Darwin.close(accepted) // Active close leaves the server tuple in TIME_WAIT.
        var byte: UInt8 = 0
        try require(Darwin.recv(client, &byte, 1, 0) == 0, "Client did not receive EOF")
        Darwin.close(client)
        clientOpen = false
        Darwin.close(server)
        serverOpen = false
        try require(LocalPorts.available(port), "A closed connection must not block an immediate restart")
    }

    static func main() async throws {
        try await TerminalSmoke.run()
        try verifyPortAfterConnectionClose()
        let temporary = FileManager.default.temporaryDirectory
            .appendingPathComponent("nanobot-independence-\(UUID().uuidString)")
        let keys = ["NANOBOT_DESKTOP_ROOT", "NANOBOT_DESKTOP_WEBUI_PORT",
                    "NANOBOT_DESKTOP_GATEWAY_PORT", "NANOBOT_DESKTOP_HOST", "NANOBOT_DESKTOP_RESOURCES_DIR"]
        let saved = keys.map { ProcessInfo.processInfo.environment[$0] }
        for key in keys { unsetenv(key) }
        setenv("NANOBOT_DESKTOP_ROOT", temporary.path, 1)
        setenv("NANOBOT_DESKTOP_RESOURCES_DIR", temporary.appendingPathComponent("bundled").path, 1)
        defer {
            for (key, value) in zip(keys, saved) {
                if let value { setenv(key, value, 1) } else { unsetenv(key) }
            }
            try? FileManager.default.removeItem(at: temporary)
        }
        try AppPaths.ensureDirectories()
        let gateway = GatewayManager()
        try await gateway.stop() // Never installed; no runtime or private config to stop.

        let listener = Darwin.socket(AF_INET, SOCK_STREAM, 0)
        guard listener >= 0 else { throw DesktopError.runtime("Cannot create test listener") }
        defer { Darwin.close(listener) }
        var address = sockaddr_in()
        address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        address.sin_family = sa_family_t(AF_INET)
        address.sin_addr.s_addr = inet_addr("127.0.0.1")
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(listener, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        try require(bound == 0 && Darwin.listen(listener, 1) == 0, "Cannot bind test listener")
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let read = withUnsafeMutablePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(listener, $0, &length)
            }
        }
        try require(read == 0, "Cannot inspect test port")
        try require(!LocalPorts.available(Int(UInt16(bigEndian: address.sin_port))), "Non-HTTP conflict missed")

        let externalURL = temporary.appendingPathComponent("external/config.json")
        let external = Data("{\"sentinel\":\"untouched\"}".utf8)
        try AtomicFile.write(external, to: externalURL)
        let json = """
        {"channels":{"websocket":{"enabled":true,"port":29871,"tokenIssueSecret":"desktop-secret"}},"gateway":{"port":29872},"custom":{"keep":true}}
        """
        try AtomicFile.write(Data(json.utf8), to: AppPaths.config)
        let configBefore = try Data(contentsOf: AppPaths.config)
        let oldState: [String: Any] = [
            "gatewayWasRunning": false, "instanceChoice": "existing",
            "externalConfigPath": externalURL.path
        ]
        try AtomicFile.write(JSONSerialization.data(withJSONObject: oldState), to: AppPaths.desktopState)

        let connection = try ConfigManager().webUIConnection()
        try require(connection.endpoints.webUIOrigin == "http://127.0.0.1:29871", "URL did not use Desktop config")
        let browserURL = try connection.browserURL()
        try require(browserURL.port == 29871 && browserURL.fragment?.contains("desktop-secret") == true,
                    "URL did not use Desktop authentication")
        try require(browserURL.fragment?.contains("nativeHost") != true,
                    "Browser handoff must not activate native window chrome")
        do {
            try await gateway.stop()
            throw DesktopError.process("A profile with a missing runtime did not confirm its gateway stopped")
        } catch DesktopError.runtime { }

        // Only a private, explicitly identified gateway may receive stop.
        let executable = AppPaths.resources.appendingPathComponent("venv/bin/nanobot")
        let script = """
        #!/bin/sh
        printf '%s\\n' "$*" >> "$NANOBOT_DESKTOP_ROOT/calls.log"
        if [ "$1" = gateway ] && [ "$2" = stop ] && [ "$3" = --config ] && [ "$4" = "$NANOBOT_DESKTOP_ROOT/data/config.json" ]; then
          mode="$(cat "$NANOBOT_DESKTOP_ROOT/stop-result")"
          case "$mode" in
            failed) printf 'Running: no\\n'; exit 1 ;;
            running) printf 'Running: yes\\nReason: stop_timeout\\n' ;;
            unknown) printf 'Gateway stop requested\\n' ;;
            stopped) printf 'Gateway stopped.\\nRunning: no\\nReason: stopped\\n' ;;
            *) exit 77 ;;
          esac
          exit 0
        fi
        exit 77
        """
        try AtomicFile.write(Data(script.utf8), to: executable)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
        var state = DesktopState()
        state.gatewayWasRunning = true
        try state.save()
        let stopResult = temporary.appendingPathComponent("stop-result")
        try AtomicFile.write(Data("stopped".utf8), to: stopResult)
        let files = FileManager.default
        try files.removeItem(at: AppPaths.config)
        for link in ["missing", "symbolic", "hard"] {
            if link == "symbolic" { try files.createSymbolicLink(at: AppPaths.config, withDestinationURL: externalURL) }
            if link == "hard" { try files.linkItem(at: externalURL, to: AppPaths.config) }
            do {
                try await gateway.stop()
                throw DesktopError.runtime("Stop accepted \(link) config")
            } catch DesktopError.invalidConfig { }
            try require(DesktopState.load().gatewayWasRunning, "A rejected stop lost ownership")
            if link != "missing" { try files.removeItem(at: AppPaths.config) }
        }
        try AtomicFile.write(configBefore, to: AppPaths.config)
        for mode in ["failed", "running", "unknown"] {
            try AtomicFile.write(Data(mode.utf8), to: stopResult)
            do {
                try await gateway.stop()
                throw DesktopError.runtime("Unconfirmed gateway stop was accepted: \(mode)")
            } catch DesktopError.process { }
            try require(DesktopState.load().gatewayWasRunning, "Unconfirmed stop cleared ownership")
        }
        // Also find Desktop's own gateway if the previous start did not save its UI flag.
        state.gatewayWasRunning = false
        try state.save()
        try AtomicFile.write(Data("stopped".utf8), to: stopResult)
        try await gateway.stop()
        let calls = try String(contentsOf: temporary.appendingPathComponent("calls.log"), encoding: .utf8)
        try require(calls == String(repeating: "gateway stop --config \(AppPaths.config.path)\n", count: 4),
                    "Stop did not consistently use Desktop's private profile")
        try require(try Data(contentsOf: AppPaths.config) == configBefore, "Desktop configuration changed")
        try require(try Data(contentsOf: externalURL) == external, "External configuration changed")
        let configManager = ConfigManager()
        try await configManager.ensureConfig(nanobot: executable)
        try require(try configManager.webUIConnection().secret == "desktop-secret", "Existing secret was replaced")
        let invalidSettings = [#"{"gateway":{"port":123.4}}"#, #"{"channels":false}"#,
                               #"{"channels":{"websocket":{"allowFrom":"private"}}}"#]
        for settings in invalidSettings {
            let bytes = Data(settings.utf8)
            try AtomicFile.write(bytes, to: AppPaths.config)
            do {
                try await configManager.ensureConfig(nanobot: executable)
                throw DesktopError.runtime("Invalid Desktop configuration was accepted")
            } catch DesktopError.invalidConfig { }
            try require(try Data(contentsOf: AppPaths.config) == bytes, "Invalid settings were replaced")
        }
        try AtomicFile.write(Data("{\"channels\":{\"websocket\":{\"port\":29871}},\"gateway\":{\"port\":29872}}".utf8), to: AppPaths.config)
        try await configManager.ensureConfig(nanobot: executable)
        do {
            try connection.requireCurrent()
            throw DesktopError.runtime("A stale connection was accepted after secret rotation")
        } catch DesktopError.invalidConfig { }
        let generated = try configManager.webUIConnection().secret
        let base64 = generated.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/") + "="
        try require(Data(base64Encoded: base64)?.count == 32, "Bootstrap secret was not generated")
        try await configManager.ensureConfig(nanobot: executable)
        try require(try configManager.webUIConnection().secret == generated, "Bootstrap secret changed on restart")
        try AtomicFile.write(Data("{\"channels\":{\"websocket\":{\"port\":29871,\"token\":\"legacy-token\"}},\"gateway\":{\"port\":29872}}".utf8), to: AppPaths.config)
        try await configManager.ensureConfig(nanobot: executable)
        try require(try configManager.webUIConnection().secret == "legacy-token", "Legacy channel token was replaced")
        // Exercise the real first-run path, including a fixture onboard command.
        let onboard = """
        #!/bin/sh
        [ "$1" = onboard ] && [ "$2" = --config ] && [ "$4" = --workspace ] || exit 77
        case "$(cat "$NANOBOT_DESKTOP_ROOT/onboard-result")" in
          invalid) printf '[]' > "$3"; exit 0 ;;
          conflict) printf '{"custom":1}' > "$NANOBOT_DESKTOP_ROOT/data/config.json" ;;
        esac
        printf '%s\\n' '{"agents":{"defaults":{"provider":"auto","model":"core-default"}},"providers":{"ollama":{"apiBase":""}}}' > "$3"
        """
        try AtomicFile.write(Data(onboard.utf8), to: executable)
        try FileManager.default.setAttributes([.posixPermissions: 0o755], ofItemAtPath: executable.path)
        try FileManager.default.removeItem(at: AppPaths.config)
        let onboardResult = temporary.appendingPathComponent("onboard-result")
        for scenario in ["invalid", "conflict"] {
            try Data(scenario.utf8).write(to: onboardResult)
            var rejected = false
            do { try await configManager.ensureConfig(nanobot: executable) } catch { rejected = true }
            let expected = scenario == "invalid" ? nil : Data(#"{"custom":1}"#.utf8)
            try require(rejected && (try? Data(contentsOf: AppPaths.config)) == expected,
                        "Failed onboarding published or overwrote config: \(scenario)")
        }
        try FileManager.default.removeItem(at: AppPaths.config)
        try Data("ok".utf8).write(to: onboardResult)
        try await configManager.ensureConfig(nanobot: executable)
        try TerminalFiles.requirePrivate(AppPaths.config)
        var fresh = try JSONSerialization.jsonObject(with: Data(contentsOf: AppPaths.config)) as! [String: Any]
        let defaults = (fresh["agents"] as! [String: Any])["defaults"] as! [String: Any]
        try require(defaults["provider"] as? String == "auto" && defaults["model"] as? String == "core-default",
                    "Desktop must not choose a provider/model for the user")
        let providers = fresh["providers"] as! [String: Any]
        try require((providers["ollama"] as! [String: Any])["apiBase"] as? String == "",
                    "Desktop must not imply an available Ollama server")
        try require(defaults["workspace"] as? String == AppPaths.workspace.path,
                    "Fresh configuration must use the private Desktop workspace")
        fresh["agents"] = ["defaults": ["provider": "ollama", "model": "user-model", "workspace": AppPaths.workspace.path]]
        fresh["providers"] = ["ollama": ["apiBase": "http://127.0.0.1:11434/v1"]]
        try AtomicFile.write(JSONSerialization.data(withJSONObject: fresh), to: AppPaths.config)
        try await configManager.ensureConfig(nanobot: executable)
        let preserved = try JSONSerialization.jsonObject(with: Data(contentsOf: AppPaths.config)) as! [String: Any]
        try require(NSDictionary(dictionary: preserved).isEqual(to: fresh),
                    "Existing user model configuration must not be reset")
        print("Gateway independence smoke passed: status identity, TCP conflict, legacy state, private URL and stop ownership.")
    }
}
