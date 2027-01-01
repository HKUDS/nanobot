import AppKit
import Foundation

enum AppInstallation {
    case ready, mounted, translocated

    // Startup, the install prompt and termination must agree even if a volume goes away.
    static let current: Self = {
        let url = Bundle.main.bundleURL
        let volume = try? url.resourceValues(forKeys: [.volumeIsLocalKey, .volumeIsReadOnlyKey])
        return Self(url, writableLocalVolume: volume?.volumeIsLocal == true && volume?.volumeIsReadOnly == false)
    }()

    init(_ url: URL, writableLocalVolume: Bool) {
        let path = url.standardizedFileURL.pathComponents
        if path.starts(with: ["/", "Volumes"]) {
            // Only allow an installed copy on a writable local drive, not an app on the installer.
            let installed = path.dropFirst(3).first == "Applications"
            self = installed && writableLocalVolume ? .ready : .mounted
        } else if (path.starts(with: ["/", "private", "var", "folders"]) || path.starts(with: ["/", "var", "folders"])),
                  path.contains("AppTranslocation") {
            self = .translocated
        } else {
            self = .ready
        }
    }

    @MainActor
    func requireApplicationsInstall() -> Bool {
        guard self != .ready else { return false }

        let name = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "nanobot"
        let alert = NSAlert()
        alert.alertStyle = .informational
        alert.messageText = "Install \(name) first"
        alert.informativeText = self == .mounted
            ? "Drag \(name) to Applications, then open it from there."
            : "macOS opened a temporary copy. Move the original app to Applications, then open it from there."
        if self == .mounted { alert.addButton(withTitle: "Show in Finder") }
        alert.addButton(withTitle: "Quit")

        if alert.runModal() == .alertFirstButtonReturn, self == .mounted {
            NSWorkspace.shared.activateFileViewerSelecting([Bundle.main.bundleURL])
        }
        NSApplication.shared.terminate(nil)
        return true
    }
}
