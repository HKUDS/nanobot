import SwiftUI

/// Native Markdown: Foundation parses the source and this lays out its blocks, so headings,
/// lists, quotes, code, and tables read like iOS text instead of a web view.
public struct MarkdownText: View {
    private let blocks: [MarkdownBlock]

    public init(_ source: String) {
        blocks = MarkdownBlock.parse(source)
    }

    /// The addresses of the images `source` shows, as written there.
    public nonisolated static func images(in source: String) -> Set<String> {
        guard source.contains("![") else { return [] }
        return Set(MarkdownBlock.parse(source).compactMap { block in
            if case .image(let address, _, _) = block.kind { address } else { nil }
        })
    }

    /// `source` without an image still being written at its end, which would show as raw Markdown
    /// until its last character arrives.
    public nonisolated static func hidingOpenImage(_ source: String) -> String {
        guard let start = source.range(of: "![", options: .backwards)?.lowerBound else { return source }
        // `vec![1, 2]` is code, not an image.
        if start > source.startIndex, source[source.index(before: start)].isLetter { return source }
        let tail = source[start...]
        guard !tail.contains(where: \.isNewline) else { return source }
        if let close = tail.firstIndex(of: "]") {
            let rest = tail[tail.index(after: close)...]
            guard rest.isEmpty || (rest.first == "(" && !rest.contains(")")) else { return source }
        }
        return String(source[..<start])
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(blocks) { block in
                MarkdownBlockView(block: block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
}

/// How Markdown shows an image. The app supplies this, since only it knows where the addresses lead;
/// without it, an image reads as its description.
public struct MarkdownImage {
    let view: @MainActor (_ address: String, _ label: String) -> AnyView

    public init(@ViewBuilder _ view: @escaping @MainActor (_ address: String, _ label: String) -> some View) {
        self.view = { AnyView(view($0, $1)) }
    }
}

extension EnvironmentValues {
    @Entry public var markdownImage: MarkdownImage?
}

struct MarkdownBlock: Identifiable, Equatable {
    enum Kind: Equatable {
        case paragraph(AttributedString)
        case heading(level: Int, AttributedString)
        case code(language: String?, text: String)
        case quote(AttributedString)
        /// Lists are flattened to one block per item paragraph; an empty marker continues an item.
        case listItem(marker: String, depth: Int, AttributedString)
        case table(header: [AttributedString], rows: [[AttributedString]])
        /// `depth` counts the lists it sits in.
        case image(address: String, label: String, depth: Int)
        case rule
    }

    let id: Int
    let kind: Kind

    static func parse(_ source: String) -> [MarkdownBlock] {
        let options = AttributedString.MarkdownParsingOptions(
            interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)
        guard let document = try? AttributedString(markdown: source, options: options) else {
            return [MarkdownBlock(id: 0, kind: .paragraph(AttributedString(source)))]
        }
        // Consecutive runs sharing a block key form one block.
        var groups: [(key: Int, runs: [AttributedString.Runs.Run])] = []
        for run in document.runs {
            let key = blockKey(run.presentationIntent)
            if groups.last?.key == key {
                groups[groups.count - 1].runs.append(run)
            } else {
                groups.append((key, [run]))
            }
        }
        var seenItems: Set<Int> = []
        return groups.flatMap { group in
            pieces(of: group.runs, in: document).map { piece in
                switch piece {
                case .text(let runs): kind(for: runs, in: document, seenItems: &seenItems)
                case .image(let kind): kind
                }
            }
        }
        .enumerated().map { MarkdownBlock(id: $0, kind: $1) }
    }

    private enum Piece {
        case text([AttributedString.Runs.Run])
        case image(Kind)
    }

    /// Splits a block around its images, which stand on their own. A table's cells keep them as text.
    private static func pieces(of runs: [AttributedString.Runs.Run], in document: AttributedString) -> [Piece] {
        let components = runs.first?.presentationIntent?.components ?? []
        let isTable = components.contains { if case .table = $0.kind { true } else { false } }
        guard !isTable, runs.contains(where: { $0.imageURL != nil }) else { return [.text(runs)] }
        let depth = components.count { $0.kind == .orderedList || $0.kind == .unorderedList }
        var pieces: [Piece] = []
        var text: [AttributedString.Runs.Run] = []
        func flush() {
            // The space or line break around an image is not a paragraph.
            if text.contains(where: { document[$0.range].characters.contains { !$0.isWhitespace } }) { pieces.append(.text(text)) }
            text = []
        }
        for run in runs {
            guard let url = run.imageURL else {
                text.append(run)
                continue
            }
            flush()
            pieces.append(.image(.image(address: url.absoluteString, label: label(of: run, in: document), depth: depth)))
        }
        flush()
        return pieces
    }

    /// Foundation writes an image without a description as an object placeholder.
    private static func label(of run: AttributedString.Runs.Run, in document: AttributedString) -> String {
        String(document[run.range].characters).replacingOccurrences(of: "\u{FFFC}", with: "")
    }

    private static func blockKey(_ intent: PresentationIntent?) -> Int {
        guard let components = intent?.components, let outer = components.last else { return -1 }
        switch outer.kind {
        case .orderedList, .unorderedList: return components.first?.identity ?? outer.identity
        default: return outer.identity
        }
    }

    private static func kind(
        for runs: [AttributedString.Runs.Run], in document: AttributedString, seenItems: inout Set<Int>
    ) -> Kind {
        let components = runs.first?.presentationIntent?.components ?? []
        guard let outer = components.last else { return .paragraph(inline(runs, in: document)) }
        switch outer.kind {
        case .header(let level):
            return .heading(level: level, inline(runs, in: document))
        case .codeBlock(let language):
            var text = runs.map { String(document[$0.range].characters) }.joined()
            if text.hasSuffix("\n") { text.removeLast() }
            return .code(language: language.flatMap { $0.isEmpty ? nil : $0 }, text: text)
        case .blockQuote:
            return .quote(inline(runs, in: document))
        case .thematicBreak:
            return .rule
        case .table:
            return table(runs, in: document)
        case .orderedList, .unorderedList:
            let depth = max(0, components.filter { $0.kind == .orderedList || $0.kind == .unorderedList }.count - 1)
            var marker = ""
            if let item = components.first(where: { if case .listItem = $0.kind { true } else { false } }),
               case .listItem(let ordinal) = item.kind, seenItems.insert(item.identity).inserted {
                let ordered = components.first { $0.kind == .orderedList || $0.kind == .unorderedList }?.kind == .orderedList
                marker = ordered ? "\(ordinal)." : ["•", "◦", "▪︎"][depth % 3]
            }
            return .listItem(marker: marker, depth: depth, inline(runs, in: document))
        default:
            return .paragraph(inline(runs, in: document))
        }
    }

    /// Joins runs into styled text, breaking lines where the inner paragraph changes.
    private static func inline(_ runs: [AttributedString.Runs.Run], in document: AttributedString) -> AttributedString {
        var text = AttributedString()
        var paragraph: Int?
        for run in runs {
            let inner = run.presentationIntent?.components.first?.identity
            if let paragraph, paragraph != inner { text.append(AttributedString("\n")) }
            paragraph = inner
            var piece = AttributedString(document[run.range])
            piece.presentationIntent = nil
            if run.inlinePresentationIntent?.contains(.code) == true {
                piece.font = .callout.monospaced()
                piece.foregroundColor = Palette.inlineCode
                piece.backgroundColor = Palette.inset
            }
            text.append(piece)
        }
        return text
    }

    private static func table(_ runs: [AttributedString.Runs.Run], in document: AttributedString) -> Kind {
        var header: [Int: AttributedString] = [:]
        var rows: [(id: Int, cells: [Int: AttributedString])] = []
        for run in runs {
            let components = run.presentationIntent?.components ?? []
            guard let cell = components.first(where: { if case .tableCell = $0.kind { true } else { false } }),
                  case .tableCell(let column) = cell.kind else { continue }
            var piece = AttributedString(document[run.range])
            if run.imageURL != nil, label(of: run, in: document).isEmpty { piece = AttributedString("Image") }
            piece.presentationIntent = nil
            if components.contains(where: { $0.kind == .tableHeaderRow }) {
                header[column, default: AttributedString()].append(piece)
            } else if let row = components.first(where: { if case .tableRow = $0.kind { true } else { false } }) {
                if rows.last?.id != row.identity { rows.append((row.identity, [:])) }
                rows[rows.count - 1].cells[column, default: AttributedString()].append(piece)
            }
        }
        let columns = max(header.keys.max() ?? -1, rows.flatMap(\.cells.keys).max() ?? -1) + 1
        return .table(
            header: (0..<columns).map { header[$0] ?? AttributedString() },
            rows: rows.map { row in (0..<columns).map { row.cells[$0] ?? AttributedString() } }
        )
    }
}

struct MarkdownBlockView: View {
    let block: MarkdownBlock
    @Environment(\.markdownImage) private var image

    var body: some View {
        switch block.kind {
        case .paragraph(let text):
            Text(text)
                .lineSpacing(3)
                .fixedSize(horizontal: false, vertical: true)
        case .heading(let level, let text):
            Text(text)
                .font(level == 1 ? .title2.bold() : level == 2 ? .title3.bold() : .headline)
                .padding(.top, level <= 2 ? 6 : 2)
                .accessibilityAddTraits(.isHeader)
        case .code(let language, let text):
            CodeBlock(text, language: language)
        case .quote(let text):
            Text(text)
                .foregroundStyle(.secondary)
                .lineSpacing(3)
                .padding(.leading, 14)
                .overlay(alignment: .leading) {
                    Capsule().fill(Palette.brand.opacity(0.5)).frame(width: 3)
                }
        case .listItem(let marker, let depth, let text):
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Text(marker)
                    .foregroundStyle(marker.hasSuffix(".") ? .secondary : Palette.brand)
                    .monospacedDigit()
                    .frame(minWidth: 14, alignment: .trailing)
                Text(text).lineSpacing(3).fixedSize(horizontal: false, vertical: true)
            }
            .padding(.leading, CGFloat(depth) * 20)
            .padding(.top, marker.isEmpty ? -6 : 0)
        case .table(let header, let rows):
            MarkdownTable(header: header, rows: rows)
        case .image(let address, let label, let depth):
            Group {
                if let image {
                    image.view(address, label)
                } else {
                    Label(label.isEmpty ? "Image" : label, systemImage: "photo").foregroundStyle(.secondary)
                }
            }
            // Under its item's text: past the marker and its gap.
            .padding(.leading, depth == 0 ? 0 : CGFloat(depth - 1) * 20 + 22)
        case .rule:
            Rectangle().fill(Palette.hairline).frame(height: 1).padding(.vertical, 4)
        }
    }
}

struct MarkdownTable: View {
    let header: [AttributedString]
    let rows: [[AttributedString]]

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Grid(alignment: .leading, horizontalSpacing: 0, verticalSpacing: 0) {
                GridRow {
                    ForEach(header.indices, id: \.self) { column in
                        cell(header[column])
                            .font(.subheadline.weight(.semibold))
                            .background(Palette.inset)
                    }
                }
                ForEach(rows.indices, id: \.self) { row in
                    Divider().gridCellUnsizedAxes(.horizontal)
                    GridRow {
                        ForEach(rows[row].indices, id: \.self) { column in
                            cell(rows[row][column]).font(.subheadline)
                        }
                    }
                }
            }
            .clipShape(.rect(cornerRadius: 10, style: .continuous))
            .overlay {
                RoundedRectangle(cornerRadius: 10, style: .continuous).strokeBorder(Palette.hairline)
            }
        }
    }

    private func cell(_ text: AttributedString) -> some View {
        Text(text)
            .monospacedDigit()
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            .frame(minWidth: 64, maxWidth: .infinity, alignment: .leading)
    }
}

/// A fenced code block with its language and a copy button.
public struct CodeBlock: View {
    private let code: String
    private let language: String?
    @State private var copied = false

    public init(_ code: String, language: String? = nil) {
        self.code = code
        self.language = language
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack {
                Text(language?.lowercased() ?? "code")
                    .font(.caption.weight(.semibold))
                    .foregroundStyle(.secondary)
                Spacer()
                Button {
                    UIPasteboard.general.string = code
                    copied = true
                } label: {
                    Label(copied ? "Copied" : "Copy", systemImage: copied ? "checkmark" : "doc.on.doc")
                        .font(.caption.weight(.medium))
                        .contentTransition(.symbolEffect(.replace))
                }
                .buttonStyle(.plain)
                .foregroundStyle(copied ? Palette.success : .secondary)
            }
            .padding(.horizontal, 12)
            .padding(.vertical, 8)
            Rectangle().fill(Palette.hairline).frame(height: 1)
            ScrollView(.horizontal, showsIndicators: false) {
                Text(code)
                    .font(.system(.footnote, design: .monospaced))
                    .lineSpacing(2)
                    .textSelection(.enabled)
                    .fixedSize(horizontal: true, vertical: false)
                    .padding(12)
            }
        }
        .background(Palette.inset, in: .rect(cornerRadius: 12, style: .continuous))
        .overlay {
            RoundedRectangle(cornerRadius: 12, style: .continuous).strokeBorder(Palette.hairline)
        }
        .sensoryFeedback(.success, trigger: copied) { _, now in now }
        .task(id: copied) {
            guard copied else { return }
            try? await Task.sleep(for: .seconds(1.6))
            copied = false
        }
    }
}
