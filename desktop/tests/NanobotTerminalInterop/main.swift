import Foundation

/// Test-only host using the production native rendezvous and credential adapter.
/// The Python fixture owns its synthetic gateway; this host has no lifecycle calls.
@main
enum TerminalInterop {
    @MainActor static func main() async throws {
        guard ProcessInfo.processInfo.environment["NANOBOT_DESKTOP_ROOT"] != nil else {
            throw DesktopError.runtime("An isolated test root is required.")
        }
        let server = TerminalAccess()
        try server.start { operation in
            do {
                let connection = try await TerminalTUIConnection.fetch(ConfigManager().webUIConnection(), credentials: operation == "tui")
                return TerminalReply(instanceId: "", state: "ready", capabilities: ["webui", "tui"], tui: connection)
            } catch { return TerminalReply(instanceId: "", state: "unavailable") }
        }
        FileHandle.standardOutput.write(Data("ready\n".utf8))
        _ = await Task.detached { FileHandle.standardInput.readDataToEndOfFile() }.value
        server.stop()
    }
}
