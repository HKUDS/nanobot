import AVFoundation
import ImageIO
import NanobotDesign
import NanobotModel
import UIKit
import UniformTypeIdentifiers

enum MediaError: Error, LocalizedError {
    /// The bytes arrived, but nothing here can draw them.
    case notAnImage
    case unavailable

    var errorDescription: String? {
        switch self {
        case .notAnImage: "This image can't be shown here."
        case .unavailable: "The file is no longer available."
        }
    }
}

/// The files of one gateway's messages: loads them through the port, and keeps what screens reuse.
@MainActor
final class MediaStore {
    struct Picture {
        var image: UIImage
        /// The file as sent, for animation and sharing.
        var data: Data
    }

    /// Twice the widest frame the transcript gives an image, enough for a 3x screen at phone widths.
    private static let thumbnailPixels = 1_200
    private static let picturePixels = 4_096

    private let gateway: any GatewayService
    private let report: @MainActor (ToastMessage) -> Void
    private let thumbnails = NSCache<NSString, UIImage>()
    /// Copies with the names people gave them: files on their way out, and ones opened in Quick Look or shared.
    private var files: [String: URL] = [:]
    private let folder = FileManager.default.temporaryDirectory
        .appending(path: "\(MediaStore.folderPrefix)\(UUID().uuidString)", directoryHint: .isDirectory)
    private nonisolated static let folderPrefix = "attachments-"
    /// Signed out: what is still on its way must not be kept.
    private var isClosed = false

    init(gateway: any GatewayService, report: @escaping @MainActor (ToastMessage) -> Void = { _ in }) {
        self.gateway = gateway
        self.report = report
        thumbnails.totalCostLimit = 96 << 20
    }

    /// The transcript's version of an image, if it's at hand.
    func thumbnail(_ attachment: MediaAttachment) -> UIImage? {
        attachment.source.flatMap { thumbnails.object(forKey: $0 as NSString) }
    }

    func loadThumbnail(_ attachment: MediaAttachment) async throws -> UIImage {
        if let known = thumbnail(attachment) { return known }
        let data = try await load(attachment)
        guard let image = await Self.image(from: data, pixels: Self.thumbnailPixels) else { throw MediaError.notAnImage }
        keep(image, for: attachment)
        return image
    }

    /// The image at the size a full screen can use.
    func loadPicture(_ attachment: MediaAttachment) async throws -> Picture {
        let data = try await load(attachment)
        guard let image = await Self.image(from: data, pixels: Self.picturePixels) else { throw MediaError.notAnImage }
        return Picture(image: image, data: data)
    }

    /// A video's first frame, or nil if iOS can't play the file.
    func loadPoster(_ attachment: MediaAttachment) async throws -> UIImage? {
        if let known = thumbnail(attachment) { return known }
        guard let url = streamURL(attachment) else { throw MediaError.unavailable }
        let asset = AVURLAsset(url: url)
        guard try await asset.load(.isPlayable) else { return nil }
        let generator = AVAssetImageGenerator(asset: asset)
        generator.appliesPreferredTrackTransform = true
        generator.maximumSize = CGSize(width: Self.thumbnailPixels, height: Self.thumbnailPixels)
        let poster = UIImage(cgImage: try await generator.image(at: .zero).image)
        keep(poster, for: attachment)
        return poster
    }

    func streamURL(_ attachment: MediaAttachment) -> URL? {
        attachment.source.flatMap { files[$0] ?? gateway.mediaURL($0) }
    }

    /// Makes a picked file ready to send, and to show from this device until the gateway has it.
    func prepare(_ picked: PickedFile, limits: AttachmentLimits) async throws -> DraftAttachment {
        let file = try await FilePreparer.prepare(picked, limits: limits, in: folder)
        try checkOpen()
        let id = UUID()
        let source = "draft:\(id.uuidString)"
        files[source] = file.url
        let draft = DraftAttachment(id: id, attachment: MediaAttachment(kind: picked.kind, name: file.name, source: source), file: file)
        // At hand before it shows, so its tile never starts empty.
        if picked.kind == .image { _ = try? await loadThumbnail(draft.attachment) }
        if picked.kind == .video { _ = try? await loadPoster(draft.attachment) }
        return draft
    }

    /// The gateway saved these files under its own addresses: use this device's copies for those too.
    func adopt(_ sent: [MediaAttachment], as saved: [MediaAttachment]) {
        guard sent.count == saved.count else { return }
        for (sent, saved) in zip(sent, saved) {
            guard let from = sent.source, let to = saved.source, let file = files[from] else { continue }
            files[to] = file
            if let thumbnail = thumbnail(sent) { keep(thumbnail, for: saved) }
        }
    }

    /// The user took a file out of the composer.
    func discard(_ draft: DraftAttachment) {
        guard let source = draft.attachment.source, let file = files.removeValue(forKey: source) else { return }
        thumbnails.removeObject(forKey: source as NSString)
        try? FileManager.default.removeItem(at: file.deletingLastPathComponent())
    }

    /// A local copy under the attachment's own name.
    func file(_ attachment: MediaAttachment) async throws -> URL {
        guard let source = attachment.source else { throw MediaError.unavailable }
        if let known = files[source], FileManager.default.fileExists(atPath: known.path) { return known }
        let url: URL
        do {
            let data = try await load(attachment)
            url = try await Self.save(attachment.name, in: folder, start: data) { try data.write(to: $0, options: .completeFileProtection) }
        } catch GatewayError.tooLarge {
            // Straight to disk: it doesn't fit in memory, but Quick Look and other apps read it from there.
            let download = try await gateway.download(source)
            let start = (try? FileHandle(forReadingFrom: download).read(upToCount: 4_096)) ?? Data()
            url = try await Self.save(attachment.name, in: folder, start: start) {
                try FileManager.default.moveItem(at: download, to: $0)
                try FileManager.default.setAttributes([.protectionKey: FileProtectionType.complete], ofItemAtPath: $0.path)
            }
        }
        try checkOpen()
        files[source] = url
        return url
    }

    /// Off the main actor: a file can take a while to write. `start` tells its type if the name doesn't.
    @concurrent
    private nonisolated static func save(
        _ name: String, in folder: URL, start: Data, write: @Sendable (URL) throws -> Void
    ) async throws -> URL {
        let url = folder
            .appending(path: UUID().uuidString, directoryHint: .isDirectory)
            .appending(path: fileName(name, data: start), directoryHint: .notDirectory)
        try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try write(url)
        return url
    }

    /// Something that took a while may have been written after sign-out removed the rest.
    private func checkOpen() throws {
        guard isClosed else { return }
        try? FileManager.default.removeItem(at: folder)
        throw CancellationError()
    }

    /// As `file`, telling the reader when there is none.
    func fileToOpen(_ attachment: MediaAttachment) async -> URL? {
        do {
            return try await file(attachment)
        } catch {
            let name = attachment.name.isEmpty ? "the file" : attachment.name
            if !(error is CancellationError) { report(ToastMessage("Couldn't open \(name). \(error.localizedDescription)")) }
            return nil
        }
    }

    /// Signing out.
    func clear() {
        isClosed = true
        thumbnails.removeAllObjects()
        files = [:]
        try? FileManager.default.removeItem(at: folder)
    }

    /// An empty folder for a file that is only passing through.
    nonisolated static func scratchFolder() throws -> URL {
        let folder = FileManager.default.temporaryDirectory
            .appending(path: "\(folderPrefix)\(UUID().uuidString)", directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        return folder
    }

    /// Files an earlier run left behind: this one can't show them, and sign-out must not miss them.
    nonisolated static func removeLeftovers() {
        let folder = FileManager.default.temporaryDirectory
        for name in (try? FileManager.default.contentsOfDirectory(atPath: folder.path)) ?? [] where name.hasPrefix(folderPrefix) {
            try? FileManager.default.removeItem(at: folder.appending(path: name))
        }
    }

    private func load(_ attachment: MediaAttachment) async throws -> Data {
        guard let source = attachment.source else { throw MediaError.unavailable }
        if let file = files[source], let data = await Self.contents(of: file) { return data }
        return try await gateway.media(source)
    }

    @concurrent
    private nonisolated static func contents(of file: URL) async -> Data? { try? Data(contentsOf: file) }

    private func keep(_ image: UIImage, for attachment: MediaAttachment) {
        guard let source = attachment.source else { return }
        let cost = image.cgImage.map { $0.bytesPerRow * $0.height } ?? 0
        thumbnails.setObject(image, forKey: source as NSString, cost: cost)
    }

    private static func image(from data: Data, pixels: Int) async -> UIImage? {
        if let image = await decode(data, pixels: pixels) { return image }
        return SVGRenderer.canDraw(data) ? await SVGRenderer.image(from: data, pixels: CGFloat(pixels)) : nil
    }

    /// Far beyond any camera's photo. A tiny file can claim to be larger, and some formats decode whole.
    private nonisolated static let mostPixels = 200_000_000

    /// Off the main actor, and never larger than asked: a camera photo decodes to 200 MB.
    @concurrent
    private nonisolated static func decode(_ data: Data, pixels: Int) async -> UIImage? {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true,
            kCGImageSourceThumbnailMaxPixelSize: pixels,
        ]
        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
              let width = properties[kCGImagePropertyPixelWidth] as? Int, let height = properties[kCGImagePropertyPixelHeight] as? Int,
              !width.multipliedReportingOverflow(by: height).overflow, width * height <= mostPixels,
              let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return nil }
        return UIImage(cgImage: image)
    }

    /// The last part of the name, which came over the wire, with the extension other apps go by.
    nonisolated static func fileName(_ name: String, data: Data) -> String {
        var name = (name as NSString).lastPathComponent
        if ["", ".", "..", "/"].contains(name) { name = "attachment" }
        guard (name as NSString).pathExtension.isEmpty,
              let type = CGImageSourceCreateWithData(data as CFData, nil).flatMap(CGImageSourceGetType),
              let ext = UTType(type as String)?.preferredFilenameExtension else { return name }
        return "\(name).\(ext)"
    }
}
