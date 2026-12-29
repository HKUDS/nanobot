import NanobotDesign
import NanobotModel
import NanobotProtocol
import SwiftUI

/// The composer's buttons for how the topic runs. Each is as tall and at least as wide as a finger,
/// though it draws smaller.
private struct ControlLabel: View {
    var symbol: String?
    var text: String?
    var tint: Color = .secondary
    /// Set apart from the next one by its padding alone.
    var spacing: CGFloat = 8

    var body: some View {
        HStack(spacing: 4) {
            if let symbol {
                Image(systemName: symbol)
                    .font(.system(size: text == nil ? 16 : 13, weight: .medium))
                    .contentTransition(.symbolEffect(.replace))
            }
            if let text {
                Text(text)
                    .font(.footnote.weight(.medium))
                    .lineLimit(1)
                    .truncationMode(.middle)
                    .contentTransition(.opacity)
            }
        }
        .foregroundStyle(tint)
        .padding(.horizontal, text == nil ? 0 : spacing)
        .frame(minWidth: text == nil ? 40 : 44, minHeight: 44)
        .contentShape(.rect)
    }
}

/// A row in a menu: checked if it's the one in use, with a line on what it does.
private struct MenuChoice: View {
    let title: String
    let detail: String?
    let isSelected: Bool
    let select: () -> Void

    var body: some View {
        Toggle(isOn: Binding { isSelected } set: { _ in if !isSelected { select() } }) {
            Text(title)
            if let detail { Text(detail) }
        }
    }
}

/// The model the topic's next turn runs on.
struct ModelMenu: View {
    let settings: TopicSettings
    let fallbackName: String?

    var body: some View {
        let current = settings.preset
        // Until the presets are in there is nothing to pick from, only the gateway's model to show.
        let title = current?.title ?? fallbackName.map(ModelPreset.shortName) ?? "Model"
        Menu {
            Section("Model") {
                ForEach(settings.presets) { preset in
                    MenuChoice(
                        title: preset.title, detail: preset.modelName == preset.title ? nil : preset.modelName,
                        isSelected: preset.name == current?.name
                    ) {
                        Task { await settings.selectPreset(preset.name) }
                    }
                }
            }
        } label: {
            ControlLabel(text: title)
                .opacity(settings.switching == nil ? 1 : 0.5)
        }
        .menuOrder(.fixed)
        .disabled(current == nil || settings.switching != nil)
        .accessibilityLabel("Model")
        .accessibilityValue(title)
        .accessibilityIdentifier("model")
    }
}

/// How much the model thinks before it answers.
struct ThinkingMenu: View {
    let settings: TopicSettings

    var body: some View {
        if let thinking = settings.thinking {
            let name = thinking.name(of: thinking.selected)
            Menu {
                Section("Thinking") {
                    ForEach(thinking.values, id: \.self) { value in
                        MenuChoice(
                            title: thinking.name(of: value), detail: thinking.help(for: value),
                            isSelected: value == thinking.selected
                        ) {
                            settings.selectThinking(value)
                        }
                    }
                }
            } label: {
                ControlLabel(symbol: "brain", text: name)
            }
            .menuOrder(.fixed)
            .disabled(!thinking.canChange)
            .accessibilityLabel("Thinking")
            .accessibilityValue(name)
            .accessibilityIdentifier("thinking")
        }
    }
}

/// What the agent's tools may touch. Orange while that's the whole machine.
struct AccessMenu: View {
    let settings: TopicSettings
    let isWorking: Bool

    var body: some View {
        if let access = settings.access {
            Menu {
                Section("Access") {
                    ForEach(AccessMode.allCases, id: \.self) { mode in
                        MenuChoice(title: mode.title, detail: mode.detail, isSelected: mode == access) {
                            Task { await settings.selectAccess(mode) }
                        }
                    }
                }
                // The gateway holds a turn to the access it started with.
                .disabled(isWorking)
                if isWorking {
                    Section { Text("Can change once nanobot has finished") }
                }
            } label: {
                ControlLabel(
                    symbol: access == .full ? "lock.open" : "lock",
                    tint: access == .full ? Palette.brandDeep : .secondary)
                    .opacity(settings.isChangingAccess ? 0.5 : 1)
            }
            .menuOrder(.fixed)
            .disabled(settings.isChangingAccess)
            .accessibilityLabel("Access")
            .accessibilityValue(access.title)
            .accessibilityIdentifier("access")
        }
    }
}

extension AccessMode {
    var title: String {
        switch self {
        case .restricted: "Workspace only"
        case .full: "Full access"
        }
    }

    var detail: String {
        switch self {
        case .restricted: "Read and edit only this directory; skills and memory stay read-only."
        case .full: "Access any directory and run commands on this machine."
        }
    }
}

/// A ring that fills with the model's context. Tapped, it says how much that is.
struct ContextMeter: View {
    let context: ContextUsage
    @State private var showsDetails = false
    @ScaledMetric(relativeTo: .footnote) private var size = 17

    var body: some View {
        Button {
            showsDetails = true
        } label: {
            ContextRing(context: context)
                .frame(width: size, height: size)
                .frame(minWidth: 40, minHeight: 44)
                .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityLabel("Context")
        .accessibilityValue(context.percentage)
        .accessibilityIdentifier("context")
        .popover(isPresented: $showsDetails) {
            ContextDetails(context: context).presentationCompactAdaptation(.popover)
        }
    }
}

private struct ContextRing: View {
    let context: ContextUsage

    var body: some View {
        ZStack {
            Circle().stroke(context.tint.opacity(0.25), lineWidth: 2)
            Circle()
                .trim(from: 0, to: context.fraction)
                .stroke(context.tint, style: StrokeStyle(lineWidth: 2, lineCap: .round))
                .rotationEffect(.degrees(-90))
        }
        .animation(.smooth, value: context.fraction)
    }
}

private struct ContextDetails: View {
    let context: ContextUsage

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text("Context").font(.headline)
                Spacer(minLength: 24)
                Text(context.percentage).font(.headline.monospacedDigit()).foregroundStyle(context.tint)
            }
            ProgressView(value: context.fraction).tint(context.tint)
            Text("\(context.isEstimate ? "About " : "")\(context.tokens.formatted()) of \(context.window.formatted()) tokens")
                .font(.footnote.monospacedDigit())
                .foregroundStyle(.secondary)
        }
        .padding(16)
        .frame(minWidth: 240)
        .accessibilityElement(children: .combine)
    }
}

extension ContextUsage {
    var percentage: String { "\(isEstimate ? "≈" : "")\(Int((fraction * 100).rounded()))%" }

    /// The WebUI's thresholds.
    var tint: Color {
        switch (fraction * 100).rounded() {
        case 90...: Palette.danger
        case 75...: Palette.waiting
        default: .secondary
        }
    }
}
