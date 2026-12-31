import AppKit
import Darwin
import Foundation

// This is a Desktop-owned rendezvous, NOT a gateway lifecycle interface.
struct TerminalDescriptor: Codable, Equatable {
    let schemaVersion: Int
    let instanceId: String
    let transport: String
    let address: String
}

struct TerminalRequest: Codable {
    let schemaVersion: Int
    let instanceId: String
    let operation: String
}

struct TerminalReply: Codable {
    var schemaVersion = 1
    var instanceId: String
    var state: String
    var capabilities: [String] = []
    var webuiUrl: String?
    var tui: TerminalTUIConnection?
}

enum TerminalFiles {
    static var directory: URL { AppPaths.root.appendingPathComponent("terminal") }
    static var descriptor: URL { directory.appendingPathComponent("instance-v1.json") }

    static func requirePrivate(_ url: URL, directory: Bool = false) throws {
        let attributes = try FileManager.default.attributesOfItem(atPath: url.path)
        let expected: FileAttributeType = directory ? .typeDirectory : .typeRegular
        guard attributes[.type] as? FileAttributeType == expected,
              (attributes[.ownerAccountID] as? NSNumber)?.uint32Value == geteuid(),
              let mode = attributes[.posixPermissions] as? NSNumber,
              mode.intValue & 0o077 == 0 else {
            throw DesktopError.runtime("Terminal access requires a private, current-user file: \(url.path)")
        }
    }

    static func prepare(_ directory: URL) throws {
        try FileManager.default.createDirectory(
            at: directory, withIntermediateDirectories: true,
            attributes: [.posixPermissions: 0o700]
        )
        try requirePrivate(directory, directory: true)
    }

    static func read(_ directory: URL) throws -> TerminalDescriptor {
        try requirePrivate(directory, directory: true)
        let file = directory.appendingPathComponent("instance-v1.json")
        try requirePrivate(file)
        let data = try Data(contentsOf: file)
        guard data.count <= 8192 else { throw DesktopError.runtime("Invalid Desktop descriptor.") }
        let value = try JSONDecoder().decode(TerminalDescriptor.self, from: data)
        guard value.schemaVersion == 1, value.transport == "unix",
              UUID(uuidString: value.instanceId) != nil,
              value.address == directory.appendingPathComponent("connect-v1.sock").path else {
            throw DesktopError.runtime("Unsupported Desktop terminal descriptor. Update Desktop.")
        }
        return value
    }
}

// Serialized, bounded local requests. The directory and socket are current-user only;
// getpeereid also verifies the OS-authenticated peer on BOTH ends of the connection.
final class TerminalAccess: @unchecked Sendable {
    typealias Handler = @MainActor @Sendable (String) async -> TerminalReply
    private let directory: URL
    private let queue = DispatchQueue(label: "ai.nanobot.desktop.terminal")
    private let lock = NSLock()
    private var listener: Int32 = -1
    private var fileLock: FileLock?
    private var descriptor: TerminalDescriptor?

    init(directory: URL = TerminalFiles.directory) { self.directory = directory }

    func start(handler: @escaping Handler) throws {
        guard descriptor == nil else { return }
        try TerminalFiles.prepare(directory)
        let lease = try FileLock(url: directory.appendingPathComponent("owner.lock"))
        let path = directory.appendingPathComponent("connect-v1.sock").path
        var address = try Self.address(path)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw DesktopError.runtime("Cannot create Desktop terminal socket.") }
        var succeeded = false
        defer { if !succeeded { close(fd) } }
        // A held owner.lock means any previous socket belongs to a dead host.
        if FileManager.default.fileExists(atPath: path) {
            let attrs = try FileManager.default.attributesOfItem(atPath: path)
            guard attrs[.type] as? FileAttributeType == .typeSocket else {
                throw DesktopError.runtime("Desktop terminal socket path is occupied.")
            }
            try FileManager.default.removeItem(atPath: path)
        }
        let bound = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard bound == 0, chmod(path, 0o600) == 0, listen(fd, 8) == 0 else {
            throw DesktopError.runtime("Cannot listen for Desktop terminal connections.")
        }
        let identity = TerminalDescriptor(
            schemaVersion: 1, instanceId: UUID().uuidString, transport: "unix", address: path
        )
        let file = directory.appendingPathComponent("instance-v1.json")
        try AtomicFile.writeJSON(identity, to: file)
        lock.lock()
        listener = fd
        fileLock = lease
        descriptor = identity
        lock.unlock()
        succeeded = true
        queue.async { [self] in
            defer { close(fd) }
            while isActive(fd) {
                let client = accept(fd, nil, nil)
                guard client >= 0 else { break }
                defer { close(client) }
                guard isActive(fd), Self.isCurrentUser(client) else { continue }
                Self.setTimeouts(client)
                do {
                    let request = try JSONDecoder().decode(TerminalRequest.self, from: Self.readLine(client))
                    guard request.schemaVersion == 1, request.instanceId == identity.instanceId,
                          ["status", "webui", "tui"].contains(request.operation) else { continue }
                    let box = ReplyBox()
                    let done = DispatchSemaphore(value: 0)
                    Task { @MainActor in
                        var reply = await handler(request.operation)
                        reply.instanceId = identity.instanceId
                        box.set(reply)
                        done.signal()
                    }
                    guard done.wait(timeout: .now() + 5) == .success,
                          isActive(fd), let reply = box.get() else { continue }
                    try Self.writeLine(client, data: JSONEncoder().encode(reply))
                } catch { /* Malformed/stale clients cannot mutate Desktop. */ }
            }
        }
    }

    func stop() {
        lock.lock()
        let fd = listener
        listener = -1
        let identity = descriptor
        descriptor = nil
        lock.unlock()
        if fd >= 0 { shutdown(fd, SHUT_RDWR) }
        if let identity, (try? TerminalFiles.read(directory)) == identity {
            try? FileManager.default.removeItem(at: directory.appendingPathComponent("instance-v1.json"))
            try? FileManager.default.removeItem(atPath: identity.address)
        }
        // Keep the lease until the old accept loop has finished. Never unlink a new host's socket.
        let lease = fileLock
        fileLock = nil
        queue.async { withExtendedLifetime(lease) {} }
    }

    private func isActive(_ fd: Int32) -> Bool {
        lock.lock(); defer { lock.unlock() }
        return listener == fd
    }

    static func request(_ operation: String, directory: URL = TerminalFiles.directory) throws -> TerminalReply {
        let descriptor = try TerminalFiles.read(directory)
        var address = try address(descriptor.address)
        let fd = socket(AF_UNIX, SOCK_STREAM, 0)
        guard fd >= 0 else { throw DesktopError.runtime("Cannot connect to Desktop.") }
        defer { close(fd) }
        setTimeouts(fd)
        let connected = withUnsafePointer(to: &address) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
            }
        }
        guard connected == 0, isCurrentUser(fd) else {
            throw DesktopError.runtime("Desktop is not available. Please start Nanobot Desktop first.")
        }
        let request = TerminalRequest(schemaVersion: 1, instanceId: descriptor.instanceId, operation: operation)
        try writeLine(fd, data: JSONEncoder().encode(request))
        let reply = try JSONDecoder().decode(TerminalReply.self, from: readLine(fd))
        guard reply.schemaVersion == 1, reply.instanceId == descriptor.instanceId else {
            throw DesktopError.runtime("Desktop changed during connection. Please try again.")
        }
        return reply
    }

    private static func address(_ path: String) throws -> sockaddr_un {
        var address = sockaddr_un()
        address.sun_family = sa_family_t(AF_UNIX)
        address.sun_len = UInt8(MemoryLayout<sockaddr_un>.size)
        let bytes = Array(path.utf8) + [0]
        guard bytes.count <= MemoryLayout.size(ofValue: address.sun_path) else {
            throw DesktopError.runtime("Desktop terminal socket path is too long.")
        }
        withUnsafeMutableBytes(of: &address.sun_path) { $0.copyBytes(from: bytes) }
        return address
    }

    private static func isCurrentUser(_ fd: Int32) -> Bool {
        var uid: uid_t = 0; var gid: gid_t = 0
        return getpeereid(fd, &uid, &gid) == 0 && uid == geteuid()
    }

    private static func setTimeouts(_ fd: Int32) {
        var timeout = timeval(tv_sec: 6, tv_usec: 0)
        setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
        var noSignal: Int32 = 1
        setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &noSignal, socklen_t(MemoryLayout<Int32>.size))
    }

    private static func readLine(_ fd: Int32) throws -> Data {
        var data = Data()
        var byte: UInt8 = 0
        let deadline = Date().addingTimeInterval(6)
        while data.count < 8192 && Date() < deadline && read(fd, &byte, 1) == 1 {
            if byte == 10 { return data }
            data.append(byte)
        }
        throw DesktopError.runtime("Desktop disconnected or did not respond. No backend was started.")
    }

    private static func writeLine(_ fd: Int32, data: Data) throws {
        let bytes = Array(data) + [10]
        guard bytes.count <= 8192 else { throw DesktopError.runtime("Desktop response is too large.") }
        try bytes.withUnsafeBytes { buffer in
            var sent = 0
            while sent < buffer.count {
                let count = write(fd, buffer.baseAddress!.advanced(by: sent), buffer.count - sent)
                guard count > 0 else { throw DesktopError.runtime("Desktop disconnected.") }
                sent += count
            }
        }
    }
}

private final class ReplyBox: @unchecked Sendable {
    private let lock = NSLock()
    private var reply: TerminalReply?
    func set(_ value: TerminalReply) { lock.lock(); reply = value; lock.unlock() }
    func get() -> TerminalReply? { lock.lock(); defer { lock.unlock() }; return reply }
}

enum TerminalCommand {
    static func run(_ arguments: [String]) async -> Int32 {
        if ProcessInfo.processInfo.environment["_NANOBOT_COMPLETE"] != nil {
            return 2 // Never connect or open a browser during shell completion.
        }
        if arguments == ["--help"] || arguments == ["-h"] {
            print("nanobot Desktop browser access\n  nanobot webui   Open the running Desktop backend in your browser\nFor terminal chat, use a separately installed nanobot CLI and select the running Desktop. This launcher never starts or stops Desktop.")
            return 0
        }
        if arguments == ["--version"] {
            print("nanobot desktop \(Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "development") (terminal protocol 1)")
            return 0
        }
        guard arguments.isEmpty || arguments == ["webui"] else {
            fputs("Unsupported Desktop command. Use nanobot --help; Python CLI options are not forwarded.\n", stderr)
            return 2
        }
        guard isatty(STDIN_FILENO) == 1 && isatty(STDOUT_FILENO) == 1 else {
            fputs("Desktop terminal access is interactive only. No backend was started.\n", stderr)
            return 2
        }
        guard arguments == ["webui"] else {
            fputs("Use a separately installed nanobot CLI for terminal chat, or run nanobot webui for browser access.\n", stderr)
            return 4
        }
        guard FileManager.default.fileExists(atPath: TerminalFiles.descriptor.path) else {
            fputs("Please start Nanobot Desktop first.\n", stderr)
            return 3
        }
        do {
            let reply = try await Task.detached { try TerminalAccess.request("webui") }.value
            guard reply.state == "ready" else {
                fputs("Nanobot Desktop is not ready (\(reply.state)). Open Desktop and try again when it is ready.\n", stderr)
                return 3
            }
            guard reply.capabilities.contains("webui"), let value = reply.webuiUrl,
                  let url = URL(string: value), url.scheme == "http",
                  ["127.0.0.1", "localhost", "[::1]"].contains(url.host ?? ""),
                  url.user == nil, url.password == nil else {
                throw DesktopError.runtime("Desktop returned an incompatible connection. Update Desktop.")
            }
            guard await MainActor.run(body: { NSWorkspace.shared.open(url) }) else {
                throw DesktopError.runtime("The default browser could not open Nanobot.")
            }
            print("Connected to Nanobot Desktop. Closing the browser leaves Desktop running.")
            return 0
        } catch {
            // Never include connection URLs or credentials in console output.
            fputs("Desktop connection unavailable. Please start Nanobot Desktop, or restart it if already open. No backend was started.\n", stderr)
            return 3
        }
    }
}
