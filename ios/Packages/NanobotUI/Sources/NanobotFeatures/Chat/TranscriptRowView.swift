import NanobotDesign
import NanobotModel
import NanobotProtocol
import SwiftUI

struct TranscriptRowView: View {
    let row: TranscriptRow
    /// The newest row of a running turn: still changing.
    let isLive: Bool
    /// The user's message, with its files still on their way to the gateway.
    var isUploading = false

    var body: some View {
        switch row.content {
        case .user(let text):
            UserBubble(text: text, attachments: row.attachments, isUploading: isUploading)
        case .assistant(let text):
            AssistantMessage(text: text, attachments: row.attachments, isLive: isLive)
        case .reasoning(let text, let isStreaming):
            ReasoningView(text: text, isStreaming: isStreaming)
        case .activity(let calls, let notes):
            ActivityCard(calls: calls, notes: notes, isLive: isLive)
        case .fileEdits(let edits):
            FileEditsCard(edits: edits)
        case .notice(let text, let isFailure):
            NoticeView(text: text, isFailure: isFailure)
        }
    }
}

struct UserBubble: View {
    let text: String
    let attachments: [MediaAttachment]
    var isUploading = false
    @Environment(\.theme) private var theme

    var body: some View {
        HStack {
            Spacer(minLength: 56)
            VStack(alignment: .trailing, spacing: 6) {
                if !attachments.isEmpty { AttachmentsView(attachments: attachments, edge: .trailing, limits: .compact) }
                if !text.isBlank {
                    Text(verbatim: text)
                        .padding(.horizontal, 15)
                        .padding(.vertical, 10)
                        .background(theme.colors.userBubble, in: .rect(cornerRadius: 21, style: .continuous))
                        .contextMenu {
                            Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = text }
                            ShareLink(item: text)
                        }
                }
                if isUploading {
                    Text("Sending…")
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .shimmer()
                        .padding(.trailing, 4)
                        .transition(.opacity)
                }
            }
        }
        .padding(.top, 6)
        .animation(.snappy, value: isUploading)
    }
}

struct AssistantMessage: View {
    let text: String
    let attachments: [MediaAttachment]
    let isLive: Bool
    @State private var copied = false

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            if !text.isBlank {
                MarkdownText(isLive ? MarkdownText.hidingOpenImage(text) : text)
                    .textSelection(.enabled)
                    .environment(\.markdownImage, MarkdownImage { address, label in
                        InlineImage(attachment: MediaAttachment(markdownImage: address, label: label), isLive: isLive)
                    })
            }
            // The gateway also lists files the text shows in place.
            let rest = attachments.isEmpty ? [] : attachments.unshown(besides: MarkdownText.images(in: text))
            if !rest.isEmpty { AttachmentsView(attachments: rest, edge: .leading) }
            if !isLive, !text.isBlank {
                HStack(spacing: 18) {
                    Button(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc") {
                        UIPasteboard.general.string = text
                        copied = true
                    }
                    .contentTransition(.symbolEffect(.replace))
                    ShareLink(item: text) { Label("Share", systemImage: "square.and.arrow.up") }
                }
                .labelStyle(.iconOnly)
                .font(.footnote.weight(.medium))
                .foregroundStyle(.tertiary)
                .buttonStyle(.plain)
                .sensoryFeedback(.success, trigger: copied) { _, now in now }
                .task(id: copied) {
                    guard copied else { return }
                    try? await Task.sleep(for: .seconds(1.6))
                    copied = false
                }
            }
        }
    }
}

/// An image in an answer's text. While the answer streams, a local file is still a path on the
/// gateway's disk; the finished answer brings the address it can be loaded from.
private struct InlineImage: View {
    let attachment: MediaAttachment
    let isLive: Bool

    var body: some View {
        if isLive, attachment.source == nil {
            Label(attachment.name.isEmpty ? "Image" : attachment.name, systemImage: "photo")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .shimmer()
        } else {
            AttachmentsView(attachments: [attachment], edge: .leading)
        }
    }
}

extension String {
    fileprivate var isBlank: Bool { allSatisfy(\.isWhitespace) }
}

struct ReasoningView: View {
    let text: String
    let isStreaming: Bool
    @State private var isOpen = false
    @Environment(\.disclose) private var disclose
    /// Five lines of the thought's text.
    @ScaledMetric(relativeTo: .footnote) private var streamingHeight: CGFloat = 86

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                disclose { isOpen.toggle() }
            } label: {
                HStack(spacing: 6) {
                    Image(systemName: "brain")
                    Text(isStreaming ? "Thinking" : "Thought").shimmer(isStreaming)
                    Image(systemName: "chevron.right")
                        .font(.caption2.weight(.bold))
                        .rotationEffect(.degrees(isOpen || isStreaming ? 90 : 0))
                }
                .font(.subheadline.weight(.medium))
                .foregroundStyle(Palette.indigo)
            }
            .buttonStyle(.plain)
            .disabled(isStreaming)
            if isOpen || isStreaming {
                Group {
                    if isStreaming {
                        // The newest lines as they arrive, the older ones fading out above.
                        Text(Self.tail(of: text))
                            .fixedSize(horizontal: false, vertical: true)
                            .frame(maxHeight: streamingHeight, alignment: .bottom)
                            .clipped()
                            .mask {
                                GeometryReader { proxy in
                                    let overflows = proxy.size.height >= streamingHeight - 1
                                    LinearGradient(
                                        stops: [.init(color: .clear, location: 0), .init(color: .black, location: overflows ? 0.25 : 0)],
                                        startPoint: .top, endPoint: .bottom
                                    )
                                }
                            }
                    } else {
                        Text(text)
                    }
                }
                .font(.footnote)
                .foregroundStyle(.secondary)
                .lineSpacing(2)
                .padding(.leading, 12)
                .overlay(alignment: .leading) {
                    Capsule().fill(Palette.indigo.opacity(0.35)).frame(width: 2)
                }
                .padding(.top, 8)
                .transition(.reveal)
            }
        }
        // Thinking ends by folding the row, as the reader's own tap does.
        .animation(.snappy, value: isStreaming)
    }

    /// The end of a streaming thought, cut where a paragraph or else a word begins. The cut moves
    /// on only every `step` characters, so the lines on screen keep their breaks as text arrives.
    static func tail(of text: String, step: Int = 1_000) -> Substring {
        let steps = (text.count - step) / step
        guard steps > 0 else { return text[...] }
        let mark = text.index(text.startIndex, offsetBy: steps * step)
        let ahead = text[mark...].prefix(step / 2)
        if let newline = ahead.firstIndex(of: "\n") { return text[text.index(after: newline)...] }
        if let space = ahead.firstIndex(where: \.isWhitespace) { return text[text.index(after: space)...] }
        return text[mark...]
    }
}

struct NoticeView: View {
    let text: String
    let isFailure: Bool

    var body: some View {
        if isFailure {
            Label {
                Text(text).font(.subheadline)
            } icon: {
                Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(Palette.danger)
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(12)
            .background(Palette.danger.opacity(0.08), in: .rect(cornerRadius: 14, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 14, style: .continuous).strokeBorder(Palette.danger.opacity(0.22))
            }
        } else {
            Label(text, systemImage: "info.circle")
                .font(.footnote)
                .foregroundStyle(.secondary)
                .frame(maxWidth: .infinity)
        }
    }
}
