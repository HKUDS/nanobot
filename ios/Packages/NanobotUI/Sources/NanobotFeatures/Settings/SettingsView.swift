import NanobotDesign
import NanobotModel
import SwiftUI

struct SettingsView: View {
    let workspace: Workspace
    let signOut: () -> Void
    @Environment(\.dismiss) private var dismiss
    @State private var confirmsSignOut = false
    @AppStorage(ThemePreset.storageKey) private var preset: ThemePreset = .default

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    HStack(spacing: 14) {
                        BrandMark()
                            .frame(width: 34, height: 34)
                            .padding(9)
                            .background(Palette.brand.opacity(0.12), in: .rect(cornerRadius: 14, style: .continuous))
                        VStack(alignment: .leading, spacing: 2) {
                            Text("nanobot").font(.title3.bold())
                            Text(workspace.gateway.host)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                        }
                    }
                    .padding(.vertical, 4)
                }
                .listRowBackground(surface)

                Section {
                    StylePicker(selection: $preset)
                } header: {
                    Text("Style")
                } footer: {
                    Text("Applies to this device.")
                }
                .listRowBackground(surface)

                Section("Gateway") {
                    LabeledContent("Status") { StatusLabel(status: workspace.status) }
                    LabeledContent("Default model", value: workspace.defaultModelName ?? "Not reported")
                    LabeledContent("Slash commands", value: "\(workspace.commands.count)")
                }
                .listRowBackground(surface)

                Section {
                    LabeledContent("Version", value: Self.version)
                } header: {
                    Text("About")
                } footer: {
                    Text("Agent settings, tools, and model presets are managed on the gateway, from the WebUI or the config file.")
                }
                .listRowBackground(surface)

                Section {
                    Button(workspace.isDemo ? "Leave Demo" : "Sign Out", role: .destructive) {
                        if workspace.isDemo { leave() } else { confirmsSignOut = true }
                    }
                    .frame(maxWidth: .infinity)
                } footer: {
                    Text(
                        workspace.isDemo
                            ? "The demo's topics are made up, and nothing you write or attach leaves this device."
                            : "Signing out forgets how to sign in on this device. Your topics stay on the gateway.")
                }
                .listRowBackground(surface)
            }
            .scrollContentBackground(.hidden)
            .sceneLens(.page)
            .navigationTitle("Settings")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) {
                    Button(role: .close) { dismiss() }
                }
            }
            .confirmationDialog("Sign out of this gateway?", isPresented: $confirmsSignOut, titleVisibility: .visible) {
                Button("Sign Out", role: .destructive, action: leave)
            }
        }
        .presentationDetents([.medium, .large])
        // A sheet is its own layer, so it holds its own still of the scene.
        .presentationBackground { SceneBackdrop(still: true, upright: true) }
    }

    private func leave() {
        dismiss()
        signOut()
    }

    /// Frosted rows over a scene; the system's rows on a plain canvas.
    private var surface: SurfaceBackground? {
        preset.theme.surfaces == .frosted ? SurfaceBackground() : nil
    }

    private static var version: String {
        let info = Bundle.main.infoDictionary
        let short = info?["CFBundleShortVersionString"] as? String ?? "–"
        let build = info?["CFBundleVersion"] as? String
        return build.map { "\(short) (\($0))" } ?? short
    }
}

struct StatusLabel: View {
    let status: ConnectionStatus

    var body: some View {
        HStack(spacing: 6) {
            Circle().fill(color).frame(width: 8, height: 8)
            Text(text)
        }
    }

    private var text: String {
        switch status {
        case .connected: "Connected"
        case .connecting: "Connecting"
        case .reconnecting: "Reconnecting"
        case .failed: "Disconnected"
        }
    }

    private var color: Color {
        switch status {
        case .connected: Palette.success
        case .connecting, .reconnecting: Palette.brand
        case .failed: Palette.danger
        }
    }
}
