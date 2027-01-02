import SwiftUI

/// One row of a git-style graph: a node on its lane, plus the lines that fork, pass, and join here.
///
/// Rows stack with no spacing so their lines connect; the node sits at `nodeY` so it stays level
/// with the row's first line of text when the row expands.
public struct GraphRail: View {
    public enum Node: Sendable, Equatable { case running, done, failed }

    public struct Row: Sendable, Equatable {
        public var lane: Int
        public var forks: [Int]
        public var joins: [Int]
        public var passes: [Int]
        public var continuesAbove: Bool
        public var continuesBelow: Bool
        public var node: Node

        public init(
            lane: Int, forks: [Int] = [], joins: [Int] = [], passes: [Int] = [], continuesAbove: Bool,
            continuesBelow: Bool, node: Node
        ) {
            self.lane = lane
            self.forks = forks
            self.joins = joins
            self.passes = passes
            self.continuesAbove = continuesAbove
            self.continuesBelow = continuesBelow
            self.node = node
        }
    }

    private let row: Row
    private let laneCount: Int
    private let nodeY: CGFloat
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    public init(_ row: Row, laneCount: Int, nodeY: CGFloat = 16) {
        self.row = row
        self.laneCount = laneCount
        self.nodeY = nodeY
    }

    public static func width(laneCount: Int) -> CGFloat { x(max(laneCount, 1) - 1) + 8 }
    static func x(_ lane: Int) -> CGFloat { 8 + CGFloat(lane) * 15 }

    public var body: some View {
        TimelineView(.animation(minimumInterval: 1 / 30, paused: row.node != .running || reduceMotion)) { context in
            let phase = row.node == .running && !reduceMotion
                ? context.date.timeIntervalSinceReferenceDate.truncatingRemainder(dividingBy: 1.4) / 1.4 : 0
            Canvas { canvas, size in draw(in: &canvas, size: size, pulse: phase) }
        }
        .frame(width: Self.width(laneCount: laneCount))
        .frame(maxHeight: .infinity)
        .accessibilityHidden(true)
    }

    private func draw(in canvas: inout GraphicsContext, size: CGSize, pulse: Double) {
        let style = StrokeStyle(lineWidth: 1.6, lineCap: .round)
        let trunk = Self.x(0)
        let bend: CGFloat = 16
        func stroke(_ path: Path, lane: Int) { canvas.stroke(path, with: .color(Palette.lane(lane)), style: style) }

        // The main agent's line runs through every row it spans.
        var main = Path()
        main.move(to: CGPoint(x: trunk, y: row.continuesAbove ? 0 : nodeY))
        let joinsHere = !row.joins.isEmpty
        main.addLine(to: CGPoint(x: trunk, y: row.continuesBelow ? size.height : joinsHere ? nodeY + bend : nodeY))
        if row.continuesAbove || row.continuesBelow || joinsHere || !row.forks.isEmpty { stroke(main, lane: 0) }

        for lane in row.passes {
            var path = Path()
            path.move(to: CGPoint(x: Self.x(lane), y: 0))
            path.addLine(to: CGPoint(x: Self.x(lane), y: size.height))
            stroke(path, lane: lane)
        }
        for lane in row.forks {
            let x = Self.x(lane)
            var path = Path()
            path.move(to: CGPoint(x: trunk, y: nodeY))
            path.addCurve(
                to: CGPoint(x: x, y: nodeY + bend),
                control1: CGPoint(x: trunk, y: nodeY + bend * 0.7),
                control2: CGPoint(x: x, y: nodeY + bend * 0.3))
            path.addLine(to: CGPoint(x: x, y: size.height))
            stroke(path, lane: lane)
        }
        for lane in row.joins {
            let x = Self.x(lane)
            var path = Path()
            path.move(to: CGPoint(x: x, y: 0))
            path.addLine(to: CGPoint(x: x, y: nodeY))
            path.addCurve(
                to: CGPoint(x: trunk, y: nodeY + bend),
                control1: CGPoint(x: x, y: nodeY + bend * 0.7),
                control2: CGPoint(x: trunk, y: nodeY + bend * 0.3))
            stroke(path, lane: lane)
        }

        let center = CGPoint(x: Self.x(row.lane), y: nodeY)
        let color = row.node == .failed ? Palette.danger : Palette.lane(row.lane)
        let radius: CGFloat = 4.5
        let dot = Path(ellipseIn: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
        switch row.node {
        case .done, .failed:
            canvas.fill(dot, with: .color(color))
        case .running:
            let halo = radius + 5 * pulse
            canvas.fill(
                Path(ellipseIn: CGRect(x: center.x - halo, y: center.y - halo, width: halo * 2, height: halo * 2)),
                with: .color(color.opacity(0.35 * (1 - pulse))))
            canvas.fill(dot, with: .color(Palette.card))
            canvas.stroke(dot, with: .color(color), lineWidth: 1.8)
        }
    }
}
