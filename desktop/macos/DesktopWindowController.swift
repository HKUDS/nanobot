import AppKit
@preconcurrency import WebKit

struct DesktopNavigationPolicy {
    static func isAttachment(_ url: URL) -> Bool {
        url.path.hasPrefix("/api/media/")
    }

    static func allows(_ candidate: URL, origin: URL) -> Bool {
        if candidate.absoluteString == "about:blank" { return true }
        return candidate.user == nil && candidate.password == nil
            && candidate.scheme?.lowercased() == origin.scheme?.lowercased()
            && candidate.host?.lowercased() == origin.host?.lowercased()
            && effectivePort(candidate) == effectivePort(origin)
    }

    static func canOpenLink(_ url: URL, origin: URL) -> Bool {
        guard let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
              url.host?.isEmpty == false, url.user == nil, url.password == nil,
              let link = url.absoluteString.removingPercentEncoding?.lowercased() else { return false }
        return !link.contains("bootstrapsecret=") && !link.contains("nativehosttoken=")
            && !(allows(url, origin: origin) && isAttachment(url))
    }

    static func effectivePort(_ url: URL) -> Int? {
        if let port = url.port { return port }
        return switch url.scheme?.lowercased() {
        case "http": 80
        case "https": 443
        default: nil
        }
    }

    static func matches(_ actual: WKSecurityOrigin, _ expected: URL) -> Bool {
        // WebKit reports the serialized host, including brackets around IPv6 literals.
        let host = URLComponents(url: expected, resolvingAgainstBaseURL: false)?.encodedHost
        return actual.protocol.lowercased() == expected.scheme?.lowercased()
            && actual.host.lowercased() == host?.lowercased()
            && actual.port == effectivePort(expected)
    }
}

// AppKit needs the original mouseDown to hand a gesture to the Window Server.
// WebKit, not a transparent native overlay, decides whether it hit blank chrome.
@MainActor
final class DesktopWebWindow: NSWindow {
    static let titlebarHeight: CGFloat = 48

    weak var webView: WKWebView?
    private var mouseDownEvent: NSEvent?
    private var lastActivation: TimeInterval?

    override func sendEvent(_ event: NSEvent) {
        switch event.type {
        case .leftMouseDown:
            mouseDownEvent = event
            if shouldHandleNativeTitlebarMouseDown(event) {
                handleTitlebarMouseDown()
                return
            }
        case .leftMouseUp:
            mouseDownEvent = nil
            lastActivation = event.timestamp
        case .keyDown, .otherMouseUp: lastActivation = event.timestamp
        default: break
        }
        super.sendEvent(event)
    }

    private func shouldHandleNativeTitlebarMouseDown(_ event: NSEvent) -> Bool {
        guard let webView, webView.isHidden else { return false }
        let topDistance = frame.height - event.locationInWindow.y
        guard topDistance > 4, topDistance <= Self.titlebarHeight else { return false }
        if let hit = contentView?.superview?.hitTest(event.locationInWindow), hit is NSControl {
            return false
        }
        return true
    }

    override func resignKey() {
        mouseDownEvent = nil
        lastActivation = nil
        super.resignKey()
    }

    // WebKit reports a script's anchor.click() as a link activation even without user input.
    func takeRecentActivation() -> Bool {
        defer { lastActivation = nil }
        guard let lastActivation else { return false }
        return (0...1).contains(ProcessInfo.processInfo.systemUptime - lastActivation)
    }

    func handleTitlebarMouseDown() {
        guard let event = mouseDownEvent, event.window === self else { return }
        mouseDownEvent = nil
        if event.clickCount == 2 {
            performZoom(nil)
        } else {
            performDrag(with: event)
        }
    }
}

@MainActor
private final class TitlebarDragHandler: NSObject, WKScriptMessageHandler {
    private let allowedOrigin: () -> URL?

    init(allowedOrigin: @escaping () -> URL?) {
        self.allowedOrigin = allowedOrigin
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, let origin = allowedOrigin(),
              DesktopNavigationPolicy.matches(message.frameInfo.securityOrigin, origin),
              let window = message.webView?.window as? DesktopWebWindow else { return }
        window.handleTitlebarMouseDown()
    }
}

@MainActor
final class DesktopWindowController: NSObject,
    NSWindowDelegate,
    WKNavigationDelegate,
    WKUIDelegate,
    WKDownloadDelegate {
    static let minimumWindowSize = NSSize(width: 420, height: 480)
    static let titlebarDragScript = #"""
    (() => {
      if (window.top !== window || window.__nanobotTitlebarDragInstalled) return;
      window.__nanobotTitlebarDragInstalled = true;
      const nonDrag = 'button, a, input, select, textarea, [role="button"], [role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"], [role="option"], [role="combobox"], [role="textbox"], [role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [contenteditable], [data-no-drag]';
      const isTopStrip = (target, clientY) => {
        const el = target instanceof Element ? target : target && target.parentElement;
        if (!el || el.closest(nonDrag)) return false;
        if (el.closest('[data-workspace-topbar], .startup-topbar')) return true;
        if (clientY < 0 || clientY >= 48) return false;
        return el === document.documentElement || el === document.body || Boolean(el.closest('[data-dialog-backdrop]'));
      };
      window.addEventListener('pointerdown', (event) => {
        if (event.button !== 0 || !event.isTrusted) return;
        if (!window.webkit?.messageHandlers?.nanobotTitlebarDrag) return;
        if (!document.querySelector('[data-dialog-backdrop], [role="menu"]')) return;
        if (!isTopStrip(event.target, event.clientY)) return;
        event.stopPropagation();
      }, true);
      document.addEventListener('mousedown', (event) => {
        if (event.defaultPrevented || event.button !== 0 || !event.isTrusted) return;
        const drag = window.webkit?.messageHandlers?.nanobotTitlebarDrag;
        if (!drag || !isTopStrip(event.target, event.clientY)) return;
        event.preventDefault();
        drag.postMessage(null);
      });
    })();
    """#

    private var window: DesktopWebWindow?
    private var webView: WKWebView?
    private var progress: NSProgressIndicator?
    private var statusView: NSStackView?
    private var statusLabel: NSTextField?
    private var allowedOrigin: URL?
    private var bootstrapFragment: String?
    private var allowClose = false
    private var navigationFailed = false
    private var reloadPending = false

    func open(_ address: URL, allowedOrigin: String) throws {
        guard let origin = URL(string: allowedOrigin), DesktopNavigationPolicy.allows(address, origin: origin) else {
            throw DesktopError.invalidConfig("Cannot construct the local WebUI origin.")
        }

        self.allowedOrigin = origin
        let (window, webView) = makeWindowIfNeeded()
        let bootstrapChanged = bootstrapFragment != address.fragment
        if webView.url.map({ DesktopNavigationPolicy.allows($0, origin: origin) }) != true
            || bootstrapChanged
            || navigationFailed {
            bootstrapFragment = address.fragment
            navigationFailed = false
            reloadPending = false
            showProgress("Opening Nanobot…")
            webView.load(URLRequest(url: address))
        } else if reloadPending {
            reloadPage(webView)
        } else {
            showWebView()
        }

        NSApplication.shared.setActivationPolicy(.regular)
        NSApplication.shared.activate(ignoringOtherApps: true)
        if window.isMiniaturized {
            window.deminiaturize(nil)
        }
        window.makeKeyAndOrderFront(nil)
    }

    func hideToMenuBar() {
        window?.orderOut(nil)
        NSApplication.shared.setActivationPolicy(.accessory)
    }

    func closeForQuit() {
        allowClose = true
        window?.close()
    }

    func reloadAfterUpdate() {
        guard let webView else { return }
        reloadPending = true
        if window?.isVisible == true { reloadPage(webView) }
    }

    private func reloadPage(_ webView: WKWebView) {
        reloadPending = false
        webView.reloadFromOrigin()
    }

    func markContentStale() {
        navigationFailed = true
    }

    func windowShouldClose(_ sender: NSWindow) -> Bool {
        guard allowClose else {
            sender.orderOut(nil)
            return false
        }
        return true
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationAction: WKNavigationAction,
        decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
    ) {
        guard let url = navigationAction.request.url,
              let origin = allowedOrigin else {
            decisionHandler(.cancel)
            return
        }
        let main = navigationAction.targetFrame?.isMainFrame != false
        guard DesktopNavigationPolicy.allows(url, origin: origin) else {
            decisionHandler(.cancel)
            if main { openExternal(navigationAction) }
            return
        }
        // WebKit's Open Link does not preserve the anchor's download attribute.
        let download = navigationAction.shouldPerformDownload || (main && DesktopNavigationPolicy.isAttachment(url))
        decisionHandler(download ? .download : .allow)
    }

    func webView(
        _ webView: WKWebView,
        createWebViewWith configuration: WKWebViewConfiguration,
        for navigationAction: WKNavigationAction,
        windowFeatures: WKWindowFeatures
    ) -> WKWebView? {
        if navigationAction.targetFrame == nil { openExternal(navigationAction) }
        return nil
    }

    func webView(
        _ webView: WKWebView,
        runOpenPanelWith parameters: WKOpenPanelParameters,
        initiatedByFrame frame: WKFrameInfo,
        completionHandler: @escaping ([URL]?) -> Void
    ) {
        let panel = NSOpenPanel()
        panel.allowsMultipleSelection = parameters.allowsMultipleSelection
        panel.canChooseFiles = true
        panel.canChooseDirectories = parameters.allowsDirectories
        panel.canCreateDirectories = false

        if let window {
            panel.beginSheetModal(for: window) { result in
                completionHandler(result == .OK ? panel.urls : nil)
            }
        } else {
            panel.begin { result in
                completionHandler(result == .OK ? panel.urls : nil)
            }
        }
    }

    func webView(
        _ webView: WKWebView,
        requestMediaCapturePermissionFor origin: WKSecurityOrigin,
        initiatedByFrame frame: WKFrameInfo,
        type: WKMediaCaptureType,
        decisionHandler: @escaping (WKPermissionDecision) -> Void
    ) {
        guard type == .microphone,
              let expectedOrigin = allowedOrigin,
              DesktopNavigationPolicy.matches(origin, expectedOrigin) else {
            decisionHandler(.deny)
            return
        }
        decisionHandler(.prompt)
    }

    func webView(
        _ webView: WKWebView,
        decidePolicyFor navigationResponse: WKNavigationResponse,
        decisionHandler: @escaping (WKNavigationResponsePolicy) -> Void
    ) {
        guard let url = navigationResponse.response.url,
              let origin = allowedOrigin else {
            decisionHandler(.cancel)
            return
        }
        let main = navigationResponse.isForMainFrame
        guard DesktopNavigationPolicy.allows(url, origin: origin) else {
            decisionHandler(.cancel)
            return
        }
        let download = !navigationResponse.canShowMIMEType || (main && DesktopNavigationPolicy.isAttachment(url))
        decisionHandler(download ? .download : .allow)
    }

    func webView(
        _ webView: WKWebView,
        navigationAction: WKNavigationAction,
        didBecome download: WKDownload
    ) {
        download.delegate = self
    }

    func webView(
        _ webView: WKWebView,
        navigationResponse: WKNavigationResponse,
        didBecome download: WKDownload
    ) {
        download.delegate = self
    }

    func download(
        _ download: WKDownload,
        decideDestinationUsing response: URLResponse,
        suggestedFilename: String,
        completionHandler: @escaping (URL?) -> Void
    ) {
        if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
            completionHandler(nil)
            return
        }
        let panel = NSSavePanel()
        panel.canCreateDirectories = true
        let filename = (suggestedFilename as NSString).lastPathComponent
        panel.nameFieldStringValue = filename.isEmpty ? "download" : filename

        if let window {
            panel.beginSheetModal(for: window) { result in
                completionHandler(result == .OK ? panel.url : nil)
            }
        } else {
            panel.begin { result in
                completionHandler(result == .OK ? panel.url : nil)
            }
        }
    }

    func downloadDidFinish(_ download: WKDownload) {
        AppLog.write("Desktop WebUI download completed.")
    }

    func download(_ download: WKDownload, didFailWithError error: Error, resumeData: Data?) {
        let failure = error as NSError
        guard failure.domain != NSURLErrorDomain || failure.code != NSURLErrorCancelled else {
            return
        }
        AppLog.write("Desktop WebUI download failed: \(failure.domain) \(failure.code)")
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        navigationFailed = false
        showWebView()
    }

    func webView(
        _ webView: WKWebView,
        didFailProvisionalNavigation navigation: WKNavigation!,
        withError error: Error
    ) {
        showNavigationFailure(error)
    }

    func webView(
        _ webView: WKWebView,
        didFail navigation: WKNavigation!,
        withError error: Error
    ) {
        showNavigationFailure(error)
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        navigationFailed = true
        showFailure("Nanobot’s desktop view stopped. Close and reopen this window to retry.")
        AppLog.write("Desktop WebUI content process terminated.")
    }

    func makeWindowIfNeeded() -> (NSWindow, WKWebView) {
        if let window, let webView { return (window, webView) }

        let configuration = WKWebViewConfiguration()
        configuration.userContentController.addScriptMessageHandler(
            DocumentActions { [weak self] in self?.allowedOrigin }, contentWorld: .page, name: "nanobotDocument"
        )
        configuration.userContentController.add(TitlebarDragHandler { [weak self] in self?.allowedOrigin }, name: "nanobotTitlebarDrag")
        configuration.userContentController.addUserScript(WKUserScript(
            source: Self.titlebarDragScript,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: true
        ))
        configuration.applicationNameForUserAgent = "nanobot-window/overlay-left"
        configuration.websiteDataStore = .default()
        configuration.preferences.javaScriptCanOpenWindowsAutomatically = false

        let webView = WKWebView(frame: .zero, configuration: configuration)
        webView.navigationDelegate = self
        webView.uiDelegate = self
        webView.translatesAutoresizingMaskIntoConstraints = false

        let progress = NSProgressIndicator()
        progress.style = .spinning
        progress.controlSize = .regular

        let statusLabel = NSTextField(labelWithString: "Opening Nanobot…")
        statusLabel.alignment = .center
        statusLabel.textColor = .secondaryLabelColor

        let statusView = NSStackView(views: [progress, statusLabel])
        statusView.orientation = .vertical
        statusView.alignment = .centerX
        statusView.spacing = 12
        statusView.translatesAutoresizingMaskIntoConstraints = false

        let content = NSView()
        content.addSubview(webView)
        content.addSubview(statusView)
        NSLayoutConstraint.activate([
            webView.leadingAnchor.constraint(equalTo: content.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: content.trailingAnchor),
            webView.topAnchor.constraint(equalTo: content.topAnchor),
            webView.bottomAnchor.constraint(equalTo: content.bottomAnchor),
            statusView.centerXAnchor.constraint(equalTo: content.centerXAnchor),
            statusView.centerYAnchor.constraint(equalTo: content.centerYAnchor),
        ])

        let window = DesktopWebWindow(
            contentRect: NSRect(x: 0, y: 0, width: 1280, height: 820),
            styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        window.isReleasedWhenClosed = false
        window.title = ""
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.titlebarSeparatorStyle = .none
        window.minSize = Self.minimumWindowSize
        window.webView = webView
        window.contentView = content
        window.delegate = self
        window.center()
        window.setFrameAutosaveName("NanobotMainWindow")

        self.window = window
        self.webView = webView
        self.progress = progress
        self.statusView = statusView
        self.statusLabel = statusLabel
        return (window, webView)
    }

    private func showProgress(_ message: String) {
        webView?.isHidden = true
        statusLabel?.stringValue = message
        statusView?.isHidden = false
        progress?.isHidden = false
        progress?.startAnimation(nil)
    }

    private func showFailure(_ message: String) {
        webView?.isHidden = true
        progress?.stopAnimation(nil)
        progress?.isHidden = true
        statusLabel?.stringValue = message
        statusView?.isHidden = false
    }

    private func showWebView() {
        progress?.stopAnimation(nil)
        statusView?.isHidden = true
        webView?.isHidden = false
    }

    private func showNavigationFailure(_ error: Error) {
        let failure = error as NSError
        if failure.domain == NSURLErrorDomain && failure.code == NSURLErrorCancelled {
            return
        }
        if webView?.isHidden == false,
           let url = failure.userInfo[NSURLErrorFailingURLErrorKey] as? URL,
           DesktopNavigationPolicy.isAttachment(url) {
            return
        }
        navigationFailed = true
        showFailure("Nanobot could not load its local WebUI. Close and reopen this window to retry.")
        AppLog.write("Desktop WebUI navigation failed: \(failure.domain) \(failure.code)")
    }

    private func openExternal(_ action: WKNavigationAction) {
        // WebKit blocks automatic pop-ups; ordinary frame navigations must be link activations.
        guard action.navigationType == .linkActivated || (action.targetFrame == nil && action.navigationType == .other),
              action.sourceFrame.isMainFrame, let origin = allowedOrigin,
              DesktopNavigationPolicy.matches(action.sourceFrame.securityOrigin, origin),
              let url = action.request.url, DesktopNavigationPolicy.canOpenLink(url, origin: origin) else { return }
        let recentInput = window?.takeRecentActivation() == true
        guard action.targetFrame == nil || action.buttonNumber > 0 || recentInput else { return }
        if !NSWorkspace.shared.open(url) {
            AppLog.write("Failed to open an external WebUI link.")
        }
    }
}
