import SwiftUI
import Testing
@testable import NanobotDesign

@Suite struct MarkdownImageTests {
    private func shape(_ source: String) -> [String] {
        MarkdownBlock.parse(source).map { block in
            switch block.kind {
            case .paragraph(let text): "text:\(String(text.characters))"
            case .heading(_, let text): "heading:\(String(text.characters))"
            case .quote(let text): "quote:\(String(text.characters))"
            case .listItem(let marker, _, let text): "item\(marker):\(String(text.characters))"
            case .image(let address, let label, let depth): "image\(depth):\(label)=\(address)"
            case .table(_, let rows): "table:\(rows.map { $0.map { String($0.characters) } })"
            case .code, .rule: "other"
            }
        }
    }

    @Test func imagesStandOnTheirOwnBetweenText() {
        #expect(shape("Before ![A cat](/api/media/s/p#nb-size=12x8) after") == [
            "text:Before ", "image0:A cat=/api/media/s/p#nb-size=12x8", "text: after",
        ])
        #expect(shape("![one](/api/media/s/1)\n![](/api/media/s/2)") == [
            "image0:one=/api/media/s/1", "image0:=/api/media/s/2",
        ])
    }

    @Test func imagesKeepTheListQuoteOrHeadingAroundThem() {
        #expect(shape("- Chart ![c](/api/media/s/c)\n- Next") == ["item•:Chart ", "image1:c=/api/media/s/c", "item•:Next"])
        #expect(shape("> Quote ![q](https://e.com/q.png)") == ["quote:Quote ", "image0:q=https://e.com/q.png"])
        #expect(shape("## Title ![t](/api/media/s/t)") == ["heading:Title ", "image0:t=/api/media/s/t"])
    }

    @Test func tablesReadAnImageAsItsDescription() {
        #expect(shape("| a | b |\n|---|---|\n| ![pic](/api/media/s/1) | ![](/api/media/s/2) |") == [#"table:[["pic", "Image"]]"#])
    }

    @Test func listsTheAddressesItShows() {
        #expect(MarkdownText.images(in: "![a](/api/media/s/a)\n\ntext\n\n![b](https://e.com/b.png)")
            == ["/api/media/s/a", "https://e.com/b.png"])
        #expect(MarkdownText.images(in: "`![a](/api/media/s/a)`").isEmpty)
    }

    @Test func hidesOnlyAnImageStillBeingWritten() {
        for open in ["Look: ![", "Look: ![A ca", "Look: ![A cat]", "Look: ![A cat](/Users/me/ca"] {
            #expect(MarkdownText.hidingOpenImage(open) == "Look: ", "\(open)")
        }
        for whole in ["Look: ![A cat](/a.png)", "let v = vec![1, 2", "a ![note] b", "![a\nb", "no image"] {
            #expect(MarkdownText.hidingOpenImage(whole) == whole, "\(whole)")
        }
    }
}

@Suite struct GalleryLayoutTests {
    private func rows(_ sizes: [CGSize?], width: CGFloat = 340, target: CGFloat = 144, maxHeight: CGFloat = 224) -> [[CGSize]] {
        GalleryLayout.rows(sizes, width: width, target: target, maxHeight: maxHeight)
    }

    @Test func oneImageKeepsItsShapeWithinTheLimits() throws {
        let wide = try #require(rows([CGSize(width: 1600, height: 800)], maxHeight: 320).first?.first)
        #expect(wide == CGSize(width: 340, height: 170))
        let tall = try #require(rows([CGSize(width: 800, height: 1600)], maxHeight: 320).first?.first)
        #expect(tall == CGSize(width: 160, height: 320))
    }

    @Test func aSmallImageStaysItsSizeButCanBeTapped() throws {
        #expect(try #require(rows([CGSize(width: 90, height: 60)]).first?.first) == CGSize(width: 90, height: 60))
        #expect(try #require(rows([CGSize(width: 16, height: 16)]).first?.first) == CGSize(width: 44, height: 44))
    }

    @Test(arguments: 1...4) func everyImageGetsAPlaceInsideTheWidth(count: Int) {
        let shapes = [CGSize(width: 1200, height: 800), CGSize(width: 600, height: 1800), nil, CGSize(width: 4000, height: 500)]
        let rows = rows(Array(shapes.prefix(count)))
        #expect(rows.flatMap(\.self).count == count)
        #expect(rows.count <= 2)
        #expect(GalleryLayout.size(of: rows).width <= 340.5)
        for row in rows { #expect(Set(row.map(\.height)).count == 1, "one height per row") }
    }

    @Test func fourPhotosMakeTwoEvenRows() {
        let rows = rows(Array(repeating: CGSize(width: 1200, height: 900), count: 4))
        #expect(rows.map(\.count) == [2, 2])
    }
}
