import SwiftUI
import UIKit

/// Keeps the reader's place while earlier messages are added above it.
///
/// Once the reader has scrolled, SwiftUI holds the distance from the top, so rows added there push
/// down everything on screen; anchoring to a row's identity or moving a `ScrollPosition` only works
/// while the list is still. The scroll view underneath can move its offset mid-scroll without
/// stopping: this lays the new rows out, sees how far the rows on screen moved, and moves the offset
/// by as much, all before the next frame.
@MainActor final class ReadingPlace {
    weak var scrollView: UIScrollView?
    var phase: ScrollPhase = .idle
    /// A view behind each row that's laid out, to read its place from right after a layout. SwiftUI's
    /// geometry callbacks can't say: they also report places it only tried, and nothing when a row goes.
    private let markers = NSMapTable<NSNumber, UIView>.strongToWeakObjects()

    func mark(_ id: Int, with view: UIView) { markers.setObject(view, forKey: id as NSNumber) }

    /// A tap on the status bar scrolls without a phase, all the way to the top.
    var isGoingToTop: Bool { phase == .idle && scrollView?.isScrollAnimating == true }

    /// Laying out a page can cost a frame or two, which shows only while the list moves. So this waits
    /// for it to rest, or until the reader has less than a screen left above.
    func readyForMore() async {
        while scrollView?.window != nil, phase == .animating || isGoingToTop || (phase != .idle && screensAbove > 1) {
            try? await Task.sleep(for: .milliseconds(50))
        }
    }

    private var screensAbove: CGFloat {
        guard let scrollView, scrollView.bounds.height > 0 else { return 0 }
        return (scrollView.contentOffset.y + scrollView.adjustedContentInset.top) / scrollView.bounds.height
    }

    /// Runs `insert`, which adds `count` rows above the `total` there are, without moving the ones on screen.
    func keep(adding count: Int, to total: Int, _ insert: () -> Void) {
        guard let scrollView, let window = scrollView.window else { return insert() }
        let before = rowsOnScreen(of: scrollView)
        insert()
        // Close to where the rows on screen will be, so that layout builds few others on the way.
        let average = scrollView.contentSize.height / CGFloat(max(total, 1))
        scrollView.contentOffset.y += average * CGFloat(count)
        // Rows laid out along the way correct SwiftUI's estimates of the rest, which can move these again.
        for _ in 0..<8 {
            window.layoutIfNeeded()
            let now = rowsOnScreen(of: scrollView)
            var offset = scrollView.contentOffset.y
            let drifts = now.compactMap { id, top in before[id].map { top - $0 } }.sorted()
            if !drifts.isEmpty {
                // Now and then a row or two still sit where the last pass put them, so go by most of them.
                offset += drifts[drifts.count / 2]
            } else if let above = before.keys.max(), let first = now.keys.min(), first > above {
                // Ids run down the list, so these rows are too far down, and by about this much.
                offset -= average * CGFloat(first - above)
            } else if let below = before.keys.min(), let last = now.keys.max(), last < below {
                offset += average * CGFloat(below - last)
            }
            // The end stays at the bottom, also where the rows shown so far didn't fill the screen, and
            // the first row at the top.
            let insets = scrollView.adjustedContentInset
            offset = min(max(offset, -insets.top), max(scrollView.contentSize.height + insets.bottom - scrollView.bounds.height, -insets.top))
            if abs(offset - scrollView.contentOffset.y) < 0.5 { break }
            scrollView.contentOffset.y = offset
        }
    }

    /// How far down the screen each row on it starts. Until the next frame, a row that has gone can
    /// still have a view where it used to be. Neighbours have neighbouring ids, so it stands apart from
    /// the run of rows that are really there.
    private func rowsOnScreen(of scrollView: UIScrollView) -> [Int: CGFloat] {
        var rows: [Int: CGFloat] = [:]
        for id in markers.keyEnumerator().allObjects.compactMap({ $0 as? NSNumber }) {
            guard let view = markers.object(forKey: id), view.window != nil else { continue }
            let frame = view.convert(view.bounds, to: scrollView)
            guard frame.intersects(scrollView.bounds) else { continue }
            rows[id.intValue] = frame.minY - scrollView.contentOffset.y
        }
        var runs: [[Int]] = []
        for id in rows.keys.sorted() {
            // Rows without text or files have ids too, but aren't shown.
            if let last = runs.last?.last, id - last <= 3 { runs[runs.count - 1].append(id) } else { runs.append([id]) }
        }
        let run = Set(runs.max { $0.count < $1.count } ?? [])
        return rows.filter { run.contains($0.key) }
    }
}

/// Goes behind a row, for `ReadingPlace` to see where the row is.
struct RowMarker: UIViewRepresentable {
    let id: Int
    let place: ReadingPlace

    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        return view
    }

    func updateUIView(_ view: UIView, context: Context) { place.mark(id, with: view) }
}

/// Hands over the scroll view this is placed in.
struct EnclosingScrollView: UIViewRepresentable {
    let found: @MainActor (UIScrollView) -> Void

    func makeUIView(context: Context) -> UIView { Finder(found: found) }
    func updateUIView(_ view: UIView, context: Context) {}

    private final class Finder: UIView {
        private let found: @MainActor (UIScrollView) -> Void

        init(found: @escaping @MainActor (UIScrollView) -> Void) {
            self.found = found
            super.init(frame: .zero)
            isUserInteractionEnabled = false
        }

        @available(*, unavailable)
        required init?(coder: NSCoder) { nil }

        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard window != nil else { return }
            var ancestor = superview
            while let view = ancestor {
                if let scrollView = view as? UIScrollView { return found(scrollView) }
                ancestor = view.superview
            }
        }
    }
}
