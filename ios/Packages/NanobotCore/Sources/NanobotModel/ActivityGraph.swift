import Foundation

/// Git-style layout for one activity run, drawn one row segment at a time.
///
/// Lane 0 is the main agent. Calls the gateway ran in one concurrent batch (same `batch_id`)
/// fork off the trunk together at the batch's first row, each on its own side lane, and join
/// back after the batch's last row. Only gateway-provided structure is used: nothing is
/// inferred from arguments or output.
public struct ActivityGraph: Sendable, Equatable {
    public struct Segment: Sendable, Equatable {
        /// Lane of this row's node.
        public var lane: Int
        /// Side lanes that leave the trunk at the top of this row.
        public var forks: [Int] = []
        /// Side lanes that rejoin the trunk at the bottom of this row.
        public var joins: [Int] = []
        /// Side lanes running straight through this row.
        public var passes: [Int] = []
    }

    public static let maxSideLanes = 3

    public private(set) var segments: [Segment]
    public private(set) var laneCount: Int

    public init(calls: [ToolCall]) {
        segments = calls.map { _ in Segment(lane: 0) }
        laneCount = 1
        var start = 0
        while start < calls.count {
            var end = start + 1
            if let batch = calls[start].batchId {
                while end < calls.count, calls[end].batchId == batch { end += 1 }
            }
            if end - start >= 2 { layoutBatch(start..<end) }
            start = end
        }
    }

    private mutating func layoutBatch(_ rows: Range<Int>) {
        // The first call stays on the trunk; the rest fan out, sharing the last lane past the cap.
        let lanes = rows.map { min($0 - rows.lowerBound, Self.maxSideLanes) }
        let sideLanes = Array(Set(lanes.filter { $0 > 0 })).sorted()
        laneCount = max(laneCount, (sideLanes.last ?? 0) + 1)
        for (offset, row) in rows.enumerated() {
            segments[row].lane = lanes[offset]
            if row == rows.lowerBound { segments[row].forks = sideLanes }
            if row == rows.upperBound - 1 {
                segments[row].joins = sideLanes
            } else if row != rows.lowerBound {
                segments[row].passes = sideLanes
            }
        }
    }
}
