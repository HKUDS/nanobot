import Foundation
import ImageIO
import NanobotModel
import NanobotProtocol
import Testing
import UIKit
import UniformTypeIdentifiers
@testable import NanobotFeatures

/// Files to pick, in a folder of their own.
@MainActor
private final class Shelf {
    let folder = FileManager.default.temporaryDirectory.appending(path: "shelf-\(UUID().uuidString)", directoryHint: .isDirectory)

    init() throws { try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }
    isolated deinit { try? FileManager.default.removeItem(at: folder) }

    func file(_ name: String, _ data: Data) throws -> URL {
        let url = folder.appending(path: name)
        try data.write(to: url)
        return url
    }

    /// An image of this size, with the place it was taken unless told otherwise.
    func image(
        _ name: String, _ type: UTType, _ width: CGFloat, _ height: CGFloat, clear: Bool = false, hasPlace: Bool = true
    ) throws -> URL {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = !clear
        let image = UIGraphicsImageRenderer(size: CGSize(width: width, height: height), format: format).image { context in
            UIColor.orange.setFill()
            context.fill(CGRect(x: 0, y: 0, width: width / 2, height: height))
        }
        let url = folder.appending(path: name)
        let destination = try #require(CGImageDestinationCreateWithURL(url as CFURL, type.identifier as CFString, 1, nil))
        let place = [kCGImagePropertyGPSLatitude: 22.25, kCGImagePropertyGPSLatitudeRef: "N"] as CFDictionary
        CGImageDestinationAddImage(
            destination, try #require(image.cgImage), hasPlace ? [kCGImagePropertyGPSDictionary: place] as CFDictionary : nil)
        #expect(CGImageDestinationFinalize(destination))
        return url
    }
}

private func properties(_ url: URL) throws -> [CFString: Any] {
    let source = try #require(CGImageSourceCreateWithURL(url as CFURL, nil))
    return try #require(CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any])
}

@MainActor
@Suite struct FilePreparerTests {
    private let shelf: Shelf

    init() throws { shelf = try Shelf() }

    private func prepare(
        _ url: URL, from origin: PickedFile.Origin = .files, limits: AttachmentLimits = AttachmentLimits()
    ) throws -> OutgoingFile {
        try FilePreparer.file(at: url, origin: origin, limits: limits, in: shelf.folder)
    }

    /// The gateway refuses HEIC, and a photo should not tell where it was taken.
    @Test func aPhotoBecomesASmallerJPEGWithoutItsPlace() throws {
        for (name, type) in [("IMG_1.HEIC", UTType.heic), ("IMG_1.JPG", .jpeg)] {
            let photo = try shelf.image(name, type, 4_032, 3_024)
            #expect(try properties(photo)[kCGImagePropertyGPSDictionary] != nil)
            let file = try prepare(photo, from: .photos)
            #expect(file.name == "IMG_1.jpg")
            #expect(file.mimeType == "image/jpeg")
            let sent = try properties(file.url)
            #expect(sent[kCGImagePropertyPixelWidth] as? Int == 2_048)
            #expect(sent[kCGImagePropertyPixelHeight] as? Int == 1_536)
            #expect(sent[kCGImagePropertyGPSDictionary] == nil)
            #expect(file.size == (try Data(contentsOf: file.url)).count)
        }
    }

    @Test func aScreenshotAndAFileKeepTheirBytes() throws {
        let screenshot = try shelf.image("IMG_2.PNG", .png, 1_206, 2_622, hasPlace: false)
        #expect(try Data(contentsOf: prepare(screenshot, from: .photos).url) == Data(contentsOf: screenshot))
        let document = try shelf.image("scan.jpg", .jpeg, 3_000, 2_000)
        #expect(try Data(contentsOf: prepare(document).url) == Data(contentsOf: document))
        let heic = try shelf.image("scan.heic", .heic, 300, 200)
        #expect(try prepare(heic).mimeType == "image/jpeg", "the gateway takes no HEIC, whatever it came from")
    }

    @Test func noPhotoSaysWhereItWasTaken() throws {
        for (name, type) in [("IMG_3.PNG", UTType.png), ("IMG_3.GIF", .gif)] {
            let photo = try shelf.image(name, type, 60, 40)
            #expect(try properties(photo)[kCGImagePropertyGPSDictionary] != nil)
            let file = try prepare(photo, from: .photos)
            #expect(try properties(file.url)[kCGImagePropertyGPSDictionary] == nil, "\(name)")
            #expect(file.name == name)
            #expect(try properties(file.url)[kCGImagePropertyPixelWidth] as? Int == 60)
            #expect(try Data(contentsOf: prepare(photo).url) == Data(contentsOf: photo), "a document keeps its bytes")
        }
    }

    @Test func aGIFWithoutItsPlaceStillMoves() throws {
        let url = shelf.folder.appending(path: "wave.gif")
        let destination = try #require(CGImageDestinationCreateWithURL(url as CFURL, UTType.gif.identifier as CFString, 3, nil))
        CGImageDestinationSetProperties(destination, [kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFLoopCount: 0]] as CFDictionary)
        for color in [UIColor.red, .green, .blue] {
            let frame = UIGraphicsImageRenderer(size: CGSize(width: 8, height: 8)).image { color.setFill(); $0.fill(CGRect(x: 0, y: 0, width: 8, height: 8)) }
            CGImageDestinationAddImage(destination, try #require(frame.cgImage), [
                kCGImagePropertyGIFDictionary: [kCGImagePropertyGIFDelayTime: 0.2],
                kCGImagePropertyGPSDictionary: [kCGImagePropertyGPSLatitude: 22.25, kCGImagePropertyGPSLatitudeRef: "N"],
            ] as CFDictionary)
        }
        #expect(CGImageDestinationFinalize(destination))
        let file = try prepare(url, from: .photos)
        let sent = try #require(CGImageSourceCreateWithURL(file.url as CFURL, nil))
        #expect(CGImageSourceGetCount(sent) == 3)
        let frame = try #require(CGImageSourceCopyPropertiesAtIndex(sent, 1, nil) as? [CFString: Any])
        #expect(frame[kCGImagePropertyGPSDictionary] == nil)
        #expect((frame[kCGImagePropertyGIFDictionary] as? [CFString: Any])?[kCGImagePropertyGIFDelayTime] as? Double == 0.2)
    }

    @Test func anImageOverTheLimitShrinksAndKeepsItsClearParts() throws {
        let clear = try shelf.image("logo.png", .png, 4_000, 2_000, clear: true)
        let size = try Data(contentsOf: clear).count
        let file = try prepare(clear, limits: AttachmentLimits(fileBytes: size - 1))
        #expect(file.mimeType == "image/png")
        #expect(try properties(file.url)[kCGImagePropertyPixelWidth] as? Int == 2_048)
        #expect(try properties(file.url)[kCGImagePropertyHasAlpha] as? Bool == true)
        #expect(throws: PreparationError.self) { try prepare(clear, limits: AttachmentLimits(fileBytes: 10)) }
    }

    @Test func documentsGoByTheirExtensionAndCodeAsText() throws {
        for (name, type) in [("a.pdf", "application/pdf"), ("a.md", "text/markdown"), ("a.CSV", "text/csv"), ("a.py", "text/plain"),
                             ("a.mov", "video/quicktime")] {
            #expect(try prepare(shelf.file(name, Data("x".utf8))).mimeType == type, "\(name)")
        }
        #expect(throws: PreparationError.unsupported("a.zip")) { try prepare(shelf.file("a.zip", Data("x".utf8))) }
        #expect(throws: PreparationError.tooLarge("b.txt is empty.")) { try prepare(shelf.file("b.txt", Data())) }
        #expect(throws: PreparationError.unreadable("gone.pdf")) { try prepare(shelf.folder.appending(path: "gone.pdf")) }
    }
}

@MainActor
@Suite struct AttachmentSendingTests {
    private let shelf: Shelf
    private let gateway = FakeGateway()
    private let workspace: Workspace
    private let chat: ChatStore

    init() async throws {
        shelf = try Shelf()
        workspace = Workspace(gateway: gateway)
        workspace.selection = "c"
        chat = workspace.chat(for: "c")
        await chat.open()
    }

    private func attach(_ names: String...) async throws {
        chat.composing.attach(try names.map { PickedFile.document(try shelf.image($0, .png, 40, 30)) })
        for _ in 0..<500 where chat.composing.isPreparing { try await Task.sleep(for: .milliseconds(10)) }
        #expect(!chat.composing.isPreparing)
    }

    private var bubbles: [String] {
        chat.transcript.visibleRows.map { row in
            guard case .user(let text) = row.content else { return "?" }
            return ([text] + row.attachments.map(\.name)).joined(separator: "|")
        }
    }

    @Test func aDraftHandedOnWhileItsFileIsReadArrivesWhole() async throws {
        let shelf = try Shelf()
        let workspace = Workspace(gateway: FakeGateway())
        let (from, to) = (workspace.chat(for: "a"), workspace.chat(for: "b"))
        from.draft = "look"
        from.composing.attach([.document(try shelf.image("a.png", .png, 40, 30))])
        #expect(from.composing.isPreparing)
        from.handDraft(to: to)
        #expect(from.composing.isEmpty)
        #expect(await eventually { !to.composing.isPreparing }, "it would hold the message back for good")
        #expect(to.draft == "look")
        #expect(to.attachments.map(\.attachment.name) == ["a.png"])
    }

    @Test func aPhotoShowsAtOnceAndNeedsNoText() async throws {
        #expect(chat.composing.isEmpty)
        try await attach("a.png")
        #expect(!chat.composing.isEmpty)
        gateway.holdsUploads = true
        chat.send()
        #expect(chat.attachments.isEmpty)
        #expect(bubbles == ["|a.png"])
        let row = try #require(chat.transcript.rows.first)
        #expect(chat.isUploading(turnId: row.turnId))
        #expect(workspace.media.thumbnail(row.attachments[0])?.size == CGSize(width: 40, height: 30), "drawn from this device")
        await settle()
        gateway.releaseUpload()
        await chat.finishSending()
        #expect(gateway.sentFiles == [["a.png"]])
        #expect(!chat.isUploading(turnId: row.turnId))

        // The gateway's address takes over without a download.
        let turnId = try #require(gateway.sentTurnIds.last)
        let saved = MediaItem(kind: "image", name: "a.png", url: "/api/media/s/p#nb-size=40x30")
        gateway.emit(.messageAccepted(MessageAccepted(chatId: "c", turnId: turnId, mediaUrls: [saved])))
        await settle()
        let shown = try #require(chat.transcript.rows.first?.attachments.first)
        #expect(shown.source == saved.url)
        #expect(workspace.media.thumbnail(shown) != nil)
        _ = try await workspace.media.loadPicture(shown)
        #expect(gateway.mediaReads.isEmpty)
    }

    @Test func textSentAfterAPhotoWaitsForIt() async throws {
        try await attach("a.png")
        gateway.holdsUploads = true
        chat.send()
        chat.draft = "what is this?"
        chat.send()
        await settle()
        #expect(bubbles == ["|a.png", "what is this?"])
        #expect(gateway.sent.isEmpty)
        gateway.releaseUpload()
        await chat.finishSending()
        #expect(gateway.sent.map(\.text) == ["", "what is this?"])
    }

    @Test func nothingGoesOutToATopicAnotherClientDeleted() async throws {
        gateway.listed = [SessionSummary(key: "websocket:c", chatId: "c", title: "Plan")]
        await workspace.sessions.load()
        workspace.selection = "c"
        gateway.holdsUploads = true
        try await attach("a.png")
        chat.send()
        await settle()
        gateway.listed = []
        await workspace.sessions.load()
        #expect(chat.deletedTitle == "Plan")
        #expect(chat.attachments.map(\.attachment.name) == ["a.png"], "back, to go into another topic")
        gateway.releaseUpload()
        await settle()
        #expect(gateway.sent.isEmpty)
    }

    /// The gateway would start the topic again for whatever still arrived.
    @Test func nothingGoesOutToATopicBeingDeleted() async throws {
        let topic = SessionSummary(key: "websocket:c", chatId: "c")
        gateway.listed = [topic]
        await workspace.sessions.load()
        gateway.holdsUploads = true
        try await attach("a.png")
        chat.send()
        chat.draft = "and this"
        chat.send()
        await settle()
        gateway.deleteError = .rejected("Automations run in this topic")
        await workspace.delete(topic)
        #expect(workspace.chat(for: "c") === chat)
        #expect(chat.draft == "and this", "kept, as the topic is")
        #expect(chat.attachments.map(\.attachment.name) == ["a.png"])

        gateway.deleteError = nil
        chat.send()
        await settle()
        await workspace.delete(topic)
        gateway.releaseUpload()
        await settle()
        #expect(gateway.sent.isEmpty, "\(gateway.sent.map(\.text))")
        #expect(gateway.deleted == ["c"])
    }

    @Test func aFailedUploadReturnsItAndWhatFollowedToTheComposer() async throws {
        try await attach("a.png", "b.png")
        gateway.holdsUploads = true
        chat.draft = "look"
        chat.send()
        chat.draft = "what is this?"
        chat.send()
        chat.draft = "typing"
        try await attach("c.png")
        gateway.releaseUpload(.failure(GatewayError.rejected("Pending attachment storage is full")))
        await chat.finishSending()
        #expect(bubbles.isEmpty)
        #expect(gateway.sent.isEmpty)
        #expect(chat.draft == "look\n\nwhat is this?\n\ntyping")
        #expect(chat.attachments.map(\.attachment.name) == ["a.png", "b.png", "c.png"])
        #expect(workspace.toast?.text == "Not sent. Pending attachment storage is full")

        gateway.holdsUploads = false
        chat.send()
        await chat.finishSending()
        #expect(gateway.sentFiles == [["a.png", "b.png", "c.png"]], "still there to send again")
    }

    /// The upload went down with the socket; its late failure must not bring the message back twice.
    @Test func aPhotoCutOffByAReconnectReturnsOnce() async throws {
        try await attach("a.png")
        gateway.holdsUploads = true
        chat.send()
        await settle()
        gateway.emit(.ready(chatId: "connection"))
        await settle()
        #expect(bubbles.isEmpty)
        #expect(chat.attachments.map(\.attachment.name) == ["a.png"])
        chat.send()
        await settle()
        gateway.releaseUpload(.failure(GatewayError.notConnected))
        await settle()
        #expect(chat.attachments.count == 1)
    }

    /// Sent on the new socket while the page that follows the reconnect is still loading.
    @Test func aPhotoSentRightAfterAReconnectIsNotTakenBack() async throws {
        try await attach("a.png")
        gateway.holdsHistory = true
        gateway.emit(.ready(chatId: "connection"))
        await settle()
        gateway.holdsUploads = true
        chat.send()
        await settle()
        gateway.releaseHistory(newestFirst: false)
        await settle()
        #expect(bubbles == ["|a.png"])
        #expect(chat.attachments.isEmpty)
        gateway.releaseUpload()
        await chat.finishSending()
        #expect(gateway.sentFiles == [["a.png"]])
    }

    @Test func takesNoMoreThanTheGatewayDoes() async throws {
        gateway.attachmentLimits = AttachmentLimits(count: 2)
        try await attach("a.png", "b.png", "c.png")
        #expect(chat.attachments.map(\.attachment.name) == ["a.png", "b.png"])
        #expect(workspace.toast?.text == "A message can carry up to 2 files.")
        #expect(chat.composing.freeSlots == 0)
        chat.composing.detach(chat.attachments[0].id)
        #expect(chat.composing.freeSlots == 1)
    }

    @Test func aFileThatCantBeSentLeavesTheComposerAndSaysWhy() async throws {
        chat.composing.attach([.document(try shelf.file("a.zip", Data("x".utf8)))])
        #expect(chat.composing.isPreparing)
        chat.send()
        for _ in 0..<500 where chat.composing.isPreparing { try await Task.sleep(for: .milliseconds(10)) }
        #expect(chat.attachments.isEmpty)
        #expect(gateway.sent.isEmpty)
        #expect(workspace.toast?.text.hasPrefix("a.zip can't be sent.") == true)
    }

    @Test func leavingTheAppLetsAnUploadFinishUnlessTheUserReturns() async throws {
        try await attach("a.png")
        gateway.holdsUploads = true
        chat.send()
        let leaving = Task { await workspace.suspend() }
        await settle()
        #expect(gateway.suspensions == 0)
        gateway.releaseUpload()
        await leaving.value
        #expect(gateway.sentFiles == [["a.png"]])
        #expect(gateway.suspensions == 1)

        try await attach("b.png")
        chat.send()
        let again = Task { await workspace.suspend() }
        await settle()
        workspace.resume()
        gateway.releaseUpload()
        await again.value
        #expect(gateway.suspensions == 1, "back in the app, the socket stays")
    }
}
