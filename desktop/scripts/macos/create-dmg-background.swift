import CoreGraphics
import Foundation
import ImageIO
import UniformTypeIdentifiers

guard CommandLine.arguments.count == 2 else {
    fputs("usage: create-dmg-background.swift OUTPUT\n", stderr)
    exit(2)
}

let width = 660
let height = 420
let colorSpace = CGColorSpaceCreateDeviceRGB()
guard let context = CGContext(
    data: nil,
    width: width,
    height: height,
    bitsPerComponent: 8,
    bytesPerRow: 0,
    space: colorSpace,
    bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
) else {
    fputs("failed to allocate DMG background\n", stderr)
    exit(1)
}

context.setFillColor(CGColor(gray: 1, alpha: 1))
context.fill(CGRect(x: 0, y: 0, width: width, height: height))

guard let image = context.makeImage() else {
    fputs("failed to render DMG background\n", stderr)
    exit(1)
}
let output = URL(fileURLWithPath: CommandLine.arguments[1]) as CFURL
guard let destination = CGImageDestinationCreateWithURL(
    output,
    UTType.png.identifier as CFString,
    1,
    nil
) else {
    fputs("failed to create DMG background destination\n", stderr)
    exit(1)
}
CGImageDestinationAddImage(destination, image, nil)
guard CGImageDestinationFinalize(destination) else {
    fputs("failed to encode DMG background\n", stderr)
    exit(1)
}
