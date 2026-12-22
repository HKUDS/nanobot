import Foundation

struct NanobotRelease: Decodable, Sendable {
    let version: String
    let commit: String
    let wheel: String
    let wheelSha256: String
    let constraintsSha256: String
}

struct ToolRelease: Decodable, Sendable {
    let version: String
    let sha256: String
    let executableSha256: String
}

struct ReleaseManifest: Decodable, Sendable {
    let schemaVersion: Int
    let desktopVersion: String
    let runtimeIdentifier: String
    let pythonPlatform: String
    let pythonVersion: String
    let nanobot: NanobotRelease
    let uv: ToolRelease

    static func load() throws -> ReleaseManifest {
        let url = AppPaths.releaseManifest
        let manifest = try JSONDecoder().decode(ReleaseManifest.self, from: Data(contentsOf: url))
        guard manifest.schemaVersion == 1,
              !manifest.desktopVersion.isEmpty,
              !manifest.pythonPlatform.isEmpty,
              !manifest.pythonVersion.isEmpty,
              manifest.runtimeIdentifier == currentRuntimeIdentifier,
              manifest.nanobot.commit.count == 40,
              manifest.nanobot.commit.allSatisfy(\.isHexDigit),
              isSHA256(manifest.nanobot.wheelSha256),
              isSHA256(manifest.nanobot.constraintsSha256),
              isSHA256(manifest.uv.sha256),
              isSHA256(manifest.uv.executableSha256)
        else {
            throw DesktopError.invalidRelease("Incomplete release manifest at \(url.path)")
        }
        return manifest
    }

    private static var currentRuntimeIdentifier: String {
        #if arch(arm64)
        return "macos-arm64"
        #elseif arch(x86_64)
        return "macos-x64"
        #else
        return "unsupported"
        #endif
    }
}

struct DesktopState: Codable, Sendable {
    var gatewayWasRunning = false
    var lastSuccessfulStart: Date?
    var lastError: String?

    static func load() -> DesktopState {
        let decoder = JSONDecoder()
        decoder.dateDecodingStrategy = .iso8601
        guard (try? AppPaths.validateProfile()) != nil,
              let data = try? Data(contentsOf: AppPaths.desktopState),
              let state = try? decoder.decode(DesktopState.self, from: data)
        else { return DesktopState() }
        return state
    }

    func save() throws {
        try AppPaths.validateProfile()
        try AtomicFile.writeJSON(self, to: AppPaths.desktopState)
    }
}

struct RuntimeLayout: Sendable {
    let root: URL
    var environment: URL { root.appendingPathComponent("venv", isDirectory: true) }
    var bin: URL { environment.appendingPathComponent("bin", isDirectory: true) }
    var pythonExecutable: URL { bin.appendingPathComponent("python") }
    var nanobot: URL { bin.appendingPathComponent("nanobot") }
}

struct DesktopEndpoints: Equatable, Sendable {
    let webUIHost: String
    let webUIPort: Int
    let gatewayHost: String
    let gatewayPort: Int

    var webUIOrigin: String { "http://\(formatted(webUIHost)):\(webUIPort)" }
    var webUIURL: URL { URL(string: "\(webUIOrigin)/")! }
    var healthURL: URL { URL(string: "http://\(formatted(gatewayHost)):\(gatewayPort)/health")! }

    func validate() throws {
        guard Self.isLoopback(webUIHost), Self.isLoopback(gatewayHost) else {
            throw DesktopError.invalidConfig(
                "Nanobot Desktop only permits 127.0.0.1, ::1, or localhost endpoints."
            )
        }
        guard (1...65535).contains(webUIPort), (1...65535).contains(gatewayPort) else {
            throw DesktopError.invalidConfig("Nanobot Desktop ports must be between 1 and 65535.")
        }
    }

    static func isLoopback(_ host: String) -> Bool {
        ["127.0.0.1", "::1", "localhost"].contains(host.lowercased())
    }

    private func formatted(_ host: String) -> String { host.contains(":") ? "[\(host)]" : host }
}

enum WebUIBrowserURL {
    static func build(
        baseURL: URL,
        bootstrapSecret: String,
        nativeBridge: NativeBridgeEndpoint? = nil
    ) throws -> URL {
        let secret = bootstrapSecret.trimmingCharacters(in: .whitespacesAndNewlines)
        var params: [(String, String)] = []
        if !secret.isEmpty { params.append(("bootstrapSecret", secret)) }
        if let nativeBridge {
            params += [
                ("nativeHostPort", String(nativeBridge.port)),
                ("nativeHostToken", nativeBridge.token),
            ]
        }
        guard !params.isEmpty else { return baseURL }

        let query = params.map { "\($0.0)=\(percentEncode($0.1))" }.joined(separator: "&")
        guard let url = URL(string: "\(baseURL.absoluteString)#/?\(query)") else {
            throw DesktopError.invalidConfig("Cannot construct the local WebUI bootstrap URL.")
        }
        return url
    }

    private static func percentEncode(_ value: String) -> String {
        let unreserved = Set("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-._~".utf8)
        return value.utf8.map { byte in
            unreserved.contains(byte) ? String(UnicodeScalar(byte)) : String(format: "%%%02X", byte)
        }.joined()
    }
}

struct ProcessResult: Sendable {
    let exitCode: Int32
    let standardOutput: String
    let standardError: String
    var succeeded: Bool { exitCode == 0 }
}

enum DesktopError: LocalizedError {
    case invalidRelease(String)
    case invalidConfig(String)
    case runtime(String)
    case process(String)

    var errorDescription: String? {
        switch self {
        case .invalidRelease(let message), .invalidConfig(let message),
             .runtime(let message), .process(let message): message
        }
    }
}

func isSHA256(_ value: String) -> Bool {
    value.count == 64 && value.allSatisfy(\.isHexDigit)
}
