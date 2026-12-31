import Foundation

enum TerminalSmoke {
    @MainActor
    static func run() async throws {
        // Short socket paths also exercise the production path-length guard separately.
        let root = URL(fileURLWithPath: "/tmp/nb-terminal-\(UUID().uuidString.prefix(8))")
        defer { try? FileManager.default.removeItem(at: root) }
        let directory = root.appendingPathComponent("terminal")
        let server = TerminalAccess(directory: directory)
        defer { server.stop() }
        var calls: [String] = []
        try server.start { operation in
            calls.append(operation)
            return TerminalReply(instanceId: "", state: "ready", capabilities: ["webui", "tui"],
                webuiUrl: operation == "webui" ? "http://127.0.0.1:8765/#/?bootstrapSecret=fixture" : nil,
                tui: operation == "tui" ? TerminalTUIConnection(protocolVersion: 1, gatewayId: "4d7d6bea-6d4b-4da1-975f-3d835c986c50",
                    apiUrl: "http://127.0.0.1:8765", wsUrl: "ws://127.0.0.1:8765/ws", wsToken: "short-ws", apiToken: "short-api") : nil)
        }
        let descriptor = try TerminalFiles.read(directory)
        let raw = try String(contentsOf: directory.appendingPathComponent("instance-v1.json"), encoding: .utf8)
        try GatewaySmoke.require(!raw.contains("fixture") && !raw.contains("config"), "Discovery leaks connection data")
        let reply = try await Task.detached { try TerminalAccess.request("status", directory: directory) }.value
        try GatewaySmoke.require(reply.instanceId == descriptor.instanceId && reply.webuiUrl == nil && reply.tui == nil,
                                 "Status leaked secrets or lost identity")
        let browser = try await Task.detached { try TerminalAccess.request("webui", directory: directory) }.value
        try GatewaySmoke.require(browser.webuiUrl?.contains("bootstrapSecret=fixture") == true, "Private WebUI handoff failed")
        let tui = try await Task.detached { try TerminalAccess.request("tui", directory: directory) }.value
        try GatewaySmoke.require(tui.tui?.wsToken == "short-ws" && tui.tui?.apiToken == "short-api" && tui.webuiUrl == nil,
                                 "Private TUI handoff failed")
        do {
            _ = try await Task.detached { try TerminalAccess.request("stop", directory: directory) }.value
            throw DesktopError.runtime("Lifecycle request accepted")
        } catch {
            try GatewaySmoke.require(calls == ["status", "webui", "tui"], "Lifecycle request reached host")
        }
        let second = TerminalAccess(directory: directory)
        var duplicateRejected = false
        do { try second.start { _ in TerminalReply(instanceId: "", state: "ready") } }
        catch { duplicateRejected = true }
        try GatewaySmoke.require(duplicateRejected, "A second host replaced the descriptor")
        try GatewaySmoke.require(try TerminalFiles.read(directory) == descriptor, "Descriptor ownership changed")
        let descriptorFile = directory.appendingPathComponent("instance-v1.json")
        let savedDescriptor = try Data(contentsOf: descriptorFile)
        let stale = TerminalDescriptor(schemaVersion: 1, instanceId: UUID().uuidString,
                                       transport: "unix", address: descriptor.address)
        try JSONEncoder().encode(stale).write(to: descriptorFile)
        var staleRejected = false
        do { _ = try await Task.detached { try TerminalAccess.request("status", directory: directory) }.value }
        catch { staleRejected = true }
        try GatewaySmoke.require(staleRejected && calls.count == 3, "Stale instance reached the host")
        try savedDescriptor.write(to: descriptorFile)
        try FileManager.default.setAttributes([.posixPermissions: 0o644], ofItemAtPath: directory.appendingPathComponent("instance-v1.json").path)
        var unsafeRejected = false
        do { _ = try TerminalFiles.read(directory) } catch { unsafeRejected = true }
        try GatewaySmoke.require(unsafeRejected, "Non-private descriptor accepted")
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: directory.appendingPathComponent("instance-v1.json").path)
        server.stop()
        try GatewaySmoke.require(!FileManager.default.fileExists(atPath: directory.appendingPathComponent("instance-v1.json").path), "Quit left discovery advertised")

        let command = root.appendingPathComponent("bin/nanobot")
        let registration = TerminalRegistration(directory: directory, command: command)
        let beforePath = ProcessInfo.processInfo.environment["PATH"]
        let receipt = directory.appendingPathComponent("command-v1.json")
        let script = "#!/bin/sh\n# nanobot-desktop terminal launcher v1 (managed; no PATH changes)\nexec '/prior/Nanobot.app/Contents/MacOS/NanobotDesktop' --terminal \"$@\"\n"
        func seedLegacyReceipt() throws {
            try JSONSerialization.data(withJSONObject: ["command": command.path, "content": script]).write(to: receipt)
            try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: receipt.path)
        }
        try FileManager.default.createDirectory(at: command.deletingLastPathComponent(), withIntermediateDirectories: true)
        try Data(script.utf8).write(to: command)
        try GatewaySmoke.require(!registration.hasLegacyReceipt && !(try registration.remove())
            && FileManager.default.fileExists(atPath: command.path), "A command without a receipt was removed")
        try seedLegacyReceipt()
        try GatewaySmoke.require(registration.hasLegacyReceipt && (try registration.remove())
            && !FileManager.default.fileExists(atPath: command.path) && !registration.hasLegacyReceipt,
            "Managed command or receipt was not removed")
        try GatewaySmoke.require(!(try registration.remove()), "Removal should be idempotent")
        try seedLegacyReceipt()
        try Data("new-python-command".utf8).write(to: command)
        var conflictRejected = false
        do { try registration.remove() } catch { conflictRejected = true }
        try GatewaySmoke.require(conflictRejected && (try String(contentsOf: command, encoding: .utf8)) == "new-python-command",
                                 "Cleanup removed a replacement command")
        try GatewaySmoke.require(ProcessInfo.processInfo.environment["PATH"] == beforePath, "PATH changed")
        try FileManager.default.removeItem(at: command)
        try FileManager.default.createSymbolicLink(atPath: command.path, withDestinationPath: root.appendingPathComponent("missing-python").path)
        var linkRejected = false
        do { try registration.remove() } catch { linkRejected = true }
        try GatewaySmoke.require(linkRejected, "Dangling Python link was not preserved")

        let tooLong = root.appendingPathComponent(String(repeating: "a", count: 100))
        let longServer = TerminalAccess(directory: tooLong)
        var longRejected = false
        do { try longServer.start { _ in TerminalReply(instanceId: "", state: "ready") } }
        catch { longRejected = true }
        try GatewaySmoke.require(longRejected, "Oversized Unix socket path was not rejected")
        print("Terminal smoke passed: private discovery, peer identity, status/handoff, lifecycle rejection, duplicate host, registration ownership and PATH preservation.")
    }
}
