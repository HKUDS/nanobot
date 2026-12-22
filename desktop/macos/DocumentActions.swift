import AppKit
@preconcurrency import WebKit

/// The page supplies an opaque attachment ticket, never a path or an operation.
@MainActor
final class DocumentActions: NSObject, WKScriptMessageHandlerWithReply {
    private let allowedOrigin: () -> URL?

    init(allowedOrigin: @escaping () -> URL?) {
        self.allowedOrigin = allowedOrigin
    }

    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage,
                               replyHandler: @escaping (Any?, String?) -> Void) {
        guard message.frameInfo.isMainFrame, let origin = allowedOrigin(),
              DesktopNavigationPolicy.matches(message.frameInfo.securityOrigin, origin),
              let ticket = message.body as? String, let view = message.webView,
              let window = view.window, window.isKeyWindow, window.attachedSheet == nil else {
            replyHandler(false, nil)
            return
        }
        Task {
            let handled = try? await present(ticket, origin: origin, view: view, window: window)
            replyHandler(handled ?? false, nil)
        }
    }

    private func present(_ ticket: String, origin: URL, view: WKWebView, window: NSWindow) async throws -> Bool {
        let connection = try ConfigManager().webUIConnection()
        guard connection.endpoints.webUIOrigin == origin.absoluteString, let page = view.url,
              DesktopNavigationPolicy.allows(page, origin: origin) else { return false }
        func current() -> Bool {
            window.isVisible && view.window === window && !view.isHidden && view.url == page && allowedOrigin() == origin
        }

        guard current() else { return false }
        let document = try await Self.resolve(ticket, origin: origin, secret: connection.secret)
        // Use AppKit's actual sheet lifetime: focus can return before the previous callback resumes.
        guard current(), window.isKeyWindow, window.attachedSheet == nil else { return false }
        let choice = await Self.choose(document.file, in: window)
        guard choice == .alertFirstButtonReturn || choice == .alertSecondButtonReturn else { return true }

        // Never replay credentials after a profile change, or open a replacement at the same path.
        guard current(), connection.isCurrent,
              try await Self.resolve(ticket, origin: origin, secret: connection.secret) == document,
              current() else { return false }
        if choice == .alertFirstButtonReturn {
            guard Self.canOpen(document.file) else { return false }
            _ = try await NSWorkspace.shared.open(document.file, configuration: .init())
        } else {
            NSWorkspace.shared.activateFileViewerSelecting([document.file])
        }
        return true
    }

    private static func resolve(_ ticket: String, origin: URL, secret: String) async throws -> (file: URL, id: NSObject) {
        guard !secret.isEmpty, !ticket.isEmpty, ticket.utf8.count <= 8192,
              ticket.allSatisfy({ $0.isASCII && ($0.isLetter || $0.isNumber || "-_=".contains($0)) }) else {
            throw DesktopError.runtime("Invalid document ticket.")
        }
        var request = URLRequest(url: origin.appending(path: "api/webui/local-document"), timeoutInterval: 3)
        request.setValue(secret, forHTTPHeaderField: "X-Nanobot-Auth")
        request.setValue(ticket, forHTTPHeaderField: "X-Nanobot-Document")
        let data = try await LocalGatewayResponse.read(request)
        struct Document: Decodable { let path: String }
        let path = try JSONDecoder().decode(Document.self, from: data).path
        guard path.hasPrefix("/") else { throw DesktopError.runtime("Invalid document.") }
        let file = URL(fileURLWithPath: path)
        guard let id = documentID(file) else { throw DesktopError.runtime("Document unavailable.") }
        return (file, id)
    }

    static func canOpen(_ file: URL) -> Bool {
        let documents = ["pdf", "pptx", "docx", "xlsx", "txt", "md", "csv", "rtf", "pages", "numbers", "key"]
        return documents.contains(file.pathExtension.lowercased())
            && !FileManager.default.isExecutableFile(atPath: file.path)
            && documentID(file) != nil
    }

    static func documentID(_ file: URL) -> NSObject? {
        var current = file
        current.removeAllCachedResourceValues()
        guard let values = try? current.resourceValues(forKeys: [.isRegularFileKey, .fileResourceIdentifierKey]),
              values.isRegularFile == true, file.resolvingSymlinksInPath() == file.standardizedFileURL else { return nil }
        return values.fileResourceIdentifier as? NSObject
    }

    private static func choose(_ file: URL, in window: NSWindow) async -> NSApplication.ModalResponse {
        let prompt = NSAlert()
        let chinese = Locale.preferredLanguages.first?.hasPrefix("zh") == true
        prompt.messageText = file.lastPathComponent
        prompt.informativeText = file.deletingLastPathComponent().path
        let open = prompt.addButton(withTitle: chinese ? "打开" : "Open")
        open.isEnabled = canOpen(file)
        prompt.addButton(withTitle: chinese ? "在访达中显示" : "Show in Finder")
        prompt.addButton(withTitle: chinese ? "取消" : "Cancel").keyEquivalent = "\u{1b}"
        return await prompt.beginSheetModal(for: window)
    }
}
