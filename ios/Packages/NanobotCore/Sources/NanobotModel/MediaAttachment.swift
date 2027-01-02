import CoreGraphics
import Foundation
import NanobotProtocol

/// A file sent with a message, or an image its Markdown names.
public struct MediaAttachment: Sendable, Equatable {
    public enum Kind: String, Sendable { case image, video, file }

    public var kind: Kind
    public var name: String
    /// What to ask the gateway for: a path it signed, or a web address. Nil when the file is gone.
    public var source: String?

    public init(kind: Kind, name: String, source: String?) {
        self.kind = kind
        self.name = name
        self.source = source
    }

    public init(_ item: MediaItem) {
        let source = item.url.flatMap { $0.isEmpty ? nil : $0 }
        self.init(
            kind: Self.kind(name: item.name, source: source) ?? item.kind.flatMap(Kind.init) ?? .file,
            name: item.name ?? "",
            source: source)
    }

    /// An image in a message's Markdown. The gateway signs the paths of local files, so any other
    /// path names a file this device can't reach.
    public init(markdownImage source: String, label: String) {
        let isWeb = ["https://", "http://"].contains { source.lowercased().hasPrefix($0) }
        let isSigned = source.hasPrefix(Self.signedPrefix)
        let path = Self.path(of: source)
        let fileName = isSigned ? "" : (path.removingPercentEncoding ?? path).split(separator: "/").last.map(String.init) ?? ""
        self.init(
            kind: Self.kind(name: label, source: source) ?? .image,
            name: label.isEmpty ? fileName : label,
            source: isWeb || isSigned ? source : nil)
    }

    /// The size in pixels, which the gateway adds to the path of an image or video it has measured.
    /// Knowing it before the file loads keeps the transcript from jumping.
    public var size: CGSize? {
        guard let source, source.hasPrefix(Self.signedPrefix), let mark = source.range(of: "#nb-size=") else { return nil }
        let sides = source[mark.upperBound...].split(separator: "x", omittingEmptySubsequences: false).map { Double(Int($0) ?? 0) }
        guard sides.count == 2, sides.allSatisfy({ $0 > 0 }) else { return nil }
        return CGSize(width: sides[0], height: sides[1])
    }

    private static let signedPrefix = "/api/media/"
    private static let imageExtensions: Set = ["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "tif", "tiff"]
    private static let videoExtensions: Set = ["mp4", "webm", "mov", "m4v", "avi", "mkv", "3gp"]

    /// The WebUI's rule (`webui/src/lib/media.ts`): the extension decides, the name's before the path's.
    private static func kind(name: String?, source: String?) -> Kind? {
        for text in [name, source] {
            guard let text, let ext = fileExtension(of: text) else { continue }
            return imageExtensions.contains(ext) ? .image : videoExtensions.contains(ext) ? .video : .file
        }
        return nil
    }

    private static func path(of text: String) -> String {
        String(text.prefix { $0 != "?" && $0 != "#" })
    }

    private static func fileExtension(of text: String) -> String? {
        guard let file = path(of: text).split(separator: "/").last, let dot = file.lastIndex(of: "."),
              dot != file.startIndex else { return nil }
        let ext = file[file.index(after: dot)...].lowercased()
        return ext.isEmpty || !ext.allSatisfy { $0.isLetter || $0.isNumber } ? nil : ext
    }
}

extension [MediaAttachment] {
    /// Without the images the message's text already shows, or that are listed twice.
    public func unshown(besides sources: Set<String>) -> [MediaAttachment] {
        var seen = sources
        return filter { attachment in
            guard attachment.kind == .image, let source = attachment.source else { return true }
            return seen.insert(source).inserted
        }
    }
}
