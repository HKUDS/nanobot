import MetalKit
import SwiftUI

/// The moving Sunset: the WebUI's shader (`SunsetShader`) drawn over the still picture. By day it
/// paints the whole sky, the clouds, the setting sun and the mist in the valleys; at dusk it lays the
/// clouds, stars and mist over the painted art. It fades in once its first frame is ready, and draws
/// at the WebUI's pace and pixel budget: 24 frames a second, and 12 smaller ones while slowed.
struct SunsetCanvas: UIViewRepresentable {
    let dark: Bool
    let portrait: Bool
    let motion: SceneMotion

    func makeUIView(context: Context) -> SunsetView {
        let view = SunsetView(clock: motion.clock, dark: dark)
        updateUIView(view, context: context)
        return view
    }

    func updateUIView(_ view: SunsetView, context: Context) {
        view.portrait = portrait
        view.quiet = motion.slow
        view.preferredFramesPerSecond = motion.slow ? 12 : 24
        view.isPaused = motion.paused
    }
}

final class SunsetView: MTKView {
    var portrait = false
    /// While a topic is open: a smaller canvas, and no birds, as in the WebUI's reading view.
    var quiet = false {
        didSet { if quiet != oldValue { setNeedsLayout() } }
    }

    private let clock: SceneClock
    private let dark: Bool
    private let queue: MTLCommandQueue?
    private var kit: SunsetKit?
    private var origin: TimeInterval?
    private var lastFrame: Date?
    private var birds: Float = 1

    init(clock: SceneClock, dark: Bool) {
        self.clock = clock
        self.dark = dark
        let device = MTLCreateSystemDefaultDevice()
        queue = device?.makeCommandQueue()
        super.init(frame: .zero, device: device)
        isOpaque = false
        backgroundColor = .clear
        clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)
        colorPixelFormat = SunsetShader.pixelFormat
        autoResizeDrawable = false
        isUserInteractionEnabled = false
        alpha = 0
        guard let device else { return }
        // Compiling the shader and decoding the art take a moment, so they happen off the main thread
        // while the still picture shows.
        Task { [weak self] in
            let kit = await Task.detached(priority: .userInitiated) { SunsetKit(device: device, dark: dark) }.value
            self?.kit = kit
        }
    }

    @available(*, unavailable)
    required init(coder: NSCoder) {
        fatalError("init(coder:) is not supported")
    }

    /// The WebUI's canvas size: at most 1.5 pixels a point, and no more than its budget in all, which
    /// is smaller for its reading view.
    nonisolated static func drawableSize(for size: CGSize, displayScale: CGFloat, quiet: Bool) -> CGSize {
        guard size.width > 0, size.height > 0 else { return .zero }
        let budget: CGFloat = quiet ? 520_000 : 1_200_000
        let scale = min(displayScale, 1.5, (budget / (size.width * size.height)).squareRoot())
        return CGSize(width: (size.width * scale).rounded(), height: (size.height * scale).rounded())
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let size = Self.drawableSize(for: bounds.size, displayScale: traitCollection.displayScale, quiet: quiet)
        if size != drawableSize, size != .zero { drawableSize = size }
    }

    override func draw(_ rect: CGRect) {
        guard let kit, let queue, drawableSize != .zero, let pass = currentRenderPassDescriptor,
              let drawable = currentDrawable, let commands = queue.makeCommandBuffer(),
              let encoder = commands.makeRenderCommandEncoder(descriptor: pass) else { return }
        let now = Date.now
        let time = clock.time(at: now)
        let start = origin ?? time
        origin = start
        if let lastFrame {
            let step = Float(now.timeIntervalSince(lastFrame))
            birds = quiet ? max(0, birds - step) : min(1, birds + step)
        } else {
            birds = quiet ? 0 : 1
        }
        lastFrame = now
        kit.draw(SunsetUniforms(
            resolution: SIMD2(Float(drawableSize.width), Float(drawableSize.height)),
            time: Float(time - start), birds: birds, dark: dark ? 1 : 0, portrait: portrait ? 1 : 0
        ), with: encoder)
        encoder.endEncoding()
        commands.present(drawable)
        commands.commit()
        if alpha == 0 {
            UIView.animate(withDuration: 0.6) { self.alpha = 1 }
        }
    }
}

/// `SunsetUniforms` in `SunsetShader.source`.
struct SunsetUniforms {
    var resolution: SIMD2<Float>
    var time: Float
    var birds: Float
    var dark: Int32
    var portrait: Int32
}

/// What the shader draws with: its pipeline and its three maps (the wind, the art, the ridge masks).
/// Built once, off the main thread, and only read after, which Metal allows from any thread.
struct SunsetKit: @unchecked Sendable {
    let pipeline: MTLRenderPipelineState
    let maps: [MTLTexture]

    init(pipeline: MTLRenderPipelineState, maps: [MTLTexture]) {
        self.pipeline = pipeline
        self.maps = maps
    }

    /// Nil where the app has no art (previews and package tests) or the shader didn't load.
    init?(device: MTLDevice, dark: Bool) {
        let names = ["sunset-wind", dark ? "sunset-dark" : "sunset-light-ridges", "sunset-mountain-layers"]
        let maps = names.compactMap { ThemeArt.texture($0, device: device) }
        guard maps.count == names.count, let pipeline = try? SunsetShader.pipeline(device: device) else { return nil }
        self.init(pipeline: pipeline, maps: maps)
    }

    func draw(_ uniforms: SunsetUniforms, with encoder: MTLRenderCommandEncoder) {
        var uniforms = uniforms
        encoder.setRenderPipelineState(pipeline)
        encoder.setVertexBytes(&uniforms, length: MemoryLayout<SunsetUniforms>.stride, index: 0)
        encoder.setVertexTexture(maps[0], index: 0)
        encoder.setFragmentBytes(&uniforms, length: MemoryLayout<SunsetUniforms>.stride, index: 0)
        for (index, map) in maps.enumerated() {
            encoder.setFragmentTexture(map, index: index)
        }
        encoder.drawPrimitives(type: .triangle, vertexStart: 0, vertexCount: 3)
    }
}
