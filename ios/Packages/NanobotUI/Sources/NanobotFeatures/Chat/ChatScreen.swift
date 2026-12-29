import NanobotDesign
import NanobotModel
import SwiftUI

struct ChatScreen: View {
    @Bindable var store: ChatStore
    let workspace: Workspace
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var isNearBottom = true
    @State private var confirmsDelete = false
    @State private var keepsTop = false
    @State private var releaseTop: Task<Void, Never>?
    /// Room below the transcript's end. A scroll view can't show past its end, so a row that closes
    /// there would pull everything above it down; the room takes its place until it's scrolled away.
    @State private var roomBelow: CGFloat = 0
    @State private var scroll = ScrollMemo()

    private var session: SessionSummary? { workspace.sessions.session(for: store.chatId) }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                LazyVStack(alignment: .leading, spacing: 18) {
                    content
                }
                .padding(.horizontal, 18)
                .padding(.top, 12)
                .padding(.bottom, 20)
                .frame(maxWidth: 760)
                .frame(maxWidth: .infinity)
                Color.clear.frame(height: roomBelow)
            }
        }
        .scrollPosition($position)
        // Open at the end, and keep the end in place as output arrives. A short topic starts at the
        // top, as in the WebUI, so a row that opens grows down. While a row the reader tapped
        // opens or closes, keep the top instead: the row stays under the finger. Output that
        // arrives while there's room below the end fills the room before anything moves.
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(keepsTop || roomBelow > 0 ? .top : .bottom, for: .sizeChanges)
        .defaultScrollAnchor(store.transcript.visibleRows.isEmpty ? .bottom : .top, for: .alignment)
        .environment(\.disclose, Disclose { holdTop() })
        .scrollDismissesKeyboard(.interactively)
        .onScrollGeometryChange(for: EdgeInsets.self) { $0.contentInsets } action: { _, _ in
            // The bars and the keyboard can settle after the end is first shown, and a topic opened
            // again picks its end before its bars are in: until the reader scrolls, show the end.
            if !position.isPositionedByUser {
                roomBelow = 0
                position.scrollTo(edge: .bottom)
            }
        }
        .onScrollGeometryChange(for: ScrollGeometry.self) { $0 } action: { old, new in
            scroll.geometry = new
            fitRoom(old: old, new: new)
        }
        .onChange(of: store.revision) {
            // Follow new output only while the reader is already at the end, and not while a row
            // they tapped is still moving. Room below the end takes the output first.
            guard !keepsTop else { return }
            if roomBelow > 0 {
                scroll.followsOutput = isNearBottom
            } else if isNearBottom {
                position.scrollTo(edge: .bottom)
            }
        }
        .onChange(of: store.sentCount) {
            // A prompt sent from further back would land out of sight.
            guard !isNearBottom else { return }
            roomBelow = 0
            withAnimation(.smooth) { position.scrollTo(edge: .bottom) }
        }
        .sceneLens(.reading)
        // Floats over the transcript, just above the bar. Inside the bar it would make the bar taller
        // as it came and went, shifting the transcript and hiding the end it points to.
        .overlay(alignment: .bottom) {
            ZStack {
                if !isNearBottom {
                    Button("Jump to latest", systemImage: "arrow.down") {
                        roomBelow = 0
                        withAnimation(.smooth) { position.scrollTo(edge: .bottom) }
                    }
                    .labelStyle(.iconOnly)
                    .font(.body.weight(.semibold))
                    .buttonStyle(.glass)
                    .buttonBorderShape(.circle)
                    .padding(.bottom, 10)
                    .transition(.scale.combined(with: .opacity))
                }
            }
            .animation(.snappy, value: isNearBottom)
        }
        .safeAreaBar(edge: .bottom) {
            VStack(spacing: 10) {
                ConnectionBanner(status: workspace.status)
                Composer(store: store, isConnected: workspace.isConnected)
            }
        }
        // For the bar too, which shows the files the next message will carry.
        .environment(\.media, workspace.media)
        .environment(\.isConnected, workspace.isConnected)
        .navigationTitle(workspace.sessions.title(for: store.chatId))
        .navigationSubtitle(workspace.modelName(for: store.chatId) ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu("More", systemImage: "ellipsis") {
                    Button("Refresh", systemImage: "arrow.clockwise") { Task { await store.reload() } }
                    if session != nil {
                        ShareLink(item: transcriptText, subject: Text(workspace.sessions.title(for: store.chatId))) {
                            Label("Share Transcript", systemImage: "square.and.arrow.up")
                        }
                        Divider()
                        Button("Delete Topic", systemImage: "trash", role: .destructive) { confirmsDelete = true }
                    }
                }
            }
        }
        .confirmationDialog("Delete this topic?", isPresented: $confirmsDelete, titleVisibility: .visible) {
            Button("Delete Topic", role: .destructive) {
                if let session { Task { await workspace.delete(session) } }
            }
        } message: {
            Text("It will be deleted from the gateway for every device.")
        }
        .task { await store.open() }
        .sensoryFeedback(.impact(weight: .light), trigger: store.sentCount)
        .sensoryFeedback(.success, trigger: store.finishedCount)
    }

    @ViewBuilder
    private var content: some View {
        switch store.phase {
        case .loading where store.transcript.rows.isEmpty:
            ProgressView()
                .frame(maxWidth: .infinity)
                .padding(.top, 120)
        case .failed(let reason):
            ContentUnavailableView {
                Label("Couldn't open this topic", systemImage: "bubble.left.and.exclamationmark.bubble.right")
            } description: {
                Text(reason)
            } actions: {
                Button("Try Again") { Task { await store.reload() } }.buttonStyle(.glass)
            }
            .padding(.top, 80)
        default:
            let rows = store.transcript.visibleRows
            if rows.isEmpty && !store.transcript.isWorking {
                EmptyChat { prompt in store.draft = prompt }
            }
            ForEach(rows) { row in
                TranscriptRowView(
                    row: row, isLive: store.transcript.isWorking && row.id == rows.last?.id,
                    isUploading: store.isUploading(turnId: row.turnId))
                    .id(row.id)
            }
            if store.transcript.isWorking && !store.transcript.isStreamingAnswer {
                WorkingIndicator(since: store.workingSince)
            }
            // Lazy stacks only estimate content size, so the end's visibility decides "at the bottom".
            Color.clear
                .frame(height: 1)
                .onScrollVisibilityChange(threshold: 0.01) { visible in isNearBottom = visible }
        }
    }

    /// For the length of a row's animation, size changes keep the top of the transcript in place,
    /// with room below the end for whatever closes there. Once the row settles, only the room that
    /// shows on screen stays.
    private func holdTop() {
        keepsTop = true
        if let geometry = scroll.geometry { roomBelow = max(roomBelow, geometry.containerSize.height) }
        releaseTop?.cancel()
        releaseTop = Task {
            try? await Task.sleep(for: .seconds(0.7))
            guard !Task.isCancelled else { return }
            keepsTop = false
            if let geometry = scroll.geometry { fitRoom(old: geometry, new: geometry) }
        }
    }

    /// Keeps only the room below the end that's on screen, so the reader never scrolls into it, and
    /// none at all once the transcript fits without it. Output that outgrows the room is followed,
    /// as at any end.
    private func fitRoom(old: ScrollGeometry, new: ScrollGeometry) {
        guard roomBelow > 0, !keepsTop else { return }
        let end = new.contentSize.height - roomBelow
        // The container is the part between the bars, which starts at the offset plus the top inset.
        let shownTo = new.contentOffset.y + new.contentInsets.top + new.containerSize.height
        if scroll.followsOutput {
            if abs(new.contentOffset.y - old.contentOffset.y) > 0.5 {
                scroll.followsOutput = false
            } else if end > shownTo + 0.5 {
                scroll.followsOutput = false
                roomBelow = 0
                position.scrollTo(edge: .bottom)
                return
            }
        }
        let atTop = new.contentOffset.y <= -new.contentInsets.top + 0.5
        let needed = atTop ? 0 : max(0, shownTo - end)
        if needed < roomBelow { roomBelow = needed < 1 ? 0 : needed }
    }

    private var transcriptText: String {
        store.transcript.visibleRows.compactMap { row in
            let files = row.attachments.map { "[\($0.name.isEmpty ? $0.kind.rawValue : $0.name)]" }
            func line(_ speaker: String, _ text: String) -> String {
                "\(speaker): " + ([text] + files).filter { !$0.isEmpty }.joined(separator: "\n")
            }
            return switch row.content {
            case .user(let text): line("You", text)
            case .assistant(let text): line("nanobot", text)
            default: nil
            }
        }
        .joined(separator: "\n\n")
    }
}

/// What the chat screen keeps of its scroll view between updates, without redrawing for it.
@MainActor private final class ScrollMemo {
    var geometry: ScrollGeometry?
    /// New output arrived while the reader was at the end, with room below it.
    var followsOutput = false
}

/// Opens or closes part of a transcript row. The chat screen supplies it to keep the row where the
/// reader tapped it: at the end of a topic the scroll view otherwise keeps the end in place, and
/// pushes the row up by whatever opens, or pulls it down by whatever closes.
struct Disclose {
    var holdPlace: @MainActor () -> Void = {}

    @MainActor func callAsFunction(_ change: () -> Void) {
        holdPlace()
        withAnimation(.snappy, change)
    }
}

extension EnvironmentValues {
    @Entry var disclose = Disclose()
}

/// A brand-new chat: the mark and a few prompts that show what the agent is for.
struct EmptyChat: View {
    let choose: (String) -> Void

    private static let starters = [
        ("sparkles", "What can you help me with?"),
        ("brain.head.profile", "What do you remember about me?"),
        ("calendar.badge.clock", "What's on my schedule?"),
    ]

    var body: some View {
        VStack(spacing: 22) {
            BrandMark().frame(width: 64, height: 64)
            Text("What should we work on?")
                .font(.title2.weight(.semibold))
            VStack(spacing: 10) {
                ForEach(Self.starters, id: \.1) { icon, prompt in
                    Button {
                        choose(prompt)
                    } label: {
                        Label(prompt, systemImage: icon)
                            .font(.subheadline.weight(.medium))
                            .frame(maxWidth: .infinity, alignment: .leading)
                            .padding(.horizontal, 4)
                            .padding(.vertical, 4)
                    }
                    .buttonStyle(.glass)
                    .tint(Palette.brandDeep)
                }
            }
            .frame(maxWidth: 360)
        }
        .frame(maxWidth: .infinity)
        .padding(.top, 72)
    }
}

/// Between events: the turn is alive but has nothing new to show.
struct WorkingIndicator: View {
    let since: Date?

    var body: some View {
        HStack(spacing: 6) {
            PulseDot(size: 7)
            Text("Working…")
                .font(.subheadline.weight(.medium))
                .foregroundStyle(.secondary)
                .shimmer()
            if let since {
                Text(timerInterval: since...Date.distantFuture, countsDown: false)
                    .font(.footnote.monospacedDigit())
                    .foregroundStyle(.tertiary)
                    .accessibilityHidden(true)
            }
        }
        .padding(.leading, -5)
        .transition(.opacity)
    }
}
