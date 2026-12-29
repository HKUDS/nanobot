import CoreGraphics
import Metal
import Testing
@testable import NanobotDesign

/// The ported shader, drawn with blank maps so only its own painting shows: the sky, the sun and the
/// dusk overlay's hole for the sun. A frame 1.6 times as wide as tall maps straight onto the art.
@Suite struct SunsetShaderTests {
    private let device = MTLCreateSystemDefaultDevice()

    @Test func theShaderCompiles() throws {
        let device = try #require(device)
        _ = try SunsetShader.pipeline(device: device)
    }

    @Test func daylightPaintsTheSkyBlueAboveAndWarmAtTheHorizon() throws {
        let frame = try draw(dark: false)
        let top = frame.pixel(x: 10, y: 2)
        let horizon = frame.pixel(x: 10, y: 95)
        #expect(top.alpha == 255 && horizon.alpha == 255)
        #expect(top.blue > top.red, "\(top)")
        #expect(horizon.red > horizon.blue + 80, "\(horizon)")
        let sun = frame.pixel(x: 120, y: 66)
        #expect(sun.red > 245 && sun.green > 245, "the sun starts at the art's 75%, 66%: \(sun)")
    }

    @Test func duskLeavesTheSunOfThePaintedArtUncovered() throws {
        let frame = try draw(dark: true)
        #expect(frame.pixel(x: 121, y: 69).alpha == 0, "the dusk sun sits at the art's 76%, 69%")
        #expect(frame.pixel(x: 10, y: 10).alpha > 0)
    }

    @Test func theCanvasKeepsTheWebUIsPixelBudget() {
        // A phone draws 1.5 pixels a point, as the WebUI caps it.
        let phone = CGSize(width: 402, height: 874)
        #expect(SunsetView.drawableSize(for: phone, displayScale: 3, quiet: false) == CGSize(width: 603, height: 1311))
        // A large iPad stays near the budget of 1.2 million pixels.
        let pad = CGSize(width: 1376, height: 1032)
        #expect(SunsetView.drawableSize(for: pad, displayScale: 2, quiet: false) == CGSize(width: 1265, height: 949))
        // While a topic is open, both stay near the reading view's 520 thousand.
        for size in [phone, pad] {
            let quiet = SunsetView.drawableSize(for: size, displayScale: 2, quiet: true)
            #expect(abs(quiet.width * quiet.height - 520_000) < 1_000, "\(quiet)")
        }
        #expect(SunsetView.drawableSize(for: .zero, displayScale: 3, quiet: false) == .zero)
    }

    private func draw(dark: Bool) throws -> Frame {
        let device = try #require(device)
        // A calm wind (0.5 everywhere), no art and no ridges.
        let maps = try [[128, 128, 128, 255], [0, 0, 0, 0], [0, 0, 0, 255]].map { try #require(map($0, device: device)) }
        let kit = SunsetKit(pipeline: try SunsetShader.pipeline(device: device), maps: maps)
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: SunsetShader.pixelFormat, width: Frame.width, height: Frame.height, mipmapped: false
        )
        descriptor.usage = [.renderTarget, .shaderRead]
        descriptor.storageMode = .shared
        let target = try #require(device.makeTexture(descriptor: descriptor))
        let pass = MTLRenderPassDescriptor()
        pass.colorAttachments[0].texture = target
        pass.colorAttachments[0].loadAction = .clear
        pass.colorAttachments[0].clearColor = MTLClearColor(red: 0, green: 0, blue: 0, alpha: 0)
        pass.colorAttachments[0].storeAction = .store
        let commands = try #require(device.makeCommandQueue()?.makeCommandBuffer())
        let encoder = try #require(commands.makeRenderCommandEncoder(descriptor: pass))
        kit.draw(SunsetUniforms(
            resolution: SIMD2(Float(Frame.width), Float(Frame.height)), time: 0, birds: 0,
            dark: dark ? 1 : 0, portrait: 0
        ), with: encoder)
        encoder.endEncoding()
        commands.commit()
        commands.waitUntilCompleted()
        var bytes = [UInt8](repeating: 0, count: Frame.width * Frame.height * 4)
        target.getBytes(&bytes, bytesPerRow: Frame.width * 4,
                        from: MTLRegionMake2D(0, 0, Frame.width, Frame.height), mipmapLevel: 0)
        return Frame(bytes: bytes)
    }

    /// A 1×1 map of one colour.
    private func map(_ pixel: [UInt8], device: MTLDevice) -> MTLTexture? {
        let descriptor = MTLTextureDescriptor.texture2DDescriptor(
            pixelFormat: .rgba8Unorm, width: 1, height: 1, mipmapped: false
        )
        let texture = device.makeTexture(descriptor: descriptor)
        texture?.replace(region: MTLRegionMake2D(0, 0, 1, 1), mipmapLevel: 0, withBytes: pixel, bytesPerRow: 4)
        return texture
    }

    private struct Frame {
        static let width = 160
        static let height = 100
        let bytes: [UInt8]

        func pixel(x: Int, y: Int) -> (red: Int, green: Int, blue: Int, alpha: Int) {
            let at = (y * Self.width + x) * 4
            // The pipeline draws BGRA.
            return (Int(bytes[at + 2]), Int(bytes[at + 1]), Int(bytes[at]), Int(bytes[at + 3]))
        }
    }
}
