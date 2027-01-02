import SwiftUI

/// The styles a person picks from, the WebUI's Appearance styles. Each is a preset: it composes a
/// complete `Theme`, and people pick presets, never the parts. Like the WebUI, which keeps the choice
/// in the browser, the app keeps it on the device.
public enum ThemePreset: String, CaseIterable, Identifiable, Sendable {
    case `default`, paper, sunset

    /// The key the first styles were saved under, so a chosen style survives updates.
    public static let storageKey = "nanobot.themeStyle"

    public var id: String { rawValue }

    public var title: String {
        switch self {
        case .default: "Default"
        case .paper: "Paper"
        case .sunset: "Sunset"
        }
    }

    public var theme: Theme {
        switch self {
        case .default: Theme(colors: .neutral, scene: nil, surfaces: .plain)
        case .paper: Theme(colors: .warm, scene: .paper, surfaces: .frosted)
        case .sunset: Theme(colors: .warm, scene: .sunset, surfaces: .frosted)
        }
    }
}

/// A complete look, composed of parts: the colours, the scene behind the window, and what lists sit
/// on over it.
public struct Theme: Equatable, Sendable {
    public var colors: ThemeColors
    /// The picture behind the window; nil keeps the plain canvas.
    public var scene: ThemeScene?
    public var surfaces: ThemeSurfaces
}

/// The colours a theme sets.
public struct ThemeColors: Equatable, Sendable {
    public var canvas: Color
    /// The person's own messages.
    public var userBubble: Color
    /// The send button.
    public var accent: Color
    /// The send button's arrow.
    public var onAccent: Color

    public static let neutral = ThemeColors(
        canvas: Palette.canvas, userBubble: Palette.userBubble, accent: Palette.brand, onAccent: .white
    )

    /// The WebUI's styled tokens: `--background`, `--style-message` and `--style-accent`. Its send arrow
    /// takes the background's colour, dark on the lighter orange at dusk.
    public static let warm = ThemeColors(
        canvas: Color(light: 0xFCFAF8, dark: 0x1F1F1F),
        userBubble: Color(light: 0xF8EDE0, dark: 0x39332F),
        accent: Color(light: 0xB5470C, dark: 0xEF9847),
        onAccent: Color(light: 0xFCFAF8, dark: 0x1F1F1F)
    )
}

/// What lists sit on.
public enum ThemeSurfaces: Equatable, Sendable {
    /// The canvas itself: plain rows with headers above them.
    case plain
    /// Frosted cards over the scene, each holding its own header.
    case frosted
}

extension EnvironmentValues {
    @Entry public var theme: Theme = ThemePreset.default.theme
}

/// A list row's surface: the canvas under plain surfaces, a translucent card over a scene. The card
/// turns solid under Reduce Transparency and Increase Contrast, as the WebUI's glass does.
public struct SurfaceBackground: View {
    private let highlighted: Bool
    @Environment(\.theme) private var theme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    /// The colour of `--liquid-glass-surface-bg`, but no blur under it: each row draws its own background,
    /// and a blur that ends at the row's edges leaves a step in the card at every one of them. It covers
    /// a little more than the WebUI's instead, so that the scene stays quiet behind the text.
    private static let frost = Color(light: 0xFFFFFF, dark: 0x262626)

    public init(highlighted: Bool = false) {
        self.highlighted = highlighted
    }

    public var body: some View {
        switch theme.surfaces {
        case .frosted:
            let solid = reduceTransparency || contrast == .increased
            ZStack {
                Self.frost.opacity(solid ? 1 : 0.86)
                if highlighted { Palette.ink.opacity(0.06) }
            }
        case .plain:
            if highlighted {
                Palette.ink.opacity(0.04)
            } else {
                theme.colors.canvas
            }
        }
    }
}
