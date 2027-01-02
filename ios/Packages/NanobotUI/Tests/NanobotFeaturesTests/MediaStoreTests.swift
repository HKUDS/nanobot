import NanobotDesign
import NanobotModel
import Testing
import UIKit
@testable import NanobotFeatures

@MainActor
@Suite struct MediaStoreTests {
    private let gateway = FakeGateway()

    private func png(_ width: CGFloat, _ height: CGFloat) -> Data {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).pngData { context in
            UIColor.orange.setFill()
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
        }
    }

    private func attachment(_ name: String, source: String? = "/api/media/s/a") -> MediaAttachment {
        MediaAttachment(kind: .image, name: name, source: source)
    }

    @Test func keepsASmallerCopyForTheTranscript() async throws {
        gateway.files = ["/api/media/s/a": png(3_000, 1_500)]
        let store = MediaStore(gateway: gateway)
        #expect(store.thumbnail(attachment("a.png")) == nil)
        let image = try await store.loadThumbnail(attachment("a.png"))
        #expect(image.size == CGSize(width: 1_200, height: 600))
        #expect(store.thumbnail(attachment("a.png")) === image)
        _ = try await store.loadThumbnail(attachment("a.png"))
        #expect(gateway.mediaReads == ["/api/media/s/a"], "the second look costs no request")
        #expect(try await store.loadPicture(attachment("a.png")).image.size == CGSize(width: 3_000, height: 1_500))
    }

    @Test func tellsAFileItCantDrawFromOneThatIsGone() async {
        gateway.files = ["/api/media/s/a": Data("not a picture".utf8)]
        let store = MediaStore(gateway: gateway)
        await #expect(throws: MediaError.notAnImage) { try await store.loadThumbnail(attachment("a.png")) }
        await #expect(throws: MediaError.unavailable) { try await store.loadThumbnail(attachment("a.png", source: nil)) }
        await #expect(throws: GatewayError.http(404)) { try await store.loadThumbnail(attachment("a.png", source: "/api/media/s/b")) }
    }

    /// Left half red, right half clear; the script and the outside image must do nothing.
    @Test func drawsAnSVGWithItsClearParts() async throws {
        gateway.files = ["/api/media/s/a": Data("""
            <?xml version="1.0"?>
            <svg xmlns="http://www.w3.org/2000/svg" width="200" height="100">
              <script>document.documentElement.remove()</script>
              <rect width="100" height="100" fill="#ff0000"/>
              <image href="https://example.invalid/a.png" x="100" width="100" height="100"/>
            </svg>
            """.utf8)]
        let image = try await MediaStore(gateway: gateway).loadThumbnail(attachment("a.svg"))
        #expect(abs(image.size.width / image.size.height - 2) < 0.02)
        #expect(image.size.width > 1_000, "sharp at the transcript's size")
        let red = try pixel(of: image, x: 0.25, y: 0.5)
        #expect(red[0] > 200 && red[1] < 60 && red[3] == 255, "\(red)")
        #expect(try pixel(of: image, x: 0.75, y: 0.5)[3] == 0, "clear stays clear")
    }

    private func pixel(of image: UIImage, x: CGFloat, y: CGFloat) throws -> [UInt8] {
        let source = try #require(image.cgImage)
        var bytes = [UInt8](repeating: 0, count: 4)
        let context = try #require(CGContext(
            data: &bytes, width: 1, height: 1, bitsPerComponent: 8, bytesPerRow: 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
            bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        let size = CGSize(width: source.width, height: source.height)
        context.draw(source, in: CGRect(x: -size.width * x, y: -size.height * (1 - y), width: size.width, height: size.height))
        return bytes
    }

    @Test func sharesACopyUnderItsOwnNameUntilSignOut() async throws {
        gateway.files = ["/api/media/s/a": png(4, 4)]
        let store = MediaStore(gateway: gateway)
        let file = try await store.file(attachment("Evening ridge"))
        #expect(file.lastPathComponent == "Evening ridge.png", "other apps go by the extension")
        #expect(try Data(contentsOf: file) == gateway.files["/api/media/s/a"])
        #expect(try await store.file(attachment("Evening ridge")) == file)
        store.clear()
        #expect(!FileManager.default.fileExists(atPath: file.path))
        await #expect(throws: CancellationError.self) { try await store.file(attachment("Evening ridge")) }
    }

    @Test func aFileStillLoadingAtSignOutIsNotKept() async throws {
        gateway.files = ["/api/media/s/a": Data("notes".utf8)]
        gateway.holdsMedia = true
        let store = MediaStore(gateway: gateway)
        let name = "\(UUID().uuidString).txt"
        let opening = Task { try await store.file(attachment(name)) }
        await settle()
        store.clear()
        gateway.releaseMedia()
        await #expect(throws: CancellationError.self) { try await opening.value }
        let left = FileManager.default.enumerator(at: FileManager.default.temporaryDirectory, includingPropertiesForKeys: nil)?
            .compactMap { ($0 as? URL)?.lastPathComponent }
        #expect(left?.contains(name) == false)
    }

    @Test func aFileTooLargeForMemoryOpensFromDisk() async throws {
        gateway.files = ["/api/media/s/a": png(4, 4)]
        gateway.largeFiles = ["/api/media/s/a"]
        let store = MediaStore(gateway: gateway)
        await #expect(throws: GatewayError.tooLarge) { try await store.loadThumbnail(attachment("a")) }
        #expect(gateway.downloads.isEmpty, "only what the reader opens")
        let file = try await store.file(attachment("a"))
        #expect(file.lastPathComponent == "a.png")
        #expect(try Data(contentsOf: file) == gateway.files["/api/media/s/a"])
    }

    /// Under 100 bytes, and 2,500 megapixels.
    @Test func anImageThatClaimsToBeEnormousIsNotDecoded() async throws {
        var header = Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
        func chunk(_ type: String, _ body: Data) {
            let content = Data(type.utf8) + body
            var crc: UInt32 = 0xFFFF_FFFF
            for byte in content {
                crc ^= UInt32(byte)
                for _ in 0..<8 { crc = crc & 1 == 1 ? (crc >> 1) ^ 0xEDB8_8320 : crc >> 1 }
            }
            for value in [UInt32(body.count)] { withUnsafeBytes(of: value.bigEndian) { header.append(contentsOf: $0) } }
            header.append(content)
            withUnsafeBytes(of: (crc ^ 0xFFFF_FFFF).bigEndian) { header.append(contentsOf: $0) }
        }
        let side = withUnsafeBytes(of: UInt32(50_000).bigEndian) { Data($0) }
        chunk("IHDR", side + side + Data([1, 0, 0, 0, 0]))
        chunk("IDAT", Data([0x78, 0x9C, 0x03, 0x00, 0x00, 0x00, 0x00, 0x01]))
        chunk("IEND", Data())
        gateway.files = ["/api/media/s/a": header]
        await #expect(throws: MediaError.notAnImage) { try await MediaStore(gateway: gateway).loadThumbnail(attachment("a.png")) }
    }

    /// Each level draws the one below ten times: a small file, and a billion shapes.
    @Test func anSVGThatNeverFinishesIsGivenUp() async {
        let levels = (1...9).map { level in
            "<g id=\"l\(level)\">" + String(repeating: "<use href=\"#l\(level - 1)\"/>", count: 10) + "</g>"
        }.joined()
        let svg = "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"><defs><rect id=\"l0\" width=\"1\" height=\"1\"/>\(levels)</defs><use href=\"#l9\"/></svg>"
        let clock = ContinuousClock()
        let took = await clock.measure {
            #expect(await SVGRenderer.image(from: Data(svg.utf8), pixels: 100, within: .seconds(1)) == nil)
        }
        #expect(took < .seconds(3), "\(took)")
    }

    @Test func aNameFromTheWireCannotLeaveTheFolder() {
        for (name, expected) in [("../../etc/passwd", "passwd"), ("..", "attachment"), ("", "attachment"), ("/", "attachment"),
                                 ("notes.md", "notes.md")] {
            #expect(MediaStore.fileName(name, data: Data()) == expected, "\(name)")
        }
    }

    @Test func saysWhichFileCouldNotBeOpened() async {
        var toasts: [String] = []
        let store = MediaStore(gateway: gateway) { toasts.append($0.text) }
        #expect(await store.fileToOpen(attachment("brief.pdf")) == nil)
        #expect(toasts.first?.hasPrefix("Couldn't open brief.pdf.") == true)
    }

    @Test func signingOutRemovesFiles() async throws {
        gateway.files = ["/api/media/s/a": png(4, 4)]
        let workspace = Workspace(gateway: gateway)
        let file = try await workspace.media.file(attachment("a.png"))
        workspace.close()
        #expect(!FileManager.default.fileExists(atPath: file.path))
    }
}
