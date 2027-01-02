import ImageIO
import NanobotDesign
import NanobotModel
import SwiftUI
import UIKit

/// Images full screen: swipe between them, pinch or double-tap to zoom, tap to clear the controls,
/// drag down to close.
struct ImageViewer: View {
    let images: [MediaAttachment]
    /// The app's own scheme; the viewer itself is dark in both.
    let colorScheme: ColorScheme
    let onShow: (Int) -> Void
    @State private var index: Int
    @State private var showsControls = true
    @State private var file: URL?
    @Environment(\.media) private var media
    @Environment(\.dismiss) private var dismiss

    init(images: [MediaAttachment], start: Int, colorScheme: ColorScheme, onShow: @escaping (Int) -> Void) {
        self.images = images
        self.colorScheme = colorScheme
        self.onShow = onShow
        _index = State(initialValue: start)
    }

    var body: some View {
        TabView(selection: $index) {
            ForEach(images.indices, id: \.self) { index in
                ImagePage(attachment: images[index], colorScheme: colorScheme) {
                    withAnimation(.easeInOut(duration: 0.2)) { showsControls.toggle() }
                }
                .ignoresSafeArea()
                .tag(index)
            }
        }
        .tabViewStyle(.page(indexDisplayMode: .never))
        .ignoresSafeArea()
        .background(.black)
        .overlay(alignment: .top) {
            if showsControls { controls.transition(.opacity) }
        }
        .statusBarHidden(!showsControls)
        .environment(\.colorScheme, .dark)
        .onChange(of: index) { onShow(index) }
        .task(id: index) {
            file = nil
            file = try? await media?.file(images[index])
        }
    }

    private var controls: some View {
        ZStack {
            if images.count > 1 {
                Text("\(index + 1) of \(images.count)")
                    .font(.subheadline.weight(.medium).monospacedDigit())
                    .foregroundStyle(.white)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 8)
                    .glassEffect(.regular, in: .capsule)
            }
            HStack {
                Button("Close", systemImage: "xmark") { dismiss() }
                Spacer()
                if let file {
                    ShareLink(item: file)
                }
            }
            .labelStyle(.iconOnly)
            .font(.body.weight(.semibold))
            .buttonStyle(.glass)
            .buttonBorderShape(.circle)
            .controlSize(.large)
            .tint(.white)
        }
        .padding(.horizontal, 16)
        .padding(.top, 4)
    }
}

private struct ImagePage: View {
    let attachment: MediaAttachment
    let colorScheme: ColorScheme
    let tap: () -> Void
    @State private var picture: MediaStore.Picture?
    @State private var failure: String?
    @Environment(\.media) private var media

    var body: some View {
        ZStack {
            // The transcript's copy fills in until the full one is decoded.
            if let image = picture?.image ?? media?.thumbnail(attachment) {
                ZoomableImage(image: image, animation: picture?.data, colorScheme: colorScheme, tap: tap)
                    .accessibilityElement()
                    .accessibilityLabel(attachment.name.isEmpty ? "Image" : attachment.name)
                    .accessibilityAddTraits(.isImage)
            } else if let failure {
                ContentUnavailableView("Couldn't load this image", systemImage: "photo", description: Text(failure))
            } else {
                ProgressView().tint(.white)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .task {
            guard picture == nil else { return }
            do {
                picture = try await media?.loadPicture(attachment)
            } catch {
                failure = error.localizedDescription
            }
        }
    }
}

private struct ZoomableImage: UIViewRepresentable {
    let image: UIImage
    /// The file, which may hold more frames than `image`.
    let animation: Data?
    let colorScheme: ColorScheme
    let tap: () -> Void

    func makeUIView(context: Context) -> ZoomView { ZoomView() }

    func updateUIView(_ view: ZoomView, context: Context) {
        view.onTap = tap
        // Dark ink on a clear background would vanish on black: keep what the transcript shows behind it.
        let traits = UITraitCollection(userInterfaceStyle: colorScheme == .dark ? .dark : .light)
        view.backing = image.isOpaque ? nil : UIColor(Palette.inset).resolvedColor(with: traits)
        view.show(image, animation: context.environment.accessibilityReduceMotion ? nil : animation)
    }
}

private final class ZoomView: UIScrollView, UIScrollViewDelegate {
    var onTap: () -> Void = {}
    var backing: UIColor? {
        didSet { imageView.backgroundColor = backing }
    }
    private let imageView = UIImageView()
    private var fitted = CGSize.zero
    private var animation: Data?
    private var isAnimating = false

    init() {
        super.init(frame: .zero)
        delegate = self
        contentInsetAdjustmentBehavior = .never
        showsVerticalScrollIndicator = false
        showsHorizontalScrollIndicator = false
        decelerationRate = .fast
        imageView.contentMode = .scaleAspectFit
        addSubview(imageView)
        let twice = UITapGestureRecognizer(target: self, action: #selector(doubleTapped))
        twice.numberOfTapsRequired = 2
        let once = UITapGestureRecognizer(target: self, action: #selector(tapped))
        once.require(toFail: twice)
        addGestureRecognizer(twice)
        addGestureRecognizer(once)
    }

    @available(*, unavailable)
    required init?(coder: NSCoder) { fatalError("not used from a storyboard") }

    func show(_ image: UIImage, animation: Data?) {
        let isReshaped = imageView.image.map { abs($0.size.width / $0.size.height - image.size.width / image.size.height) > 0.01 } ?? true
        if !isAnimating { imageView.image = image }
        if isReshaped { fitted = .zero }
        if animation != self.animation {
            self.animation = animation
            animate()
        }
        setNeedsLayout()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        if fitted != bounds.size, let image = imageView.image, bounds.width > 0, bounds.height > 0 {
            fitted = bounds.size
            zoomScale = 1
            let scale = min(bounds.width / image.size.width, bounds.height / image.size.height)
            imageView.frame = CGRect(x: 0, y: 0, width: image.size.width * scale, height: image.size.height * scale)
            contentSize = imageView.frame.size
            // Far enough to see single pixels of the file, and at least enough to be worth it.
            maximumZoomScale = max(3, 2 / (scale * traitCollection.displayScale))
        }
        centre()
    }

    override func didMoveToWindow() {
        super.didMoveToWindow()
        animate()
    }

    func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView }
    func scrollViewDidZoom(_ scrollView: UIScrollView) { centre() }

    private func centre() {
        let x = max(0, (bounds.width - contentSize.width) / 2)
        let y = max(0, (bounds.height - contentSize.height) / 2)
        let inset = UIEdgeInsets(top: y, left: x, bottom: y, right: x)
        if contentInset != inset { contentInset = inset }
    }

    /// Plays a file with several frames for as long as it is on screen.
    private func animate() {
        guard window != nil, !isAnimating, let animation,
              let source = CGImageSourceCreateWithData(animation as CFData, nil), CGImageSourceGetCount(source) > 1 else { return }
        isAnimating = true
        let status = CGAnimateImageDataWithBlock(animation as CFData, nil) { [weak self] _, frame, stop in
            let goesOn = MainActor.assumeIsolated {
                guard let self, self.window != nil else {
                    self?.isAnimating = false
                    return false
                }
                self.imageView.image = UIImage(cgImage: frame)
                return true
            }
            if !goesOn { stop.pointee = true }
        }
        if status != noErr { isAnimating = false }
    }

    @objc private func tapped() { onTap() }

    @objc private func doubleTapped(_ gesture: UITapGestureRecognizer) {
        if zoomScale > 1 {
            setZoomScale(1, animated: true)
        } else {
            let point = gesture.location(in: imageView)
            let size = CGSize(width: bounds.width / 2.5, height: bounds.height / 2.5)
            zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height),
                 animated: true)
        }
    }
}

extension UIImage {
    fileprivate var isOpaque: Bool {
        switch cgImage?.alphaInfo {
        case .none?, .noneSkipFirst?, .noneSkipLast?: true
        default: false
        }
    }
}
