import Darwin
import Foundation

enum AppPaths {
    static let isBeta = Bundle.main.bundleIdentifier == "ai.nanobot.desktop.beta"
    static let defaultPorts = isBeta ? (webUI: 8767, gateway: 18792) : (webUI: 8765, gateway: 18790)

    static var root: URL {
        if let override = ProcessInfo.processInfo.environment["NANOBOT_DESKTOP_ROOT"], !override.isEmpty {
            return URL(fileURLWithPath: (override as NSString).expandingTildeInPath, isDirectory: true)
        }
        return FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
            .appendingPathComponent(isBeta ? "NanobotBeta" : "Nanobot", isDirectory: true)
    }

    static var resources: URL {
        if let override = ProcessInfo.processInfo.environment["NANOBOT_DESKTOP_RESOURCES_DIR"],
           !override.isEmpty {
            return URL(fileURLWithPath: override, isDirectory: true)
        }
        return Bundle.main.resourceURL!.appendingPathComponent("runtime", isDirectory: true)
    }

    static var releaseManifest: URL { resources.appendingPathComponent("release-manifest.json") }
    static var mainUpdates: URL { root.appendingPathComponent("main", isDirectory: true) }

    static var data: URL { root.appendingPathComponent("data", isDirectory: true) }
    static var config: URL { data.appendingPathComponent("config.json") }
    static var workspace: URL { data.appendingPathComponent("workspace", isDirectory: true) }
    static var logs: URL { data.appendingPathComponent("logs", isDirectory: true) }
    static var desktopLog: URL { logs.appendingPathComponent("desktop.log") }
    static var desktopState: URL { data.appendingPathComponent("desktop-state.json") }

    private static func status(_ url: URL) throws -> stat? {
        var info = stat()
        if lstat(url.path, &info) == 0 { return info }
        if errno == ENOENT { return nil }
        throw NSError(domain: NSPOSIXErrorDomain, code: Int(errno))
    }

    static func validateProfile() throws {
        for directory in [root, data] {
            if let info = try status(directory), info.st_mode & S_IFMT != S_IFDIR {
                throw DesktopError.invalidConfig("Desktop requires a separate profile directory.")
            }
        }
    }

    // Only a genuinely absent file is eligible for first-run setup.
    static func hasConfig(at url: URL = config) throws -> Bool {
        try validateProfile()
        guard let info = try status(url) else { return false }
        guard info.st_mode & S_IFMT == S_IFREG, info.st_nlink == 1 else {
            throw DesktopError.invalidConfig("Desktop configuration must be a regular, unshared file.")
        }
        return true
    }

    static func ensureDirectories() throws {
        try validateProfile()
        for directory in [root, data, workspace, logs] {
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true,
                                                    attributes: [.posixPermissions: 0o700])
        }
    }

    static func activeLayout() -> RuntimeLayout? {
        let active = mainUpdates.appendingPathComponent("active")
        if isBeta, FileManager.default.fileExists(atPath: active.path) {
            guard let record = try? String(contentsOf: active, encoding: .ascii),
                  let factory = try? ReleaseManifest.load().nanobot.commit else { return nil }
            let parts = record.split(separator: "\n")
            guard parts.count == 2, parts.allSatisfy({ $0.wholeMatch(of: #/[0-9a-f]{40}/#) != nil }) else { return nil }
            if parts[0] == factory, parts[1] != factory {
                return RuntimeLayout(root: mainUpdates.appendingPathComponent("r-" + parts[1]))
            }
        }
        var isDirectory: ObjCBool = false
        guard FileManager.default.fileExists(atPath: resources.path, isDirectory: &isDirectory),
              isDirectory.boolValue else { return nil }
        return RuntimeLayout(root: resources)
    }
}
