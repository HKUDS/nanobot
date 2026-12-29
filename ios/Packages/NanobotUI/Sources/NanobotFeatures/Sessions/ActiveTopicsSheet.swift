import NanobotDesign
import NanobotModel
import SwiftUI

/// Running and waiting topics, as the WebUI's active panel.
struct ActiveTopicsSheet: View {
    let topics: [Topic]
    let open: (Topic) -> Void
    @Environment(\.theme) private var theme

    var body: some View {
        NavigationStack {
            List(topics) { topic in
                Button { open(topic) } label: {
                    HStack(spacing: 12) {
                        StatusDot(attention: topic.attention).frame(width: 18)
                        VStack(alignment: .leading, spacing: 2) {
                            Text(topic.title).font(.subheadline).foregroundStyle(Palette.ink).lineLimit(1)
                            if !topic.session.handle.isEmpty {
                                Text("@\(topic.session.handle)").font(.caption).foregroundStyle(Palette.brandDeep)
                            }
                        }
                    }
                }
                .listRowBackground(SurfaceBackground())
            }
            .modifier(TopicListStyle(surfaces: theme.surfaces))
            .scrollContentBackground(.hidden)
            .sceneLens(.page)
            .navigationTitle("Active topics")
            .navigationBarTitleDisplayMode(.inline)
        }
        .presentationDetents([.medium, .large])
        .presentationBackground { SceneBackdrop(still: true, upright: true) }
    }
}
