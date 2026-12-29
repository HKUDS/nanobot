import SwiftUI

/// Paper: a warm sheet crossed by a light beam. When it moves, the beam and a glow drift over it and
/// two layers of leaf shadow sway in from the top right.
struct PaperScene: View {
    let stage: Stage

    var body: some View {
        ZStack(alignment: .topLeading) {
            PaperBase(size: stage.size, dark: stage.dark)
            if let motion = stage.motion {
                Moving(motion) { time in
                    PaperMotion(stage: stage, time: time)
                }
            }
        }
    }
}

/// `--style-paper`: the sheet under the moving scene, or alone when nothing moves.
struct PaperBase: View {
    let size: CGSize
    let dark: Bool

    var body: some View {
        Canvas { context, size in
            let rect = CGRect(origin: .zero, size: size)
            if dark {
                context.fillLinear(rect, angle: 180, [CSSStop(0x2425_2AFF, 0), CSSStop(0x1E20_24FF, 0.5), CSSStop(0x1C1D_1EFF, 1)])
                context.fillFarthestCorner(rect, at: UnitPoint(x: 0.05, y: 0.75), [CSSStop(0x83A0_C118, 0), CSSStop(nil, 0.55)])
                context.fillFarthestCorner(rect, at: UnitPoint(x: 0.96, y: 0.05), [CSSStop(0xC480_4A23, 0), CSSStop(nil, 0.6)])
                context.fillLinear(rect, angle: 122, [
                    CSSStop(nil, 0.5), CSSStop(0x1012_1714, 0.57), CSSStop(0xFFBE_7212, 0.65),
                    CSSStop(0x1012_1710, 0.7), CSSStop(0xFFBE_7218, 0.78), CSSStop(nil, 0.86),
                ])
                context.fillDots(rect, every: 12, radius: 0.8, rgba: 0xFFFF_FF13)
            } else {
                context.fillLinear(rect, angle: 180, [CSSStop(0xF6F4_EFFF, 0), CSSStop(0xFBFA_F6FF, 0.5), CSSStop(0xF0EE_E9FF, 1)])
                context.fillFarthestCorner(rect, at: UnitPoint(x: 0.05, y: 0.75), [CSSStop(0xB9C8_CB40, 0), CSSStop(nil, 0.55)])
                context.fillFarthestCorner(rect, at: UnitPoint(x: 0.96, y: 0.05), [CSSStop(0xF7D1_9D75, 0), CSSStop(nil, 0.6)])
                context.fillLinear(rect, angle: 122, [
                    CSSStop(nil, 0.5), CSSStop(0x8D79_6813, 0.57), CSSStop(0xFFF5_DC9C, 0.65),
                    CSSStop(0x8976_6610, 0.7), CSSStop(0xFFF4_D9BA, 0.78), CSSStop(nil, 0.86),
                ])
                context.fillDots(rect, every: 12, radius: 0.8, rgba: 0x5032_0A14)
            }
        }
    }
}

/// The moving paper: a drifting beam and glow, two layers of leaf shadow, and the fibres over them.
struct PaperMotion: View {
    let stage: Stage
    let time: TimeInterval

    var body: some View {
        let size = stage.size
        let shadow = stage.dark ? 0.76 : 0.25
        let canopy = [
            Pose(at: 0, rotate: -2, skewX: 1, opacity: 0.72 * shadow),
            Pose(at: 0.35, rotate: 1, skewX: -2, opacity: shadow),
            Pose(at: 0.53, rotate: 0.2, scaleY: 1.02, opacity: 0.88 * shadow),
            Pose(at: 1, rotate: 3, scaleX: 1.04, scaleY: 1.01, opacity: 0.81 * shadow),
        ]
        ZStack(alignment: .topLeading) {
            overscan(0.18) { layer in
                PaperBeam(size: layer, dark: stage.dark, phone: stage.phone)
                    .posed(Motion(poses: [
                        Pose(at: 0, x: -0.045, y: -0.022, rotate: -0.9, scaleX: 1.01, scaleY: 1.01, opacity: 0.74),
                        Pose(at: 0.5, x: 0.006, y: 0.004, rotate: 0.15, scaleX: 1.025, scaleY: 1.025),
                        Pose(at: 1, x: 0.048, y: 0.024, rotate: 1, opacity: 0.8),
                    ], duration: 24, delay: -8).pose(at: time), size: layer)
            }
            overscan(0.14) { layer in
                PaperGlow(size: layer, dark: stage.dark, phone: stage.phone)
                    .posed(Motion(poses: [
                        Pose(at: 0, x: 0.032, y: -0.02, scaleX: 0.97, scaleY: 0.97, opacity: 0.68),
                        Pose(at: 0.5, x: -0.008, y: 0.012, scaleX: 1.04, scaleY: 1.04),
                        Pose(at: 1, x: -0.036, y: 0.024, scaleX: 0.99, scaleY: 0.99, opacity: 0.74),
                    ], duration: 16, delay: -5).pose(at: time), size: layer)
            }
            shade("paper-canopy", top: -0.08, right: -0.06,
                  Motion(poses: canopy, duration: 12, delay: -9))
            shade("paper-leaves", top: -0.12, right: -0.09,
                  Motion(poses: canopy, duration: 8, delay: -3, reversed: true))
            if let fibres = ThemeArt.tile("paper-fibers", points: 300) {
                Image(uiImage: fibres)
                    .resizable(resizingMode: .tile)
                    .frame(width: size.width, height: size.height)
                    .opacity(0.09)
            }
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .clipped()
    }

    /// A layer that overhangs the scene by `inset` on every side, like `inset: -18%`.
    private func overscan<Layer: View>(_ inset: Double, @ViewBuilder _ content: (CGSize) -> Layer) -> some View {
        let layer = CGSize(width: stage.size.width * (1 + 2 * inset), height: stage.size.height * (1 + 2 * inset))
        return content(layer)
            .frame(width: layer.width, height: layer.height)
            .offset(x: -stage.size.width * inset, y: -stage.size.height * inset)
    }

    /// A leaf shadow hanging in from the top right, swaying about its stem at `95% 5%`.
    @ViewBuilder
    private func shade(_ name: String, top: Double, right: Double, _ motion: Motion) -> some View {
        if let image = ThemeArt.image(name) {
            let size = stage.size
            let side = min(size.width * 1.1, max(size.width * 0.54, size.height * 0.72))
            Image(uiImage: image)
                .resizable()
                .scaledToFit()
                .frame(width: side, height: side)
                .posed(motion.pose(at: time), size: CGSize(width: side, height: side), origin: UnitPoint(x: 0.95, y: 0.05))
                .offset(x: size.width * (1 - right) - side, y: size.height * top)
        }
    }
}

/// The paper's light beam, `--style-paper-beam`.
struct PaperBeam: View {
    let size: CGSize
    let dark: Bool
    let phone: Bool

    var body: some View {
        Canvas { context, size in
            context.fillLinear(phoneBox(size, phone), angle: 122, dark ? [
                CSSStop(nil, 0.44), CSSStop(0x0F11_1618, 0.52), CSSStop(0xFFBE_7217, 0.61),
                CSSStop(0x0F11_1614, 0.68), CSSStop(0xFFBE_7220, 0.77), CSSStop(nil, 0.86),
            ] : [
                CSSStop(nil, 0.44), CSSStop(0x8D79_6814, 0.52), CSSStop(0xFFF6_DFBA, 0.61),
                CSSStop(0x8976_6611, 0.68), CSSStop(0xFFF4_D8CC, 0.77), CSSStop(nil, 0.86),
            ])
        }
    }
}

/// The paper's warm glow, `--style-paper-glow`.
struct PaperGlow: View {
    let size: CGSize
    let dark: Bool
    let phone: Bool

    var body: some View {
        Canvas { context, size in
            let box = phoneBox(size, phone)
            context.fillEllipse(
                box, center: CGPoint(x: box.minX + box.width * 0.94, y: box.minY + box.height * 0.06),
                rx: box.width * 0.68, ry: box.height * 0.58,
                [CSSStop(dark ? 0xC883_4B22 : 0xF7CF_9666, 0), CSSStop(nil, 0.64)]
            )
            context.fillLinear(box, angle: 116, dark
                ? [CSSStop(nil, 0.36), CSSStop(0xC986_4C12, 0.54), CSSStop(0xFFC8_8218, 0.64), CSSStop(nil, 0.78)]
                : [CSSStop(nil, 0.36), CSSStop(0xF8DD_B530, 0.54), CSSStop(0xFFF9_EA72, 0.64), CSSStop(nil, 0.78)])
        }
    }
}

/// On a phone the beam and glow stretch to `100% 165%`, anchored at the bottom.
private func phoneBox(_ size: CGSize, _ phone: Bool) -> CGRect {
    guard phone else { return CGRect(origin: .zero, size: size) }
    return CGRect(x: 0, y: size.height * (1 - 1.65), width: size.width, height: size.height * 1.65)
}
