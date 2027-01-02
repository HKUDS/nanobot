import NanobotDesign
import NanobotModel
import NanobotProtocol
import SwiftUI

/// One run of tool calls as a git-style graph: parallel batches fan out onto their own lanes.
struct ActivityCard: View {
    let calls: [ToolCall]
    let notes: [String]
    let isLive: Bool
    @State private var expanded: Bool?
    @State private var openCall: String?
    @Environment(\.disclose) private var disclose

    private var isRunning: Bool { calls.contains { $0.state == .running } }
    /// Short runs and live runs stay open; long finished runs fold into their summary.
    private var isExpanded: Bool { expanded ?? (isRunning || calls.count <= 4) }
    private var failures: Int { calls.count { $0.state == .failed } }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            if !calls.isEmpty {
                header
                if isExpanded {
                    let graph = ActivityGraph(calls: calls)
                    VStack(alignment: .leading, spacing: 0) {
                        ForEach(Array(calls.enumerated()), id: \.element.id) { index, call in
                            CallRow(
                                call: call,
                                rail: rail(graph.segments[index], call: call, index: index),
                                laneCount: graph.laneCount,
                                isOpen: openCall == call.id
                            ) {
                                disclose { openCall = openCall == call.id ? nil : call.id }
                            }
                        }
                    }
                    .padding(.top, 8)
                    .transition(.reveal)
                }
            }
            if !notes.isEmpty && (isExpanded || calls.isEmpty) {
                VStack(alignment: .leading, spacing: 4) {
                    // The same progress line can repeat, so its position is its identity.
                    ForEach(Array(notes.enumerated()), id: \.offset) { _, note in
                        Text(note)
                            .font(.footnote)
                            .foregroundStyle(.secondary)
                    }
                }
                .padding(.top, calls.isEmpty ? 0 : 8)
                .shimmer(isLive && calls.isEmpty)
            }
        }
        .card(padding: 12)
    }

    private var header: some View {
        Button {
            disclose { expanded = !isExpanded }
        } label: {
            HStack(spacing: 8) {
                Image(systemName: "point.3.filled.connected.trianglepath.dotted")
                    .foregroundStyle(Palette.brand)
                Text(ToolCall.summary(of: calls)).shimmer(isRunning)
                if failures > 0 {
                    Text("· \(failures) failed").foregroundStyle(Palette.danger)
                }
                Spacer(minLength: 4)
                if isRunning {
                    ProgressView().controlSize(.small)
                }
                Image(systemName: "chevron.right")
                    .font(.caption.weight(.bold))
                    .foregroundStyle(.tertiary)
                    .rotationEffect(.degrees(isExpanded ? 90 : 0))
            }
            .font(.subheadline.weight(.semibold))
            .lineLimit(1)
            .contentShape(.rect)
        }
        .buttonStyle(.plain)
        .accessibilityValue(isExpanded ? "Expanded" : "Collapsed")
    }

    private func rail(_ segment: ActivityGraph.Segment, call: ToolCall, index: Int) -> GraphRail.Row {
        GraphRail.Row(
            lane: segment.lane,
            forks: segment.forks,
            joins: segment.joins,
            passes: segment.passes,
            continuesAbove: index > 0,
            continuesBelow: index < calls.count - 1,
            node: call.state == .running ? .running : call.state == .failed ? .failed : .done
        )
    }
}

struct CallRow: View {
    let call: ToolCall
    let rail: GraphRail.Row
    let laneCount: Int
    let isOpen: Bool
    let toggle: () -> Void

    private var output: String? { call.output }

    var body: some View {
        HStack(alignment: .top, spacing: 8) {
            GraphRail(rail, laneCount: laneCount)
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .firstTextBaseline, spacing: 6) {
                    Text(call.label)
                        .font(.subheadline.weight(.medium))
                        .foregroundStyle(call.state == .failed ? Palette.danger : .primary)
                        .layoutPriority(1)
                    Text(call.detail)
                        .font(.system(.footnote, design: .monospaced))
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                    Spacer(minLength: 0)
                    if output != nil {
                        Image(systemName: "chevron.down")
                            .font(.caption2.weight(.bold))
                            .foregroundStyle(.tertiary)
                            .rotationEffect(.degrees(isOpen ? 180 : 0))
                    }
                }
                if isOpen, let output {
                    ToolOutput(text: output, isError: call.state == .failed)
                        .padding(.top, 8)
                        .transition(.reveal)
                }
            }
            .padding(.vertical, 6)
        }
        .contentShape(.rect)
        .onTapGesture { if output != nil { toggle() } }
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(output != nil ? .isButton : [])
    }
}

struct ToolOutput: View {
    let text: String
    let isError: Bool

    var body: some View {
        ScrollView([.vertical, .horizontal], showsIndicators: false) {
            Text(String(text.prefix(6_000)))
                .font(.system(.caption, design: .monospaced))
                .foregroundStyle(isError ? Palette.danger : .secondary)
                .textSelection(.enabled)
                .fixedSize()
                .padding(10)
                .frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(maxHeight: 200)
        .fixedSize(horizontal: false, vertical: true)
        .background(Palette.inset, in: .rect(cornerRadius: 10, style: .continuous))
    }
}

struct FileEditsCard: View {
    let edits: [FileEdit]

    private var added: Int { edits.reduce(0) { $0 + ($1.added ?? 0) } }
    private var deleted: Int { edits.reduce(0) { $0 + ($1.deleted ?? 0) } }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack(spacing: 8) {
                Image(systemName: "doc.badge.plus").foregroundStyle(Palette.brand)
                Text(edits.count == 1 ? "Changed 1 file" : "Changed \(edits.count) files")
                Spacer()
                LineCounts(added: added, deleted: deleted)
            }
            .font(.subheadline.weight(.semibold))
            VStack(spacing: 0) {
                ForEach(Array(edits.enumerated()), id: \.offset) { index, edit in
                    if index > 0 { Rectangle().fill(Palette.hairline).frame(height: 1).padding(.leading, 30) }
                    FileEditRow(edit: edit)
                }
            }
        }
        .card(padding: 12)
    }
}

struct FileEditRow: View {
    let edit: FileEdit

    private var path: String { edit.path ?? "file" }
    private var name: String { (path as NSString).lastPathComponent }
    private var folder: String { (path as NSString).deletingLastPathComponent }

    var body: some View {
        HStack(spacing: 10) {
            Image(systemName: icon.name)
                .font(.subheadline)
                .foregroundStyle(icon.color)
                .frame(width: 20)
            VStack(alignment: .leading, spacing: 1) {
                Text(name).font(.subheadline.weight(.medium)).lineLimit(1)
                if !folder.isEmpty {
                    Text(folder)
                        .font(.caption)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .truncationMode(.head)
                }
            }
            Spacer(minLength: 8)
            if edit.status == "error" {
                Text("Failed").font(.caption.weight(.medium)).foregroundStyle(Palette.danger)
            } else {
                LineCounts(added: edit.added ?? 0, deleted: edit.deleted ?? 0).font(.caption.weight(.medium))
                DiffBar(added: edit.added ?? 0, deleted: edit.deleted ?? 0)
            }
        }
        .padding(.vertical, 8)
        .accessibilityElement(children: .combine)
    }

    private var icon: (name: String, color: Color) {
        if edit.status == "error" { return ("exclamationmark.triangle", Palette.danger) }
        switch edit.operation {
        case "create": return ("plus.square", Palette.success)
        case "delete": return ("minus.square", Palette.danger)
        default: return ("square.and.pencil", Palette.brandDeep)
        }
    }
}

struct LineCounts: View {
    let added: Int
    let deleted: Int

    var body: some View {
        HStack(spacing: 6) {
            Text("+\(added)").foregroundStyle(Palette.success)
            Text("−\(deleted)").foregroundStyle(Palette.danger)
        }
        .monospacedDigit()
        .accessibilityLabel("\(added) lines added, \(deleted) removed")
    }
}
