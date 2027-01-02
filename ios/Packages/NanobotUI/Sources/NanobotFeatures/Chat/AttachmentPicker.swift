import NanobotDesign
import PhotosUI
import SwiftUI
import UniformTypeIdentifiers

/// The composer's "+": photos from the library or the camera, and files.
struct AttachmentButton: View {
    let draft: MessageDraft
    @State private var showsLibrary = false
    @State private var showsCamera = false
    @State private var showsFiles = false
    @State private var photos: [PhotosPickerItem] = []

    var body: some View {
        Menu {
            Button("Photo Library", systemImage: "photo.on.rectangle") { showsLibrary = true }
                .disabled(draft.freeSlots == 0)
            if UIImagePickerController.isSourceTypeAvailable(.camera) {
                Button("Take Photo", systemImage: "camera") { showsCamera = true }
                    .disabled(draft.freeSlots == 0)
            }
            Button("Choose Files", systemImage: "folder") { showsFiles = true }
        } label: {
            Image(systemName: "plus")
                .font(.system(size: 18, weight: .medium))
                .frame(width: 44, height: 44)
                .contentShape(.rect)
        }
        .menuOrder(.fixed)
        .tint(.secondary)
        .accessibilityLabel("Add photos or files")
        .photosPicker(
            isPresented: $showsLibrary, selection: $photos, maxSelectionCount: max(1, draft.freeSlots), selectionBehavior: .ordered,
            matching: .images, preferredItemEncoding: .current)
        .onChange(of: photos) { _, picked in
            guard !picked.isEmpty else { return }
            photos = []
            draft.attach(picked.map(PickedFile.photo))
        }
        .fileImporter(isPresented: $showsFiles, allowedContentTypes: FilePreparer.documentTypes, allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { draft.attach(urls.map(PickedFile.document)) }
        }
        .fullScreenCover(isPresented: $showsCamera) {
            CameraPicker { image in draft.attach([.shot(image)]) }.ignoresSafeArea()
        }
    }
}

extension PickedFile {
    /// Read when it's needed: a photo that is only in iCloud downloads first.
    static func photo(_ item: PhotosPickerItem) -> PickedFile {
        PickedFile(origin: .photos, kind: .image, name: "Photo") { use in
            guard let copy = try await item.loadTransferable(type: LibraryPhoto.self) else {
                throw PreparationError.unreadable("The photo")
            }
            defer { try? FileManager.default.removeItem(at: copy.url.deletingLastPathComponent()) }
            return try use(copy.url)
        }
    }

    static func shot(_ image: UIImage) -> PickedFile {
        PickedFile(origin: .photos, kind: .image, name: "Photo.jpg") { use in
            let url = try MediaStore.scratchFolder().appending(path: "Photo.jpg")
            defer { try? FileManager.default.removeItem(at: url.deletingLastPathComponent()) }
            guard let data = image.jpegData(compressionQuality: 0.95) else { throw PreparationError.unreadable("The photo") }
            try data.write(to: url)
            return try use(url)
        }
    }
}

/// A photo as the library stores it, under its own name.
private struct LibraryPhoto: Transferable {
    let url: URL

    static var transferRepresentation: some TransferRepresentation {
        FileRepresentation(importedContentType: .image) { received in
            // The library lends its file only for this call.
            let url = try MediaStore.scratchFolder().appending(path: received.file.lastPathComponent)
            try FileManager.default.copyItem(at: received.file, to: url)
            return LibraryPhoto(url: url)
        }
    }
}

/// The system camera, for one photo.
private struct CameraPicker: UIViewControllerRepresentable {
    let done: (UIImage) -> Void
    @Environment(\.dismiss) private var dismiss

    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera
        picker.delegate = context.coordinator
        return picker
    }

    func updateUIViewController(_ picker: UIImagePickerController, context: Context) {}

    func makeCoordinator() -> Coordinator {
        Coordinator { image in
            if let image { done(image) }
            dismiss()
        }
    }

    final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        private let finish: (UIImage?) -> Void

        init(finish: @escaping (UIImage?) -> Void) {
            self.finish = finish
        }

        func imagePickerController(
            _ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]
        ) {
            finish(info[.originalImage] as? UIImage)
        }

        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) {
            finish(nil)
        }
    }
}
