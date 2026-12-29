import Foundation
import Testing
@testable import NanobotModel

@Suite struct AttachmentLimitsTests {
    private let limits = AttachmentLimits()

    private func file(_ name: String, _ size: Int, _ mimeType: String = "image/jpeg") -> OutgoingFile {
        OutgoingFile(name: name, mimeType: mimeType, url: URL(filePath: "/tmp/\(name)"), size: size)
    }

    /// The same cases as `validate_upload_batch` in the gateway.
    @Test func followsTheGatewaysRules() {
        let photo = file("a.jpg", 6 << 20), video = file("a.mov", 20 << 20, "video/quicktime")
        #expect(limits.problem(with: Array(repeating: photo, count: 4) + [video]) == nil, "one video comes on top")
        #expect(limits.problem(with: Array(repeating: photo, count: 5)) == limits.countProblem)
        #expect(limits.problem(with: [video, video]) == "A message can carry one video.")
        #expect(limits.problem(with: [file("b.pdf", 6 << 20 + 1, "application/pdf")]) == "b.pdf is too large. The limit is 6 MB.")
        #expect(limits.problem(with: [file("b.mp4", 20 << 20 + 1, "video/mp4")]) == "b.mp4 is too large. The limit is 20 MB.")
        #expect(limits.problem(with: [file("b.txt", 0, "text/plain")]) == "b.txt is empty.")
        #expect(AttachmentLimits(count: 9).problem(with: Array(repeating: photo, count: 5))
            == "These files are too large together. The limit is 24 MB.")
    }
}
