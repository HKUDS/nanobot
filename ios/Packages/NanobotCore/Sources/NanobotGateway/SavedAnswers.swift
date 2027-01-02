import CryptoKit
import Foundation
import NanobotModel
import Synchronization

/// The gateway's last answers, kept on this device so that the app opens on them instead of on nothing.
///
/// Only what the app shows: its topics, the newest page of the ones opened here, and the model presets.
/// The files are encrypted while the device is locked, stay out of backups, and go when the topic goes or
/// the user signs out. iOS may clear them too, so nothing here can be more than a copy.
final class SavedAnswers: Sendable {
    struct Page: Codable {
        /// Names this version of the page, so the gateway needn't send it again.
        var etag: String?
        /// As the gateway sent it: only decoding knows all the events, and nothing encodes them.
        var body: Data
    }

    /// Signed out: an answer still on its way must not be kept.
    private let isClosed = Mutex(false)
    private let folder: URL
    private var pages: URL { folder.appending(path: "topics", directoryHint: .isDirectory) }
    private static let listing = "topics.json", models = "models.json"
    private let pagesLimit: Int
    private let protection: Data.WritingOptions

    /// Uses a folder of this gateway's own in `parent`, and drops any other's. The pages together stay within
    /// `pagesLimit` bytes.
    init(
        for gateway: URL, in parent: URL = URL.cachesDirectory.appending(path: "gateways", directoryHint: .isDirectory),
        pagesLimit: Int = 100 << 20, protection: Data.WritingOptions = .completeFileProtection
    ) {
        self.pagesLimit = pagesLimit
        self.protection = protection
        let name = Self.name(gateway.absoluteString)
        folder = parent.appending(path: name, directoryHint: .isDirectory)
        for other in (try? FileManager.default.contentsOfDirectory(at: parent, includingPropertiesForKeys: nil)) ?? []
        where other.lastPathComponent != name { try? FileManager.default.removeItem(at: other) }
    }

    // What doesn't decode was written by an older version of the app; the gateway will answer again.
    var topics: TopicListing? { read(Self.listing).flatMap { try? JSONDecoder().decode(TopicListing.self, from: $0) } }
    var modelSettings: ModelSettings? { read(Self.models).flatMap { try? JSONDecoder().decode(ModelSettings.self, from: $0) } }
    func page(of chatId: String) -> Page? {
        read(Self.path(of: chatId)).flatMap { try? PropertyListDecoder().decode(Page.self, from: $0) }
    }

    /// Also drops the pages of topics that are gone, wherever they were deleted.
    func save(_ topics: TopicListing) {
        write(try? JSONEncoder().encode(topics), to: Self.listing)
        removePages(except: Set(topics.sessions.map { Self.name($0.chatId) }))
    }

    func save(_ settings: ModelSettings) { write(try? JSONEncoder().encode(settings), to: Self.models) }

    func save(_ page: Page, of chatId: String) {
        // Binary, or it would keep the page as text, a third larger.
        let encoder = PropertyListEncoder()
        encoder.outputFormat = .binary
        write(try? encoder.encode(page), to: Self.path(of: chatId))
    }

    func removePage(of chatId: String) {
        try? FileManager.default.removeItem(at: folder.appending(path: Self.path(of: chatId)))
    }

    /// Removes everything, and keeps nothing from here on.
    func close() {
        isClosed.withLock { isClosed in
            isClosed = true
            try? FileManager.default.removeItem(at: folder)
        }
    }

    /// Drops the pages of topics not named, then the ones saved longest ago while there are too many.
    private func removePages(except known: Set<String>) {
        let facts: Set<URLResourceKey> = [.contentModificationDateKey, .fileSizeKey]
        let files = (try? FileManager.default.contentsOfDirectory(at: pages, includingPropertiesForKeys: Array(facts))) ?? []
        let dated = files.map { file in (file: file, facts: try? file.resourceValues(forKeys: facts)) }
            .sorted { ($0.facts?.contentModificationDate ?? .distantPast) > ($1.facts?.contentModificationDate ?? .distantPast) }
        var total = 0
        for (file, facts) in dated {
            let isKnown = known.contains(file.lastPathComponent)
            if isKnown { total += facts?.fileSize ?? 0 }
            if !isKnown || total > pagesLimit { try? FileManager.default.removeItem(at: file) }
        }
    }

    private func read(_ path: String) -> Data? { try? Data(contentsOf: folder.appending(path: path)) }

    /// Failing is fine, for instance because the device just locked: what was there stays.
    private func write(_ data: Data?, to path: String) {
        guard let data else { return }
        isClosed.withLock { isClosed in
            guard !isClosed else { return }
            // Each time, as iOS clears caches whenever it needs the space.
            try? FileManager.default.createDirectory(at: pages, withIntermediateDirectories: true)
            try? data.write(to: folder.appending(path: path), options: [.atomic, protection])
        }
    }

    private static func path(of chatId: String) -> String { "topics/\(name(chatId))" }

    /// Addresses and ids come from elsewhere, so they never become file names as they are.
    private static func name(_ text: String) -> String {
        SHA256.hash(data: Data(text.utf8)).map { String(format: "%02x", $0) }.joined()
    }
}
