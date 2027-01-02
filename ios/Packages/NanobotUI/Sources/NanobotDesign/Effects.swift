import SwiftUI

extension View {
    /// A light sweep across live text such as "Thinking"; still when Reduce Motion is on.
    public func shimmer(_ active: Bool = true) -> some View {
        modifier(Shimmer(active: active))
    }

    /// Fades in only after a moment, for signs of waiting: when the wait is short, they'd only flicker.
    public func appearsLate() -> some View { modifier(AppearsLate()) }

    /// Raised card on the canvas: soft fill, hairline border, continuous corners.
    public func card(padding: CGFloat = 12, cornerRadius: CGFloat = 16) -> some View {
        self
            .padding(padding)
            .background(Palette.card, in: .rect(cornerRadius: cornerRadius, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: cornerRadius, style: .continuous)
                    .strokeBorder(Palette.hairline, lineWidth: 1)
            }
    }
}

extension AnyTransition {
    /// A disclosure's: the view opens down from its top edge, so whatever sits below moves with
    /// that edge. A fade alone shows the whole view at once, over its neighbours as they move.
    public static var reveal: AnyTransition {
        .modifier(active: Reveal(progress: 0), identity: Reveal(progress: 1)).combined(with: .opacity)
    }
}

private struct Reveal: ViewModifier, Animatable {
    var progress: CGFloat

    nonisolated var animatableData: CGFloat {
        get { progress }
        set { progress = newValue }
    }

    func body(content: Content) -> some View {
        RevealLayout(progress: progress) { content }.clipped()
    }
}

/// Lays its view out at full size from the top, and takes up only part of its height.
private struct RevealLayout: Layout {
    var progress: CGFloat

    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let view = subviews.first else { return .zero }
        let size = view.sizeThatFits(ProposedViewSize(width: proposal.width, height: nil))
        return CGSize(width: size.width, height: size.height * progress)
    }

    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(
            at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(width: bounds.width, height: nil))
    }
}

public struct AppearsLate: ViewModifier {
    public static let delay = Duration.milliseconds(350)
    @State private var isShown = false

    public func body(content: Content) -> some View {
        content
            .opacity(isShown ? 1 : 0)
            .onAppear {
                withAnimation(.easeOut(duration: 0.25).delay(Self.delay / .seconds(1))) { isShown = true }
            }
    }
}

struct Shimmer: ViewModifier {
    var active: Bool
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    func body(content: Content) -> some View {
        if active && !reduceMotion {
            // Driven by the clock, not a repeating animation, so it survives lazy-stack reuse.
            TimelineView(.animation) { context in
                let period = 1.8
                let phase = context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: period) / period
                content.mask {
                    GeometryReader { proxy in
                        let width = proxy.size.width
                        LinearGradient(
                            stops: [
                                .init(color: .black.opacity(0.4), location: 0.35),
                                .init(color: .black, location: 0.5),
                                .init(color: .black.opacity(0.4), location: 0.65),
                            ],
                            startPoint: .leading, endPoint: .trailing
                        )
                        .frame(width: width * 3)
                        .offset(x: -width * 2 + phase * width * 2)
                    }
                }
            }
        } else {
            content
        }
    }
}

/// A dot with a soft expanding halo: "something is running here".
public struct PulseDot: View {
    private let color: Color
    private let size: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(color: Color = Palette.brand, size: CGFloat = 8) {
        self.color = color
        self.size = size
    }

    public var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: reduceMotion)) { context in
            let period = 1.4
            let phase = reduceMotion ? 0 : context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: period) / period
            ZStack {
                Circle()
                    .fill(color.opacity(0.35 * (1 - phase)))
                    .frame(width: size * (1 + 1.4 * phase), height: size * (1 + 1.4 * phase))
                Circle().fill(color).frame(width: size, height: size)
            }
        }
        .frame(width: size * 2.4, height: size * 2.4)
        .accessibilityHidden(true)
    }
}

/// GitHub-style five-block change bar.
public struct DiffBar: View {
    private let added: Int
    private let deleted: Int

    public init(added: Int, deleted: Int) {
        self.added = added
        self.deleted = deleted
    }

    public var body: some View {
        let total = added + deleted
        let green = total == 0 ? 0 : Int((Double(added) / Double(total) * 5).rounded())
        let red = total == 0 ? 0 : min(5 - green, Int((Double(deleted) / Double(total) * 5).rounded()))
        HStack(spacing: 1.5) {
            ForEach(0..<5, id: \.self) { index in
                RoundedRectangle(cornerRadius: 1.5, style: .continuous)
                    .fill(index < green ? Palette.success : index < green + red ? Palette.danger : Palette.hairline)
                    .frame(width: 6, height: 6)
            }
        }
        .accessibilityHidden(true)
    }
}

/// A compact glass capsule for connection and similar status.
public struct StatusPill: View {
    private let text: String
    private let systemImage: String?
    private let tint: Color
    private let isBusy: Bool

    public init(_ text: String, systemImage: String? = nil, tint: Color = .secondary, isBusy: Bool = false) {
        self.text = text
        self.systemImage = systemImage
        self.tint = tint
        self.isBusy = isBusy
    }

    public var body: some View {
        HStack(spacing: 7) {
            if isBusy {
                ProgressView().controlSize(.mini)
            } else if let systemImage {
                Image(systemName: systemImage).foregroundStyle(tint)
            }
            Text(text).lineLimit(1)
        }
        .font(.footnote.weight(.medium))
        .padding(.horizontal, 14)
        .padding(.vertical, 8)
        .glassEffect(.regular, in: .capsule)
        .accessibilityElement(children: .combine)
    }
}
