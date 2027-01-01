import Foundation

// Cleanup only, for launchers created by older Desktop builds.
struct TerminalRegistration {
    let directory: URL
    let command: URL

    init(
        directory: URL = TerminalFiles.directory,
        command: URL = FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent(".local/bin/nanobot")
    ) {
        self.directory = directory
        self.command = command
    }

    private struct Receipt: Decodable {
        let command: String
        let content: String
    }
    private var receiptURL: URL { directory.appendingPathComponent("command-v1.json") }
    var hasLegacyReceipt: Bool { (try? receipt())?.command == command.path }

    @discardableResult
    func remove() throws -> Bool {
        guard let receipt = try? receipt() else { return false }
        guard receipt.command == command.path else { throw DesktopError.runtime("Invalid terminal command receipt.") }
        if let attributes = try? FileManager.default.attributesOfItem(atPath: command.path) {
            guard attributes[.type] as? FileAttributeType == .typeRegular,
                  (try? String(contentsOf: command, encoding: .utf8)) == receipt.content else {
                throw DesktopError.runtime("The terminal command was replaced or edited; it was left unchanged.")
            }
            try FileManager.default.removeItem(at: command)
        }
        try FileManager.default.removeItem(at: receiptURL)
        return true
    }

    private func receipt() throws -> Receipt {
        try TerminalFiles.requirePrivate(directory, directory: true)
        try TerminalFiles.requirePrivate(receiptURL)
        return try JSONDecoder().decode(Receipt.self, from: Data(contentsOf: receiptURL))
    }
}
