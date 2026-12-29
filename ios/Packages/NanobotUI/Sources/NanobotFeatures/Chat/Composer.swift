import NanobotDesign
import NanobotModel
import SwiftUI

/// The glass message bar: the text on top, and one row of buttons under it that stays where it is as
/// the text grows. Its last button sends, or stops the running turn when there is no draft.
struct Composer: View {
    @Bindable var store: ChatStore
    let isConnected: Bool
    let defaultModelName: String?
    @FocusState private var focused: Bool

    private static let gapAboveKeyboard: CGFloat = 6
    /// The safe area only clears the home indicator. A thumb has to curl to reach the buttons right above
    /// it, and a tap that slips there swipes the app away, so without a keyboard they sit higher up.
    private static let gapAboveEdge: CGFloat = 20

    private var showsStop: Bool { store.isWorking && !store.hasDraft }
    private var canPress: Bool {
        isConnected && (showsStop || (store.hasDraft && !store.isPreparing && store.settings.switching == nil))
    }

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
                TextField("Message nanobot", text: $store.draft, axis: .vertical)
                    .lineLimit(1...6)
                    .focused($focused)
                    .accessibilityIdentifier("composer")
                    .padding(.horizontal, 16)
                    .padding(.top, 14)
                    .padding(.bottom, 6)
                buttons
            }
            .glassEffect(.regular, in: .rect(cornerRadius: 26, style: .continuous))
        }
        .padding(.horizontal, 12)
        .padding(.bottom, focused ? Self.gapAboveKeyboard : Self.gapAboveEdge)
        .frame(maxWidth: 760)
        .animation(.snappy, value: store.suggestions.map(\.command))
        .animation(.snappy, value: store.attachments)
        .animation(.snappy, value: showsStop)
        .animation(.snappy, value: focused)
        // A preset's levels are only a guess until its provider names them. Not `.task`, which iOS can
        // cancel for good while the screen is still coming in.
        .onChange(of: store.settings.preset?.name, initial: true) { Task { await store.settings.loadEfforts() } }
    }

    private var buttons: some View {
        HStack(spacing: 0) {
            AttachmentButton(store: store)
            Group {
                AccessMenu(settings: store.settings, isWorking: store.isWorking)
                if let context = store.context { ContextMeter(context: context) }
                Spacer(minLength: 0)
                ModelMenu(settings: store.settings, fallbackName: defaultModelName)
                ThinkingMenu(settings: store.settings).layoutPriority(1)
            }
            .disabled(!isConnected)
            Button {
                showsStop ? store.stop() : store.send()
            } label: {
                SendGlyph(showsStop: showsStop)
            }
            .accessibilityLabel(showsStop ? "Stop" : "Send")
            .buttonStyle(.plain)
            .disabled(!canPress)
        }
        // The row holds seven things on the narrowest phone; past this size their names stop growing.
        .dynamicTypeSize(...DynamicTypeSize.xxLarge)
        .padding(.horizontal, 4)
        .padding(.bottom, 4)
    }
}

/// The round button's face. The glass button styles take taps only on what they draw; this one takes
/// them on the whole 44 points around it.
private struct SendGlyph: View {
    let showsStop: Bool
    @Environment(\.theme) private var theme
    @Environment(\.isEnabled) private var isEnabled

    private var tint: Color { showsStop ? .primary : theme.colors.accent }
    // Stop is tinted with the text colour, so its glyph takes the background's.
    private var ink: Color { showsStop ? Color(uiColor: .systemBackground) : theme.colors.onAccent }

    var body: some View {
        Image(systemName: showsStop ? "stop.fill" : "arrow.up")
            .font(.system(size: showsStop ? 13 : 16, weight: .bold))
            .foregroundStyle(isEnabled ? AnyShapeStyle(ink) : AnyShapeStyle(.tertiary))
            .contentTransition(.symbolEffect(.replace))
            .frame(width: 34, height: 34)
            .background(isEnabled ? AnyShapeStyle(tint) : AnyShapeStyle(.quaternary), in: .circle)
            .glassEffect(.regular.interactive(isEnabled), in: .circle)
            .frame(width: 44, height: 44)
            .contentShape(.rect)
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
