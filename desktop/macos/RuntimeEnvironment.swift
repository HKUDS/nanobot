import Foundation

enum RuntimeEnvironment {
    // Preserve the host's preview profile for beta recovery, not shell CLI settings.
    static func make(
        for layout: RuntimeLayout? = nil,
        startingGateway: Bool = false,
        inheriting source: [String: String] = ProcessInfo.processInfo.environment
    ) -> [String: String] {
        var environment = source.filter { key, _ in
            let name = key.uppercased()
            switch name {
            case "NANOBOT_DESKTOP_ROOT", "NANOBOT_DESKTOP_RESOURCES_DIR", "NANOBOT_DESKTOP_HOST",
                 "NANOBOT_DESKTOP_WEBUI_PORT", "NANOBOT_DESKTOP_GATEWAY_PORT": return true
            case "VIRTUAL_ENV", "CONDA_PREFIX", "CONDA_DEFAULT_ENV", "_NANOBOT_COMPLETE": return false
            default: return !["NANOBOT_", "PYTHON", "UV_", "PIP_"].contains(where: name.hasPrefix)
            }
        }
        guard let layout else { return environment }
        environment["VIRTUAL_ENV"] = layout.environment.path
        environment["PYTHONNOUSERSITE"] = "1"
        environment["PYTHONDONTWRITEBYTECODE"] = "1"
        if startingGateway { environment["NANOBOT_DESKTOP_DOCUMENTS"] = "1" }

        let original = environment["PATH"] ?? ""
        environment["PATH"] = original.isEmpty ? layout.bin.path : "\(layout.bin.path):\(original)"
        return environment
    }
}
