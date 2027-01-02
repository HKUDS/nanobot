import Foundation
import ImageIO
import NanobotModel
import UniformTypeIdentifiers

/// A file in the composer: read and shrunk first, then ready to send.
public struct DraftAttachment: Sendable, Equatable, Identifiable {
    public internal(set) var id: UUID
    /// What the transcript shows once the message is on its way.
    public var attachment: MediaAttachment
    /// Nil while it's being prepared.
    public var file: OutgoingFile?

    init(id: UUID = UUID(), attachment: MediaAttachment, file: OutgoingFile? = nil) {
        self.id = id
        self.attachment = attachment
        self.file = file
    }
}

/// Something the user picked, not read yet.
struct PickedFile: Sendable {
    enum Origin: Sendable {
        /// The photo library or the camera: a picture to look at.
        case photos
        /// The Files app: a document, sent as it is wherever the gateway takes it.
        case files
    }

    var origin: Origin
    var kind: MediaAttachment.Kind
    /// What to call it until it has been read.
    var name: String
    /// Calls back with a file that is readable only until the call returns.
    var read: @Sendable (_ use: @Sendable (URL) throws -> OutgoingFile) async throws -> OutgoingFile

    /// A file from the Files app, which lends it to the app.
    static func document(_ url: URL) -> PickedFile {
        let type = UTType(filenameExtension: url.pathExtension)
        let kind: MediaAttachment.Kind = switch type {
        case let type? where type.conforms(to: .image): .image
        case let type? where type.conforms(to: .movie): .video
        default: .file
        }
        return PickedFile(origin: .files, kind: kind, name: url.lastPathComponent) { use in
            let isLent = url.startAccessingSecurityScopedResource()
            defer { if isLent { url.stopAccessingSecurityScopedResource() } }
            return try use(url)
        }
    }
}

enum PreparationError: Error, LocalizedError, Equatable {
    case unsupported(String)
    case tooLarge(String)
    case unreadable(String)

    var errorDescription: String? {
        switch self {
        case .unsupported(let name): "\(name) can't be sent. The gateway takes images, videos, PDFs, Office documents and text files."
        case .tooLarge(let problem): problem
        case .unreadable(let name): "\(name) couldn't be read."
        }
    }
}

/// Makes a picked file into one the gateway takes.
enum FilePreparer {
    /// The WebUI's limit when it has to shrink an image (`webui/src/workers/imageEncode.worker.ts`),
    /// and more than vision models look at.
    static let longestSide = 2_048

    /// What the Files app offers; the gateway takes nothing else.
    static let documentTypes: [UTType] = [.image, .mpeg4Movie, .quickTimeMovie, .pdf, .text, .json]
        + documents.keys.sorted().compactMap { UTType(filenameExtension: $0) }

    /// The gateway's document types by extension, as the WebUI lists them (`useAttachedImages.ts`).
    private static let documents = [
        "pdf": "application/pdf",
        "docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        "txt": "text/plain", "md": "text/markdown", "csv": "text/csv", "json": "application/json",
        "xml": "application/xml", "html": "text/html", "htm": "text/html", "log": "text/plain",
        "yaml": "application/yaml", "yml": "application/yaml", "toml": "application/toml", "ini": "text/plain",
        "cfg": "text/plain",
    ]
    private static let videos = ["mp4": "video/mp4", "m4v": "video/mp4", "mov": "video/quicktime", "webm": "video/webm"]
    private static let images: [String: String] = [
        UTType.png.identifier: "image/png", UTType.jpeg.identifier: "image/jpeg", UTType.webP.identifier: "image/webp",
        UTType.gif.identifier: "image/gif",
    ]

    /// Off the main actor: a camera photo takes a moment to decode.
    @concurrent
    static func prepare(_ picked: PickedFile, limits: AttachmentLimits, in folder: URL) async throws -> OutgoingFile {
        try await picked.read { url in
            try file(at: url, origin: picked.origin, limits: limits, in: folder)
        }
    }

    static func file(at url: URL, origin: PickedFile.Origin, limits: AttachmentLimits, in folder: URL) throws -> OutgoingFile {
        let name = url.lastPathComponent
        guard let size = try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize else { throw PreparationError.unreadable(name) }
        let folder = folder.appending(path: UUID().uuidString, directoryHint: .isDirectory)
        try FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        let ext = (name as NSString).pathExtension.lowercased()

        /// Checked before copying: a video can be larger than the space that's left.
        func copy(as mimeType: String) throws -> OutgoingFile {
            let file = OutgoingFile(name: name, mimeType: mimeType, url: folder.appending(path: name), size: size)
            if let problem = limits.problem(with: [file]) { throw PreparationError.tooLarge(problem) }
            try FileManager.default.copyItem(at: url, to: file.url)
            return file
        }

        if let mimeType = documents[ext] { return try copy(as: mimeType) }
        if let mimeType = videos[ext] { return try copy(as: mimeType) }
        if let source = CGImageSourceCreateWithURL(url as CFURL, nil), let type = CGImageSourceGetType(source) as String? {
            let mimeType = images[type]
            // A GIF would lose its animation, so one that's too large is refused instead.
            if type == UTType.gif.identifier {
                return try origin == .photos && hasPlace(source)
                    ? rewrite(source, as: "image/gif", name: name, limits: limits, in: folder) : copy(as: "image/gif")
            }
            // A photo goes smaller and without where it was taken; a screenshot keeps its sharp text.
            let isPhoto = origin == .photos && type == UTType.jpeg.identifier
            if let mimeType, size <= limits.fileBytes, !isPhoto {
                guard origin == .photos, hasPlace(source) else { return try copy(as: mimeType) }
                if type == UTType.png.identifier { return try rewrite(source, as: mimeType, name: name, limits: limits, in: folder) }
            }
            return try shrink(source, name: name, limits: limits, in: folder)
        }
        if let type = UTType(filenameExtension: ext), type.conforms(to: .text) { return try copy(as: "text/plain") }
        throw PreparationError.unsupported(name)
    }

    /// Whether an image says where it was taken, in any of the ways a file can.
    private static func hasPlace(_ source: CGImageSource) -> Bool {
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        if properties?[kCGImagePropertyGPSDictionary] != nil { return true }
        guard let metadata = CGImageSourceCopyMetadataAtIndex(source, 0, nil) else { return false }
        return CGImageMetadataCopyTagWithPath(metadata, nil, "exif:GPSLatitude" as CFString) != nil
    }

    /// The same pixels and animation without the metadata, for the formats that lose nothing by it.
    private static func rewrite(
        _ source: CGImageSource, as mimeType: String, name: String, limits: AttachmentLimits, in folder: URL
    ) throws -> OutgoingFile {
        let url = folder.appending(path: name)
        let count = CGImageSourceGetCount(source)
        guard let type = CGImageSourceGetType(source),
              let destination = CGImageDestinationCreateWithURL(url as CFURL, type, count, nil) else {
            throw PreparationError.unreadable(name)
        }
        func animation(_ properties: CFDictionary?) -> CFDictionary? {
            (properties as? [CFString: Any])?[kCGImagePropertyGIFDictionary].map { [kCGImagePropertyGIFDictionary: $0] as CFDictionary }
        }
        if let loops = animation(CGImageSourceCopyProperties(source, nil)) { CGImageDestinationSetProperties(destination, loops) }
        for index in 0..<count {
            guard let image = CGImageSourceCreateImageAtIndex(source, index, nil) else { throw PreparationError.unreadable(name) }
            CGImageDestinationAddImage(destination, image, animation(CGImageSourceCopyPropertiesAtIndex(source, index, nil)))
        }
        guard CGImageDestinationFinalize(destination), let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize else {
            throw PreparationError.unreadable(name)
        }
        let file = OutgoingFile(name: name, mimeType: mimeType, url: url, size: size)
        if let problem = limits.problem(with: [file]) { throw PreparationError.tooLarge(problem) }
        return file
    }

    /// Only the pixels are written, so the location and the rest of the metadata stay behind.
    private static func shrink(
        _ source: CGImageSource, name: String, limits: AttachmentLimits, in folder: URL
    ) throws -> OutgoingFile {
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceThumbnailMaxPixelSize: longestSide,
        ]
        guard let image = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else {
            throw PreparationError.unreadable(name)
        }
        // By what the file says: iPhones decode every HEIC photo into a bitmap that could be clear.
        let properties = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any]
        let isClear = properties?[kCGImagePropertyHasAlpha] as? Bool ?? false
        // JPEG paints clear parts, so it's only the fallback for an image that has them.
        let types: [(UTType, String, String)] = (isClear ? [(.png, "png", "image/png")] : []) + [(.jpeg, "jpg", "image/jpeg")]
        var problem: String?
        for (type, ext, mimeType) in types {
            let name = ((name as NSString).deletingPathExtension as NSString).appendingPathExtension(ext) ?? name
            let url = folder.appending(path: name)
            guard let destination = CGImageDestinationCreateWithURL(url as CFURL, type.identifier as CFString, 1, nil) else { continue }
            CGImageDestinationAddImage(destination, image, [kCGImageDestinationLossyCompressionQuality: 0.85] as CFDictionary)
            guard CGImageDestinationFinalize(destination),
                  let size = try url.resourceValues(forKeys: [.fileSizeKey]).fileSize else { continue }
            let file = OutgoingFile(name: name, mimeType: mimeType, url: url, size: size)
            problem = limits.problem(with: [file])
            if problem == nil { return file }
        }
        throw problem.map(PreparationError.tooLarge) ?? PreparationError.unreadable(name)
    }
}
