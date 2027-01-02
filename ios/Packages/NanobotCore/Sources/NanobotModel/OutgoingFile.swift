import Foundation

/// A file on this device, in a form the gateway takes.
public struct OutgoingFile: Sendable, Equatable {
    public var name: String
    public var mimeType: String
    public var url: URL
    public var size: Int

    public init(name: String, mimeType: String, url: URL, size: Int) {
        self.name = name
        self.mimeType = mimeType
        self.url = url
        self.size = size
    }

    public var isVideo: Bool { mimeType.hasPrefix("video/") }
}

/// What the gateway takes with one message. It announces these at bootstrap; the defaults and the
/// separate allowance for one video are its own (`nanobot/channels/websocket/attachment_policy.py`).
public struct AttachmentLimits: Sendable, Equatable {
    public static let videoCount = 1
    public static let videoBytes = 20 << 20

    /// Files other than videos.
    public var count: Int
    public var fileBytes: Int
    public var totalBytes: Int

    public init(count: Int = 4, fileBytes: Int = 6 << 20, totalBytes: Int = 24 << 20) {
        self.count = count
        self.fileBytes = fileBytes
        self.totalBytes = totalBytes
    }

    /// Why these can't go in one message, or nil if they can.
    public func problem(with files: [OutgoingFile]) -> String? {
        for file in files {
            if file.size <= 0 { return "\(file.name) is empty." }
            let limit = file.isVideo ? Self.videoBytes : fileBytes
            if file.size > limit { return "\(file.name) is too large. The limit is \(Self.text(limit))." }
        }
        let others = files.filter { !$0.isVideo }
        if files.count - others.count > Self.videoCount { return "A message can carry one video." }
        if others.count > count { return countProblem }
        if others.reduce(0, { $0 + $1.size }) > totalBytes {
            return "These files are too large together. The limit is \(Self.text(totalBytes))."
        }
        return nil
    }

    public var countProblem: String { "A message can carry up to \(count) files." }

    private static func text(_ bytes: Int) -> String { bytes.formatted(.byteCount(style: .memory)) }
}
