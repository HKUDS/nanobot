import NanobotDesign
import NanobotModel
import SwiftUI

/// One topic on a single 44-point line: status or selection, title with its marks, then age and actions.
struct TopicRow<Actions: View>: View {
    let topic: Topic
    let isSelected: Bool
    let isSelecting: Bool
    /// Beside a topic there's no room for "Waiting", since when, and the title.
    var isNarrow = false
    let toggleSelection: () -> Void
    @ViewBuilder let actions: () -> Actions

    var body: some View {
        HStack(spacing: 12) {
            leading
            HStack(spacing: 6) {
                Text(topic.title)
                    .font(.subheadline)
                    .foregroundStyle(Palette.ink.opacity(0.9))
                    .lineLimit(1)
                if topic.pinned {
                    Image(systemName: "pin.fill")
                        .font(.caption2)
                        .foregroundStyle(Palette.muted.opacity(0.55))
                        .accessibilityLabel("Pinned")
                }
                if topic.automationCount > 0 {
                    Image(systemName: "clock")
                        .font(.caption)
                        .foregroundStyle(Palette.muted.opacity(0.7))
                        .accessibilityLabel(topic.automationCount == 1 ? "1 automation" : "\(topic.automationCount) automations")
                }
            }
            Spacer(minLength: 6)
            // The age never wraps; the title truncates instead.
            trailingText
                .lineLimit(1)
                .fixedSize()
            if !isSelecting {
                Menu {
                    actions()
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.footnote.weight(.semibold))
                        .foregroundStyle(Palette.muted.opacity(0.7))
                        .frame(width: 28, height: 28)
                        .contentShape(.rect)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Topic actions for \(topic.title)")
            }
        }
        .frame(minHeight: 44)
        .contentShape(.rect)
        // While picking, a tap anywhere on the row picks it instead of opening the topic.
        .gesture(TapGesture().onEnded(toggleSelection), isEnabled: isSelecting)
    }

    @ViewBuilder
    private var leading: some View {
        Group {
            if topic.isLive && !isSelecting {
                StatusDot(attention: topic.attention)
            } else {
                Button(action: toggleSelection) {
                    SelectionCircle(isSelected: isSelected)
                }
                .buttonStyle(.borderless)
                .accessibilityLabel("Select: \(topic.title)")
                .accessibilityAddTraits(isSelected ? .isSelected : [])
            }
        }
        .frame(width: 18, height: 18)
    }

    @ViewBuilder
    private var trailingText: some View {
        switch topic.attention {
        case .running:
            TimelineView(.periodic(from: .now, by: 1)) { context in
                Text(TopicAge.elapsed(since: topic.session.runStartedAt, now: context.date))
            }
            .font(.caption.monospacedDigit())
            .foregroundStyle(Palette.muted.opacity(0.65))
        case .recovery:
            HStack(spacing: 5) {
                Text("Waiting").fontWeight(.medium)
                if !isNarrow { Text(TopicAge.text(since: topic.session.lastActivity)) }
            }
            .font(.caption)
            .foregroundStyle(Palette.waiting)
        case .idle:
            Text(TopicAge.text(since: topic.session.lastActivity))
                .font(.caption.monospacedDigit())
                .foregroundStyle(Palette.muted.opacity(0.6))
        }
    }
}

/// The WebUI's single point of light: amber while waiting, a quiet ring while running.
struct StatusDot: View {
    let attention: TopicAttention
    @State private var breathing = false

    var body: some View {
        switch attention {
        case .recovery:
            ZStack {
                Circle().fill(Palette.waiting.opacity(0.25)).frame(width: 12, height: 12)
                    .scaleEffect(breathing ? 1.15 : 0.85)
                Circle().fill(Palette.waiting).frame(width: 7, height: 7)
            }
            .onAppear {
                withAnimation(.easeInOut(duration: 1.3).repeatForever(autoreverses: true)) { breathing = true }
            }
            .accessibilityLabel("Waiting")
        case .running:
            ProgressView()
                .controlSize(.mini)
                .tint(Palette.ink.opacity(0.7))
                .accessibilityLabel("Running")
        case .idle:
            EmptyView()
        }
    }
}

struct SelectionCircle: View {
    let isSelected: Bool

    var body: some View {
        ZStack {
            Circle()
                .strokeBorder(isSelected ? Palette.ink : Palette.ink.opacity(0.25), lineWidth: 1)
                .background(Circle().fill(isSelected ? Palette.ink : .clear))
            if isSelected {
                Image(systemName: "checkmark")
                    .font(.system(size: 8, weight: .bold))
                    .foregroundStyle(Palette.canvas)
                    .transition(.scale.combined(with: .opacity))
            }
        }
        .frame(width: 15, height: 15)
        .animation(.snappy(duration: 0.18), value: isSelected)
    }
}

/// The row menu: Select, Rename, Pin, Archive, then Delete.
struct TopicActions: View {
    let topic: Topic
    let workspace: Workspace
    @Binding var renaming: Topic?
    @Binding var pendingDelete: [Topic]
    let toggleSelection: () -> Void

    var body: some View {
        let selected = workspace.sessions.selection.contains(topic.key)
        Button(selected ? "Deselect" : "Select", systemImage: selected ? "circle" : "checkmark.circle", action: toggleSelection)
        Button("Rename", systemImage: "pencil") { renaming = topic }
        Button(topic.pinned ? "Unpin" : "Pin", systemImage: topic.pinned ? "pin.slash" : "pin") {
            Task { await workspace.setPinned(topic, !topic.pinned) }
        }
        Button("Archive", systemImage: "archivebox") {
            Task { await workspace.setArchived([topic], archived: true) }
        }
        Divider()
        Button("Delete", systemImage: "trash", role: .destructive) { pendingDelete = [topic] }
    }
}
