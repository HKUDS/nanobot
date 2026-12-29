import NanobotDesign
import NanobotModel
import SwiftUI

/// The glass message bar. Its button sends, or stops the running turn when there is no draft.
struct Composer: View {
    @Bindable var store: ChatStore
    let isConnected: Bool
    @FocusState private var focused: Bool
    @Environment(\.theme) private var theme

    private var showsStop: Bool { store.transcript.isWorking && !store.hasDraft }

    var body: some View {
        VStack(spacing: 8) {
            let suggestions = store.suggestions
            if !suggestions.isEmpty {
                CommandSuggestions(commands: suggestions) { command in
                    store.draft = command.command + (command.acceptsArguments ? " " : "")
                }
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
            VStack(spacing: 0) {
                if !store.attachments.isEmpty {
                    AttachmentTray(attachments: store.attachments, remove: store.detach)
                        .transition(.opacity)
                }
                messageBar
            }
            .glassEffect(.regular, in: .rect(cornerRadius: 24, style: .continuous))
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 6)
        .frame(maxWidth: 760)
        .animation(.snappy, value: store.suggestions.map(\.command))
        .animation(.snappy, value: store.attachments)
        .animation(.snappy, value: showsStop)
    }

    private var messageBar: some View {
        HStack(alignment: .bottom, spacing: 0) {
            AttachmentButton(store: store)
            TextField("Message nanobot", text: $store.draft, axis: .vertical)
                .lineLimit(1...6)
                .focused($focused)
                .accessibilityIdentifier("composer")
                .padding(.vertical, 11)
                .padding(.trailing, 8)
            Button {
                showsStop ? store.stop() : store.send()
            } label: {
                Image(systemName: showsStop ? "stop.fill" : "arrow.up")
                    .font(.system(size: showsStop ? 13 : 16, weight: .bold))
                    // Stop is tinted with the text colour, so its glyph takes the background's.
                    .foregroundStyle(showsStop ? Color(uiColor: .systemBackground) : theme.colors.onAccent)
                    .frame(width: 18, height: 18)
                    .contentTransition(.symbolEffect(.replace))
            }
            .accessibilityLabel(showsStop ? "Stop" : "Send")
            .buttonStyle(.glassProminent)
            .buttonBorderShape(.circle)
            .tint(showsStop ? Color.primary : theme.colors.accent)
            .disabled(!isConnected || (!showsStop && (!store.hasDraft || store.isPreparing)))
            // As tall as one line of the field, so it centres there and stays at the bottom as text grows.
            .frame(width: 44, height: 44)
        }
    }
}

struct CommandSuggestions: View {
    let commands: [SlashCommand]
    let choose: (SlashCommand) -> Void

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 2) {
                ForEach(commands) { command in
                    Button {
                        choose(command)
                    } label: {
                        HStack(alignment: .firstTextBaseline, spacing: 10) {
                            Text(command.command)
                                .font(.system(.subheadline, design: .monospaced).weight(.semibold))
                                .foregroundStyle(Palette.brandDeep)
                            if !command.argumentHint.isEmpty {
                                Text(command.argumentHint)
                                    .font(.system(.caption, design: .monospaced))
                                    .foregroundStyle(.tertiary)
                            }
                            Text(command.description.isEmpty ? command.title : command.description)
                                .font(.subheadline)
                                .foregroundStyle(.secondary)
                                .lineLimit(1)
                            Spacer(minLength: 0)
                        }
                        .padding(.horizontal, 14)
                        .padding(.vertical, 10)
                        .contentShape(.rect)
                    }
                    .buttonStyle(.plain)
                }
            }
            .padding(.vertical, 6)
        }
        .scrollBounceBehavior(.basedOnSize)
        .frame(maxHeight: 220)
        .fixedSize(horizontal: false, vertical: true)
        .glassEffect(.regular, in: .rect(cornerRadius: 20, style: .continuous))
    }
}
