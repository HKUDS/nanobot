import SwiftUI

// The theme stylesheet's painting, reproduced in SwiftUI: gradients laid out as CSS lays them out, and
// keyframe animations sampled at a time.

/// A gradient stop. A nil colour is CSS `transparent`: it takes its neighbour's colour at zero opacity,
/// since CSS interpolates premultiplied and never fades through black.
struct CSSStop {
    let rgba: UInt32?
    let at: Double

    init(_ rgba: UInt32?, _ at: Double) {
        self.rgba = rgba
        self.at = at
    }
}

extension Color {
    /// `#rrggbbaa`.
    init(rgba: UInt32) {
        self.init(
            .sRGB,
            red: Double((rgba >> 24) & 0xFF) / 255,
            green: Double((rgba >> 16) & 0xFF) / 255,
            blue: Double((rgba >> 8) & 0xFF) / 255,
            opacity: Double(rgba & 0xFF) / 255
        )
    }
}

extension Gradient {
    init(css stops: [CSSStop]) {
        self.init(stops: stops.indices.map { index in
            let stop = stops[index]
            if let rgba = stop.rgba { return Gradient.Stop(color: Color(rgba: rgba), location: stop.at) }
            let neighbour = stops[(index + 1)...].first { $0.rgba != nil } ?? stops[..<index].last { $0.rgba != nil }
            return Gradient.Stop(color: Color(rgba: (neighbour?.rgba ?? 0) & 0xFFFF_FF00), location: stop.at)
        })
    }
}

extension GraphicsContext {
    /// `linear-gradient(<angle>deg, …)` over `rect`: the gradient line runs through its centre at that
    /// angle, long enough that the corners meet the first and last stops.
    func fillLinear(_ rect: CGRect, angle degrees: Double, _ stops: [CSSStop]) {
        let radians = degrees * .pi / 180
        let direction = CGVector(dx: sin(radians), dy: -cos(radians))
        let half = (abs(rect.width * direction.dx) + abs(rect.height * direction.dy)) / 2
        let start = CGPoint(x: rect.midX - direction.dx * half, y: rect.midY - direction.dy * half)
        let end = CGPoint(x: rect.midX + direction.dx * half, y: rect.midY + direction.dy * half)
        fill(Path(rect), with: .linearGradient(Gradient(css: stops), startPoint: start, endPoint: end))
    }

    /// `radial-gradient(ellipse rx ry at center, …)` over `rect`.
    func fillEllipse(_ rect: CGRect, center: CGPoint, rx: CGFloat, ry: CGFloat, _ stops: [CSSStop]) {
        guard rx > 0, ry > 0 else { return }
        var context = self
        context.translateBy(x: center.x, y: center.y)
        context.scaleBy(x: 1, y: ry / rx)
        let area = CGRect(
            x: rect.minX - center.x, y: (rect.minY - center.y) * rx / ry,
            width: rect.width, height: rect.height * rx / ry
        )
        context.fill(Path(area), with: .radialGradient(Gradient(css: stops), center: .zero, startRadius: 0, endRadius: rx))
    }

    /// `radial-gradient(ellipse at x% y%, …)`: CSS's default farthest-corner ellipse.
    func fillFarthestCorner(_ rect: CGRect, at unit: UnitPoint, _ stops: [CSSStop]) {
        let center = CGPoint(x: rect.minX + rect.width * unit.x, y: rect.minY + rect.height * unit.y)
        let side = CGSize(
            width: max(center.x - rect.minX, rect.maxX - center.x),
            height: max(center.y - rect.minY, rect.maxY - center.y)
        )
        fillEllipse(rect, center: center, rx: side.width * 2.squareRoot(), ry: side.height * 2.squareRoot(), stops)
    }

    /// A tile of dots, like `radial-gradient(circle, colour 0.65px, transparent 0.9px) 0 0 / 12px 12px`.
    func fillDots(_ rect: CGRect, every spacing: CGFloat, radius: CGFloat, rgba: UInt32) {
        var dots = Path()
        var y = rect.minY + spacing / 2
        while y < rect.maxY {
            var x = rect.minX + spacing / 2
            while x < rect.maxX {
                dots.addEllipse(in: CGRect(x: x - radius, y: y - radius, width: radius * 2, height: radius * 2))
                x += spacing
            }
            y += spacing
        }
        fill(dots, with: .color(Color(rgba: rgba)))
    }
}

/// A CSS keyframe. Translation is a fraction of the layer's own size, as `translate3d(%)` is.
struct Pose {
    var at: Double
    var x = 0.0
    var y = 0.0
    var rotate = 0.0
    var scaleX = 1.0
    var scaleY = 1.0
    var skewX = 0.0
    var opacity = 1.0

    static func mix(_ a: Pose, _ b: Pose, _ t: Double) -> Pose {
        func lerp(_ p: KeyPath<Pose, Double>) -> Double { a[keyPath: p] + (b[keyPath: p] - a[keyPath: p]) * t }
        return Pose(
            at: 0, x: lerp(\.x), y: lerp(\.y), rotate: lerp(\.rotate), scaleX: lerp(\.scaleX),
            scaleY: lerp(\.scaleY), skewX: lerp(\.skewX), opacity: lerp(\.opacity)
        )
    }

    /// The CSS transform `translate rotate skewX scale` about `origin`, for a layer of `size`.
    func transform(size: CGSize, origin: UnitPoint) -> CGAffineTransform {
        let ox = size.width * origin.x
        let oy = size.height * origin.y
        // CSS applies the list right to left; `a.concatenating(b)` applies a, then b.
        return CGAffineTransform(translationX: -ox, y: -oy)
            .concatenating(CGAffineTransform(scaleX: scaleX, y: scaleY))
            .concatenating(CGAffineTransform(a: 1, b: 0, c: tan(skewX * .pi / 180), d: 1, tx: 0, ty: 0))
            .concatenating(CGAffineTransform(rotationAngle: rotate * .pi / 180))
            .concatenating(CGAffineTransform(translationX: ox + x * size.width, y: oy + y * size.height))
    }
}

/// One CSS `animation`: keyframes, duration, delay, direction and timing.
struct Motion {
    let poses: [Pose]
    let duration: Double
    var delay = 0.0
    var alternate = true
    var reversed = false
    var linear = false

    func pose(at time: TimeInterval) -> Pose {
        let elapsed = (time - delay) / duration
        let cycle = elapsed.rounded(.down)
        var t = elapsed - cycle
        let odd = Int(cycle.truncatingRemainder(dividingBy: 2)) != 0
        if alternate ? (odd != reversed) : reversed { t = 1 - t }
        guard let next = poses.firstIndex(where: { $0.at >= t }), next > 0 else { return poses[0] }
        let a = poses[next - 1]
        let b = poses[next]
        var local = (t - a.at) / max(b.at - a.at, .ulpOfOne)
        if !linear { local = local * local * (3 - 2 * local) }
        return Pose.mix(a, b, local)
    }
}

extension View {
    /// Places a layer at `pose`, transformed about `origin` like CSS `transform-origin`.
    func posed(_ pose: Pose, size: CGSize, origin: UnitPoint = .center) -> some View {
        transformEffect(pose.transform(size: size, origin: origin)).opacity(pose.opacity)
    }
}
