import Foundation
import NanobotDesign
import NanobotModel
import Observation

/// What a composer holds until it's sent: the text, and the files that go with it.
@MainActor @Observable
public final class MessageDraft {
    public var text = ""
    /// In the order they were picked.
    public private(set) var attachments: [DraftAttachment] = []
    public var commands: [SlashCommand]

    @ObservationIgnored private let gateway: any GatewayService
    @ObservationIgnored private let media: MediaStore
    @ObservationIgnored private let report: @MainActor (ToastMessage) -> Void

    init(
        gateway: any GatewayService, media: MediaStore, commands: [SlashCommand],
        report: @escaping @MainActor (ToastMessage) -> Void
    ) {
        self.gateway = gateway
        self.media = media
        self.commands = commands
        self.report = report
    }

    public var suggestions: [SlashCommand] { SlashCommand.suggestions(for: text, in: commands) }

    public var isEmpty: Bool {
        text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && attachments.isEmpty
    }

    /// Files are still being read or shrunk; the message waits for them.
    public var isPreparing: Bool { attachments.contains { $0.file == nil } }

    /// How many more files other than videos the message can carry.
    var freeSlots: Int { max(0, gateway.attachmentLimits.count - attachments.count { $0.attachment.kind != .video }) }

    /// Adds picked files. Each shows at once and is ready once it has been read.
    func attach(_ picks: [PickedFile]) {
        var free = freeSlots
        for pick in picks {
            if pick.kind != .video {
                guard free > 0 else {
                    report(ToastMessage(gateway.attachmentLimits.countProblem))
                    break
                }
                free -= 1
            }
            let waiting = DraftAttachment(attachment: MediaAttachment(kind: pick.kind, name: pick.name, source: nil))
            attachments.append(waiting)
            Task { await prepare(pick, for: waiting.id) }
        }
    }

    func detach(_ id: DraftAttachment.ID) {
        guard let index = attachments.firstIndex(where: { $0.id == id }) else { return }
        media.discard(attachments.remove(at: index))
    }

    func clear() {
        text = ""
        attachments = []
    }

    /// Returns messages that didn't go out, ahead of what's here now.
    func putBack(_ texts: [String], _ files: [DraftAttachment]) {
        text = (texts + [text]).filter { !$0.isEmpty }.joined(separator: "\n\n")
        attachments = files + attachments
    }

    private func prepare(_ pick: PickedFile, for id: DraftAttachment.ID) async {
        do {
            let limits = gateway.attachmentLimits
            var ready = try await media.prepare(pick, limits: limits)
            guard let index = attachments.firstIndex(where: { $0.id == id }) else {
                media.discard(ready)
                return
            }
            ready.id = id
            if let problem = limits.problem(with: attachments.compactMap(\.file) + [ready.file].compactMap(\.self)) {
                media.discard(ready)
                throw PreparationError.tooLarge(problem)
            }
            attachments[index] = ready
        } catch {
            // Taken out meanwhile: nobody is waiting for it.
            guard attachments.contains(where: { $0.id == id }) else { return }
            attachments.removeAll { $0.id == id }
            report(ToastMessage(error.localizedDescription))
        }
    }
}
