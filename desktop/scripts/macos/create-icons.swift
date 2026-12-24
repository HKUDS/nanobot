import AppKit
import Foundation
import ImageIO
import UniformTypeIdentifiers

guard CommandLine.arguments.count == 4 else {
    fatalError("usage: create-icons.swift <logo.png> <iconset-dir> <menu.png>")
}
let sourceURL = URL(fileURLWithPath: CommandLine.arguments[1])
let iconset = URL(fileURLWithPath: CommandLine.arguments[2], isDirectory: true)
let menuURL = URL(fileURLWithPath: CommandLine.arguments[3])
guard let source = NSImage(contentsOf: sourceURL),
      let cgImage = source.cgImage(forProposedRect: nil, context: nil, hints: nil),
      let cat = cgImage.cropping(to: CGRect(x: 0, y: 0, width: cgImage.height, height: cgImage.height))
else { fatalError("Could not read the official nanobot logo") }

try FileManager.default.createDirectory(at: iconset, withIntermediateDirectories: true)

func write(
    _ image: CGImage,
    size: Int,
    to url: URL,
    inset: CGFloat,
    background: CGColor? = nil
) {
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    guard let context = CGContext(
        data: nil, width: size, height: size, bitsPerComponent: 8, bytesPerRow: 0,
        space: colorSpace, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else { fatalError("Could not create icon context") }
    context.interpolationQuality = .high
    if let background {
        context.setFillColor(background)
        context.fill(CGRect(x: 0, y: 0, width: size, height: size))
    }
    let margin = CGFloat(size) * inset
    context.draw(image, in: CGRect(x: margin, y: margin,
                                   width: CGFloat(size) - 2 * margin,
                                   height: CGFloat(size) - 2 * margin))
    guard let rendered = context.makeImage(),
          let destination = CGImageDestinationCreateWithURL(
            url as CFURL, UTType.png.identifier as CFString, 1, nil
          ) else { fatalError("Could not write icon") }
    CGImageDestinationAddImage(destination, rendered, nil)
    guard CGImageDestinationFinalize(destination) else { fatalError("Could not finalize icon") }
}

// The source cat already contains transparent edge pixels. A 5% draw inset keeps
// its visible alpha bounds within roughly the central 80% of the icon canvas.
let appIconInset: CGFloat = 0.05
for base in [16, 32, 128, 256, 512] {
    write(
        cat,
        size: base,
        to: iconset.appendingPathComponent("icon_\(base)x\(base).png"),
        inset: appIconInset,
        background: CGColor(gray: 1, alpha: 1)
    )
    write(cat, size: base * 2,
          to: iconset.appendingPathComponent("icon_\(base)x\(base)@2x.png"), inset: appIconInset,
          background: CGColor(gray: 1, alpha: 1))
}
write(cat, size: 36, to: menuURL, inset: 0.08)
