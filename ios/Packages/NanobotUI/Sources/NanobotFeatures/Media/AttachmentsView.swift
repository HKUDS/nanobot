import AVKit
import NanobotDesign
import NanobotModel
import QuickLook
import SwiftUI

extension EnvironmentValues {
    @Entry var media: MediaStore?
    /// Turns true when the gateway is back, which is when a failed load is worth another try.
    @Entry var isConnected = true
}

/// A message's files, in the WebUI's order: images together, then videos, then the rest.
struct AttachmentsView: View {
    let attachments: [MediaAttachment]
    let edge: HorizontalEdge
    var limits = GalleryLayout.Limits.large

    var body: some View {
        VStack(alignment: edge == .leading ? .leading : .trailing, spacing: 8) {
            let images = attachments.filter { $0.kind == .image }
            if !images.isEmpty { ImageGallery(images: images, edge: edge, limits: limits) }
            ForEach(Array(attachments.enumerated()), id: \.offset) { _, attachment in
                if attachment.kind == .video { VideoTile(attachment: attachment, edge: edge, limits: limits) }
            }
            ForEach(Array(attachments.enumerated()), id: \.offset) { _, attachment in
                if attachment.kind == .file { FileCard(attachment: attachment) }
            }
        }
    }
}

// MARK: Images

/// Up to four images at their own shapes; the last stands for any more. Tapping one opens them all.
struct ImageGallery: View {
    let images: [MediaAttachment]
    let edge: HorizontalEdge
    var limits = GalleryLayout.Limits.large
    /// Sizes the gateway didn't know, once the images are in.
    @State private var measured: [Int: CGSize] = [:]
    @State private var opened: Opened?
    @Namespace private var zoom
    @Environment(\.media) private var media
    @Environment(\.colorScheme) private var colorScheme

    private static let shownCount = 4

    private struct Opened: Identifiable {
        let id = UUID()
        var index: Int
    }

    var body: some View {
        let shown = Array(images.prefix(Self.shownCount))
        GalleryLayout(sizes: shown.enumerated().map(size), limits: limits, edge: edge) {
            ForEach(shown.indices, id: \.self) { index in
                let more = index == Self.shownCount - 1 ? images.count - Self.shownCount : 0
                ImageTile(attachment: shown[index], more: more) { size in
                    if shown[index].size == nil { measured[index] = size }
                } open: {
                    opened = Opened(index: index)
                }
                .matchedTransitionSource(id: index, in: zoom)
            }
        }
        .fullScreenCover(item: $opened) { start in
            ImageViewer(images: images, start: start.index, colorScheme: colorScheme) { index in
                opened?.index = index
            }
            .navigationTransition(.zoom(sourceID: min(opened?.index ?? start.index, Self.shownCount - 1), in: zoom))
        }
    }

    private func size(_ index: Int, _ attachment: MediaAttachment) -> CGSize? {
        attachment.size ?? measured[index] ?? media?.thumbnail(attachment)?.size
    }
}

private struct ImageTile: View {
    private enum Phase: Equatable { case loading, failed, unsupported }

    let attachment: MediaAttachment
    /// Images behind this one that have no tile.
    let more: Int
    let onSize: (CGSize) -> Void
    let open: () -> Void
    @State private var image: UIImage?
    @State private var phase = Phase.loading
    @State private var attempt = 0
    @State private var preview: URL?
    @Environment(\.media) private var media
    @Environment(\.isConnected) private var isConnected

    private struct Load: Equatable {
        var source: String?
        var attempt: Int
        var isConnected: Bool
    }

    var body: some View {
        Button(action: tap) {
            ZStack {
                Palette.inset
                if let image = image ?? media?.thumbnail(attachment) {
                    Image(uiImage: image).resizable().scaledToFit()
                        .transition(.opacity)
                } else {
                    placeholder
                }
                if more > 0 {
                    Color.black.opacity(0.45)
                    Text("+\(more)").font(.title2.weight(.medium)).foregroundStyle(.white)
                }
            }
            .mediaFrame()
        }
        .buttonStyle(.pressable)
        .disabled(attachment.source == nil)
        .accessibilityLabel(attachment.name.isEmpty ? "Image" : "Image, \(attachment.name)")
        .accessibilityValue(more > 0 ? "\(more) more" : status ?? "")
        .accessibilityAddTraits(.isImage)
        .quickLookPreview($preview)
        .task(id: Load(source: attachment.source, attempt: attempt, isConnected: isConnected)) { await load() }
    }

    private var status: String? {
        if attachment.source == nil { return "Unavailable" }
        return phase == .failed ? "Couldn't load" : nil
    }

    private var placeholder: some View {
        ViewThatFits {
            VStack(spacing: 6) {
                Image(systemName: phase == .failed ? "arrow.clockwise" : "photo").font(.title3)
                if let status {
                    Text(status).font(.caption)
                } else if phase == .unsupported {
                    Text(attachment.name).font(.caption).lineLimit(1).truncationMode(.middle)
                }
            }
            .padding(8)
            Image(systemName: phase == .failed ? "arrow.clockwise" : "photo")
        }
        .foregroundStyle(.tertiary)
    }

    private func tap() {
        switch phase {
        case .failed where image == nil: attempt += 1
        case .unsupported: Task { preview = await media?.fileToOpen(attachment) }
        default: open()
        }
    }

    private func load() async {
        // A gateway that restarted signs the same file anew; the picture on screen stays until then.
        guard let media, attachment.source != nil, phase != .unsupported else { return }
        if phase == .failed { phase = .loading }
        do {
            let loaded = try await media.loadThumbnail(attachment)
            onSize(loaded.size)
            withAnimation(.easeOut(duration: 0.2)) { image = loaded }
            phase = .loading
        } catch MediaError.notAnImage {
            phase = .unsupported
        } catch {
            if !Task.isCancelled { phase = .failed }
        }
    }
}

// MARK: Video

/// A video's first frame; tapping it plays there, with the system's controls and full screen.
private struct VideoTile: View {
    let attachment: MediaAttachment
    let edge: HorizontalEdge
    let limits: GalleryLayout.Limits
    @State private var poster: UIImage?
    @State private var isPlayable = true
    @State private var player: AVPlayer?
    @Environment(\.media) private var media
    @Environment(\.isConnected) private var isConnected

    var body: some View {
        if isPlayable, attachment.source != nil {
            GalleryLayout(sizes: [attachment.size ?? poster?.size ?? CGSize(width: 1920, height: 1080)], limits: limits, edge: edge) {
                if let player {
                    VideoPlayer(player: player)
                        .mediaFrame()
                        .onDisappear { player.pause() }
                } else {
                    Button(action: play) {
                        ZStack {
                            Color.black
                            if let poster = poster ?? media?.thumbnail(attachment) {
                                Image(uiImage: poster).resizable().scaledToFit()
                            }
                            Image(systemName: "play.fill")
                                .font(.title2)
                                .foregroundStyle(.white)
                                .frame(width: 56, height: 56)
                                .glassEffect(.clear, in: .circle)
                        }
                        .mediaFrame()
                    }
                    .buttonStyle(.pressable)
                    .accessibilityLabel(attachment.name.isEmpty ? "Play video" : "Play video, \(attachment.name)")
                }
            }
            .task(id: isConnected) {
                guard poster == nil, let media else { return }
                do {
                    poster = try await media.loadPoster(attachment)
                    isPlayable = poster != nil
                } catch {
                    // Without a first frame it can still play; the player says what is wrong if not.
                }
            }
        } else {
            FileCard(attachment: attachment)
        }
    }

    private func play() {
        guard let url = media?.streamURL(attachment) else { return }
        // Heard even with the ring switch off, as video is elsewhere.
        try? AVAudioSession.sharedInstance().setCategory(.playback)
        let player = AVPlayer(url: url)
        self.player = player
        player.play()
    }
}

// MARK: Files

/// Any other file: its name and type. Tapping it opens Quick Look, where it can be shared.
struct FileCard: View {
    let attachment: MediaAttachment
    @State private var isLoading = false
    @State private var preview: URL?
    @Environment(\.media) private var media

    var body: some View {
        Button(action: open) {
            HStack(spacing: 10) {
                ZStack {
                    if isLoading {
                        ProgressView()
                    } else {
                        Image(systemName: symbol).font(.title3).foregroundStyle(.secondary)
                    }
                }
                .frame(width: 26)
                VStack(alignment: .leading, spacing: 1) {
                    Text(attachment.name.isEmpty ? "File" : attachment.name)
                        .font(.subheadline.weight(.medium))
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Text(detail)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                }
                Spacer(minLength: 0)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 10)
            .frame(minHeight: 56)
            .frame(maxWidth: 240)
            .background(Palette.inset)
            .mediaFrame()
        }
        .buttonStyle(.pressable)
        .disabled(attachment.source == nil || isLoading)
        .accessibilityElement(children: .combine)
        .quickLookPreview($preview)
    }

    private var ext: String { (attachment.name as NSString).pathExtension.lowercased() }

    private var detail: String {
        if attachment.source == nil { return "Unavailable" }
        return ext.isEmpty ? "File" : ext.uppercased()
    }

    private var symbol: String {
        switch attachment.kind {
        case .image: return "photo"
        case .video: return "film"
        case .file: break
        }
        return switch ext {
        case "pdf": "doc.richtext"
        case "csv", "tsv", "xls", "xlsx", "numbers": "tablecells"
        case "zip", "gz", "tar", "tgz", "bz2", "xz", "7z": "doc.zipper"
        case "mp3", "wav", "m4a", "ogg", "flac", "aac": "waveform"
        default: "doc.text"
        }
    }

    private func open() {
        guard let media else { return }
        isLoading = true
        Task {
            preview = await media.fileToOpen(attachment)
            isLoading = false
        }
    }
}

// MARK: Shared look

extension View {
    /// The rounded, outlined frame every image, video and file sits in.
    fileprivate func mediaFrame() -> some View {
        let shape = RoundedRectangle(cornerRadius: 14, style: .continuous)
        return clipShape(shape)
            .overlay { shape.strokeBorder(Palette.hairline.opacity(0.8), lineWidth: 0.5) }
            .contentShape(shape)
    }
}

/// Gives a little under the finger, and never dims the picture itself.
struct PressableStyle: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .scaleEffect(configuration.isPressed ? 0.98 : 1)
            .animation(.snappy(duration: 0.2), value: configuration.isPressed)
    }
}

extension ButtonStyle where Self == PressableStyle {
    static var pressable: PressableStyle { PressableStyle() }
}
