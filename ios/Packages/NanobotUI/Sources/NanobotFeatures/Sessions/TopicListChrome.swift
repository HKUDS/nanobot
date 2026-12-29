import NanobotDesign
import NanobotModel
import SwiftUI

/// The quiet project header: small muted name over a hairline, with its actions on the right.
struct TopicSectionHeader<Actions: View>: View {
    let title: String
    @ViewBuilder let actions: () -> Actions
    @Environment(\.theme) private var theme

    init(title: String, @ViewBuilder actions: @escaping () -> Actions = { EmptyView() }) {
        self.title = title
        self.actions = actions
    }

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 4) {
                Text(title)
                    .font(.caption.weight(.medium))
                    .tracking(0.2)
                    .foregroundStyle(Palette.muted.opacity(0.8))
                    .lineLimit(1)
                    // Inside a card the header is a plain row, which VoiceOver wouldn't call a heading.
                    .accessibilityAddTraits(.isHeader)
                Spacer()
                HStack(spacing: 2) { actions() }
                    .labelStyle(.iconOnly)
                    .font(.footnote)
                    .foregroundStyle(Palette.muted.opacity(0.7))
                    .buttonStyle(.borderless)
            }
            .frame(height: 30)
            Rectangle().fill(Palette.hairline.opacity(0.6)).frame(height: 0.5)
        }
        .padding(.top, frosted ? 6 : 14)
        .padding(.horizontal, 20)
        .padding(.bottom, 2)
        .listRowInsets(EdgeInsets())
        .background(frosted ? Color.clear : theme.colors.canvas)
    }

    private var frosted: Bool { theme.surfaces == .frosted }
}

/// A list of topics under its header. On frosted surfaces the header moves into the card,
/// where it stays legible, as the WebUI's overview keeps its headers inside the panel.
struct TopicSection<Header: View, Rows: View>: View {
    @ViewBuilder let header: () -> Header
    @ViewBuilder let rows: () -> Rows
    @Environment(\.theme) private var theme

    var body: some View {
        if theme.surfaces == .frosted {
            Section {
                header().listRowBackground(SurfaceBackground())
                rows()
            }
        } else {
            Section {
                rows()
            } header: {
                header()
            }
        }
    }
}

/// All, then a tab per project, underlined like the WebUI's rail, with the list menu at the end.
struct TopicTabs<Trailing: View>: View {
    let tabs: [TopicProject]
    @Binding var scope: TopicScope
    @ViewBuilder let trailing: () -> Trailing
    @Namespace private var underline

    var body: some View {
        VStack(spacing: 0) {
            HStack(alignment: .bottom, spacing: 8) {
                ScrollView(.horizontal) {
                    HStack(spacing: 20) {
                        tab("All", .all)
                        ForEach(tabs) { project in tab(project.name, .project(project.id)) }
                    }
                }
                .scrollIndicators(.hidden)
                trailing()
                    .labelStyle(.iconOnly)
                    .font(.subheadline)
                    .foregroundStyle(Palette.muted.opacity(0.7))
                    .frame(width: 32, height: 32)
                    .padding(.bottom, 4)
            }
            Rectangle().fill(Palette.hairline.opacity(0.4)).frame(height: 0.5)
        }
    }

    private func tab(_ title: String, _ value: TopicScope) -> some View {
        let selected = scope == value
        return Button {
            withAnimation(.snappy) { scope = value }
        } label: {
            Text(title)
                .font(.subheadline.weight(selected ? .medium : .regular))
                .foregroundStyle(selected ? Palette.ink : Palette.muted.opacity(0.65))
                .lineLimit(1)
                .padding(.bottom, 10)
                .overlay(alignment: .bottom) {
                    if selected {
                        Capsule().fill(Palette.ink).frame(height: 1.5)
                            .matchedGeometryEffect(id: "underline", in: underline)
                    }
                }
        }
        .buttonStyle(.plain)
        .accessibilityAddTraits(selected ? .isSelected : [])
    }
}

/// Batch actions for the picked topics, as the WebUI's selection bar.
struct SelectionBar: View {
    let workspace: Workspace
    let catalog: TopicCatalog
    @Binding var pendingDelete: [Topic]

    private var store: SessionsStore { workspace.sessions }

    var body: some View {
        let picked = catalog.open.filter { store.selection.contains($0.key) }
        let selectable = catalog.sections(in: store.scope, matching: store.query).flatMap(\.topics)
            + (store.scope == .all ? catalog.live(matching: store.query) : [])
        let allPicked = !selectable.isEmpty && selectable.allSatisfy { store.selection.contains($0.key) }
        GlassEffectContainer {
            HStack(spacing: 4) {
                Text("\(store.selection.count) selected")
                    .font(.subheadline.weight(.medium))
                    .monospacedDigit()
                    .padding(.leading, 8)
                Button(allPicked ? "Clear" : "Select all") {
                    store.selection = allPicked ? [] : Set(selectable.map(\.key))
                }
                .font(.subheadline)
                .padding(.horizontal, 6)
                Spacer(minLength: 4)
                Button("Archive", systemImage: "archivebox") {
                    Task { await workspace.setArchived(picked, archived: true) }
                }
                Button("Delete", systemImage: "trash") { pendingDelete = picked }
                    .foregroundStyle(Palette.danger)
                Button("Clear selection", systemImage: "xmark") { store.selection = [] }
            }
            .labelStyle(.iconOnly)
            .buttonStyle(.borderless)
            .foregroundStyle(Palette.ink)
            .frame(minHeight: 44)
            .padding(.horizontal, 10)
            .glassEffect(.regular, in: .capsule)
        }
        .padding(.horizontal, 16)
        .transition(.move(edge: .bottom).combined(with: .opacity))
    }
}

struct SearchField: View {
    @Binding var text: String
    var focused: FocusState<Bool>.Binding
    let cancel: () -> Void

    var body: some View {
        HStack(spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "magnifyingglass").foregroundStyle(Palette.muted)
                TextField("Search topics", text: $text)
                    .focused(focused)
                    .submitLabel(.search)
                    .autocorrectionDisabled()
            }
            .font(.subheadline)
            .padding(.horizontal, 12)
            .frame(height: 36)
            .background(Palette.inset, in: .capsule)
            Button("Cancel", action: cancel)
                .font(.subheadline)
                .foregroundStyle(Palette.ink)
        }
    }
}

struct QuietEmpty: View {
    let text: String

    var body: some View {
        Text(text)
            .font(.subheadline)
            .foregroundStyle(Palette.muted.opacity(0.8))
    }
}
