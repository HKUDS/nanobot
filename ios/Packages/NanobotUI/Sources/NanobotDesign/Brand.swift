import SwiftUI

/// The orange cat, from `webui/public/brand`, with its night variant in dark mode.
public struct BrandMark: View {
    public init() {}

    public var body: some View {
        Image("BrandMark", bundle: .module)
            .resizable()
            .scaledToFit()
            .accessibilityHidden(true)
    }
}

/// The cat on a solid disc with a soft shadow, as the WebUI's top bar has it. Not on the bar's glass:
/// glass draws a rim that is dark at the sides and fades out above and below, and around a disc this
/// small that reads as an oval.
public struct BrandButtonStyle: ButtonStyle {
    /// At night as light as the bar's glass beside it.
    private static let disc = Color(light: 0xFFFFFF, dark: 0x363636)

    public init() {}

    public func makeBody(configuration: Configuration) -> some View {
        BrandMark()
            .frame(width: 26, height: 26)
            .frame(width: 44, height: 44)
            // Drawn as a picture: an iPad's sidebar turns a plain fill in its bar nearly black at night.
            .background { Circle().fill(Self.disc).drawingGroup() }
            .shadow(color: .black.opacity(0.1), radius: 8, y: 3)
            .contentShape(.circle)
            .scaleEffect(configuration.isPressed ? 0.94 : 1)
            .animation(.snappy(duration: 0.2), value: configuration.isPressed)
    }
}

/// Warm full-screen gradient for first-run and empty screens.
public struct WarmBackdrop: View {
    @Environment(\.colorScheme) private var colorScheme

    public init() {}

    public var body: some View {
        MeshGradient(
            width: 3, height: 3,
            points: [
                [0, 0], [0.5, 0], [1, 0],
                [0, 0.45], [0.62, 0.38], [1, 0.52],
                [0, 1], [0.48, 1], [1, 1],
            ],
            colors: (colorScheme == .dark ? Self.night : Self.day).map { Color(uiColor: UIColor(rgb: $0)) }
        )
        .ignoresSafeArea()
    }

    private static let day: [UInt32] = [
        0xFFF7EC, 0xFDE6C8, 0xFBD3A0,
        0xFFF9F2, 0xFCE8D0, 0xF8C690,
        0xFFFCF8, 0xFFF2E2, 0xF7D7B0,
    ]
    private static let night: [UInt32] = [
        0x1D1915, 0x281E15, 0x3A2715,
        0x1B1816, 0x2A2019, 0x4A2E15,
        0x191715, 0x211B16, 0x33241A,
    ]
}
