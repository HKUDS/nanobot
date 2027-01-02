import NanobotDesign
import NanobotModel
import SwiftUI

extension View {
    /// Asks before deleting from a menu; a swipe's Delete button acts at once.
    func deleteConfirmation(_ topics: Binding<[Topic]>, delete: @escaping ([Topic]) -> Void) -> some View {
        confirmationDialog(
            topics.wrappedValue.count > 1 ? "Delete \(topics.wrappedValue.count) topics?" : "Delete this topic?",
            isPresented: .init(get: { !topics.wrappedValue.isEmpty }, set: { if !$0 { topics.wrappedValue = [] } }),
            titleVisibility: .visible, presenting: topics.wrappedValue
        ) { picked in
            Button(picked.count > 1 ? "Delete \(picked.count) Topics" : "Delete Topic", role: .destructive) { delete(picked) }
        } message: { picked in
            if picked.count == 1, let topic = picked.first {
                Text("“\(topic.title)” will be deleted from the gateway for every device.")
            } else {
                Text("They will be deleted from the gateway for every device.")
            }
        }
    }

    func renameAlert(_ topic: Binding<Topic?>, save: @escaping (Topic, String) -> Void) -> some View {
        modifier(RenameAlert(topic: topic, save: save))
    }
}

private struct RenameAlert: ViewModifier {
    @Binding var topic: Topic?
    let save: (Topic, String) -> Void
    @State private var title = ""

    func body(content: Content) -> some View {
        content
            .alert("Rename topic", isPresented: .init(get: { topic != nil }, set: { if !$0 { topic = nil } }), presenting: topic) { topic in
                TextField("Title", text: $title)
                Button("Cancel", role: .cancel) {}
                Button("Save") { save(topic, title) }
            } message: { _ in
                Text("The new name shows on every device.")
            }
            .onChange(of: topic) { _, topic in title = topic?.title ?? "" }
    }
}
