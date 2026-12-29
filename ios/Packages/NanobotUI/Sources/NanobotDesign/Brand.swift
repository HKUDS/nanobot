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
