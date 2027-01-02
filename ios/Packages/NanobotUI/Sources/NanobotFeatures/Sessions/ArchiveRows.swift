import NanobotDesign
import NanobotModel
import SwiftUI

/// The WebUI's archive: newest first, each restorable or deletable.
struct ArchiveRows: View {
    let workspace: Workspace
    let catalog: TopicCatalog
    @Binding var pendingDelete: [Topic]

    private var store: SessionsStore { workspace.sessions }

    var body: some View {
        let topics = catalog.archived(in: store.scope, matching: store.query)
        TopicSection {
            TopicSectionHeader(title: "Archived") {
                if topics.count > 1 {
                    Button("Restore all", systemImage: "arrow.uturn.backward") {
                        Task { await workspace.setArchived(topics, archived: false) }
                    }
                }
            }
        } rows: {
            ForEach(topics) { topic in
                HStack(spacing: 12) {
                    Text(topic.title)
                        .font(.subheadline)
                        .foregroundStyle(Palette.ink.opacity(0.75))
                        .lineLimit(1)
                    if store.scope == .all {
                        Text(topic.project.name)
                            .font(.caption)
                            .foregroundStyle(Palette.muted.opacity(0.55))
                            .lineLimit(1)
                    }
                    Spacer(minLength: 6)
                    Text(TopicAge.text(since: topic.session.lastActivity))
                        .font(.caption.monospacedDigit())
                        .foregroundStyle(Palette.muted.opacity(0.6))
                    Button("Restore \(topic.title)", systemImage: "arrow.uturn.backward") {
                        Task { await workspace.setArchived([topic], archived: false) }
                    }
                    .labelStyle(.iconOnly)
                    .font(.footnote.weight(.medium))
                    .foregroundStyle(Palette.muted)
                    .buttonStyle(.borderless)
                    Button("Delete", systemImage: "trash") { pendingDelete = [topic] }
                        .labelStyle(.iconOnly)
                        .font(.footnote.weight(.medium))
                        .foregroundStyle(Palette.danger.opacity(0.8))
                        .buttonStyle(.borderless)
                }
                .frame(minHeight: 44)
                .tag(topic.id)
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 14))
                .listRowBackground(SurfaceBackground())
                .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                    Button("Delete", systemImage: "trash", role: .destructive) {
                        Task { await workspace.delete(topic.session) }
                    }
                    Button("Restore", systemImage: "arrow.uturn.backward") {
                        Task { await workspace.setArchived([topic], archived: false) }
                    }
                    .tint(Palette.brand)
                }
            }
        }
    }
}
