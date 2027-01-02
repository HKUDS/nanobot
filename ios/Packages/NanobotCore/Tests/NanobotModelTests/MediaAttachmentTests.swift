import CoreGraphics
import Foundation
import NanobotProtocol
import Testing
@testable import NanobotModel

@Suite struct MediaAttachmentTests {
    private func kind(_ name: String?, url: String? = nil, said: String? = nil) -> MediaAttachment.Kind {
        MediaAttachment(MediaItem(kind: said, name: name, url: url)).kind
    }

    /// The WebUI's rule (`webui/src/lib/media.ts`): the extension decides, then what the gateway said.
    @Test func readsTheKindFromTheNameBeforeTheGatewaysWord() {
        #expect(kind("Photo.JPEG") == .image)
        #expect(kind("clip.mov", said: "file") == .video)
        #expect(kind("notes.md", said: "image") == .file)
        #expect(kind("scan", said: "image") == .image)
        #expect(kind(nil, url: "https://example.com/a.webp?v=2") == .image)
        #expect(kind("README") == .file)
    }

    @Test func aFileThatIsGoneHasNoSource() {
        let gone = MediaAttachment(MediaItem(kind: "image", name: "old.png", url: ""))
        #expect(gone.source == nil)
        #expect(gone.name == "old.png")
    }

    @Test func readsThePixelSizeOnlyFromAWellFormedFragment() {
        func size(_ source: String) -> CGSize? { MediaAttachment(kind: .image, name: "", source: source).size }
        #expect(size("/api/media/s/p#nb-size=640x480") == CGSize(width: 640, height: 480))
        for source in ["/api/media/s/p", "/api/media/s/p#nb-size=0x480", "/api/media/s/p#nb-size=640", "/api/media/s/p#nb-size=1x2x3",
                       "https://example.com/a.png#nb-size=640x480"] {
            #expect(size(source) == nil, "\(source)")
        }
    }

    @Test func markdownImagesLoadOnlyFromTheGatewayOrTheWeb() {
        #expect(MediaAttachment(markdownImage: "/api/media/s/p", label: "Chart").source == "/api/media/s/p")
        #expect(MediaAttachment(markdownImage: "/api/media/s/p", label: "Chart").kind == .image)
        #expect(MediaAttachment(markdownImage: "https://example.com/a.png", label: "").source == "https://example.com/a.png")
        #expect(MediaAttachment(markdownImage: "/api/media/s/p", label: "report.pdf").kind == .file)
        // A path on the gateway's disk, which it has not signed, and schemes a browser would not load either.
        for source in ["/Users/me/a.png", "a.png", "data:image/png;base64,AAAA", "file:///etc/passwd", "javascript:alert(1)"] {
            #expect(MediaAttachment(markdownImage: source, label: "").source == nil, "\(source)")
        }
        #expect(MediaAttachment(markdownImage: "/Users/me/my%20plot.png", label: "").name == "my plot.png")
    }

    @Test func dropsImagesTheMessageAlreadyShows() {
        let items = [
            MediaItem(name: "a.png", url: "/api/media/s/a"), MediaItem(name: "a.png", url: "/api/media/s/a"),
            MediaItem(name: "b.pdf", url: "/api/media/s/b"), MediaItem(name: "c.png", url: "/api/media/s/c"),
        ].map(MediaAttachment.init)
        #expect(items.unshown(besides: ["/api/media/s/c"]).map(\.name) == ["a.png", "b.pdf"])
    }
}
