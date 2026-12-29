import NanobotDesign
import NanobotModel
import SwiftUI

/// The WebUI's overview on a phone: project tabs, then live topics and one quiet list per project.
struct SessionsView: View {
    @Bindable var workspace: Workspace
    let signOut: () -> Void
    @State private var showsSettings = false
    @State private var showsActive = false
    @State private var confirmsSignOut = false
    @State private var isSearching = false
    @State private var renaming: Topic?
    @State private var pendingDelete: [Topic] = []
    @FocusState private var searchFocused: Bool

    private var store: SessionsStore { workspace.sessions }
    private var catalog: TopicCatalog { store.catalog }

    var body: some View {
        let catalog = self.catalog
        List(selection: $workspace.selection) {
            if store.showsArchive {
                ArchiveRows(workspace: workspace, catalog: catalog, pendingDelete: $pendingDelete)
            } else {
                openSections(catalog)
            }
        }
        .listStyle(.plain)
        .environment(\.defaultMinListRowHeight, 44)
        .scrollContentBackground(.hidden)
        .background(Palette.canvas)
        .overlay { emptyState(catalog) }
        .refreshable { await store.load() }
        .safeAreaBar(edge: .top) { header(catalog) }
        .safeAreaBar(edge: .bottom) {
            VStack(spacing: 8) {
                if !store.selection.isEmpty { SelectionBar(workspace: workspace, catalog: catalog, pendingDelete: $pendingDelete) }
                ConnectionBanner(status: workspace.status)
            }
            .padding(.bottom, 8)
            .animation(.snappy, value: store.selection.isEmpty)
        }
        .navigationTitle("Topics")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar(removing: .title)
        .toolbar { toolbar(catalog) }
        .sheet(isPresented: $showsSettings) {
            SettingsView(workspace: workspace, signOut: signOut)
        }
        .sheet(isPresented: $showsActive) {
            ActiveTopicsSheet(topics: catalog.live) { topic in
                showsActive = false
                workspace.selection = topic.id
            }
        }
        .confirmationDialog("Switch host?", isPresented: $confirmsSignOut, titleVisibility: .visible) {
            Button("Sign Out", role: .destructive, action: signOut)
        } message: {
            Text("Signing out forgets the password on this device. Your topics stay on the gateway.")
        }
        .deleteConfirmation($pendingDelete) { topics in
            Task { await workspace.delete(topics) }
        }
        .renameAlert($renaming) { topic, title in
            Task { await workspace.rename(topic, to: title) }
        }
    }

    // MARK: Open topics

    @ViewBuilder
    private func openSections(_ catalog: TopicCatalog) -> some View {
        let live = store.scope == .all ? catalog.live(matching: store.query) : []
        if !live.isEmpty {
            Section {
                rows(live)
            } header: {
                TopicSectionHeader(title: "Active")
            }
        }
        ForEach(catalog.sections(in: store.scope, matching: store.query)) { section in
            Section {
                rows(section.topics)
            } header: {
                TopicSectionHeader(title: section.project.name) {
                    if section.project.isGeneral {
                        Button("New topic in \(section.project.name)", systemImage: "square.and.pencil") {
                            Task { await workspace.newChat() }
                        }
                        .disabled(!workspace.isConnected || workspace.isCreatingChat)
                    }
                    Menu("Actions for \(section.project.name)", systemImage: "ellipsis") {
                        Button("Archived", systemImage: "archivebox") {
                            store.scope = .project(section.project.id)
                            store.showsArchive = true
                        }
                    }
                }
            }
        }
    }

    private func rows(_ topics: [Topic]) -> some View {
        ForEach(topics) { topic in
            TopicRow(
                topic: topic,
                isSelected: store.selection.contains(topic.key),
                isSelecting: !store.selection.isEmpty,
                toggleSelection: { toggle(topic) }
            ) {
                TopicActions(topic: topic, workspace: workspace, renaming: $renaming, pendingDelete: $pendingDelete) {
                    toggle(topic)
                }
            }
            .tag(store.selection.isEmpty ? Optional(topic.id) : nil)
            .listRowSeparator(.hidden)
            .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 10))
            .listRowBackground(store.selection.contains(topic.key) ? Palette.ink.opacity(0.04) : Palette.canvas)
            // Delete acts at once, so it needs its button: a full swipe never deletes by accident.
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                Button("Delete", systemImage: "trash", role: .destructive) {
                    Task { await workspace.delete(topic.session) }
                }
                Button("Archive", systemImage: "archivebox") {
                    Task { await workspace.setArchived([topic], archived: true) }
                }
                .tint(Palette.muted)
            }
            .swipeActions(edge: .leading) {
                Button(topic.pinned ? "Unpin" : "Pin", systemImage: topic.pinned ? "pin.slash" : "pin") {
                    Task { await workspace.setPinned(topic, !topic.pinned) }
                }
                .tint(Palette.brand)
            }
            .contextMenu {
                TopicActions(topic: topic, workspace: workspace, renaming: $renaming, pendingDelete: $pendingDelete) {
                    toggle(topic)
                }
            }
        }
    }

    private func toggle(_ topic: Topic) {
        if store.selection.remove(topic.key) == nil { store.selection.insert(topic.key) }
    }

    // MARK: Header

    private func header(_ catalog: TopicCatalog) -> some View {
        @Bindable var store = store
        return VStack(spacing: 10) {
            if isSearching {
                SearchField(text: $store.query, focused: $searchFocused) {
                    store.query = ""
                    isSearching = false
                }
                .transition(.move(edge: .top).combined(with: .opacity))
            }
            TopicTabs(
                tabs: catalog.tabs(archived: store.showsArchive),
                scope: $store.scope
            ) {
                Menu("More actions", systemImage: "ellipsis") {
                    Button(store.showsArchive ? "Active" : "Archived", systemImage: store.showsArchive ? "arrow.left" : "archivebox") {
                        store.showsArchive.toggle()
                        store.selection = []
                    }
                }
            }
        }
        .padding(.horizontal, 20)
        .padding(.top, 4)
        .animation(.snappy, value: isSearching)
    }

    @ToolbarContentBuilder
    private func toolbar(_ catalog: TopicCatalog) -> some ToolbarContent {
        ToolbarItem(placement: .topBarLeading) {
            Button {
                store.scope = .all
                store.showsArchive = false
                store.selection = []
            } label: {
                BrandMark().frame(width: 26, height: 26)
            }
            .accessibilityLabel("Home")
        }
        .sharedBackgroundVisibility(.visible)
        if !catalog.live.isEmpty {
            ToolbarItem(placement: .topBarTrailing) {
                Button { showsActive = true } label: {
                    HStack(spacing: 6) {
                        Circle().fill(Palette.muted.opacity(0.7)).frame(width: 6, height: 6)
                        Text("\(catalog.live.count)").monospacedDigit()
                    }
                    .font(.subheadline.weight(.medium))
                    .padding(.horizontal, 4)
                }
                .accessibilityLabel("Active topics: \(catalog.live.count)")
            }
            ToolbarSpacer(.fixed, placement: .topBarTrailing)
        }
        ToolbarItemGroup(placement: .topBarTrailing) {
            Button("New topic", systemImage: "square.and.pencil") {
                Task { await workspace.newChat() }
            }
            .disabled(!workspace.isConnected || workspace.isCreatingChat)
            Menu("More", systemImage: "ellipsis") {
                Button("Search", systemImage: "magnifyingglass") {
                    isSearching = true
                    searchFocused = true
                }
                Divider()
                Button("Settings", systemImage: "gearshape") { showsSettings = true }
                Button("Switch host", systemImage: "laptopcomputer") { confirmsSignOut = true }
            }
        }
    }

    // MARK: Empty states

    @ViewBuilder
    private func emptyState(_ catalog: TopicCatalog) -> some View {
        switch store.phase {
        case .loading where store.sessions.isEmpty:
            ProgressView()
        case .failed(let reason):
            ContentUnavailableView {
                Label("Couldn't load topics", systemImage: "wifi.exclamationmark")
            } description: {
                Text(reason)
            } actions: {
                Button("Try Again") { Task { await store.load() } }
                    .buttonStyle(.glass)
            }
        case .loaded where store.showsArchive:
            if catalog.archived(in: store.scope, matching: store.query).isEmpty {
                QuietEmpty(text: store.query.isEmpty ? "No archived sessions" : "No matches")
            }
        case .loaded where catalog.open.isEmpty:
            VStack(spacing: 14) {
                QuietEmpty(text: "No active sessions")
                Button {
                    Task { await workspace.newChat() }
                } label: {
                    Label("New topic", systemImage: "square.and.pencil")
                        .font(.subheadline.weight(.medium))
                        .padding(.horizontal, 6)
                }
                .buttonStyle(.glass)
                .disabled(!workspace.isConnected)
            }
        case .loaded where catalog.sections(in: store.scope, matching: store.query).isEmpty
            && (store.scope != .all || catalog.live(matching: store.query).isEmpty):
            QuietEmpty(text: "No matches")
        default:
            EmptyView()
        }
    }
}
