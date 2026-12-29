import SwiftUI

/// Packs a message's images into one or two rows, as the WebUI does
/// (`webui/src/lib/image-gallery-layout.ts`): each row fills the width while the images keep their
/// shapes and none grows past its own size.
public struct GalleryLayout: Layout {
    public struct Limits: Sendable {
        var width: CGFloat
        var height: CGFloat
        var singleHeight: CGFloat
        /// The row height to aim for.
        var row: CGFloat

        /// Beside a prompt.
        public static let compact = Limits(width: 360, height: 224, singleHeight: 320, row: 144)
        /// In an answer.
        public static let large = Limits(width: 448, height: 256, singleHeight: 352, row: 176)
    }

    static let gap: CGFloat = 8
    /// Small enough for an icon, large enough to tap.
    static let smallest: CGFloat = 44

    let sizes: [CGSize?]
    let limits: Limits
    let edge: HorizontalEdge

    /// `sizes` holds each image's size where it is known; the rest get a 3:2 frame until they load.
    public init(sizes: [CGSize?], limits: Limits, edge: HorizontalEdge) {
        self.sizes = sizes
        self.limits = limits
        self.edge = edge
    }

    public func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        Self.size(of: rows(in: proposal.width))
    }

    public func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        var next = subviews.startIndex
        var y = bounds.minY
        for row in rows(in: bounds.width) {
            let width = Self.width(of: row)
            var x = edge == .leading ? bounds.minX : bounds.maxX - width
            for size in row where next < subviews.endIndex {
                subviews[next].place(at: CGPoint(x: x, y: y), proposal: ProposedViewSize(size))
                x += size.width + Self.gap
                next += 1
            }
            y += (row.first?.height ?? 0) + Self.gap
        }
    }

    private func rows(in width: CGFloat?) -> [[CGSize]] {
        let height = sizes.count == 1 ? limits.singleHeight : limits.height
        return Self.rows(sizes, width: min(width ?? limits.width, limits.width), target: limits.row, maxHeight: height)
    }

    static func size(of rows: [[CGSize]]) -> CGSize {
        let height = rows.reduce(0) { $0 + ($1.first?.height ?? 0) }
        return CGSize(width: rows.map(width).max() ?? 0, height: height + gap * CGFloat(max(0, rows.count - 1)))
    }

    private static func width(of row: [CGSize]) -> CGFloat {
        row.reduce(0) { $0 + $1.width } + gap * CGFloat(max(0, row.count - 1))
    }

    /// Tries one row and every split into two, and keeps the best: near the target height, with
    /// little width unused, and no last image alone below the others.
    static func rows(_ sizes: [CGSize?], width: CGFloat, target: CGFloat, maxHeight: CGFloat) -> [[CGSize]] {
        guard !sizes.isEmpty, width > 0 else { return [] }
        let ratios = sizes.map { ratio($0, alone: sizes.count == 1) }
        func row(_ range: Range<Int>) -> (sizes: [CGSize], score: CGFloat) {
            let gaps = gap * CGFloat(range.count - 1)
            let sum = ratios[range].reduce(0, +)
            let natural = range.map { index in
                sizes[index].map { max(smallest, min($0.height, $0.width / ratios[index])) } ?? maxHeight
            }.min() ?? maxHeight
            let height = max(1, min((width - gaps) / sum, maxHeight, natural))
            let unused = (width - sum * height - gaps) / width
            let isAlone = range.upperBound == sizes.count && range.count == 1 && sizes.count > 2
            let score = CGFloat(range.count) * (pow(log(height / target), 2) + unused * unused) + 0.55 + (isAlone ? 0.25 : 0)
            return (range.map { CGSize(width: ratios[$0] * height, height: height) }, score)
        }
        let whole = row(0..<sizes.count)
        var best = (rows: [whole.sizes], score: whole.score)
        for split in sizes.indices.dropFirst() {
            let (top, bottom) = (row(0..<split), row(split..<sizes.count))
            if top.score + bottom.score < best.score { best = ([top.sizes, bottom.sizes], top.score + bottom.score) }
        }
        return best.rows
    }

    /// Among others, a very long or tall image is boxed so it can't squeeze them out.
    private static func ratio(_ size: CGSize?, alone: Bool) -> CGFloat {
        guard let size, size.width > 0, size.height > 0 else { return 1.5 }
        let ratio = size.width / size.height
        return alone ? ratio : max(0.5, min(3, ratio))
    }
}
