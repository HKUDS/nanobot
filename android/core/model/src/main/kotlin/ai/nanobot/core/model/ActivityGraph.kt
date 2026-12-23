package ai.nanobot.core.model

import ai.nanobot.core.protocol.FileEditWire
import ai.nanobot.core.protocol.ToolEventWire
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.intOrNull

enum class ToolCallState { RUNNING, DONE, FAILED, STOPPED }

enum class ToolNodeKind {
    REASONING,
    FILE_EDIT,
    INSPECT,
    COMMAND,
    EXEC_SESSION,
    SUBAGENT_FORK,
    SUBAGENT_SEND,
    SUBAGENT_MERGE,
    CLOCK,
    WEB,
    TOOL,
}

/**
 * Redacts obvious secrets/tokens from activity command hints and terminal outputs,
 * mirroring WebUI `webui/src/lib/activity-text.ts`.
 */
object ActivityTextRedactor {
    private val secretPatterns = listOf(
        Regex("""(?i)(Bearer\s+)[A-Za-z0-9\-._~+/=]{8,}"""),
        Regex("""(?i)((?:api[_-]?key|token|secret|password|passwd|authorization)\s*[:=]\s*['"]?)[^\s'",;]{6,}"""),
        Regex("""\b(sk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|xox[baprs]-[A-Za-z0-9-]{10,})\b"""),
    )

    fun redact(text: String?): String? {
        if (text.isNullOrEmpty()) return text
        var out = text
        out = secretPatterns[0].replace(out, "$1[REDACTED]")
        out = secretPatterns[1].replace(out, "$1[REDACTED]")
        out = secretPatterns[2].replace(out, "[REDACTED]")
        return out
    }
}

data class ToolCallItem(
    val id: String,
    val name: String,
    val label: String,
    val detail: String,
    val batchId: String? = null,
    val state: ToolCallState = ToolCallState.DONE,
    val output: String? = null,
    val elapsedMs: Long? = null,
    val nodeKind: ToolNodeKind = classifyToolNodeKind(name),
    val action: String? = null,
    val asyncKey: String? = null,
    val command: String? = null,
    val exitCode: Int? = null,
    val timedOut: Boolean = false,
    val filePaths: List<String> = emptyList(),
) {
    val redactedDetail: String get() = ActivityTextRedactor.redact(detail).orEmpty()
    val redactedOutput: String? get() = ActivityTextRedactor.redact(output)
    val redactedCommand: String? get() = ActivityTextRedactor.redact(command)

    companion object {
        fun fromWire(wire: ToolEventWire, fallbackIndex: Int): ToolCallItem {
            val rawName = wire.resolvedName
            val phase = wire.phase?.lowercase()
            val status = wire.status?.lowercase()
            val state = when {
                phase == "cancelled" || status == "cancelled" || status == "stopped" -> ToolCallState.STOPPED
                phase == "error" || status == "error" || status == "failed" || wire.error != null -> ToolCallState.FAILED
                phase == "start" || status == "running" -> ToolCallState.RUNNING
                else -> ToolCallState.DONE
            }
            val wireError = wire.error
            val wireResult = wire.result
            val outputText = when {
                wireError != null -> stringifyElement(wireError)
                wireResult != null -> stringifyElement(wireResult)
                else -> null
            }
            val argsObj = wire.arguments as? JsonObject
            val resultObj = wireResult as? JsonObject
            val action = argsObj?.strField("action")?.lowercase()
            val command = argsObj?.strField("command") ?: argsObj?.strField("cmd")
            val exitCode = resultObj?.intField("exit_code") ?: resultObj?.intField("returncode")
            val timedOut = resultObj?.boolField("timed_out") == true ||
                wire.errorCode.equals("timeout", ignoreCase = true)
            val asyncKey = argsObj?.strField("session_id")
                ?: argsObj?.strField("task_id")
                ?: argsObj?.strField("subagent_id")
                ?: resultObj?.strField("session_id")
                ?: resultObj?.strField("task_id")
                ?: resultObj?.strField("subagent_id")
            val filePaths = extractFilePaths(wire.files, argsObj)
            val detail = wire.summary?.takeIf { it.isNotBlank() }
                ?: extractArgHint(wire.arguments)
                ?: ""
            return ToolCallItem(
                id = wire.callId ?: wire.id ?: "${rawName}_$fallbackIndex",
                name = rawName,
                label = humanizeToolName(rawName),
                detail = detail,
                batchId = wire.batchId?.takeIf { it.isNotBlank() },
                state = state,
                output = outputText?.takeIf { it.isNotBlank() },
                elapsedMs = wire.elapsedMs,
                nodeKind = classifyToolNodeKind(rawName, wire.arguments),
                action = action,
                asyncKey = asyncKey,
                command = command,
                exitCode = exitCode,
                timedOut = timedOut,
                filePaths = filePaths,
            )
        }

        fun classifyToolNodeKind(rawName: String, args: JsonElement? = null): ToolNodeKind {
            val n = rawName.lowercase()
            val action = (args as? JsonObject)?.strField("action")?.lowercase()
            return when {
                n == "write_file" || n == "edit_file" || n == "apply_patch" -> ToolNodeKind.FILE_EDIT
                n == "exec_session" -> ToolNodeKind.EXEC_SESSION
                n == "exec" || n == "shell" || n == "bash" || n == "run_command" -> ToolNodeKind.COMMAND
                n == "spawn" || (n == "subagent" && action == "create") -> ToolNodeKind.SUBAGENT_FORK
                n == "subagent" && action == "send" -> ToolNodeKind.SUBAGENT_SEND
                n == "subagent" && (action == "check" || action == "wait" || action == "cancel" || action == "list") -> ToolNodeKind.SUBAGENT_MERGE
                n == "read_session" -> ToolNodeKind.SUBAGENT_MERGE
                n == "cron" || n == "sleep" || n == "wait" -> ToolNodeKind.CLOCK
                n == "web_search" || n == "web_fetch" -> ToolNodeKind.WEB
                n.contains("read") || n.contains("list") || n.contains("search") || n.contains("grep") ||
                    n.contains("find") || n.contains("glob") || n.contains("memory") -> ToolNodeKind.INSPECT
                else -> ToolNodeKind.TOOL
            }
        }

        fun summarize(
            calls: List<ToolCallItem>,
            fileEdits: List<FileEditWire> = emptyList(),
        ): ActivitySummaryStats {
            val runningCalls = calls.filter { it.state == ToolCallState.RUNNING }
            val latestRunning = runningCalls.lastOrNull()
            val commandCount = calls.count { it.nodeKind == ToolNodeKind.COMMAND || it.nodeKind == ToolNodeKind.EXEC_SESSION }
            val lookupCount = calls.count { it.nodeKind == ToolNodeKind.INSPECT || it.nodeKind == ToolNodeKind.WEB }
            val subagentCount = calls.count {
                it.nodeKind == ToolNodeKind.SUBAGENT_FORK ||
                    it.nodeKind == ToolNodeKind.SUBAGENT_SEND ||
                    it.nodeKind == ToolNodeKind.SUBAGENT_MERGE
            }
            val failedCount = calls.count { it.state == ToolCallState.FAILED }
            val stoppedCount = calls.count { it.state == ToolCallState.STOPPED }
            val uniqueFiles = fileEdits.map { it.resolvedPath }.distinct()
            return ActivitySummaryStats(
                totalTools = calls.size,
                runningCount = runningCalls.size,
                failedCount = failedCount,
                stoppedCount = stoppedCount,
                commandCount = commandCount,
                lookupCount = lookupCount,
                subagentCount = subagentCount,
                fileEditCount = uniqueFiles.size,
                totalAdded = fileEdits.sumOf { it.resolvedAdded },
                totalDeleted = fileEdits.sumOf { it.resolvedRemoved },
                activeToolName = latestRunning?.name,
                activeToolLabel = latestRunning?.label,
                latestToolName = calls.lastOrNull()?.name,
                latestToolLabel = calls.lastOrNull()?.label,
            )
        }

        private fun humanizeToolName(raw: String): String =
            raw.replace('_', ' ')
                .replace('-', ' ')
                .trim()
                .replaceFirstChar { if (it.isLowerCase()) it.titlecase() else it.toString() }

        private fun extractArgHint(args: JsonElement?): String? {
            if (args == null) return null
            return when (args) {
                is JsonPrimitive -> args.contentOrNull?.take(80)
                is JsonObject -> {
                    val preferredKeys = listOf("path", "file_path", "command", "query", "url", "pattern", "name", "prompt")
                    for (k in preferredKeys) {
                        val v = (args[k] as? JsonPrimitive)?.contentOrNull
                        if (!v.isNullOrBlank()) return v.take(100)
                    }
                    args.entries.firstOrNull()?.let { (k, v) ->
                        val text = (v as? JsonPrimitive)?.contentOrNull ?: v.toString()
                        "$k=$text".take(100)
                    }
                }
                is JsonArray -> args.firstOrNull()?.toString()?.take(80)
            }
        }

        private fun extractFilePaths(files: List<JsonElement>, args: JsonObject?): List<String> {
            val out = LinkedHashSet<String>()
            for (el in files) {
                when (el) {
                    is JsonPrimitive -> el.contentOrNull?.takeIf { it.isNotBlank() }?.let { out.add(it) }
                    is JsonObject -> {
                        (el.strField("display_path") ?: el.strField("path"))
                            ?.takeIf { it.isNotBlank() }
                            ?.let { out.add(it) }
                    }
                    else -> Unit
                }
            }
            if (out.isEmpty() && args != null) {
                (args.strField("path") ?: args.strField("file_path"))
                    ?.takeIf { it.isNotBlank() }
                    ?.let { out.add(it) }
                (args["paths"] as? JsonArray)?.forEach { item ->
                    (item as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() }?.let { out.add(it) }
                }
            }
            return out.toList()
        }

        private fun stringifyElement(el: JsonElement): String =
            when (el) {
                is JsonPrimitive -> el.contentOrNull ?: el.toString()
                else -> el.toString()
            }
    }
}

data class ActivitySummaryStats(
    val totalTools: Int = 0,
    val runningCount: Int = 0,
    val failedCount: Int = 0,
    val stoppedCount: Int = 0,
    val commandCount: Int = 0,
    val lookupCount: Int = 0,
    val subagentCount: Int = 0,
    val fileEditCount: Int = 0,
    val totalAdded: Int = 0,
    val totalDeleted: Int = 0,
    val activeToolName: String? = null,
    val activeToolLabel: String? = null,
    val latestToolName: String? = null,
    val latestToolLabel: String? = null,
)

/**
 * Ordered entry inside a single unified `ActivityCluster` trajectory timeline.
 */
sealed interface TrajectoryEntry {
    val id: String

    data class ReasoningStep(
        override val id: String,
        val text: String,
        val streaming: Boolean = false,
        val createdAtMs: Long = 0L,
    ) : TrajectoryEntry

    data class ToolStep(
        val call: ToolCallItem,
    ) : TrajectoryEntry {
        override val id: String get() = "tool_${call.id}"
    }

    data class FileEditStep(
        val edit: FileEditWire,
        override val id: String = "edit_${edit.callId ?: edit.resolvedPath}",
    ) : TrajectoryEntry

    data class NoteStep(
        override val id: String,
        val text: String,
    ) : TrajectoryEntry
}

/**
 * Rich unified trajectory graph supporting:
 * - Parallel `batch_id` fan-out / fan-in side lanes
 * - Async `exec` -> `exec_session` wait/merge lanes
 * - Async `spawn` / `subagent(create)` fork, `subagent(send)` sync-to-branch,
 *   `subagent(check/wait)` merge, `subagent(cancel)` stopped bar, and `read_session` inherited dashed branch
 * - Deterministic `colorCursor % 3` branch palette (matching WebUI `trajectory-graph-model.ts`)
 * - Turn-level `STOPPED` bar when a turn is cancelled.
 */
data class TrajectoryGraph(
    val segments: List<Segment>,
    val laneCount: Int,
    val hasAsyncBranches: Boolean = false,
) {
    data class BranchEdge(
        val lane: Int,
        val colorIndex: Int,
        val dashed: Boolean = false,
        val stopped: Boolean = false,
        val failed: Boolean = false,
    )

    data class Segment(
        val lane: Int,
        val colorIndex: Int = 0,
        val nodeKind: ToolNodeKind = ToolNodeKind.TOOL,
        val state: ToolCallState = ToolCallState.DONE,
        val forks: List<BranchEdge> = emptyList(),
        val joins: List<BranchEdge> = emptyList(),
        val passes: List<BranchEdge> = emptyList(),
        val syncToLane: BranchEdge? = null,
        val inheritedFromTop: Boolean = false,
        val stoppedBar: Boolean = false,
    )

    companion object {
        const val MAX_SIDE_LANES = 3

        private data class ActiveAsyncLane(
            val key: String,
            val lane: Int,
            val colorIndex: Int,
            val dashed: Boolean,
        )

        fun build(
            entries: List<TrajectoryEntry>,
            turnStopped: Boolean = false,
        ): TrajectoryGraph {
            if (entries.isEmpty()) return TrajectoryGraph(emptyList(), 1, false)

            val segments = ArrayList<Segment>(entries.size)
            var colorCursor = 0
            var maxLanes = 1
            var hasAsyncBranches = false
            val openAsync = LinkedHashMap<String, ActiveAsyncLane>()

            fun allocateFreeLane(): Int {
                val used = openAsync.values.map { it.lane }.toSet()
                for (candidate in 1..MAX_SIDE_LANES) {
                    if (candidate !in used) return candidate
                }
                return MAX_SIDE_LANES
            }

            fun openPassEdges(excludeLane: Int = -1): List<BranchEdge> =
                openAsync.values
                    .filter { it.lane != excludeLane }
                    .map { BranchEdge(it.lane, it.colorIndex, dashed = it.dashed) }
                    .sortedBy { it.lane }

            var idx = 0
            while (idx < entries.size) {
                val entry = entries[idx]

                // Detect contiguous parallel batch of tool calls (same batchId, >= 2 items)
                val firstTool = (entry as? TrajectoryEntry.ToolStep)?.call
                val batchId = firstTool?.batchId
                if (!batchId.isNullOrBlank()) {
                    var end = idx + 1
                    while (end < entries.size) {
                        val nextTool = (entries[end] as? TrajectoryEntry.ToolStep)?.call
                        if (nextTool?.batchId == batchId) end++ else break
                    }
                    if (end - idx >= 2) {
                        val batchCount = end - idx
                        val baseLaneOffset = (openAsync.values.maxOfOrNull { it.lane } ?: 0)
                        val batchLanes = (0 until batchCount).map { offset ->
                            if (offset == 0) 0 else minOf(baseLaneOffset + offset, MAX_SIDE_LANES)
                        }
                        val sideEdges = batchLanes.drop(1).distinct().sorted().map { lane ->
                            val c = (colorCursor++) % 3
                            BranchEdge(lane = lane, colorIndex = c)
                        }
                        maxLanes = maxOf(maxLanes, (sideEdges.maxOfOrNull { it.lane } ?: 0) + 1)
                        val activePasses = openPassEdges()

                        for (offset in 0 until batchCount) {
                            val call = (entries[idx + offset] as TrajectoryEntry.ToolStep).call
                            val lane = batchLanes[offset]
                            val laneColor = sideEdges.firstOrNull { it.lane == lane }?.colorIndex ?: 0
                            val isFirst = offset == 0
                            val isLast = offset == batchCount - 1
                            segments.add(
                                Segment(
                                    lane = lane,
                                    colorIndex = laneColor,
                                    nodeKind = call.nodeKind,
                                    state = call.state,
                                    forks = if (isFirst) sideEdges else emptyList(),
                                    joins = if (isLast) sideEdges.map { edge ->
                                        edge.copy(
                                            failed = call.state == ToolCallState.FAILED,
                                            stopped = call.state == ToolCallState.STOPPED,
                                        )
                                    } else emptyList(),
                                    passes = activePasses + (if (!isFirst && !isLast) sideEdges else emptyList()),
                                    stoppedBar = call.state == ToolCallState.STOPPED,
                                ),
                            )
                        }
                        idx = end
                        continue
                    }
                }

                when (entry) {
                    is TrajectoryEntry.ReasoningStep -> {
                        segments.add(
                            Segment(
                                lane = 0,
                                nodeKind = ToolNodeKind.REASONING,
                                state = if (entry.streaming) ToolCallState.RUNNING else ToolCallState.DONE,
                                passes = openPassEdges(),
                            ),
                        )
                    }

                    is TrajectoryEntry.FileEditStep -> {
                        val st = when (entry.edit.status?.lowercase()) {
                            "error" -> ToolCallState.FAILED
                            "editing" -> ToolCallState.RUNNING
                            else -> ToolCallState.DONE
                        }
                        segments.add(
                            Segment(
                                lane = 0,
                                nodeKind = ToolNodeKind.FILE_EDIT,
                                state = st,
                                passes = openPassEdges(),
                            ),
                        )
                    }

                    is TrajectoryEntry.NoteStep -> {
                        segments.add(
                            Segment(
                                lane = 0,
                                nodeKind = ToolNodeKind.TOOL,
                                state = ToolCallState.DONE,
                                passes = openPassEdges(),
                            ),
                        )
                    }

                    is TrajectoryEntry.ToolStep -> {
                        val call = entry.call
                        val key = call.asyncKey ?: call.id
                        when {
                            // Spawn / subagent(create) forks an async branch lane
                            call.nodeKind == ToolNodeKind.SUBAGENT_FORK -> {
                                hasAsyncBranches = true
                                val lane = allocateFreeLane()
                                val color = (colorCursor++) % 3
                                openAsync[key] = ActiveAsyncLane(key, lane, color, dashed = false)
                                maxLanes = maxOf(maxLanes, lane + 1)
                                segments.add(
                                    Segment(
                                        lane = 0,
                                        colorIndex = color,
                                        nodeKind = call.nodeKind,
                                        state = call.state,
                                        forks = listOf(BranchEdge(lane, color)),
                                        passes = openPassEdges(excludeLane = lane),
                                    ),
                                )
                            }

                            // subagent(send) sends sync curve to open branch
                            call.nodeKind == ToolNodeKind.SUBAGENT_SEND -> {
                                val target = openAsync[key] ?: openAsync.values.lastOrNull()
                                val syncEdge = target?.let { BranchEdge(it.lane, it.colorIndex) }
                                segments.add(
                                    Segment(
                                        lane = 0,
                                        colorIndex = target?.colorIndex ?: 0,
                                        nodeKind = call.nodeKind,
                                        state = call.state,
                                        passes = openPassEdges(),
                                        syncToLane = syncEdge,
                                    ),
                                )
                            }

                            // subagent(cancel) terminates branch with orange stop bar
                            call.name.equals("subagent", ignoreCase = true) && call.action == "cancel" -> {
                                val target = openAsync.remove(key) ?: openAsync.entries.lastOrNull()?.also { openAsync.remove(it.key) }?.value
                                segments.add(
                                    Segment(
                                        lane = target?.lane ?: 0,
                                        colorIndex = target?.colorIndex ?: 0,
                                        nodeKind = ToolNodeKind.SUBAGENT_MERGE,
                                        state = ToolCallState.STOPPED,
                                        joins = target?.let { listOf(BranchEdge(it.lane, it.colorIndex, stopped = true)) }.orEmpty(),
                                        passes = openPassEdges(),
                                        stoppedBar = true,
                                    ),
                                )
                            }

                            // read_session inherits dashed branch from top
                            call.name.equals("read_session", ignoreCase = true) -> {
                                hasAsyncBranches = true
                                val lane = allocateFreeLane()
                                val color = (colorCursor++) % 3
                                maxLanes = maxOf(maxLanes, lane + 1)
                                segments.add(
                                    Segment(
                                        lane = 0,
                                        colorIndex = color,
                                        nodeKind = ToolNodeKind.SUBAGENT_MERGE,
                                        state = call.state,
                                        joins = listOf(BranchEdge(lane, color, dashed = true)),
                                        passes = openPassEdges(),
                                        inheritedFromTop = true,
                                    ),
                                )
                            }

                            // exec followed later by exec_session opens async command lane
                            call.nodeKind == ToolNodeKind.COMMAND && hasFollowupExecSession(entries, idx, call.asyncKey) -> {
                                hasAsyncBranches = true
                                val lane = allocateFreeLane()
                                val color = (colorCursor++) % 3
                                val execKey = call.asyncKey ?: "exec_$idx"
                                openAsync[execKey] = ActiveAsyncLane(execKey, lane, color, dashed = false)
                                maxLanes = maxOf(maxLanes, lane + 1)
                                segments.add(
                                    Segment(
                                        lane = 0,
                                        colorIndex = color,
                                        nodeKind = call.nodeKind,
                                        state = call.state,
                                        forks = listOf(BranchEdge(lane, color)),
                                        passes = openPassEdges(excludeLane = lane),
                                    ),
                                )
                            }

                            // exec_session / subagent(check|wait) merges async branch when terminal
                            call.nodeKind == ToolNodeKind.EXEC_SESSION || call.nodeKind == ToolNodeKind.SUBAGENT_MERGE -> {
                                val target = openAsync[key] ?: openAsync.values.lastOrNull()
                                val moreFollowups = target != null && hasLaterReference(entries, idx + 1, target.key)
                                val isClosing = target != null && !moreFollowups && call.state != ToolCallState.RUNNING
                                if (isClosing) {
                                    openAsync.remove(target.key)
                                }
                                segments.add(
                                    Segment(
                                        lane = target?.lane ?: 0,
                                        colorIndex = target?.colorIndex ?: 0,
                                        nodeKind = call.nodeKind,
                                        state = call.state,
                                        joins = if (isClosing) {
                                            listOf(
                                                BranchEdge(
                                                    lane = target.lane,
                                                    colorIndex = target.colorIndex,
                                                    failed = call.state == ToolCallState.FAILED,
                                                    stopped = call.state == ToolCallState.STOPPED,
                                                ),
                                            )
                                        } else emptyList(),
                                        passes = openPassEdges(excludeLane = target?.lane ?: -1),
                                        stoppedBar = call.state == ToolCallState.STOPPED,
                                    ),
                                )
                            }

                            else -> {
                                segments.add(
                                    Segment(
                                        lane = 0,
                                        nodeKind = call.nodeKind,
                                        state = call.state,
                                        passes = openPassEdges(),
                                        stoppedBar = call.state == ToolCallState.STOPPED,
                                    ),
                                )
                            }
                        }
                    }
                }
                idx++
            }

            // If turn was cancelled/stopped, annotate trailing segment with stopped bar
            if (turnStopped && segments.isNotEmpty()) {
                val lastIdx = segments.lastIndex
                val last = segments[lastIdx]
                segments[lastIdx] = last.copy(
                    state = if (last.state == ToolCallState.RUNNING) ToolCallState.STOPPED else last.state,
                    stoppedBar = true,
                )
            }

            return TrajectoryGraph(
                segments = segments,
                laneCount = maxLanes,
                hasAsyncBranches = hasAsyncBranches,
            )
        }

        private fun hasFollowupExecSession(
            entries: List<TrajectoryEntry>,
            fromIdx: Int,
            asyncKey: String?,
        ): Boolean {
            for (j in (fromIdx + 1) until entries.size) {
                val c = (entries[j] as? TrajectoryEntry.ToolStep)?.call ?: continue
                if (c.nodeKind == ToolNodeKind.EXEC_SESSION) {
                    if (asyncKey == null || c.asyncKey == null || c.asyncKey == asyncKey) return true
                }
            }
            return false
        }

        private fun hasLaterReference(
            entries: List<TrajectoryEntry>,
            fromIdx: Int,
            key: String,
        ): Boolean {
            for (j in fromIdx until entries.size) {
                val c = (entries[j] as? TrajectoryEntry.ToolStep)?.call ?: continue
                if (c.asyncKey == key && (c.nodeKind == ToolNodeKind.EXEC_SESSION || c.nodeKind == ToolNodeKind.SUBAGENT_MERGE || c.nodeKind == ToolNodeKind.SUBAGENT_SEND)) {
                    return true
                }
            }
            return false
        }
    }
}

/**
 * Legacy row-level git-graph helper retained for backwards compatibility with simple call lists.
 */
data class ActivityGraph(
    val segments: List<Segment>,
    val laneCount: Int,
) {
    data class Segment(
        val lane: Int,
        val forks: List<Int> = emptyList(),
        val joins: List<Int> = emptyList(),
        val passes: List<Int> = emptyList(),
    )

    companion object {
        const val MAX_SIDE_LANES = 3

        fun build(calls: List<ToolCallItem>): ActivityGraph {
            if (calls.isEmpty()) return ActivityGraph(emptyList(), 1)
            val segments = MutableList(calls.size) { Segment(lane = 0) }
            var maxLanes = 1
            var start = 0
            while (start < calls.size) {
                var end = start + 1
                val batch = calls[start].batchId
                if (!batch.isNullOrBlank()) {
                    while (end < calls.size && calls[end].batchId == batch) end++
                }
                if (end - start >= 2) {
                    val lanes = (start until end).map { idx -> minOf(idx - start, MAX_SIDE_LANES) }
                    val sideLanes = lanes.filter { it > 0 }.distinct().sorted()
                    maxLanes = maxOf(maxLanes, (sideLanes.lastOrNull() ?: 0) + 1)
                    for (offset in lanes.indices) {
                        val row = start + offset
                        segments[row] = Segment(
                            lane = lanes[offset],
                            forks = if (row == start) sideLanes else emptyList(),
                            joins = if (row == end - 1) sideLanes else emptyList(),
                            passes = if (row > start && row < end - 1) sideLanes else emptyList(),
                        )
                    }
                }
                start = end
            }
            return ActivityGraph(segments = segments, laneCount = maxLanes)
        }
    }
}

private fun JsonObject.strField(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString || it.content != "null" }?.contentOrNull

private fun JsonObject.intField(key: String): Int? =
    (this[key] as? JsonPrimitive)?.intOrNull

private fun JsonObject.boolField(key: String): Boolean? =
    (this[key] as? JsonPrimitive)?.booleanOrNull
