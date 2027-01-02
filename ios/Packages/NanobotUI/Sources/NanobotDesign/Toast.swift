import SwiftUI

/// A short-lived notice for a failure that needs no decision.
public struct ToastMessage: Sendable, Equatable, Identifiable {
    public let id = UUID()
    public var text: String

    public init(_ text: String) {
        self.text = text
    }
}

extension View {
    /// Shows `message` in a glass capsule at the top, dismissed after a few seconds or on tap.
    public func toast(_ message: Binding<ToastMessage?>) -> some View {
        modifier(ToastModifier(message: message))
    }
}

struct ToastModifier: ViewModifier {
    @Binding var message: ToastMessage?

    func body(content: Content) -> some View {
        content
            .overlay(alignment: .top) {
                if let current = message {
                    Label {
                        Text(current.text).multilineTextAlignment(.leading)
                    } icon: {
                        Image(systemName: "exclamationmark.triangle.fill")
                            .foregroundStyle(Palette.danger)
                    }
                    .font(.subheadline.weight(.medium))
                    .padding(.horizontal, 16)
                    .padding(.vertical, 11)
                    .glassEffect(.regular, in: .capsule)
                    .padding(.horizontal, 20)
                    .padding(.top, 6)
                    .transition(.move(edge: .top).combined(with: .opacity))
                    .onTapGesture { message = nil }
                    .task(id: current.id) {
                        try? await Task.sleep(for: .seconds(4))
                        if message?.id == current.id { message = nil }
                    }
                    .accessibilityAddTraits(.isStaticText)
                }
            }
            .animation(.snappy, value: message)
            .sensoryFeedback(trigger: message) { _, now in now == nil ? nil : .error }
    }
}
