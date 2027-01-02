import AVFoundation
import NanobotDesign
import NanobotProtocol
import SwiftUI
import VisionKit

/// Reads the gateway's QR code with the camera, or takes the code copied from the WebUI.
struct PairingScanner: View {
    private enum Camera { case asking, on, refused, missing }

    let found: (PairingInvitation) -> Void
    @Environment(\.dismiss) private var dismiss
    @Environment(\.openURL) private var openURL
    @State private var camera = Camera.asking
    /// Something was read or pasted that isn't an invitation.
    @State private var isWrongCode = false

    var body: some View {
        NavigationStack {
            VStack(spacing: 24) {
                viewfinder
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .clipShape(.rect(cornerRadius: 28, style: .continuous))
                VStack(spacing: 6) {
                    Text(isWrongCode ? "That isn't a nanobot code" : "Scan the code on your computer")
                        .font(.headline)
                        .foregroundStyle(isWrongCode ? Palette.danger : Palette.ink)
                    Text("In the WebUI, open Settings\u{a0}›\u{a0}Devices and choose Connect\u{a0}phone.")
                        .font(.subheadline)
                        .foregroundStyle(.secondary)
                }
                .multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
                HStack(spacing: 12) {
                    Text("Copied the code?").font(.subheadline).foregroundStyle(.secondary)
                    PasteButton(payloadType: String.self) { texts in read(texts.first ?? "") }
                        .buttonBorderShape(.capsule)
                }
            }
            .padding(.horizontal, 20)
            .padding(.bottom, 16)
            .navigationTitle("Scan QR Code")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarTrailing) { Button(role: .close) { dismiss() } }
            }
        }
        .animation(.snappy, value: isWrongCode)
        .sensoryFeedback(.error, trigger: isWrongCode) { _, now in now }
        .task { await start() }
    }

    @ViewBuilder
    private var viewfinder: some View {
        switch camera {
        case .asking:
            Color.black
        case .on:
            CodeCamera(read: read).overlay { ScanFrame() }
        case .refused:
            ContentUnavailableView {
                Label("The camera is off for nanobot", systemImage: "camera")
            } description: {
                Text("Turn it on in Settings, or paste the code below.")
            } actions: {
                Button("Open Settings") { URL(string: UIApplication.openSettingsURLString).map { openURL($0) } }
                    .buttonStyle(.glass)
            }
        case .missing:
            ContentUnavailableView(
                "No camera to scan with", systemImage: "camera", description: Text("Paste the code below instead."))
        }
    }

    private func start() async {
        guard DataScannerViewController.isSupported else { return camera = .missing }
        let isAllowed = await AVCaptureDevice.requestAccess(for: .video)
        camera = !isAllowed ? .refused : DataScannerViewController.isAvailable ? .on : .missing
    }

    private func read(_ text: String) {
        guard let invitation = PairingInvitation(text) else { return isWrongCode = true }
        found(invitation)
        dismiss()
    }
}

/// Where to hold the code. The whole picture is read, not just this part.
private struct ScanFrame: View {
    var body: some View {
        RoundedRectangle(cornerRadius: 32, style: .continuous)
            .strokeBorder(.white.opacity(0.9), lineWidth: 3)
            .aspectRatio(1, contentMode: .fit)
            .frame(maxWidth: 240)
            .shadow(color: .black.opacity(0.4), radius: 12)
            .accessibilityHidden(true)
    }
}

private struct CodeCamera: UIViewControllerRepresentable {
    let read: (String) -> Void

    func makeCoordinator() -> Coordinator { Coordinator(read: read) }

    func makeUIViewController(context: Context) -> DataScannerViewController {
        let scanner = DataScannerViewController(
            recognizedDataTypes: [.barcode(symbologies: [.qr])], qualityLevel: .balanced, isHighlightingEnabled: true)
        scanner.delegate = context.coordinator
        try? scanner.startScanning()
        return scanner
    }

    func updateUIViewController(_ scanner: DataScannerViewController, context: Context) { context.coordinator.read = read }

    static func dismantleUIViewController(_ scanner: DataScannerViewController, coordinator: Coordinator) {
        scanner.stopScanning()
    }

    @MainActor
    final class Coordinator: NSObject, DataScannerViewControllerDelegate {
        var read: (String) -> Void
        /// Each code counts once, however long the camera looks at it.
        private var last: String?

        init(read: @escaping (String) -> Void) { self.read = read }

        func dataScanner(_ scanner: DataScannerViewController, didAdd added: [RecognizedItem], allItems: [RecognizedItem]) {
            for case .barcode(let code) in added {
                guard let text = code.payloadStringValue, text != last else { continue }
                last = text
                read(text)
            }
        }
    }
}
