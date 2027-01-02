import LinkPresentation
import NanobotDesign
import NanobotModel
import SwiftUI

struct ChatScreen: View {
    @Bindable var store: ChatStore
    let workspace: Workspace
    @State private var position = ScrollPosition(edge: .bottom)
    @State private var isNearBottom = true
    @State private var confirmsDelete = false
    @State private var shared: SharedTranscript?
    /// Loading the rest of a long topic to share it.
    @State private var isGathering = false
    @State private var keepsTop = false
    @State private var releaseTop: Task<Void, Never>?
    /// Room below the transcript's end. A scroll view can't show past its end, so a row that closes
    /// there would pull everything above it down; the room takes its place until it's scrolled away.
    @State private var roomBelow: CGFloat = 0
    @State private var scroll = ScrollMemo()
    @State private var place = ReadingPlace()
    /// Few enough rows are left above to fetch more, so that they're there before the reader is.
    @State private var isNearTop = false

    private var session: SessionSummary? { workspace.sessions.session(for: store.chatId) }

    var body: some View {
        ScrollView {
            VStack(spacing: 0) {
                if store.earlier != .none, store.phase == .ready {
                    EarlierMessages(hasFailed: store.earlier == .failed) { loadEarlier() }
                }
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
            .background {
                EnclosingScrollView { place.scrollView = $0 }
                TranscriptChanges(store: store, onOutput: followOutput) { position.scrollTo(edge: .bottom) }
            }
        }
        .accessibilityIdentifier("transcript")
        .scrollPosition($position)
        // Open at the end, and keep the end in place as output arrives. A short topic starts at the
        // top, as in the WebUI, so a row that opens grows down. While a row the reader tapped
        // opens or closes, keep the top instead: the row stays under the finger. Output that
        // arrives while there's room below the end fills the room before anything moves.
        .defaultScrollAnchor(.bottom, for: .initialOffset)
        .defaultScrollAnchor(keepsTop || roomBelow > 0 ? .top : .bottom, for: .sizeChanges)
        .defaultScrollAnchor(store.hasRows ? .top : .bottom, for: .alignment)
        .environment(\.disclose, Disclose { holdTop() })
        .scrollDismissesKeyboard(.interactively)
        .onScrollGeometryChange(for: EdgeInsets.self) { $0.contentInsets } action: { _, _ in
            // The bars and the keyboard can settle after the end is first shown, and a topic opened
            // again picks its end before its bars are in: until the reader scrolls, show the end.
            if !position.isPositionedByUser, !scroll.wentToTop {
                roomBelow = 0
                position.scrollTo(edge: .bottom)
            }
        }
        .onScrollGeometryChange(for: ScrollGeometry.self) { $0 } action: { old, new in
            scroll.geometry = new
            if place.isGoingToTop {
                scroll.wentToTop = true
            } else if new.contentSize.height - roomBelow - shownTo(new) < 40 {
                scroll.wentToTop = false
            }
            fitRoom(old: old, new: new)
        }
        .onScrollPhaseChange { _, phase in place.phase = phase }
        .onScrollGeometryChange(for: Bool.self) { geometry in
            geometry.contentOffset.y + geometry.contentInsets.top < geometry.containerSize.height * 3
        } action: { _, isNear in
            isNearTop = isNear
        }
        // Not `.task(id:)`: once iOS has cancelled a screen's tasks on its way in, it starts no new ones.
        .onChange(of: isNearTop && store.earlier == .available, initial: true) { _, isWanted in
            guard isWanted else { return }
            Task {
                // Rows that just arrived have yet to be laid out, and may already be enough.
                try? await Task.sleep(for: .milliseconds(100))
                if isNearTop, store.earlier == .available { loadEarlier() }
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
                    Button {
                        roomBelow = 0
                        withAnimation(.smooth) { position.scrollTo(edge: .bottom) }
                    } label: {
                        Image(systemName: "arrow.down")
                            .font(.body.weight(.semibold))
                            .frame(width: 44, height: 44)
                            // Over a scroll view on iPad, the glass button style lets taps through to the
                            // row behind it. A shape of its own catches them.
                            .contentShape(.circle)
                    }
                    .accessibilityLabel("Jump to latest")
                    .buttonStyle(.plain)
                    .glassEffect(.regular.interactive(), in: .circle)
                    .padding(.bottom, 10)
                    .transition(.scale.combined(with: .opacity))
                }
            }
            .animation(.snappy, value: isNearBottom)
        }
        .safeAreaBar(edge: .bottom) {
            VStack(spacing: 10) {
                if workspace.status != .connecting { ConnectionBanner(status: workspace.status) }
                if store.deletedTitle == nil {
                    InterruptionNotice(workspace: workspace, chatId: store.chatId)
                    TopicComposer(store: store, isConnected: workspace.isConnected, defaultModelName: workspace.defaultModelName)
                } else {
                    DeletedNotice(hasDraft: !store.composing.isEmpty, canStart: workspace.isConnected && !workspace.isCreatingChat) {
                        Task { await workspace.carryOnElsewhere(from: store) }
                    }
                }
            }
        }
        // For the bar too, which shows the files the next message will carry.
        .environment(\.media, workspace.media)
        .environment(\.isConnected, workspace.isConnected)
        .navigationTitle(store.deletedTitle ?? workspace.sessions.title(for: store.chatId))
        .navigationBarTitleDisplayMode(.inline)
        .progressSubtitle(status: workspace.status, isUpdating: store.isUpdating)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                Menu {
                    Button("Refresh", systemImage: "arrow.clockwise") { Task { await store.reload() } }
                        .disabled(store.deletedTitle != nil)
                    if session != nil {
                        Button("Share Transcript", systemImage: "square.and.arrow.up") { Task { await share() } }
                            .disabled(isGathering)
                        Divider()
                        Button("Delete Topic", systemImage: "trash", role: .destructive) { confirmsDelete = true }
                    }
                } label: {
                    Label("More", systemImage: "ellipsis").symbolEffect(.variableColor.iterative, isActive: isGathering)
                }
            }
        }
        .sheet(item: $shared) { SharedTranscriptSheet(transcript: $0).ignoresSafeArea().presentationDetents([.medium, .large]) }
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
        case .loading where !store.hasRows && !workspace.sessions.isUnused(store.chatId):
            TranscriptPlaceholder()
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
            if !store.hasRows, !store.isWorking, store.earlier == .none {
                EmptyChat { prompt in store.draft = prompt }
            }
            TranscriptRows(store: store, place: place)
            // Lazy stacks only estimate content size, so the end's visibility decides "at the bottom".
            Color.clear
                .frame(height: 1)
                .onScrollVisibilityChange(threshold: 0.01) { visible in isNearBottom = visible }
        }
    }

    /// Put together only now, and from the start of the topic, however much of it is loaded.
    private func share() async {
        guard !isGathering else { return }
        isGathering = true
        defer { isGathering = false }
        do {
            shared = SharedTranscript(title: workspace.sessions.title(for: store.chatId), text: try await store.text())
        } catch {
            workspace.toast = ToastMessage("Couldn't share this topic. \(error.localizedDescription)")
        }
    }

    /// Not tied to the view: scrolling on, or leaving the topic, shouldn't drop a page on its way.
    private func loadEarlier() {
        Task { await store.loadEarlier(keeping: place) }
    }

    /// Follow new output only while the reader is already at the end, and not while a row they tapped
    /// is still moving. Room below the end takes the output first.
    private func followOutput() {
        guard !keepsTop else { return }
        if roomBelow > 0 {
            scroll.followsOutput = isNearBottom
        } else if isNearBottom, position.isPositionedByUser || position.edge != .bottom {
            // Once is enough: from then on the scroll view keeps its end in place by itself, and
            // setting this again for every word would draw the whole screen again too.
            position.scrollTo(edge: .bottom)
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

    /// How far down the content shows. The container is the part between the bars, which starts at the
    /// offset plus the top inset.
    private func shownTo(_ geometry: ScrollGeometry) -> CGFloat {
        geometry.contentOffset.y + geometry.contentInsets.top + geometry.containerSize.height
    }

    /// Keeps only the room below the end that's on screen, so the reader never scrolls into it, and
    /// none at all once the transcript fits without it. Output that outgrows the room is followed,
    /// as at any end.
    private func fitRoom(old: ScrollGeometry, new: ScrollGeometry) {
        guard roomBelow > 0, !keepsTop else { return }
        let end = new.contentSize.height - roomBelow
        let shownTo = shownTo(new)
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
}

/// Tells the screen what happened to the transcript, so that the screen itself needn't read it. Not
/// part of the rows: a lazy stack drops what's off screen, and a modifier on `ForEach` runs per row.
private struct TranscriptChanges: View {
    let store: ChatStore
    let onOutput: () -> Void
    /// The rows shown before are gone, with the reader's place among them.
    let onRestart: () -> Void

    var body: some View {
        Color.clear
            .onChange(of: store.revision) { onOutput() }
            // Earlier rows have lower ids, so a higher one means the topic starts further down than it did.
            .onChange(of: store.transcript.rows.first?.id) { old, new in
                if let old, let new, new > old { onRestart() }
            }
    }
}

/// The rows themselves. With `TranscriptChanges`, the only part of the screen that reads the transcript,
/// so a streamed word draws this again and nothing around it; of the rows, SwiftUI then redraws just
/// the one that changed.
private struct TranscriptRows: View {
    let store: ChatStore
    let place: ReadingPlace

    var body: some View {
        let rows = store.transcript.visibleRows
        ForEach(rows) { row in
            TranscriptRowView(
                row: row, isLive: store.isWorking && row.id == rows.last?.id,
                isUploading: store.isUploading(turnId: row.turnId))
                .background { RowMarker(id: row.id, place: place) }
        }
        if store.isWorking && !store.transcript.isStreamingAnswer {
            WorkingIndicator(since: store.workingSince)
        }
    }
}

/// Above the first row while the topic goes on further back. Its height stays the same, so nothing
/// below it moves when a page fails to arrive, unless the text is so large that it needs more.
private struct EarlierMessages: View {
    let hasFailed: Bool
    let retry: () -> Void
    @Environment(\.dynamicTypeSize) private var textSize

    var body: some View {
        Group {
            if hasFailed {
                let layout = textSize.isAccessibilitySize ? AnyLayout(VStackLayout(spacing: 8)) : AnyLayout(HStackLayout(spacing: 12))
                layout {
                    Text("Couldn't load earlier messages").foregroundStyle(.secondary).multilineTextAlignment(.center)
                    Button("Try Again", action: retry).buttonStyle(.glass)
                }
                .font(.subheadline)
                .lineLimit(textSize.isAccessibilitySize ? nil : 1)
                .minimumScaleFactor(0.7)
            } else {
                ProgressView().accessibilityLabel("Loading earlier messages")
            }
        }
        .padding(.horizontal, 18)
        .frame(maxWidth: .infinity)
        .frame(minHeight: 52)
    }
}

/// In the composer's place once another client has deleted the topic.
private struct DeletedNotice: View {
    let hasDraft: Bool
    let canStart: Bool
    let start: () -> Void

    var body: some View {
        VStack(spacing: 12) {
            VStack(spacing: 4) {
                Label("This topic was deleted on another device", systemImage: "trash")
                    .font(.subheadline.weight(.medium))
                if hasDraft {
                    Text("What you were writing can go into a new one.").font(.footnote).foregroundStyle(.secondary)
                }
            }
            .multilineTextAlignment(.center)
            Button(hasDraft ? "Continue in a New Topic" : "New Topic", systemImage: "square.and.pencil", action: start)
                .font(.subheadline.weight(.medium))
                .buttonStyle(.glass)
                .disabled(!canStart)
        }
        .padding(16)
        .frame(maxWidth: .infinity)
        .glassEffect(.regular, in: .rect(cornerRadius: 26, style: .continuous))
        .padding(.horizontal, 12)
        .padding(.bottom, 20)
        .frame(maxWidth: 760)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("deleted")
    }
}

private struct SharedTranscript: Identifiable {
    let id = UUID()
    let title: String
    let text: String
}

/// `ShareLink` wants its text up front, or shares it as a file, which can't be copied or pasted.
private struct SharedTranscriptSheet: UIViewControllerRepresentable {
    let transcript: SharedTranscript

    func makeCoordinator() -> Item { Item(transcript) }

    func makeUIViewController(context: Context) -> UIActivityViewController {
        UIActivityViewController(activityItems: [context.coordinator], applicationActivities: nil)
    }

    func updateUIViewController(_ controller: UIActivityViewController, context: Context) {}

    final class Item: NSObject, UIActivityItemSource {
        private let transcript: SharedTranscript

        init(_ transcript: SharedTranscript) { self.transcript = transcript }

        func activityViewControllerPlaceholderItem(_ controller: UIActivityViewController) -> Any { transcript.text }

        func activityViewController(_ controller: UIActivityViewController, itemForActivityType type: UIActivity.ActivityType?) -> Any? {
            transcript.text
        }

        func activityViewController(_ controller: UIActivityViewController, subjectForActivityType type: UIActivity.ActivityType?) -> String {
            transcript.title
        }

        func activityViewControllerLinkMetadata(_ controller: UIActivityViewController) -> LPLinkMetadata? {
            let header = LPLinkMetadata()
            header.title = transcript.title
            return header
        }
    }
}

/// What the chat screen keeps of its scroll view between updates, without redrawing for it.
@MainActor private final class ScrollMemo {
    var geometry: ScrollGeometry?
    /// The reader tapped the status bar, and hasn't been back to the end since. SwiftUI doesn't count that
    /// as scrolling.
    var wentToTop = false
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
