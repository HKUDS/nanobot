import Combine
import SwiftUI

/// A theme's scene: the picture behind the whole window. The window draws it once, so moving between
/// screens never swaps pictures; each screen only chooses how it sees it, through a `SceneLens`.
///
/// The scenes keep the WebUI's look and artwork (`webui/src/styles/theme-styles.css`), arranged for a
/// phone rather than copied rule by rule.
public enum ThemeScene: Equatable, Sendable {
    case paper
    case sunset

    /// How far down the screen the overview's first card starts, leaving the sky and Sunset's sun in view.
    public var horizon: Double { 0.3 }

    /// How strongly the film grain shows. The veil over a topic halves it, as the WebUI does there.
    var grain: Double { self == .paper ? 0.141375 : 0.125125 }
}

/// How a screen sees the scene behind it.
public enum SceneLens: Sendable {
    /// The whole scene, as the overview shows it. An iPad sidebar shows it through the system's glass.
    case open
    /// A topic's messages: the scene under a veil, at the WebUI's reading strength.
    case reading
    /// Settings: the scene under a light veil.
    case page
}

extension View {
    /// Paints the theme's scene once, behind every column of the split view this column belongs to.
    /// Screens then choose only how they see it, so opening a topic slides it over the same picture.
    /// `slow` halves the scene's speed and frame rate, for while a topic is open.
    public func themeScene(slow: Bool) -> some View {
        containerBackground(for: .navigationSplitView) { SceneBackdrop(slow: slow).ignoresSafeArea() }
    }

    /// How this screen sees the window's scene. The screen paints only its veil, so the scene stays one
    /// picture while screens slide over it.
    public func sceneLens(_ lens: SceneLens) -> some View {
        containerBackground(for: .navigation) { SceneVeil(lens: lens) }
    }
}

/// The theme's canvas and scene. The split view draws the moving one (`themeScene`); a sheet or a
/// swatch draws its own still.
///
/// The scene holds still under Reduce Motion, Reduce Transparency, Increase Contrast and Low Power
/// Mode, and pauses while the app isn't active.
public struct SceneBackdrop: View {
    private let still: Bool
    private let slow: Bool
    private let upright: Bool
    @Environment(\.theme) private var theme
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast
    @Environment(\.scenePhase) private var phase
    @State private var clock = SceneClock()
    @State private var lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled

    /// `upright` keeps the composition for a phone held upright however short the backdrop gets, for a
    /// sheet that is dragged between heights.
    public init(still: Bool = false, slow: Bool = false, upright: Bool = false) {
        self.still = still
        self.slow = slow
        self.upright = upright
    }

    public var body: some View {
        ZStack {
            theme.colors.canvas
            if let scene = theme.scene {
                GeometryReader { proxy in
                    let stage = Stage(size: proxy.size, dark: scheme == .dark, upright: upright, motion: motion)
                    switch scene {
                    case .paper: PaperScene(stage: stage)
                    case .sunset: SunsetScene(stage: stage)
                    }
                }
                if !calm { FilmGrain(opacity: scene.grain) }
            }
        }
        .onChange(of: rate, initial: true) { clock.setRate(rate) }
        .onReceive(NotificationCenter.default.publisher(for: .NSProcessInfoPowerStateDidChange).receive(on: DispatchQueue.main)) { _ in
            lowPower = ProcessInfo.processInfo.isLowPowerModeEnabled
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }

    /// The scene's time stops with its picture while the app isn't active, so it resumes where it was.
    private var rate: Double {
        guard phase == .active else { return 0 }
        return slow ? 0.5 : 1
    }

    private var calm: Bool { reduceTransparency || contrast == .increased }

    private var motion: SceneMotion? {
        guard !still, !reduceMotion, !calm, !lowPower else { return nil }
        return SceneMotion(clock: clock, slow: slow, paused: phase != .active)
    }
}

/// The WebUI's fine grain over a scene, still while the scene moves.
private struct FilmGrain: View {
    let opacity: Double
    @Environment(\.displayScale) private var scale

    var body: some View {
        // Close to one texture pixel for each of the screen's.
        if let tile = ThemeArt.tile("film-grain", points: scale > 2.5 ? 144 : 192) {
            Image(uiImage: tile)
                .resizable(resizingMode: .tile)
                .blendMode(.overlay)
                .opacity(opacity)
        }
    }
}

/// What a lens lays over the scene.
struct SceneVeil: View {
    let lens: SceneLens
    @Environment(\.theme) private var theme
    @Environment(\.colorScheme) private var scheme
    @Environment(\.accessibilityReduceTransparency) private var reduceTransparency
    @Environment(\.colorSchemeContrast) private var contrast

    var body: some View {
        if let scene = theme.scene {
            GeometryReader { proxy in
                veil(scene, phone: proxy.size.width < 640)
            }
            .ignoresSafeArea()
        } else {
            // Without a scene each screen carries its own canvas, so its rows and the space around them
            // dim as one while another screen slides over.
            theme.colors.canvas.ignoresSafeArea()
        }
    }

    @ViewBuilder
    private func veil(_ scene: ThemeScene, phone: Bool) -> some View {
        switch (lens, scene) {
        case (.open, _):
            Color.clear
        case (.reading, _) where reduceTransparency || contrast == .increased:
            // Messages keep to the plain canvas, as the WebUI's reading view does.
            theme.colors.canvas
        case (.reading, .paper):
            theme.colors.canvas.opacity(phone ? 0.5 : 0.56)
        case (.reading, .sunset):
            // The WebUI's reading sky under the picture at 44% (34% at dusk), the picture faded by
            // `linear-gradient(to top, #0008, black 28%, #000b 75%)`.
            let dark = scheme == .dark
            let shown = dark ? 0.34 : 0.44
            LinearGradient(
                colors: dark ? [Color(rgba: 0x1D1E_21FF), Color(rgba: 0x2521_20FF)]
                    : [Color(rgba: 0xEEF3_F8FF), Color(rgba: 0xFFF1_DFFF)],
                startPoint: .top, endPoint: .bottom
            )
            .mask(LinearGradient(stops: [
                .init(color: .black.opacity(1 - shown * 0.733), location: 0),
                .init(color: .black.opacity(1 - shown * 0.733), location: 0.25),
                .init(color: .black.opacity(1 - shown), location: 0.72),
                .init(color: .black.opacity(1 - shown * 0.533), location: 1),
            ], startPoint: .top, endPoint: .bottom))
        case (.page, .paper):
            theme.colors.canvas.opacity(0.1)
        case (.page, .sunset):
            theme.colors.canvas.opacity(0.55)
        }
    }
}

/// Where a scene is drawn.
struct Stage {
    let size: CGSize
    let dark: Bool
    /// Keeps the upright phone composition at any height.
    let upright: Bool
    /// Nil holds the scene still.
    let motion: SceneMotion?

    /// The stylesheet's phone rules: `max-width: 639px` and `max-aspect-ratio: 9/10`.
    var phone: Bool { size.width < 640 }
    var portrait: Bool { phone && (upright || size.width <= size.height * 0.9) }
}

/// What a moving scene runs on: its clock, whether it's slowed, and whether it's paused.
struct SceneMotion {
    let clock: SceneClock
    let slow: Bool
    let paused: Bool

    /// How often the scene's layers redraw: slowed, they also redraw half as often.
    var interval: Double { slow ? 1.0 / 15 : 1.0 / 30 }
}

/// The layers of a scene that move, redrawn at the scene's pace. Still layers stay outside it.
struct Moving<Content: View>: View {
    let motion: SceneMotion
    @ViewBuilder let content: (TimeInterval) -> Content

    init(_ motion: SceneMotion, @ViewBuilder content: @escaping (TimeInterval) -> Content) {
        self.motion = motion
        self.content = content
    }

    var body: some View {
        TimelineView(.animation(minimumInterval: motion.interval, paused: motion.paused)) { context in
            content(motion.clock.time(at: context.date))
        }
    }
}

/// A scene's own time, in seconds. It can run slower or stop, and a new speed picks up where the old
/// one left off, so the picture never jumps.
@MainActor
final class SceneClock {
    private var anchor: Date
    private var start: TimeInterval
    private(set) var rate = 1.0

    init(now: Date = .now) {
        anchor = now
        start = now.timeIntervalSinceReferenceDate
    }

    func time(at date: Date) -> TimeInterval {
        start + date.timeIntervalSince(anchor) * rate
    }

    func setRate(_ rate: Double, at date: Date = .now) {
        guard rate != self.rate else { return }
        start = time(at: date)
        anchor = date
        self.rate = rate
    }
}
