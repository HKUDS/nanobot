import NanobotDesign
import NanobotModel
import NanobotProtocol
import SwiftUI

/// Above the composer while a turn that broke off waits for an answer: carry on, or leave it at that.
/// Sending a message instead leaves it too.
struct InterruptionNotice: View {
    let workspace: Workspace
    let chatId: String

    var body: some View {
        let recovery = workspace.sessions.interruption(in: chatId)
        ZStack {
            if let recovery {
                InterruptionCard(recovery: recovery, canAnswer: workspace.isConnected) { action in
                    Task { await workspace.answer(recovery, in: chatId, by: action) }
                }
                .id(recovery.recoveryId)
                .transition(.move(edge: .bottom).combined(with: .opacity))
            }
        }
        .animation(.snappy, value: recovery)
    }
}

private struct InterruptionCard: View {
    let recovery: RecoveryState
    let canAnswer: Bool
    let answer: (RecoveryAction) -> Void
    @State private var showsDetails = false
    @Environment(\.theme) private var theme

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: "exclamationmark.circle.fill")
                    .foregroundStyle(Palette.waiting)
                    .accessibilityHidden(true)
                VStack(alignment: .leading, spacing: 3) {
                    Text(recovery.title).font(.subheadline.weight(.medium))
                    if let explanation = recovery.explanation {
                        Text(explanation).font(.footnote).foregroundStyle(.secondary)
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            if showsDetails { details.transition(.opacity) }
            ViewThatFits(in: .horizontal) {
                HStack(spacing: 8) { buttons }
                VStack(alignment: .trailing, spacing: 8) { buttons }.frame(maxWidth: .infinity, alignment: .trailing)
            }
            .font(.subheadline.weight(.medium))
        }
        .padding(.horizontal, 16)
        .padding(.vertical, 12)
        .frame(maxWidth: .infinity, alignment: .leading)
        .glassEffect(.regular, in: .rect(cornerRadius: 26, style: .continuous))
        .padding(.horizontal, 12)
        .frame(maxWidth: 760)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("interruption")
    }

    @ViewBuilder
    private var buttons: some View {
        if !recovery.diagnostics.isEmpty {
            Button { withAnimation(.snappy) { showsDetails.toggle() } } label: {
                Text(showsDetails ? "Hide Details" : "Details")
                    .foregroundStyle(.secondary)
                    .frame(minHeight: 44)
                    .contentShape(.rect)
            }
            .buttonStyle(.plain)
        }
        Spacer(minLength: 0)
        Group {
            Button("Dismiss") { answer(.dismiss) }
                .buttonStyle(AnswerButtonStyle(ink: Palette.ink, fill: Palette.ink.opacity(0.08)))
            if recovery.allowsContinue {
                Button("Continue") { answer(.continue) }
                    .buttonStyle(AnswerButtonStyle(ink: theme.colors.onAccent, fill: theme.colors.accent))
            }
        }
        .disabled(!canAnswer)
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: 6) {
            ForEach(recovery.diagnostics, id: \.name) { name, value in
                VStack(alignment: .leading, spacing: 1) {
                    Text(name).font(.caption2.weight(.medium)).foregroundStyle(.secondary)
                    Text(value).font(.system(.caption, design: .monospaced)).textSelection(.enabled).lineLimit(6)
                }
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Palette.ink.opacity(0.05), in: .rect(cornerRadius: 12, style: .continuous))
    }
}

/// A capsule that takes taps on the whole 44 points around it.
private struct AnswerButtonStyle: ButtonStyle {
    let ink: Color
    let fill: Color
    @Environment(\.isEnabled) private var isEnabled

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .foregroundStyle(ink)
            .padding(.horizontal, 16)
            .frame(minHeight: 34)
            .background(fill, in: .capsule)
            .opacity(isEnabled ? configuration.isPressed ? 0.7 : 1 : 0.4)
            .frame(minHeight: 44)
            .contentShape(.rect)
    }
}
