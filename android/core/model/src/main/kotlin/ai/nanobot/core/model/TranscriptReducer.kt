package ai.nanobot.core.model

import ai.nanobot.core.protocol.FileEditWire
import ai.nanobot.core.protocol.InboundEvent
import ai.nanobot.core.protocol.TurnPosition
import ai.nanobot.core.protocol.TurnUsageWire

enum class DeliveryStatus { SENDING, ACCEPTED, FAILED }

sealed interface TranscriptRow {
    val id: String
    val turnId: String?

    data class User(
        override val id: String,
        override val turnId: String?,
        val text: String,
        val mediaUrls: List<String> = emptyList(),
        val deliveryStatus: DeliveryStatus = DeliveryStatus.ACCEPTED,
        val userIndex: Int = 0,
        val createdAtMs: Long = 0L,
    ) : TranscriptRow

    data class Reasoning(
        override val id: String,
        override val turnId: String?,
        val text: String,
        val streaming: Boolean = false,
    ) : TranscriptRow

    data class Activity(
        override val id: String,
        override val turnId: String?,
        val calls: List<ToolCallItem> = emptyList(),
        val notes: List<String> = emptyList(),
        val traceDetailRef: String? = null,
    ) : TranscriptRow

    data class FileEdits(
        override val id: String,
        override val turnId: String?,
        val edits: List<FileEditWire>,
    ) : TranscriptRow

    data class Assistant(
        override val id: String,
        override val turnId: String?,
        val text: String,
        val mediaUrls: List<String> = emptyList(),
        val streaming: Boolean = false,
        val modelName: String? = null,
        val usage: TurnUsageWire? = null,
        val latencyMs: Long? = null,
        val createdAtMs: Long = 0L,
    ) : TranscriptRow

    data class Compaction(
        override val id: String,
        override val turnId: String? = null,
        val compactionId: String,
        val phase: String,
        val reason: String? = null,
    ) : TranscriptRow

    data class FailureNotice(
        override val id: String,
        override val turnId: String? = null,
        val kind: String,
        val errorKind: String? = null,
        val detail: String? = null,
    ) : TranscriptRow

    data class ForkBoundary(
        override val id: String = "fork_boundary",
        override val turnId: String? = null,
    ) : TranscriptRow
}

data class RecoveryBanner(
    val recoveryId: String,
    val status: String,
    val reason: String? = null,
    val canContinue: Boolean = true,
)

data class RetryBanner(
    val state: String,
    val errorKind: String,
    val attempt: Int? = null,
    val maxAttempts: Int? = null,
    val retryAfterS: Int? = null,
)

/**
 * Deterministic reducer for combining REST thread history and live WebSocket events
 * using the gateway's own `turn_id` + `turn_seq` + `text_from_seq` coordinates.
 */
data class TranscriptState(
    val rows: List<TranscriptRow> = emptyList(),
    val isWorking: Boolean = false,
    val workingSinceMs: Long? = null,
    val activeTurnId: String? = null,
    val modelName: String? = null,
    val recovery: RecoveryBanner? = null,
    val retry: RetryBanner? = null,
    val seenPositions: Set<TurnPosition> = emptySet(),
    val lastSeqByTurn: Map<String, Int> = emptyMap(),
) {
    val isStreamingAnswer: Boolean
        get() = (rows.lastOrNull() as? TranscriptRow.Assistant)?.streaming == true

    fun withOptimisticUser(turnId: String, text: String, mediaUrls: List<String> = emptyList()): TranscriptState {
        val nextUserIndex = rows.count { it is TranscriptRow.User }
        val row = TranscriptRow.User(
            id = "user_$turnId",
            turnId = turnId,
            text = text,
            mediaUrls = mediaUrls,
            deliveryStatus = DeliveryStatus.SENDING,
            userIndex = nextUserIndex,
            createdAtMs = System.currentTimeMillis(),
        )
        return copy(
            rows = rows + row,
            isWorking = true,
            workingSinceMs = workingSinceMs ?: System.currentTimeMillis(),
            activeTurnId = turnId,
        )
    }

    fun applyEvent(event: InboundEvent, nowMs: Long = System.currentTimeMillis()): TranscriptState {
        val pos = event.position
        if (pos != null && seenPositions.contains(pos)) {
            return this
        }
        val nextSeen = if (pos != null) seenPositions + pos else seenPositions
        val nextLastSeq = if (pos != null) {
            val prev = lastSeqByTurn[pos.turnId] ?: -1
            if (pos.turnSeq > prev) lastSeqByTurn + (pos.turnId to pos.turnSeq) else lastSeqByTurn
        } else {
            lastSeqByTurn
        }

        val updated = when (event) {
            is InboundEvent.MessageAccepted -> {
                val updatedRows = rows.map { row ->
                    if (row is TranscriptRow.User && row.turnId == event.turnId) {
                        row.copy(deliveryStatus = DeliveryStatus.ACCEPTED)
                    } else row
                }
                copy(
                    rows = updatedRows,
                    isWorking = if (event.runsTurn) true else isWorking,
                    workingSinceMs = if (event.runsTurn) (workingSinceMs ?: nowMs) else workingSinceMs,
                    activeTurnId = event.activeTurnId ?: if (event.runsTurn) event.turnId else activeTurnId,
                )
            }

            is InboundEvent.UserMessage -> {
                val existingIdx = rows.indexOfFirst {
                    it is TranscriptRow.User && event.turnId != null && it.turnId == event.turnId
                }
                val nextRows = if (existingIdx >= 0) {
                    rows.toMutableList().apply {
                        val prev = this[existingIdx] as TranscriptRow.User
                        this[existingIdx] = prev.copy(
                            text = event.text.ifBlank { prev.text },
                            mediaUrls = event.mediaUrls.ifEmpty { prev.mediaUrls },
                            deliveryStatus = DeliveryStatus.ACCEPTED,
                        )
                    }
                } else {
                    val userIndex = rows.count { it is TranscriptRow.User }
                    rows + TranscriptRow.User(
                        id = "user_${event.turnId ?: rows.size}_${event.turnSeq ?: 0}",
                        turnId = event.turnId,
                        text = event.text,
                        mediaUrls = event.mediaUrls,
                        deliveryStatus = DeliveryStatus.ACCEPTED,
                        userIndex = userIndex,
                        createdAtMs = event.createdAtMs ?: nowMs,
                    )
                }
                copy(
                    rows = nextRows,
                    isWorking = if (event.startsTurn == true) true else isWorking,
                    workingSinceMs = if (event.startsTurn == true) (workingSinceMs ?: nowMs) else workingSinceMs,
                )
            }

            is InboundEvent.ReasoningDelta -> appendReasoning(event.turnId, event.text, streaming = true)

            is InboundEvent.ReasoningEnd -> {
                val text = event.text
                if (!text.isNullOrEmpty()) {
                    replaceOrAppendReasoning(event.turnId, text, streaming = false)
                } else {
                    finalizeReasoning(event.turnId)
                }
            }

            is InboundEvent.Delta -> appendAssistant(event.turnId, event.text, streaming = true, nowMs = nowMs)

            is InboundEvent.StreamEnd -> {
                val full = event.text
                val fromSeq = event.textFromSeq
                val missedStart = event.turnId != null && fromSeq != null &&
                    (lastSeqByTurn[event.turnId] ?: Int.MAX_VALUE) > fromSeq
                if (!full.isNullOrEmpty() && (missedStart || !hasStreamingAssistant(event.turnId))) {
                    replaceOrAppendAssistant(
                        turnId = event.turnId,
                        text = full,
                        streaming = false,
                        modelName = event.modelName,
                        usage = event.usage,
                        nowMs = nowMs,
                    )
                } else {
                    finalizeAssistant(event.turnId, full, event.modelName, event.usage)
                }
            }

            is InboundEvent.AgentMessage -> reduceAgentMessage(event, nowMs)

            is InboundEvent.FileEdits -> {
                if (event.edits.isEmpty()) this
                else {
                    val last = rows.lastOrNull()
                    if (last is TranscriptRow.FileEdits && last.turnId == event.turnId) {
                        val merged = mergeFileEdits(last.edits, event.edits)
                        copy(rows = rows.dropLast(1) + last.copy(edits = merged))
                    } else {
                        copy(
                            rows = rows + TranscriptRow.FileEdits(
                                id = "edits_${event.turnId ?: rows.size}_${event.turnSeq ?: rows.size}",
                                turnId = event.turnId,
                                edits = event.edits,
                            ),
                        )
                    }
                }
            }

            is InboundEvent.TurnEnd -> {
                val settledRows = rows.map { row ->
                    when (row) {
                        is TranscriptRow.Assistant -> if (row.streaming) row.copy(streaming = false, latencyMs = event.latencyMs ?: row.latencyMs, usage = event.usage ?: row.usage) else row
                        is TranscriptRow.Reasoning -> if (row.streaming) row.copy(streaming = false) else row
                        is TranscriptRow.Activity -> row.copy(
                            calls = row.calls.map { call ->
                                if (call.state == ToolCallState.RUNNING) call.copy(state = ToolCallState.DONE) else call
                            },
                        )
                        else -> row
                    }
                }
                val failKind = event.failureKind
                val finalRows = if (!failKind.isNullOrBlank()) {
                    settledRows + TranscriptRow.FailureNotice(
                        id = "fail_${event.turnId ?: settledRows.size}",
                        turnId = event.turnId,
                        kind = failKind,
                        errorKind = event.failureErrorKind,
                    )
                } else settledRows
                copy(
                    rows = finalRows,
                    isWorking = false,
                    workingSinceMs = null,
                    activeTurnId = if (event.turnId == null || event.turnId == activeTurnId) null else activeTurnId,
                    retry = null,
                )
            }

            is InboundEvent.GoalStatus -> copy(
                isWorking = event.running,
                workingSinceMs = if (event.running) (workingSinceMs ?: nowMs) else null,
                activeTurnId = if (event.running) (event.turnId ?: activeTurnId) else null,
            )

            is InboundEvent.TurnModelUpdated -> copy(modelName = event.modelName)

            is InboundEvent.TurnFailureNotice -> copy(
                rows = rows + TranscriptRow.FailureNotice(
                    id = "notice_${rows.size}",
                    kind = event.failureKind,
                    errorKind = event.failureErrorKind,
                    detail = event.message,
                ),
            )

            is InboundEvent.ContextCompaction -> {
                val existing = rows.indexOfFirst { it is TranscriptRow.Compaction && it.compactionId == event.compactionId }
                val row = TranscriptRow.Compaction(
                    id = "compact_${event.compactionId}",
                    compactionId = event.compactionId,
                    phase = event.phase,
                    reason = event.reason,
                )
                val nextRows = if (existing >= 0) {
                    rows.toMutableList().apply { this[existing] = row }
                } else {
                    rows + row
                }
                copy(rows = nextRows)
            }

            is InboundEvent.RecoveryState -> {
                val nextRecovery = when (event.status) {
                    "recovered", "dismissed", "cleared" -> null
                    else -> RecoveryBanner(
                        recoveryId = event.recoveryId,
                        status = event.status,
                        reason = event.reason,
                        canContinue = event.canContinue != false,
                    )
                }
                copy(recovery = nextRecovery)
            }

            is InboundEvent.RetryStatus -> {
                val nextRetry = when (event.state) {
                    "recovered", "cleared" -> null
                    else -> RetryBanner(
                        state = event.state,
                        errorKind = event.errorKind,
                        attempt = event.attempt,
                        maxAttempts = event.maxAttempts,
                        retryAfterS = event.retryAfterS,
                    )
                }
                copy(retry = nextRetry)
            }

            is InboundEvent.ErrorEvent -> {
                val updatedRows = rows.map { row ->
                    if (row is TranscriptRow.User && event.turnId != null && row.turnId == event.turnId) {
                        row.copy(deliveryStatus = DeliveryStatus.FAILED)
                    } else row
                }
                copy(
                    rows = if (!event.detail.isNullOrBlank()) {
                        updatedRows + TranscriptRow.FailureNotice(
                            id = "err_${rows.size}",
                            turnId = event.turnId,
                            kind = "error",
                            detail = event.detail,
                        )
                    } else updatedRows,
                    isWorking = false,
                    workingSinceMs = null,
                )
            }

            else -> this
        }

        return updated.copy(seenPositions = nextSeen, lastSeqByTurn = nextLastSeq)
    }

    private fun reduceAgentMessage(event: InboundEvent.AgentMessage, nowMs: Long): TranscriptState {
        if (event.kind == "reasoning") {
            return if (event.text.isNotBlank()) replaceOrAppendReasoning(event.turnId, event.text, streaming = false) else this
        }
        if (event.isActivity || event.toolEvents.isNotEmpty()) {
            val incomingCalls = event.toolEvents.mapIndexed { idx, w -> ToolCallItem.fromWire(w, idx) }
            val note = event.text.takeIf { it.isNotBlank() && event.isActivity }
            val last = rows.lastOrNull()
            val nextRows = if (last is TranscriptRow.Activity && last.turnId == event.turnId) {
                val mergedCalls = mergeToolCalls(last.calls, incomingCalls)
                val mergedNotes = if (note != null && !last.notes.contains(note)) last.notes + note else last.notes
                rows.dropLast(1) + last.copy(
                    calls = mergedCalls,
                    notes = mergedNotes,
                    traceDetailRef = event.traceDetailRef ?: last.traceDetailRef,
                )
            } else {
                rows + TranscriptRow.Activity(
                    id = "act_${event.turnId ?: rows.size}_${event.turnSeq ?: rows.size}",
                    turnId = event.turnId,
                    calls = incomingCalls,
                    notes = listOfNotNull(note),
                    traceDetailRef = event.traceDetailRef,
                )
            }
            var state = copy(rows = nextRows)
            if (event.fileEdits.isNotEmpty()) {
                state = state.applyEvent(InboundEvent.FileEdits(event.chatId, event.fileEdits, event.turnId, null), nowMs)
            }
            return state
        }

        // Standard assistant reply (text + optional media + optional file edits)
        var state = this
        if (event.fileEdits.isNotEmpty()) {
            state = state.copy(
                rows = state.rows + TranscriptRow.FileEdits(
                    id = "edits_${event.turnId ?: state.rows.size}",
                    turnId = event.turnId,
                    edits = event.fileEdits,
                ),
            )
        }
        if (event.text.isNotBlank() || event.mediaUrls.isNotEmpty()) {
            val last = state.rows.lastOrNull()
            val nextRows = if (last is TranscriptRow.Assistant && last.turnId == event.turnId && last.streaming) {
                state.rows.dropLast(1) + last.copy(
                    text = event.text.ifBlank { last.text },
                    mediaUrls = (last.mediaUrls + event.mediaUrls).distinct(),
                    streaming = false,
                    modelName = event.modelName ?: last.modelName,
                    usage = event.usage ?: last.usage,
                )
            } else {
                state.rows + TranscriptRow.Assistant(
                    id = "asst_${event.turnId ?: state.rows.size}_${event.turnSeq ?: state.rows.size}",
                    turnId = event.turnId,
                    text = event.text,
                    mediaUrls = event.mediaUrls,
                    streaming = false,
                    modelName = event.modelName,
                    usage = event.usage,
                    createdAtMs = event.createdAtMs ?: nowMs,
                )
            }
            state = state.copy(rows = nextRows, modelName = event.modelName ?: state.modelName)
        }
        return state
    }

    private fun appendReasoning(turnId: String?, delta: String, streaming: Boolean): TranscriptState {
        if (delta.isEmpty()) return this
        val last = rows.lastOrNull()
        val nextRows = if (last is TranscriptRow.Reasoning && last.turnId == turnId) {
            rows.dropLast(1) + last.copy(text = last.text + delta, streaming = streaming)
        } else {
            rows + TranscriptRow.Reasoning(
                id = "reason_${turnId ?: rows.size}_${rows.size}",
                turnId = turnId,
                text = delta,
                streaming = streaming,
            )
        }
        return copy(rows = nextRows, isWorking = true)
    }

    private fun replaceOrAppendReasoning(turnId: String?, fullText: String, streaming: Boolean): TranscriptState {
        val last = rows.lastOrNull()
        val nextRows = if (last is TranscriptRow.Reasoning && last.turnId == turnId) {
            rows.dropLast(1) + last.copy(text = fullText, streaming = streaming)
        } else {
            rows + TranscriptRow.Reasoning(
                id = "reason_${turnId ?: rows.size}_${rows.size}",
                turnId = turnId,
                text = fullText,
                streaming = streaming,
            )
        }
        return copy(rows = nextRows)
    }

    private fun finalizeReasoning(turnId: String?): TranscriptState {
        val last = rows.lastOrNull()
        if (last is TranscriptRow.Reasoning && (turnId == null || last.turnId == turnId) && last.streaming) {
            return copy(rows = rows.dropLast(1) + last.copy(streaming = false))
        }
        return this
    }

    private fun hasStreamingAssistant(turnId: String?): Boolean {
        val last = rows.lastOrNull()
        return last is TranscriptRow.Assistant && last.streaming && (turnId == null || last.turnId == turnId)
    }

    private fun appendAssistant(turnId: String?, delta: String, streaming: Boolean, nowMs: Long): TranscriptState {
        if (delta.isEmpty()) return this
        val last = rows.lastOrNull()
        val nextRows = if (last is TranscriptRow.Assistant && last.turnId == turnId && last.streaming) {
            rows.dropLast(1) + last.copy(text = last.text + delta)
        } else {
            rows + TranscriptRow.Assistant(
                id = "asst_${turnId ?: rows.size}_${rows.size}",
                turnId = turnId,
                text = delta,
                streaming = streaming,
                createdAtMs = nowMs,
            )
        }
        return copy(rows = nextRows, isWorking = true)
    }

    private fun replaceOrAppendAssistant(
        turnId: String?,
        text: String,
        streaming: Boolean,
        modelName: String?,
        usage: TurnUsageWire?,
        nowMs: Long,
    ): TranscriptState {
        val last = rows.lastOrNull()
        val nextRows = if (last is TranscriptRow.Assistant && last.turnId == turnId && last.streaming) {
            rows.dropLast(1) + last.copy(
                text = text,
                streaming = streaming,
                modelName = modelName ?: last.modelName,
                usage = usage ?: last.usage,
            )
        } else {
            rows + TranscriptRow.Assistant(
                id = "asst_${turnId ?: rows.size}_${rows.size}",
                turnId = turnId,
                text = text,
                streaming = streaming,
                modelName = modelName,
                usage = usage,
                createdAtMs = nowMs,
            )
        }
        return copy(rows = nextRows, modelName = modelName ?: this.modelName)
    }

    private fun finalizeAssistant(
        turnId: String?,
        fullText: String?,
        modelName: String?,
        usage: TurnUsageWire?,
    ): TranscriptState {
        val last = rows.lastOrNull()
        if (last is TranscriptRow.Assistant && (turnId == null || last.turnId == turnId)) {
            return copy(
                rows = rows.dropLast(1) + last.copy(
                    text = if (!fullText.isNullOrEmpty()) fullText else last.text,
                    streaming = false,
                    modelName = modelName ?: last.modelName,
                    usage = usage ?: last.usage,
                ),
                modelName = modelName ?: this.modelName,
            )
        }
        return this
    }

    private fun mergeToolCalls(existing: List<ToolCallItem>, incoming: List<ToolCallItem>): List<ToolCallItem> {
        val list = existing.toMutableList()
        for (call in incoming) {
            val idx = list.indexOfFirst { it.id == call.id }
            if (idx >= 0) {
                val prev = list[idx]
                list[idx] = prev.copy(
                    detail = call.detail.ifBlank { prev.detail },
                    batchId = call.batchId ?: prev.batchId,
                    state = call.state,
                    output = call.output ?: prev.output,
                    elapsedMs = call.elapsedMs ?: prev.elapsedMs,
                )
            } else {
                list.add(call)
            }
        }
        return list
    }

    private fun mergeFileEdits(existing: List<FileEditWire>, incoming: List<FileEditWire>): List<FileEditWire> {
        val list = existing.toMutableList()
        for (edit in incoming) {
            val idx = list.indexOfFirst {
                (edit.callId != null && it.callId == edit.callId) || it.resolvedPath == edit.resolvedPath
            }
            if (idx >= 0) list[idx] = edit else list.add(edit)
        }
        return list
    }

    companion object {
        fun fromHistory(
            events: List<InboundEvent>,
            forkBoundaryIndex: Int? = null,
            activeTurnId: String? = null,
        ): TranscriptState {
            var state = TranscriptState(activeTurnId = activeTurnId, isWorking = !activeTurnId.isNullOrBlank())
            events.forEachIndexed { idx, ev ->
                if (forkBoundaryIndex != null && idx == forkBoundaryIndex) {
                    state = state.copy(rows = state.rows + TranscriptRow.ForkBoundary())
                }
                state = state.applyEvent(ev)
            }
            // Any historical rows should not stay stuck in streaming unless this turn is still live.
            if (activeTurnId.isNullOrBlank()) {
                state = state.copy(
                    isWorking = false,
                    workingSinceMs = null,
                    rows = state.rows.map { row ->
                        when (row) {
                            is TranscriptRow.Assistant -> if (row.streaming) row.copy(streaming = false) else row
                            is TranscriptRow.Reasoning -> if (row.streaming) row.copy(streaming = false) else row
                            else -> row
                        }
                    },
                )
            }
            return state
        }
    }
}
