import SwiftUI
import UIKit

/// nanobot's colors: the WebUI's tokens (`webui/src/styles/tokens.css`), warm paper by day and
/// neutral greys at night, with the brand orange kept for marks and live state.
public enum Palette {
    public static let brand = Color(light: 0xEF8E30, dark: 0xF4A949)
    public static let brandDeep = Color(light: 0xC6681B, dark: 0xF6B866)
    public static let teal = Color(light: 0x207781, dark: 0x91D6DE)
    public static let indigo = Color(light: 0x646CA4, dark: 0xC6C9E4)
    public static let success = Color(light: 0x1E8A4A, dark: 0x6FD39A)
    public static let danger = Color(light: 0xB91C1C, dark: 0xFCA5A5)
    /// A topic waiting on the user (`amber-500`).
    public static let waiting = Color(light: 0xF59E0B, dark: 0xFBBF24)

    /// `--background`.
    public static let canvas = Color(light: 0xFBFAF9, dark: 0x1F1F1F)
    /// `--foreground`.
    public static let ink = Color(light: 0x252528, dark: 0xDFDFDF)
    /// `--muted-foreground`.
    public static let muted = Color(light: 0x62626A, dark: 0xACACAC)
    /// `--card`: raised surfaces such as activity cards and menus.
    public static let card = Color(light: 0xFFFFFF, dark: 0x282828)
    /// `--muted`: recessed surfaces such as code and tool output.
    public static let inset = Color(light: 0xF2F0EE, dark: 0x2D2D2D)
    /// `--border`.
    public static let hairline = Color(light: 0xDAD7D2, dark: 0x3E3E3E)
    /// `bg-secondary/70` on the canvas, outlined by the border like the WebUI's message surface.
    public static let userBubble = Color(light: 0xF5F3F1, dark: 0x292929)
    /// Stands in for text on its way, on any surface.
    public static let placeholder = ink.opacity(0.17)
    public static let inlineCode = Color(light: 0xAD450B, dark: 0xF6C17D)

    /// Graph lanes follow the WebUI trajectory: brand, then teal, then indigo.
    public static func lane(_ index: Int) -> Color {
        [brand, teal, indigo, brandDeep][index % 4]
    }
}

extension Color {
    init(light: UInt32, dark: UInt32) {
        self.init(uiColor: UIColor { traits in
            UIColor(rgb: traits.userInterfaceStyle == .dark ? dark : light)
        })
    }
}

extension UIColor {
    convenience init(rgb: UInt32) {
        self.init(
            red: CGFloat((rgb >> 16) & 0xFF) / 255,
            green: CGFloat((rgb >> 8) & 0xFF) / 255,
            blue: CGFloat(rgb & 0xFF) / 255,
            alpha: 1
        )
    }
}
