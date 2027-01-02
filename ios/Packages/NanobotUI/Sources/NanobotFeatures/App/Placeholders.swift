import NanobotDesign
import SwiftUI

/// Where topics will be, while the first list is on its way: rows as `TopicRow` lays them out.
struct TopicPlaceholders: View {
    /// Of the room a title has.
    private static let widths: [CGFloat] = [0.62, 0.44, 0.7, 0.52, 0.38, 0.58, 0.48]

    var body: some View {
        TopicSection {
            TopicSectionHeader(title: " ")
        } rows: {
            ForEach(Self.widths.indices, id: \.self) { index in
                HStack(spacing: 12) {
                    Circle().fill(Palette.placeholder).frame(width: 15, height: 15).frame(width: 18)
                    PlaceholderLine(width: Self.widths[index], height: 11)
                    Capsule().fill(Palette.placeholder).frame(width: 26, height: 9).padding(.trailing, 34)
                }
                .frame(minHeight: 44)
                .shimmer()
                .appearsLate()
                .listRowSeparator(.hidden)
                .listRowInsets(EdgeInsets(top: 0, leading: 20, bottom: 0, trailing: 10))
                .listRowBackground(SurfaceBackground())
                .accessibilityHidden(index > 0)
                .accessibilityElement()
                .accessibilityLabel("Loading topics")
                .selectionDisabled()
            }
        }
    }
}

/// Where a topic's messages will be, while its first page is on its way: a prompt and an answer, twice.
struct TranscriptPlaceholder: View {
    var body: some View {
        VStack(alignment: .leading, spacing: 22) {
            prompt(width: 0.5)
            answer([0.92, 0.97, 0.6])
            prompt(width: 0.66)
            answer([0.95, 0.88, 0.98, 0.9, 0.42])
        }
        .shimmer()
        .appearsLate()
        .accessibilityElement()
        .accessibilityLabel("Loading messages")
        .accessibilityIdentifier("loading")
    }

    private func prompt(width: CGFloat) -> some View {
        RoundedRectangle(cornerRadius: 20, style: .continuous)
            .fill(Palette.placeholder)
            .frame(height: 42)
            .containerRelativeFrame(.horizontal) { length, _ in min(length, 760) * width }
            .frame(maxWidth: .infinity, alignment: .trailing)
    }

    private func answer(_ widths: [CGFloat]) -> some View {
        VStack(alignment: .leading, spacing: 12) {
            ForEach(widths.indices, id: \.self) { PlaceholderLine(width: widths[$0], height: 12) }
        }
    }
}

/// A line of text to come, `width` of the room it has.
private struct PlaceholderLine: View {
    let width: CGFloat
    let height: CGFloat

    var body: some View {
        GeometryReader { room in
            Capsule().fill(Palette.placeholder).frame(width: room.size.width * width)
        }
        .frame(height: height)
    }
}
