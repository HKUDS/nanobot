import Foundation
import Network
import WebKit
import XCTest
@testable import NanobotMenuBar

final class DesktopCoreTests: XCTestCase {
    func testBetaMenuShowsTheWorkerRevisionsWithoutEnablingPendingBuilds() throws {
        let json = #"{"current":"58bdd89","latest":"6aca11f","status":"CI pending","target":null}"#
        let status = try JSONDecoder().decode(MainStatus.self, from: Data(json.utf8))
        XCTAssertEqual(status.lines, ["Current: 58bdd89", "Latest main: 6aca11f", "CI pending"])
        XCTAssertNil(status.target)
    }

    func testUpdateChildInheritsTheSelectedProfileWhenNoEnvironmentIsOverridden() async throws {
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        let key = "NANOBOT_DESKTOP_ROOT"
        let previous = ProcessInfo.processInfo.environment[key]
        setenv(key, folder.path, 1)
        defer {
            if let previous { setenv(key, previous, 1) } else { unsetenv(key) }
            try? FileManager.default.removeItem(at: folder)
        }
        let result = try await ProcessRunner().run(URL(fileURLWithPath: "/usr/bin/printenv"),
            arguments: [key], label: "Verify beta profile inheritance")
        XCTAssertTrue(result.succeeded)
        XCTAssertEqual(result.standardOutput.trimmingCharacters(in: .whitespacesAndNewlines), folder.path)
        try TerminalFiles.requirePrivate(AppPaths.data, directory: true)
        try TerminalFiles.requirePrivate(AppPaths.desktopLog)
        AppLog.error("Test", DesktopError.process("sensitive output"))
        let log = try String(contentsOf: AppPaths.desktopLog, encoding: .utf8)
        XCTAssertFalse(log.contains("sensitive output"))
        XCTAssertTrue(log.contains("exit code 0"))
        XCTAssertFalse(log.contains(key))
        XCTAssertFalse(log.contains(folder.path))
    }

    @MainActor
    func testDoubleClickFillsAndRestoresWindowWithoutEnteringFullScreen() throws {
        _ = NSApplication.shared
        let available = try XCTUnwrap(NSScreen.main).visibleFrame
        let window = DesktopWebWindow(contentRect: available.insetBy(dx: 100, dy: 80),
                                      styleMask: [.titled, .closable, .resizable, .fullSizeContentView],
                                      backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.animationBehavior = .none
        defer { window.close() }
        let original = window.frame
        for expected in [available, original] {
            let down = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: NSPoint(x: 20, y: 20),
                modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                context: nil, eventNumber: 1, clickCount: 2, pressure: 1))
            window.sendEvent(down)
            window.handleTitlebarMouseDown()
            XCTAssertEqual(window.frame, expected)
            XCTAssertFalse(window.styleMask.contains(.fullScreen))
        }
    }

    @MainActor
    func testClosingAndReopeningKeepsDockPresenceAndDraft() async throws {
        let app = NSApplication.shared
        let previousPolicy = app.activationPolicy()
        let controller = DesktopWindowController()
        defer {
            controller.closeForQuit()
            app.setActivationPolicy(previousPolicy)
        }

        let page = try XCTUnwrap(URL(string: "about:blank"))
        let origin = "http://127.0.0.1"
        try controller.open(page, allowedOrigin: origin)
        let (window, webView) = controller.makeWindowIfNeeded()
        for _ in 0..<100 where webView.isLoading {
            try await Task.sleep(for: .milliseconds(50))
        }
        _ = try await webView.evaluateJavaScript("document.body.appendChild(document.createElement('textarea')).value = 'unsent'")

        window.performClose(nil)
        XCTAssertFalse(window.isVisible)
        XCTAssertEqual(app.activationPolicy(), .regular)

        try controller.open(page, allowedOrigin: origin)
        XCTAssertTrue(window.isVisible)
        let draft = try await webView.evaluateJavaScript("document.querySelector('textarea').value")
        XCTAssertEqual(draft as? String, "unsent")
    }

    @MainActor
    func testUpdateRefreshesVisiblePageAndDefersHiddenPageUntilReopen() async throws {
        let app = NSApplication.shared
        let previousPolicy = app.activationPolicy()
        let controller = DesktopWindowController()
        defer {
            controller.closeForQuit()
            app.setActivationPolicy(previousPolicy)
        }
        let page = try XCTUnwrap(URL(string: "about:blank"))
        let origin = "http://127.0.0.1"
        try controller.open(page, allowedOrigin: origin)
        let (window, view) = controller.makeWindowIfNeeded()
        for hidden in [false, true] {
            for _ in 0..<100 where view.isLoading { try await Task.sleep(for: .milliseconds(50)) }
            _ = try await view.evaluateJavaScript("window.oldBundle = true")
            if hidden { window.performClose(nil) }
            controller.reloadAfterUpdate()
            if hidden {
                XCTAssertFalse(window.isVisible)
                XCTAssertFalse(view.isLoading)
                try controller.open(page, allowedOrigin: origin)
            }
            for _ in 0..<100 where view.isLoading { try await Task.sleep(for: .milliseconds(50)) }
            let replaced = try await view.evaluateJavaScript("window.oldBundle === undefined")
            XCTAssertEqual(replaced as? Bool, true)
        }
    }

    @MainActor
    func testRenderedToolbarControlsReceiveNativeHitsAfterResize() async throws {
        let controller = DesktopWindowController()
        let (window, webView) = controller.makeWindowIfNeeded()
        webView.navigationDelegate = nil
        webView.loadHTMLString("""
            <style>body{margin:0}nav{display:flex;justify-content:flex-end}button{min-width:80px;height:32px}</style>
            <nav><button>Search</button><button>Apps</button><button>Settings</button></nav>
            """, baseURL: nil)
        for width in [1280, 800] {
            window.setContentSize(NSSize(width: width, height: 700))
            let chrome = try XCTUnwrap(window.contentView?.superview)
            chrome.layoutSubtreeIfNeeded()
            let ready = "innerWidth === \(width) && !!document.querySelector('button')"
            for _ in 0..<100 {
                if (try? await webView.evaluateJavaScript(ready)) as? Bool == true { break }
                try await Task.sleep(for: .milliseconds(50))
            }
            let laidOut = try await webView.evaluateJavaScript(ready) as? Bool
            XCTAssertEqual(laidOut, true)
            let centers = try await webView.evaluateJavaScript("""
                [...document.querySelectorAll('button')].map(button => {
                    const r = button.getBoundingClientRect(); return [r.x+r.width/2, r.y+r.height/2];
                });
                """) as? [[Double]]
            let buttons = try XCTUnwrap(centers)
            XCTAssertEqual(buttons.count, 3)
            for center in buttons {
                let point = NSPoint(x: center[0], y: webView.isFlipped ? center[1] : webView.bounds.height - center[1])
                let hit = try XCTUnwrap(chrome.hitTest(webView.convert(point, to: chrome.superview)))
                XCTAssertTrue(hit === webView || hit.isDescendant(of: webView), "Button at \(center) in \(width)pt window hit \(hit)")
            }
        }
    }

    func testManualLaunchOpensDesktopButLoginLaunchStaysInMenuBar() {
        XCTAssertTrue(AppLaunchContext.shouldOpenDesktop(
            eventID: kAEOpenApplication,
            launchPropertyType: nil
        ))
        XCTAssertTrue(AppLaunchContext.shouldOpenDesktop(
            eventID: kAEReopenApplication,
            launchPropertyType: nil
        ))
        XCTAssertFalse(AppLaunchContext.shouldOpenDesktop(
            eventID: kAEOpenApplication,
            launchPropertyType: keyAELaunchedAsLogInItem
        ))
    }

    func testDiskImageInstallDetection() {
        func location(_ path: String, writable: Bool = true) -> AppInstallation {
            AppInstallation(URL(fileURLWithPath: path, isDirectory: true), writableLocalVolume: writable)
        }
        XCTAssertEqual(location("/Volumes/Nanobot/Nanobot.app"), .mounted)
        XCTAssertEqual(location("/Volumes/nanobot (beta) 2/nanobot (beta).app", writable: false), .mounted)
        XCTAssertEqual(location("/Volumes/SSD/Applications/Nanobot.app", writable: false), .mounted)
        XCTAssertEqual(location("/Volumes/SSD/Applications/Nanobot.app"), .ready)
        XCTAssertEqual(location("/Volumes/SSD/Downloads/nanobot (beta).app"), .mounted)
        XCTAssertEqual(location("/private/var/folders/x/AppTranslocation/Nanobot.app"), .translocated)
        XCTAssertEqual(location("/var/folders/x/T/AppTranslocation/id/d/nanobot (beta).app"), .translocated)
        XCTAssertEqual(location("/Users/test/AppTranslocation/nanobot (beta).app"), .ready)
        XCTAssertEqual(location("/Applications/Nanobot.app"), .ready)
        XCTAssertEqual(location("/Users/test/Applications/Nanobot.app"), .ready)
    }

    func testEndpointsAcceptOnlyLoopback() throws {
        try DesktopEndpoints(
            webUIHost: "localhost",
            webUIPort: 8765,
            gatewayHost: "::1",
            gatewayPort: 18790
        ).validate()

        XCTAssertThrowsError(try DesktopEndpoints(
            webUIHost: "0.0.0.0",
            webUIPort: 8765,
            gatewayHost: "127.0.0.1",
            gatewayPort: 18790
        ).validate())
    }

    func testWebUIBrowserURLUsesBootstrapFragment() throws {
        let baseURL = URL(string: "http://127.0.0.1:8765/")!
        let url = try WebUIBrowserURL.build(
            baseURL: baseURL,
            bootstrapSecret: " secret+/=?#&猫 "
        )

        XCTAssertEqual(
            url.absoluteString,
            "http://127.0.0.1:8765/#/?bootstrapSecret=secret%2B%2F%3D%3F%23%26%E7%8C%AB"
        )
    }

    func testWebUIBrowserURLWithoutSecretUsesBareURL() throws {
        let baseURL = URL(string: "http://127.0.0.1:8765/")!
        XCTAssertEqual(
            try WebUIBrowserURL.build(baseURL: baseURL, bootstrapSecret: "  \n"),
            baseURL
        )
    }

    @MainActor
    func testOpenIsLimitedToOrdinaryDocuments() throws {
        let fm = FileManager.default
        // Python's Path.resolve returns /private/tmp; Foundation displays it as /tmp.
        let root = URL(fileURLWithPath: "/private/tmp").appendingPathComponent(UUID().uuidString)
        try fm.createDirectory(at: root, withIntermediateDirectories: false)
        defer { try? fm.removeItem(at: root) }
        let file = root.appendingPathComponent("花城 广州.pptx")
        try Data().write(to: file)
        XCTAssertTrue(DocumentActions.canOpen(file))
        let original = try XCTUnwrap(DocumentActions.documentID(file))
        try fm.moveItem(at: file, to: root.appendingPathComponent("original.pptx"))
        XCTAssertNil(DocumentActions.documentID(file))
        try Data().write(to: file)
        XCTAssertNotEqual(try XCTUnwrap(DocumentActions.documentID(file)), original)
        let link = root.appendingPathComponent("link.pptx")
        try fm.createSymbolicLink(at: link, withDestinationURL: file)
        XCTAssertFalse(DocumentActions.canOpen(link))
        XCTAssertNil(DocumentActions.documentID(link))
        try fm.setAttributes([.posixPermissions: 0o755], ofItemAtPath: file.path)
        XCTAssertFalse(DocumentActions.canOpen(file))
        let script = root.appendingPathComponent("test.command")
        try Data().write(to: script)
        XCTAssertFalse(DocumentActions.canOpen(script))
        let folder = root.appendingPathComponent("folder.pdf")
        try fm.createDirectory(at: folder, withIntermediateDirectories: false)
        XCTAssertFalse(DocumentActions.canOpen(folder))
    }

    @MainActor
    func testAttachmentHandoffDoesNotHideTheChat() {
        let controller = DesktopWindowController()
        let (_, view) = controller.makeWindowIfNeeded()
        defer { controller.closeForQuit() }
        controller.webView(view, didFinish: nil)
        let interruption = NSError(domain: "WebKitErrorDomain", code: 102, userInfo: [
            NSURLErrorFailingURLErrorKey: URL(string: "http://127.0.0.1:8765/api/media/signature/payload")!
        ])
        controller.webView(view, didFailProvisionalNavigation: nil, withError: interruption)
        XCTAssertFalse(view.isHidden)
        controller.webView(view, didFailProvisionalNavigation: nil, withError: URLError(.cannotConnectToHost))
        XCTAssertTrue(view.isHidden)
    }

    @MainActor
    func testWebViewErrorScreenExposesWorkingRetryAndViewLogsActions() throws {
        func findButton(in root: NSView, title: String) -> NSButton? {
            if let button = root as? NSButton, button.title == title { return button }
            for subview in root.subviews {
                if let match = findButton(in: subview, title: title) { return match }
            }
            return nil
        }

        let controller = DesktopWindowController()
        let (window, view) = controller.makeWindowIfNeeded()
        defer { controller.closeForQuit() }
        var retries = 0
        var logOpens = 0
        controller.onRetry = { retries += 1 }
        controller.onViewLogs = { logOpens += 1 }

        let content = try XCTUnwrap(window.contentView)
        let retryButton = try XCTUnwrap(findButton(in: content, title: "Retry"))
        let viewLogsButton = try XCTUnwrap(findButton(in: content, title: "View Logs"))

        controller.webView(view, didFinish: nil)
        XCTAssertTrue(retryButton.isHiddenOrHasHiddenAncestor)
        XCTAssertTrue(viewLogsButton.isHiddenOrHasHiddenAncestor)

        controller.webView(view, didFailProvisionalNavigation: nil, withError: URLError(.cannotConnectToHost))
        XCTAssertTrue(view.isHidden)
        XCTAssertFalse(retryButton.isHiddenOrHasHiddenAncestor)
        XCTAssertFalse(viewLogsButton.isHiddenOrHasHiddenAncestor)

        retryButton.performClick(nil)
        viewLogsButton.performClick(nil)
        XCTAssertEqual(retries, 1)
        XCTAssertEqual(logOpens, 1)

        controller.webView(view, didFinish: nil)
        XCTAssertFalse(view.isHidden)
        XCTAssertTrue(retryButton.isHiddenOrHasHiddenAncestor)

        controller.webViewWebContentProcessDidTerminate(view)
        XCTAssertTrue(view.isHidden)
        XCTAssertFalse(retryButton.isHiddenOrHasHiddenAncestor)
        XCTAssertFalse(viewLogsButton.isHiddenOrHasHiddenAncestor)
    }

    func testStatusTrackerPreservesActiveErrorsAcrossBackgroundPolls() {
        var tracker = DesktopStatusTracker()
        XCTAssertEqual(tracker.status, "Starting...")
        XCTAssertFalse(tracker.isRunning)
        tracker.beginOperation("Starting Nanobot...")
        tracker.updateProgress("Checking gateway...")
        XCTAssertEqual(tracker.status, "Checking gateway...")
        tracker.finishOperation(running: false, error: "Port 18790 is already in use.")

        // 5-second background poll must not overwrite an active error while still stopped.
        tracker.applyPoll(running: false, installationComplete: true)
        XCTAssertEqual(tracker.status, "Port 18790 is already in use.")
        XCTAssertFalse(tracker.isRunning)

        // Real recovery clears the error once the gateway becomes healthy.
        tracker.applyPoll(running: true, installationComplete: true)
        XCTAssertEqual(tracker.status, "nanobot is running")
        XCTAssertTrue(tracker.isRunning)

        // Errors occurring while the gateway is running also survive background polls.
        tracker.beginOperation("Opening Nanobot...")
        tracker.finishOperation(running: true, error: "Could not open desktop window.")
        tracker.applyPoll(running: true, installationComplete: true)
        XCTAssertEqual(tracker.status, "Could not open desktop window.")

        // A subsequent successful operation clears the error.
        tracker.beginOperation("Opening Nanobot...")
        tracker.finishOperation(running: true, error: nil)
        XCTAssertEqual(tracker.status, "nanobot is running")
        XCTAssertNil(tracker.activeError)

        tracker.beginOperation("Stopping nanobot...")
        tracker.recordError("Could not quit nanobot. Please try again.", running: true)
        tracker.applyPoll(running: true)
        XCTAssertEqual(tracker.status, "Could not quit nanobot. Please try again.")
        XCTAssertTrue(tracker.isRunning)
        tracker.beginOperation("Stopping nanobot...")
        tracker.finishOperation(running: false, error: nil)
        XCTAssertEqual(tracker.status, "Ready")
        XCTAssertFalse(tracker.isRunning)

        // Clearing a login-item error restores the current installation status immediately.
        tracker.recordError("Login item failed: disabled", running: false)
        tracker.clearError(installationComplete: false)
        XCTAssertEqual(tracker.status, "Nanobot installation is incomplete")
        tracker.applyPoll(running: false, installationComplete: false)
        XCTAssertEqual(tracker.status, "Nanobot installation is incomplete")
    }

    func testDesktopWindowNavigationStaysOnTheRuntimeOrigin() {
        let origin = URL(string: "http://127.0.0.1:8765")!

        XCTAssertTrue(DesktopNavigationPolicy.allows(
            URL(string: "http://127.0.0.1:8765/chat?thread=1")!,
            origin: origin
        ))
        XCTAssertTrue(DesktopNavigationPolicy.allows(URL(string: "about:blank")!, origin: origin))
        XCTAssertFalse(DesktopNavigationPolicy.allows(
            URL(string: "http://localhost:8765/chat")!,
            origin: origin
        ))
        XCTAssertFalse(DesktopNavigationPolicy.allows(
            URL(string: "http://127.0.0.1:18790/health")!,
            origin: origin
        ))
        XCTAssertFalse(DesktopNavigationPolicy.allows(
            URL(string: "https://example.com/")!,
            origin: origin
        ))

        XCTAssertTrue(DesktopNavigationPolicy.allows(
            URL(string: "https://nanobot.local/chat")!,
            origin: URL(string: "https://nanobot.local:443")!
        ))
        XCTAssertFalse(DesktopNavigationPolicy.allows(
            URL(string: "http://nanobot.local/chat")!,
            origin: URL(string: "https://nanobot.local")!
        ))
    }

    @MainActor
    func testScriptedLinkActivationIsBriefAndSingleUse() throws {
        _ = NSApplication.shared
        let window = DesktopWebWindow(contentRect: .zero, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        XCTAssertFalse(window.takeRecentActivation())
        for age in [2.0, 0.0] {
            let up = try XCTUnwrap(NSEvent.mouseEvent(
                with: .leftMouseUp, location: .zero, modifierFlags: [],
                timestamp: ProcessInfo.processInfo.systemUptime - age, windowNumber: window.windowNumber,
                context: nil, eventNumber: 1, clickCount: 1, pressure: 0
            ))
            window.sendEvent(up)
            XCTAssertEqual(window.takeRecentActivation(), age == 0)
            XCTAssertFalse(window.takeRecentActivation())
        }
    }

    func testBrowserLinksExcludeDesktopCredentialsAndLocalDownloads() {
        let origin = URL(string: "http://127.0.0.1:8765")!
        XCTAssertTrue(DesktopNavigationPolicy.canOpenLink(URL(string: "https://example.com/page?q=1#link")!, origin: origin))
        for link in ["file:///tmp/example", "https://user:pass@example.com/", "https://example.com/#/?%62ootstrapSecret=test",
                     "http://127.0.0.1:8765/api/media/id", "http://127.0.0.1:8765/#/?nativeHostToken=test"] {
            XCTAssertFalse(DesktopNavigationPolicy.canOpenLink(URL(string: link)!, origin: origin), link)
        }
    }

    @MainActor
    func testWebKitOriginMatchesOnlyTheConfiguredIPv6Endpoint() async throws {
        final class OriginProbe: NSObject, WKScriptMessageHandler {
            let received = XCTestExpectation(description: "WebKit reports the page origin")
            var origin: WKSecurityOrigin?

            func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
                origin = message.frameInfo.securityOrigin
                received.fulfill()
            }
        }

        let endpoint = URL(string: "http://[::1]:8765")!
        let probe = OriginProbe()
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        config.userContentController.add(probe, name: "probe")
        let webView = WKWebView(frame: .zero, configuration: config)
        defer { webView.stopLoading() }
        webView.loadHTMLString("<script>window.webkit.messageHandlers.probe.postMessage(null)</script>", baseURL: endpoint)
        await fulfillment(of: [probe.received], timeout: 10)

        let origin = try XCTUnwrap(probe.origin)
        XCTAssertTrue(DesktopNavigationPolicy.matches(origin, endpoint))
        for other in ["http://127.0.0.1:8765", "http://localhost:8765", "http://[::1]:18790", "https://[::1]:8765"] {
            XCTAssertFalse(DesktopNavigationPolicy.matches(origin, URL(string: other)!), other)
        }
    }

    func testWebUIReadinessRejectsLocalHTTPError() async throws {
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: .any)
        let listener = try NWListener(using: parameters)
        defer { listener.cancel() }
        let listening = expectation(description: "HTTP fixture listening")
        listener.stateUpdateHandler = { if case .ready = $0 { listening.fulfill() } }
        let sent = expectation(description: "HTTP 503 sent")
        listener.newConnectionHandler = { connection in
            connection.start(queue: .global())
            connection.receive(minimumIncompleteLength: 1, maximumLength: 4096) { _, _, _, _ in
                let response = Data("HTTP/1.1 503 Unavailable\r\nContent-Length: 0\r\n\r\n".utf8)
                connection.send(content: response, completion: .contentProcessed { error in
                    XCTAssertNil(error)
                    sent.fulfill()
                    connection.cancel()
                })
            }
        }
        listener.start(queue: .global())
        await fulfillment(of: [listening], timeout: 5)
        let port = try XCTUnwrap(listener.port)
        let ready = await GatewayManager.isReady(URL(string: "http://127.0.0.1:\(port.rawValue)/")!)
        await fulfillment(of: [sent], timeout: 5)
        XCTAssertFalse(ready)
    }

    func testManagedGatewayStatusRequiresExplicitUnambiguousRunningLine() {
        typealias Status = GatewayManager.ProcessStatus
        XCTAssertEqual(Status("Running: yes\nPort: 29872\n"), .running(port: 29872))
        let endpoints = "Running: yes\nHealth Endpoint (29872): http://127.0.0.1:29872/health\nWebUI Endpoint (8765): http://127.0.0.1:8765\n"
        XCTAssertEqual(Status(endpoints), .running(port: 29872, webUIPort: 8765))
        XCTAssertEqual(Status(endpoints + "Port: 8765\n"), .running(port: nil, webUIPort: 8765))
        XCTAssertNil(Status(endpoints + "WebUI Endpoint (8765): duplicate\n"))
        XCTAssertEqual(Status("Running: yes\nWebUI Endpoint (29872): http://127.0.0.1:29872\n"), .running(port: nil, webUIPort: 29872))
        XCTAssertEqual(Status("Running: yes\n"), .running(port: nil))
        XCTAssertEqual(Status("Running: no\nReason: not_started\n"), .stopped)
        XCTAssertNil(Status("Running: yes\nRunning: no\n"))
        XCTAssertNil(Status("Gateway is healthy\n"))
    }

    func testBundledRuntimeLayoutUsesRelocatableVirtualEnvironment() {
        let root = URL(fileURLWithPath: "/Applications/Nanobot.app/Contents/Resources/runtime")
        let layout = RuntimeLayout(root: root)

        XCTAssertEqual(layout.environment.path, root.appendingPathComponent("venv").path)
        XCTAssertEqual(layout.pythonExecutable.path, root.appendingPathComponent("venv/bin/python").path)
        XCTAssertEqual(layout.nanobot.path, root.appendingPathComponent("venv/bin/nanobot").path)

        let blocked = ["NANOBOT_HOME", "nanobot_gateway__host", "_NANOBOT_COMPLETE", "NANOBOT_DESKTOP_DOCUMENTS",
                       "UV_CONFIG_FILE", "PIP_TARGET", "PYTHONUSERBASE"]
        var source = Dictionary(uniqueKeysWithValues: blocked.map { ($0, "unrelated") })
        source["PATH"] = "/usr/bin"
        source["UV_DEFAULT_INDEX"] = "unused"
        source["DEMO_PROVIDER_TOKEN"] = "test"
        let environment = RuntimeEnvironment.make(for: layout, inheriting: source)
        XCTAssertEqual(environment["DEMO_PROVIDER_TOKEN"], "test")
        XCTAssertTrue(blocked.allSatisfy { environment[$0] == nil })
        XCTAssertEqual(RuntimeEnvironment.make(for: layout, startingGateway: true)["NANOBOT_DESKTOP_DOCUMENTS"], "1")
        XCTAssertEqual(environment["VIRTUAL_ENV"], layout.environment.path)
        XCTAssertEqual(environment["PYTHONNOUSERSITE"], "1")
        XCTAssertEqual(environment["PYTHONDONTWRITEBYTECODE"], "1")
        XCTAssertEqual(environment["PATH"], "\(layout.bin.path):/usr/bin")
        XCTAssertNil(environment["UV_DEFAULT_INDEX"])
    }
}
