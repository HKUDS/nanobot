package ai.nanobot.core.model

import ai.nanobot.core.protocol.ToolEventWire
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

enum class ToolCallState { RUNNING, DONE, FAILED }

data class ToolCallItem(
    val id: String,
    val name: String,
    val label: String,
    val detail: String,
    val batchId: String? = null,
    val state: ToolCallState = ToolCallState.DONE,
    val output: String? = null,
    val elapsedMs: Long? = null,
) {
    companion object {
        fun fromWire(wire: ToolEventWire, fallbackIndex: Int): ToolCallItem {
            val rawName = wire.resolvedName
            val phase = wire.phase?.lowercase()
            val status = wire.status?.lowercase()
            val state = when {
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
            )
        }

        fun summaryOf(calls: List<ToolCallItem>): String {
            if (calls.isEmpty()) return "Activity"
            val running = calls.count { it.state == ToolCallState.RUNNING }
            if (running > 0) {
                val latest = calls.lastOrNull { it.state == ToolCallState.RUNNING } ?: calls.last()
                return if (running == 1) "${latest.label}…" else "Running $running tools…"
            }
            return if (calls.size == 1) calls.first().label else "Used ${calls.size} tools"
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

        private fun stringifyElement(el: JsonElement): String =
            when (el) {
                is JsonPrimitive -> el.contentOrNull ?: el.toString()
                else -> el.toString()
            }
    }
}

/**
 * Git-style layout for one activity run, drawn one row segment at a time.
 *
 * Lane 0 is the main agent trunk. Calls executed concurrently in one batch (same `batch_id`)
 * fork off the trunk together at the batch's first row onto side lanes, and join back after
 * the batch's last row.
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
