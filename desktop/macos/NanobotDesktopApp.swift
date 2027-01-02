import AppKit
import SwiftUI

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var powerOffObserver: NSObjectProtocol?
    private var systemWillPowerOff = false

    func applicationDidFinishLaunching(_ notification: Notification) {
        if AppPaths.isBeta {
            NotificationCenter.default.addObserver(self, selector: #selector(menuOpened),
                name: NSMenu.didBeginTrackingNotification, object: nil)
        }
        powerOffObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.willPowerOffNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor in self?.systemWillPowerOff = true }
        }

        if let command = CommandMode.current {
            NSApplication.shared.setActivationPolicy(.prohibited)
            Task {
                let code = await command.run()
                fflush(stdout)
                fflush(stderr)
                Darwin.exit(code)
            }
        } else if !AppInstallation.current.requireApplicationsInstall(), AppLaunchContext.shouldOpenDesktop() {
            Task { @MainActor in DesktopOpenRequestBroker.shared.requestOpen() }
        }
    }

    deinit {
        if let powerOffObserver {
            NSWorkspace.shared.notificationCenter.removeObserver(powerOffObserver)
        }
    }

    @MainActor @objc private func menuOpened(_ note: Notification) {
        guard let menu = note.object as? NSMenu,
              menu.item(withTitle: "Developer") != nil || menu.item(withTitle: "Update to main…") != nil else { return }
        DesktopOpenRequestBroker.shared.beta?.checkMain()
    }

    func applicationDockMenu(_ sender: NSApplication) -> NSMenu? {
        guard let controller = DesktopOpenRequestBroker.shared.beta else { return nil }
        controller.checkMain()
        let menu = NSMenu()
        menu.autoenablesItems = false
        for line in controller.mainStatus.lines {
            menu.addItem(withTitle: line, action: nil, keyEquivalent: "").isEnabled = false
        }
        let item = menu.addItem(withTitle: "Update to main…", action: #selector(updateBeta), keyEquivalent: "")
        item.target = self
        item.isEnabled = !controller.isBusy && controller.mainStatus.target != nil
        return menu
    }

    @MainActor @objc private func updateBeta() { DesktopOpenRequestBroker.shared.beta?.updateMain() }

    func applicationShouldHandleReopen(
        _ sender: NSApplication,
        hasVisibleWindows flag: Bool
    ) -> Bool {
        Task { @MainActor in
            DesktopOpenRequestBroker.shared.requestOpen()
        }
        return false
    }

    func applicationShouldTerminate(_ sender: NSApplication) -> NSApplication.TerminateReply {
        guard CommandMode.current == nil,
              AppInstallation.current == .ready,
              !systemWillPowerOff else {
            return .terminateNow
        }
        NotificationCenter.default.post(name: .nanobotQuitRequested, object: nil)
        return .terminateLater
    }
}

extension Notification.Name {
    static let nanobotQuitRequested = Notification.Name("NanobotQuitRequested")
}

enum AppLaunchContext {
    static func shouldOpenDesktop() -> Bool {
        let event = NSAppleEventManager.shared().currentAppleEvent
        return shouldOpenDesktop(
            eventID: event?.eventID,
            launchPropertyType: event?
                .paramDescriptor(forKeyword: keyAEPropData)?
                .typeCodeValue
        )
    }

    static func shouldOpenDesktop(
        eventID: AEEventID?,
        launchPropertyType: DescType?
    ) -> Bool {
        !(eventID == kAEOpenApplication && launchPropertyType == keyAELaunchedAsLogInItem)
    }
}

@MainActor
final class DesktopOpenRequestBroker {
    static let shared = DesktopOpenRequestBroker()
    weak var beta: DesktopController?

    private var handler: (() -> Void)?
    private var hasPendingRequest = false

    func installHandler(_ handler: @escaping () -> Void) {
        self.handler = handler
        guard hasPendingRequest else { return }
        hasPendingRequest = false
        handler()
    }

    func requestOpen() {
        guard let handler else {
            hasPendingRequest = true
            return
        }
        handler()
    }
}

@main
struct NanobotDesktopApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var controller = DesktopController()

    private var developerMenu: some View {
        Menu("Developer") {
            ForEach(controller.mainStatus.lines, id: \.self) { Text($0) }
            Divider()
            Button("Update to main…") { controller.updateMain() }
                .disabled(controller.isBusy || controller.mainStatus.target == nil)
            Button("View Logs") { controller.openLogs() }
        }
    }

    var body: some Scene {
        MenuBarExtra {
            Text(controller.status)
                .lineLimit(2)
            Divider()
            Button("Open Nanobot") { controller.openDesktop() }
                .keyboardShortcut("o")
                .disabled(controller.isBusy)
            if AppPaths.isBeta { developerMenu }
            Toggle("Start at Login", isOn: Binding(
                get: { controller.startAtLogin },
                set: { _ in controller.toggleStartAtLogin() }
            ))
            Menu("Advanced") {
                Button("Open in Browser") { controller.openBrowser() }
                    .disabled(controller.isBusy)
                Divider()
                if controller.isRunning {
                    Button("Stop Nanobot") { controller.stop() }
                        .disabled(controller.isBusy)
                    Button("Restart Nanobot") { controller.restart() }
                        .disabled(controller.isBusy)
                } else {
                    Button("Start Nanobot") { controller.start() }
                        .disabled(controller.isBusy)
                }
                Divider()
                Button("Verify Installation...") { controller.verifyRuntime() }
                    .disabled(controller.isBusy)
                if controller.hasLegacyTerminalCommand {
                    Button("Remove Old Terminal Shortcut") { controller.removeTerminalCommand() }
                        .disabled(controller.isBusy)
                }
                Button("View Logs") { controller.openLogs() }
                Button("Open Data Directory") { controller.openData() }
            }
            Divider()
            Button("Quit Nanobot") { controller.quit() }
                .keyboardShortcut("q")
        } label: {
            Image(nsImage: MenuBarIcon.image)
        }
        .menuBarExtraStyle(.menu)
        .commands {
            CommandGroup(after: .appInfo) {
                if AppPaths.isBeta { developerMenu }
            }
        }
    }
}

enum MenuBarIcon {
    static let image: NSImage = {
        let url = Bundle.main.resourceURL?.appendingPathComponent("NanobotMenuIcon.png")
        let image = url.flatMap(NSImage.init(contentsOf:))
            ?? NSImage(systemSymbolName: "sparkles", accessibilityDescription: "Nanobot")!
        image.isTemplate = true
        image.size = NSSize(width: 18, height: 18)
        return image
    }()
}
