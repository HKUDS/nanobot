import NanobotDesign
import NanobotModel
import SwiftUI

/// The files the next message will carry, above the text in the composer.
struct AttachmentTray: View {
    let attachments: [DraftAttachment]
    let remove: (DraftAttachment.ID) -> Void

    var body: some View {
        ScrollView(.horizontal) {
            HStack(spacing: 8) {
                ForEach(attachments) { draft in
                    DraftTile(draft: draft) { remove(draft.id) }
                        .transition(.scale(scale: 0.8).combined(with: .opacity))
                }
            }
            .padding(.horizontal, 10)
            .padding(.top, 10)
        }
        .scrollIndicators(.hidden)
        .scrollBounceBehavior(.basedOnSize)
    }
}

private struct DraftTile: View {
    let draft: DraftAttachment
    let remove: () -> Void
    @Environment(\.media) private var media

    private static let side: CGFloat = 68

    private var thumbnail: UIImage? { draft.attachment.kind == .file ? nil : media?.thumbnail(draft.attachment) }

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        content
            .frame(height: Self.side)
            .background(Palette.inset)
            .clipShape(shape)
            .overlay { shape.strokeBorder(Palette.hairline.opacity(0.8), lineWidth: 0.5) }
            .accessibilityElement()
            .accessibilityLabel(draft.attachment.name)
            .accessibilityValue(draft.file == nil ? "Preparing" : "")
            .accessibilityAddTraits(thumbnail == nil ? [] : .isImage)
            .overlay(alignment: .topTrailing) {
                Button(action: remove) {
                    Image(systemName: "xmark")
                        .font(.system(size: 9, weight: .bold))
                        .foregroundStyle(.white)
                        .frame(width: 20, height: 20)
                        .background(.black.opacity(0.6), in: .circle)
                        .padding(4)
                        // Easier to hit than it looks, without covering the tile.
                        .frame(width: 36, height: 36, alignment: .topTrailing)
                        .contentShape(.rect)
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Remove \(draft.attachment.name)")
            }
    }

    @ViewBuilder
    private var content: some View {
        if draft.file == nil {
            ProgressView().frame(width: Self.side)
        } else if let image = thumbnail {
            Image(uiImage: image)
                .resizable()
                .scaledToFill()
                .frame(width: Self.side, height: Self.side)
                .overlay {
                    if draft.attachment.kind == .video { Image(systemName: "play.fill").foregroundStyle(.white).shadow(radius: 3) }
                }
        } else {
            VStack(alignment: .leading, spacing: 2) {
                Text(draft.attachment.name)
                    .font(.footnote.weight(.medium))
                    .lineLimit(2)
                    .truncationMode(.middle)
                Text((draft.file?.size ?? 0).formatted(.byteCount(style: .file)))
                    .font(.caption2)
                    .foregroundStyle(.secondary)
            }
            .padding(.leading, 12)
            .padding(.trailing, 28)
            .frame(width: 168, alignment: .leading)
        }
    }
}
