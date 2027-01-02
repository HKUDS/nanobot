import SwiftUI

/// Sunset: the WebUI's painted valley. While it moves, the WebUI's shader paints the day's sky and the
/// dusk's clouds over it (`SunsetCanvas`), and at dusk a glow breathes behind the ridges. On a phone
/// held upright the horizon sits higher, leaving the topics room below it.
struct SunsetScene: View {
    let stage: Stage

    /// The WebUI's phone composition has its horizon at 40%, where the topics would start in the middle of
    /// a screen that also holds a composer. The app draws it this much taller and cuts that off the top, so
    /// the sun clears a list that starts at `ThemeScene.horizon`.
    private static let raised = 0.22

    var body: some View {
        let size = stage.size
        if stage.portrait {
            composition(CGSize(width: size.width, height: size.height * (1 + Self.raised)))
                .offset(y: -size.height * Self.raised)
                .frame(width: size.width, height: size.height, alignment: .topLeading)
                .clipped()
        } else {
            composition(size)
        }
    }

    @ViewBuilder
    private func composition(_ size: CGSize) -> some View {
        if stage.portrait && stage.dark {
            // The horizon moves up to 40%; the near forest, scaled up, carries on below it.
            let sky = CGSize(width: size.width, height: size.height * 4 / 7)
            ZStack(alignment: .topLeading) {
                if let forest = ThemeArt.image("sunset-dark-ridge-near"), forest.size.height > 0 {
                    let height = size.height * 3.2
                    Image(uiImage: forest)
                        .resizable()
                        .frame(width: height * forest.size.width / forest.size.height, height: height)
                        .offset(y: size.height - height)
                }
                SunsetPicture(stage: stage, size: sky)
                    .mask(LinearGradient(stops: [
                        .init(color: .black, location: 0.9), .init(color: .clear, location: 1),
                    ], startPoint: .top, endPoint: .bottom))
            }
            .frame(width: size.width, height: size.height, alignment: .topLeading)
            .clipped()
        } else if stage.portrait {
            ZStack {
                CoverImage(name: "sunset-light-portrait", size: size, position: UnitPoint(x: 0.78, y: 0.4))
                if let motion = stage.motion {
                    SunsetCanvas(dark: false, portrait: true, motion: motion)
                }
            }
            .frame(width: size.width, height: size.height)
        } else {
            SunsetPicture(stage: stage, size: size)
        }
    }
}

/// `--style-sunset`, and while it moves, the shader over it. At dusk the ridges are laid again over
/// a breathing glow, so the glow lights the sky and not the mountains.
struct SunsetPicture: View {
    let stage: Stage
    let size: CGSize

    var body: some View {
        ZStack(alignment: .topLeading) {
            CoverImage(name: stage.dark ? "sunset-dark" : "sunset-light", size: size)
            if let motion = stage.motion {
                if stage.dark {
                    DuskGlowLayers(stage: stage, size: size, motion: motion)
                }
                SunsetCanvas(dark: stage.dark, portrait: false, motion: motion)
                    .id(stage.dark)
                    .frame(width: size.width, height: size.height)
            }
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
    }
}

struct DuskGlowLayers: View {
    let stage: Stage
    let size: CGSize
    let motion: SceneMotion

    var body: some View {
        let glow = CGSize(width: size.width * 1.12, height: size.height * 1.12)
        ZStack(alignment: .topLeading) {
            Moving(motion) { time in
                DuskGlow(size: glow, radius: 0.36 * max(stage.size.width, stage.size.height))
                    .posed(Motion(poses: [
                        Pose(at: 0, scaleX: 0.94, scaleY: 0.94, opacity: 0.56),
                        Pose(at: 1, scaleX: 1.07, scaleY: 1.07),
                    ], duration: 16, delay: -4).pose(at: time), size: glow, origin: UnitPoint(x: 0.76, y: 0.69))
            }
            .frame(width: glow.width, height: glow.height)
            .offset(x: -size.width * 0.06, y: -size.height * 0.06)
            CoverImage(name: "sunset-dark-ridge-far", size: size)
            CoverImage(name: "sunset-dark-ridge-near", size: size)
        }
        .frame(width: size.width, height: size.height, alignment: .topLeading)
        .clipped()
    }
}

/// `radial-gradient(circle 36vmax at 76% 69%, …)` behind the dusk sun.
struct DuskGlow: View {
    let size: CGSize
    let radius: CGFloat

    var body: some View {
        Canvas { context, size in
            let rect = CGRect(origin: .zero, size: size)
            context.fillEllipse(
                rect, center: CGPoint(x: size.width * 0.76, y: size.height * 0.69), rx: radius, ry: radius,
                [CSSStop(0xFFB8_5E4D, 0), CSSStop(0xEB7C_3A1F, 0.44), CSSStop(nil, 0.74)]
            )
        }
    }
}
