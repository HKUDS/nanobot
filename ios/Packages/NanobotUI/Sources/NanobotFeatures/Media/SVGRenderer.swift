import UIKit
import WebKit

/// Draws an SVG, which iOS's image decoder can't read. WebKit draws it as an `<img>`, as a browser
/// showing the WebUI does: there it runs no script and loads nothing from elsewhere.
@MainActor
enum SVGRenderer {
    /// Whether the bytes look like an SVG: its root element follows at most a prologue and comments.
    nonisolated static func canDraw(_ data: Data) -> Bool {
        String(decoding: data.prefix(4_096), as: UTF8.self).range(of: "<svg", options: .caseInsensitive) != nil
    }

    /// A small file can keep WebKit busy for minutes, so it gets a few seconds.
    static func image(from data: Data, pixels: CGFloat, within limit: Duration = .seconds(8)) async -> UIImage? {
        let page = Page()
        return await withCheckedContinuation { continuation in
            var waiting: CheckedContinuation<UIImage?, Never>? = continuation
            @MainActor func finish(_ image: UIImage?) {
                waiting?.resume(returning: image)
                waiting = nil
                page.close()
            }
            Task { finish(await draw(data, on: page, pixels: pixels)) }
            Task {
                try? await Task.sleep(for: limit)
                finish(nil)
            }
        }
    }

    private static func draw(_ data: Data, on page: Page, pixels: CGFloat) async -> UIImage? {
        guard await page.load(data), let size = await page.imageSize() else { return nil }
        // Its own size is only a hint, since it has no pixels: draw it large enough to zoom into.
        let scale = pixels / max(size.width, size.height)
        return await page.draw(CGSize(width: size.width * scale, height: size.height * scale))
    }

    private final class Page: NSObject, WKNavigationDelegate {
        private let view: WKWebView
        private var loading: CheckedContinuation<Bool, Never>?

        override init() {
            let configuration = WKWebViewConfiguration()
            configuration.websiteDataStore = .nonPersistent()
            configuration.defaultWebpagePreferences.allowsContentJavaScript = false
            view = WKWebView(frame: CGRect(x: 0, y: 0, width: 100, height: 100), configuration: configuration)
            super.init()
            view.navigationDelegate = self
            view.isOpaque = false
            view.backgroundColor = .clear
            view.scrollView.backgroundColor = .clear
            view.scrollView.contentInsetAdjustmentBehavior = .never
        }

        func load(_ data: Data) async -> Bool {
            let source = "data:image/svg+xml;base64,\(data.base64EncodedString())"
            let html = """
                <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
                <meta name="viewport" content="width=device-width, initial-scale=1">
                <style>html, body { margin: 0; background: transparent } img { display: block }</style>
                <img src="\(source)">
                """
            return await withCheckedContinuation { continuation in
                loading = continuation
                view.loadHTMLString(html, baseURL: nil)
            }
        }

        func imageSize() async -> CGSize? {
            let script = "(() => { const i = document.images[0]; return [i.naturalWidth, i.naturalHeight] })()"
            guard let sides = try? await view.evaluateJavaScript(script) as? [Double], sides.count == 2,
                  sides[0] > 0, sides[1] > 0 else { return nil }
            return CGSize(width: sides[0], height: sides[1])
        }

        func draw(_ size: CGSize) async -> UIImage? {
            // Snapshots come at the screen's scale, so lay it out that much smaller.
            let scale = max(1, view.traitCollection.displayScale)
            let points = CGSize(width: size.width / scale, height: size.height / scale)
            view.frame.size = points
            _ = try? await view.evaluateJavaScript(
                "document.images[0].style.cssText = 'width:\(points.width)px;height:\(points.height)px'; 0")
            let configuration = WKSnapshotConfiguration()
            configuration.rect = CGRect(origin: .zero, size: points)
            guard let image = try? await view.takeSnapshot(configuration: configuration) else { return nil }
            // In pixels, like every other decoded image.
            return image.cgImage.map { UIImage(cgImage: $0) }
        }

        func close() {
            view.stopLoading()
            finish(false)
        }

        func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) { finish(true) }
        func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: any Error) { finish(false) }
        func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: any Error) { finish(false) }
        func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { finish(false) }

        private func finish(_ loaded: Bool) {
            loading?.resume(returning: loaded)
            loading = nil
        }
    }
}
