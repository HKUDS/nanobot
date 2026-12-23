package ai.nanobot.core.model

import ai.nanobot.core.protocol.*

enum class DeliveryStatus { SENDING, ACCEPTED, FAILED }

data class ContextUsageSummary(
    val usedTokens: Long = 0L,
    val contextWindowTokens: Long = 0L,
    val promptTokens: Long = 0L,
    val completionTokens: Long = 0L,
    val cachedTokens: Long = 0L,
    val roundCount: Int = 0,
) {
    val fillRatio: Float
        get() = if (contextWindowTokens > 0L) {
            (usedTokens.toDouble() / contextWindowTokens.toDouble()).toFloat().coerceIn(0f, 1f)
        } else 0f

    val fillPercent: Int get() = (fillRatio * 100f).toInt()
}

data class WaitingPromptItem(
    val turnId: String,
    val text: String,
    val createdAtMs: Long = System.currentTimeMillis(),
    val autoPaused: Boolean = false,
)

data class ModelFallbackNotice(
    val modelName: String,
    val modelPreset: String? = null,
    val reauthProvider: String? = null,
)

sealed interface TranscriptRow {
    val id: String
    val turnId: String?

    data class User(
        override val id: String,
        override val turnId: String?,
        val text: String,
        val inputId: String? = null,
        val mediaUrls: List<String> = emptyList(),
        val mediaAttachments: List<MediaAttachmentWire> = emptyList(),
        val cliApps: List<CliAppAttachmentWire> = emptyList(),
        val mcpPresets: List<McpPresetAttachmentWire> = emptyList(),
        val sessionMentions: List<SessionMentionWire> = emptyList(),
        val quotedText: String? = null,
        val deliveryStatus: DeliveryStatus = DeliveryStatus.ACCEPTED,
        val waitingForModel: Boolean = false,
        val deliveryErrorDetail: String? = null,
        val isTemporary: Boolean = false,
        val userIndex: Int = 0,
        val createdAtMs: Long = 0L,
    ) : TranscriptRow {
        val resolvedSourceId: String?
            get() = inputId?.ifBlank { null } ?: turnId?.ifBlank { null }?.let { "user:$it" }
    }

    /**
     * Unified trajectory cluster combining consecutive reasoning, tool executions,
     * file edits, notes, and async subagent/exec_session branches for one turn.
     */
    data class ActivityCluster(
        override val id: String,
        override val turnId: String?,
        val entries: List<TrajectoryEntry> = emptyList(),
        val calls: List<ToolCallItem> = emptyList(),
        val fileEdits: List<FileEditWire> = emptyList(),
        val notes: List<String> = emptyList(),
        val workingSinceMs: Long? = null,
        val latencyMs: Long? = null,
        val isRunning: Boolean = false,
        val stopped: Boolean = false,
        val hasError: Boolean = false,
        val traceDetailRef: String? = null,
        val traceDetailBytes: Int? = null,
        val traceDetailCount: Int? = null,
        val hydratedFromTrace: Boolean = false,
        val hydratingTrace: Boolean = false,
        val subagents: List<SubagentTaskWire> = emptyList(),
        val pending: Boolean = false,
    ) : TranscriptRow {
        val summaryStats: ActivitySummaryStats
            get() = ToolCallItem.summarize(calls, fileEdits)

        val hasDeferredTrace: Boolean
            get() = !traceDetailRef.isNullOrBlank() && !hydratedFromTrace

        fun buildGraph(): TrajectoryGraph = TrajectoryGraph.build(entries, turnStopped = stopped)
    }

    // Legacy standalone row types kept for backwards compatibility with older callers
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
        val mediaAttachments: List<MediaAttachmentWire> = emptyList(),
        val streaming: Boolean = false,
        val renderAs: String? = null,
        val sideChannel: Boolean = false,
        val modelName: String? = null,
        val responseSources: List<ResponseSourceWire> = emptyList(),
        val source: MessageSourceWire? = null,
        val responseInputIds: List<String> = emptyList(),
        val usage: TurnUsageWire? = null,
        val latencyMs: Long? = null,
        val forkBeforeUserIndex: Int? = null,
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
        val provider: String? = null,
        val model: String? = null,
        val attempts: Int? = null,
    ) : TranscriptRow

    data class TurnStopped(
        override val id: String,
        override val turnId: String? = null,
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
    val attempts: Int? = null,
    val failureErrorKind: String? = null,
    val failureProvider: String? = null,
    val failureModel: String? = null,
    val failureDetail: String? = null,
    val replyPreserved: Boolean = false,
)

data class RetryBanner(
    val state: String,
    val errorKind: String,
    val attempt: Int? = null,
    val maxAttempts: Int? = null,
    val retryAfterS: Int? = null,
    val nextRetryAtMs: Long? = null,
    val turnId: String? = null,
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
    val modelPreset: String? = null,
    val recovery: RecoveryBanner? = null,
    val retry: RetryBanner? = null,
    val goalState: GoalStateWire? = null,
    val contextUsage: ContextUsageSummary? = null,
    val waitingPrompts: List<WaitingPromptItem> = emptyList(),
    val subagents: List<SubagentTaskWire> = emptyList(),
    val lastModelFallback: ModelFallbackNotice? = null,
    val seenPositions: Set<TurnPosition> = emptySet(),
    val lastSeqByTurn: Map<String, Int> = emptyMap(),
    val streamStartSeqByTurn: Map<String, Int> = emptyMap(),
    val reasoningStartSeqByTurn: Map<String, Int> = emptyMap(),
) {
    val isStreamingAnswer: Boolean
        get() = (rows.lastOrNull() as? TranscriptRow.Assistant)?.streaming == true

    val userMessageCount: Int
        get() = rows.count { it is TranscriptRow.User }

    fun withOptimisticUser(
        turnId: String,
        text: String,
        mediaUrls: List<String> = emptyList(),
        mediaAttachments: List<MediaAttachmentWire> = emptyList(),
        quotedText: String? = null,
        isTemporary: Boolean = false,
        nowMs: Long = System.currentTimeMillis(),
    ): TranscriptState {
        val nextUserIndex = userMessageCount
        val wasWorking = isWorking
        val row = TranscriptRow.User(
            id = "user_$turnId",
            turnId = turnId,
            text = text,
            inputId = "user:$turnId",
            mediaUrls = mediaUrls.ifEmpty { mediaAttachments.mapNotNull { it.url.ifBlank { null } } },
            mediaAttachments = mediaAttachments,
            quotedText = quotedText,
            deliveryStatus = DeliveryStatus.SENDING,
            waitingForModel = wasWorking,
            isTemporary = isTemporary,
            userIndex = nextUserIndex,
            createdAtMs = nowMs,
        )
        val pendingCluster = if (!wasWorking) {
            listOf(
                TranscriptRow.ActivityCluster(
                    id = "cluster_$turnId",
                    turnId = turnId,
                    workingSinceMs = nowMs,
                    isRunning = true,
                    pending = true,
                ),
            )
        } else emptyList()

        val nextWaiting = if (wasWorking) {
            waitingPrompts + WaitingPromptItem(turnId = turnId, text = text, createdAtMs = nowMs)
        } else waitingPrompts

        return copy(
            rows = rows + row + pendingCluster,
            isWorking = true,
            workingSinceMs = workingSinceMs ?: nowMs,
            activeTurnId = if (!wasWorking) turnId else activeTurnId,
            waitingPrompts = nextWaiting,
        )
    }

    fun markUserFailed(turnId: String, detail: String? = null): TranscriptState {
        val nextRows = rows.mapNotNull { row ->
            when {
                row is TranscriptRow.User && row.turnId == turnId ->
                    row.copy(deliveryStatus = DeliveryStatus.FAILED, deliveryErrorDetail = detail)
                row is TranscriptRow.ActivityCluster && row.turnId == turnId && row.pending && row.entries.isEmpty() ->
                    null
                else -> row
            }
        }
        return copy(
            rows = nextRows,
            isWorking = if (activeTurnId == turnId) false else isWorking,
            workingSinceMs = if (activeTurnId == turnId) null else workingSinceMs,
            activeTurnId = if (activeTurnId == turnId) null else activeTurnId,
            waitingPrompts = waitingPrompts.filterNot { it.turnId == turnId },
        )
    }

    fun withSubagents(tasks: List<SubagentTaskWire>): TranscriptState {
        val updatedRows = rows.map { row ->
            if (row is TranscriptRow.ActivityCluster && row.turnId != null) {
                val matching = tasks.filter { it.originTurnId == row.turnId }
                if (matching.isNotEmpty()) row.copy(subagents = matching) else row
            } else row
        }
        return copy(rows = updatedRows, subagents = tasks)
    }

    fun markTraceHydrating(rowId: String, hydrating: Boolean): TranscriptState =
        copy(
            rows = rows.map { row ->
                if (row is TranscriptRow.ActivityCluster && row.id == rowId) {
                    row.copy(hydratingTrace = hydrating)
                } else row
            },
        )

    fun hydrateTraceCluster(rowId: String, traceEvents: List<InboundEvent>): TranscriptState {
        val targetIdx = rows.indexOfFirst { it is TranscriptRow.ActivityCluster && it.id == rowId }
        if (targetIdx < 0) return this
        val target = rows[targetIdx] as? TranscriptRow.ActivityCluster ?: return this

        // Reduce the trace events into a temporary TranscriptState and collect its trajectory entries.
        var temp = TranscriptState()
        for (ev in traceEvents) {
            temp = temp.applyEvent(ev)
        }
        val hydratedEntries = mutableListOf<TrajectoryEntry>()
        val hydratedCalls = mutableListOf<ToolCallItem>()
        val hydratedEdits = mutableListOf<FileEditWire>()
        val hydratedNotes = mutableListOf<String>()

        for (r in temp.rows) {
            when (r) {
                is TranscriptRow.ActivityCluster -> {
                    hydratedEntries.addAll(r.entries)
                    hydratedCalls.addAll(r.calls)
                    hydratedEdits.addAll(r.fileEdits)
                    hydratedNotes.addAll(r.notes)
                }
                is TranscriptRow.Reasoning -> {
                    hydratedEntries.add(TrajectoryEntry.ReasoningStep(r.id, r.text, streaming = false))
                }
                is TranscriptRow.Activity -> {
                    r.calls.forEach { c ->
                        hydratedEntries.add(TrajectoryEntry.ToolStep(c))
                        hydratedCalls.add(c)
                    }
                    r.notes.forEachIndexed { i, n ->
                        hydratedEntries.add(TrajectoryEntry.NoteStep("${r.id}_note_$i", n))
                        hydratedNotes.add(n)
                    }
                }
                is TranscriptRow.FileEdits -> {
                    r.edits.forEach { e ->
                        hydratedEntries.add(TrajectoryEntry.FileEditStep(e))
                        hydratedEdits.add(e)
                    }
                }
                else -> Unit
            }
        }

        val updatedCluster = target.copy(
            entries = hydratedEntries.ifEmpty { target.entries },
            calls = mergeToolCalls(target.calls, hydratedCalls),
            fileEdits = mergeFileEdits(target.fileEdits, hydratedEdits),
            notes = (target.notes + hydratedNotes).distinct(),
            hydratedFromTrace = true,
            hydratingTrace = false,
            pending = false,
            hasError = target.hasError || hydratedCalls.any { it.state == ToolCallState.FAILED },
        )
        val nextRows = rows.toMutableList().apply { this[targetIdx] = updatedCluster }
        return copy(rows = nextRows)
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
            is InboundEvent.Attached -> {
                val rec = event.recoveryState?.let { toRecoveryBanner(it) } ?: recovery
                val ctx = mergeContextUsage(contextUsage, event.usage, event.usage?.contextWindowTokens)
                val live = event.liveTurnIds.lastOrNull()
                copy(
                    recovery = rec,
                    contextUsage = ctx,
                    isWorking = if (live != null) true else isWorking,
                    activeTurnId = live ?: activeTurnId,
                    workingSinceMs = if (live != null) (workingSinceMs ?: nowMs) else workingSinceMs,
                )
            }

            is InboundEvent.MessageAccepted -> {
                val updatedRows = rows.map { row ->
                    if (row is TranscriptRow.User && row.turnId == event.turnId) {
                        row.copy(
                            deliveryStatus = DeliveryStatus.ACCEPTED,
                            waitingForModel = event.waitingForModel,
                            mediaAttachments = event.mediaAttachments.ifEmpty { row.mediaAttachments },
                            mediaUrls = event.mediaAttachments.mapNotNull { it.url.ifBlank { null } }.ifEmpty { row.mediaUrls },
                        )
                    } else row
                }
                val startMs = event.startedAtMs ?: workingSinceMs ?: nowMs
                val nextWaiting = if (!event.waitingForModel) {
                    waitingPrompts.filterNot { it.turnId == event.turnId }
                } else waitingPrompts

                val withPending = if (event.runsTurn && updatedRows.none { it is TranscriptRow.ActivityCluster && it.turnId == event.turnId }) {
                    updatedRows + TranscriptRow.ActivityCluster(
                        id = "cluster_${event.turnId}",
                        turnId = event.turnId,
                        workingSinceMs = startMs,
                        isRunning = true,
                        pending = true,
                    )
                } else updatedRows

                copy(
                    rows = withPending,
                    isWorking = if (event.runsTurn) true else isWorking,
                    workingSinceMs = if (event.runsTurn) startMs else workingSinceMs,
                    activeTurnId = event.activeTurnId ?: if (event.runsTurn) event.turnId else activeTurnId,
                    waitingPrompts = nextWaiting,
                )
            }

            is InboundEvent.UserMessage -> {
                val existingIdx = rows.indexOfFirst { row ->
                    row is TranscriptRow.User && (
                        (event.inputId != null && row.inputId == event.inputId) ||
                            (event.turnId != null && row.turnId == event.turnId)
                        )
                }
                val nextRows = if (existingIdx >= 0) {
                    rows.toMutableList().apply {
                        val prev = this[existingIdx] as? TranscriptRow.User ?: return@apply
                        this[existingIdx] = prev.copy(
                            text = event.text.ifBlank { prev.text },
                            inputId = event.inputId ?: prev.inputId,
                            mediaUrls = event.mediaUrls.ifEmpty { prev.mediaUrls },
                            mediaAttachments = event.mediaAttachments.ifEmpty { prev.mediaAttachments },
                            cliApps = event.cliApps.ifEmpty { prev.cliApps },
                            mcpPresets = event.mcpPresets.ifEmpty { prev.mcpPresets },
                            sessionMentions = event.sessionMentions.ifEmpty { prev.sessionMentions },
                            deliveryStatus = DeliveryStatus.ACCEPTED,
                            waitingForModel = event.waitingForModel,
                        )
                    }
                } else {
                    val userIndex = userMessageCount
                    rows + TranscriptRow.User(
                        id = "user_${event.turnId ?: rows.size}_${event.turnSeq ?: 0}",
                        turnId = event.turnId,
                        text = event.text,
                        inputId = event.inputId ?: event.turnId?.let { "user:$it" },
                        mediaUrls = event.mediaUrls,
                        mediaAttachments = event.mediaAttachments,
                        cliApps = event.cliApps,
                        mcpPresets = event.mcpPresets,
                        sessionMentions = event.sessionMentions,
                        deliveryStatus = DeliveryStatus.ACCEPTED,
                        waitingForModel = event.waitingForModel,
                        userIndex = userIndex,
                        createdAtMs = event.createdAtMs ?: nowMs,
                    )
                }
                val startMs = event.startedAtMs ?: workingSinceMs ?: nowMs
                val nextWaiting = if (!event.waitingForModel && event.turnId != null) {
                    waitingPrompts.filterNot { it.turnId == event.turnId }
                } else waitingPrompts
                copy(
                    rows = nextRows,
                    isWorking = if (event.startsTurn == true) true else isWorking,
                    workingSinceMs = if (event.startsTurn == true) startMs else workingSinceMs,
                    activeTurnId = event.activeTurnId ?: if (event.startsTurn == true) (event.turnId ?: activeTurnId) else activeTurnId,
                    waitingPrompts = nextWaiting,
                )
            }

            is InboundEvent.ReasoningDelta -> appendClusterReasoning(
                turnId = event.turnId,
                delta = event.text,
                textFromSeq = event.textFromSeq,
                turnSeq = event.turnSeq,
                streaming = true,
                nowMs = nowMs,
            )

            is InboundEvent.ReasoningEnd -> {
                val text = event.text
                val keepOpen = event.mergeNext == true
                if (!text.isNullOrEmpty()) {
                    replaceOrAppendClusterReasoning(event.turnId, text, streaming = keepOpen, nowMs = nowMs)
                } else if (!keepOpen) {
                    finalizeClusterReasoning(event.turnId)
                } else this
            }

            is InboundEvent.Delta -> appendAssistant(
                turnId = event.turnId,
                delta = event.text,
                textFromSeq = event.textFromSeq,
                turnSeq = event.turnSeq,
                streaming = true,
                source = event.source,
                responseSources = event.responseSources,
                responseInputIds = event.responseInputIds,
                nowMs = nowMs,
            )

            is InboundEvent.StreamEnd -> {
                val full = event.text
                val fromSeq = event.textFromSeq
                val recordedStart = event.turnId?.let { streamStartSeqByTurn[it] }
                val missedStart = fromSeq != null && (recordedStart == null || recordedStart > fromSeq)
                val keepStreaming = event.mergeNext == true
                val ctx = mergeContextUsage(contextUsage, event.usage, event.usage?.contextWindowTokens)
                val base = if (!full.isNullOrEmpty() && (missedStart || !hasStreamingAssistant(event.turnId))) {
                    replaceOrAppendAssistant(
                        turnId = event.turnId,
                        text = full,
                        streaming = keepStreaming,
                        modelName = event.modelName,
                        source = event.source,
                        responseSources = event.responseSources,
                        responseInputIds = event.responseInputIds,
                        usage = event.usage,
                        nowMs = nowMs,
                    )
                } else {
                    finalizeAssistant(
                        turnId = event.turnId,
                        fullText = full,
                        keepStreaming = keepStreaming,
                        modelName = event.modelName,
                        source = event.source,
                        responseSources = event.responseSources,
                        responseInputIds = event.responseInputIds,
                        usage = event.usage,
                    )
                }
                base.copy(contextUsage = ctx)
            }

            is InboundEvent.AgentMessage -> reduceAgentMessage(event, nowMs)

            is InboundEvent.FileEdits -> {
                if (event.edits.isEmpty()) this
                else appendClusterFileEdits(event.turnId, event.edits, nowMs)
            }

            is InboundEvent.ModelRequest -> {
                val effectiveUsage = event.requestUsage ?: event.usage
                val ctx = mergeContextUsage(contextUsage, effectiveUsage, event.contextWindowTokens)
                copy(contextUsage = ctx)
            }

            is InboundEvent.TurnEnd -> {
                val cancelled = event.outcome.equals("cancelled", ignoreCase = true)
                val settledRows = rows.mapNotNull { row ->
                    when (row) {
                        is TranscriptRow.Assistant -> if (row.streaming) {
                            row.copy(
                                streaming = false,
                                latencyMs = event.latencyMs ?: row.latencyMs,
                                usage = event.usage ?: row.usage,
                            )
                        } else row

                        is TranscriptRow.ActivityCluster -> {
                            // Drop purely empty pending placeholder if turn finished with nothing inside
                            if (row.pending && row.entries.isEmpty() && row.calls.isEmpty() && row.fileEdits.isEmpty() && row.traceDetailRef == null) {
                                null
                            } else {
                                val nextCalls = row.calls.map { call ->
                                    if (call.state == ToolCallState.RUNNING) {
                                        call.copy(state = if (cancelled) ToolCallState.STOPPED else ToolCallState.DONE)
                                    } else call
                                }
                                val nextEntries = row.entries.map { entry ->
                                    when (entry) {
                                        is TrajectoryEntry.ReasoningStep -> if (entry.streaming) entry.copy(streaming = false) else entry
                                        is TrajectoryEntry.ToolStep -> if (entry.call.state == ToolCallState.RUNNING) {
                                            entry.copy(call = entry.call.copy(state = if (cancelled) ToolCallState.STOPPED else ToolCallState.DONE))
                                        } else entry
                                        else -> entry
                                    }
                                }
                                val isThisTurn = event.turnId == null || row.turnId == event.turnId
                                row.copy(
                                    entries = nextEntries,
                                    calls = nextCalls,
                                    isRunning = if (isThisTurn) false else row.isRunning,
                                    stopped = row.stopped || (cancelled && isThisTurn),
                                    latencyMs = if (isThisTurn) (event.latencyMs ?: row.latencyMs) else row.latencyMs,
                                    pending = false,
                                )
                            }
                        }

                        is TranscriptRow.Reasoning -> if (row.streaming) row.copy(streaming = false) else row
                        is TranscriptRow.Activity -> row.copy(
                            calls = row.calls.map { call ->
                                if (call.state == ToolCallState.RUNNING) {
                                    call.copy(state = if (cancelled) ToolCallState.STOPPED else ToolCallState.DONE)
                                } else call
                            },
                        )

                        else -> row
                    }
                }

                val failKind = event.failureKind
                val withOutcomeRows = buildList {
                    addAll(settledRows)
                    if (cancelled) {
                        add(TranscriptRow.TurnStopped(id = "stopped_${event.turnId ?: settledRows.size}", turnId = event.turnId))
                    } else if (!failKind.isNullOrBlank()) {
                        add(
                            TranscriptRow.FailureNotice(
                                id = "fail_${event.turnId ?: settledRows.size}",
                                turnId = event.turnId,
                                kind = failKind,
                                errorKind = event.failureErrorKind,
                                detail = event.failureMessage,
                                attempts = event.failureAttempts,
                            ),
                        )
                    }
                }
                val ctx = mergeContextUsage(contextUsage, event.usage, event.contextWindowTokens)
                copy(
                    rows = withOutcomeRows,
                    isWorking = false,
                    workingSinceMs = null,
                    activeTurnId = if (event.turnId == null || event.turnId == activeTurnId) null else activeTurnId,
                    retry = null,
                    goalState = event.goalState ?: goalState,
                    contextUsage = ctx,
                    waitingPrompts = if (event.turnId != null) waitingPrompts.filterNot { it.turnId == event.turnId } else emptyList(),
                )
            }

            is InboundEvent.GoalStatus -> copy(
                isWorking = event.running,
                workingSinceMs = if (event.running) (event.startedAtMs ?: workingSinceMs ?: nowMs) else null,
                activeTurnId = if (event.running) (event.turnId ?: activeTurnId) else null,
            )

            is InboundEvent.GoalStateUpdated -> copy(
                goalState = if (event.goalState.active) event.goalState else null,
            )

            is InboundEvent.TurnModelUpdated -> {
                val ctxWin = event.contextWindowTokens
                copy(
                    modelName = event.modelName.ifBlank { modelName },
                    modelPreset = event.modelPreset ?: modelPreset,
                    lastModelFallback = if (event.fallback || !event.reauthProvider.isNullOrBlank()) {
                        ModelFallbackNotice(
                            modelName = event.modelName,
                            modelPreset = event.modelPreset,
                            reauthProvider = event.reauthProvider,
                        )
                    } else lastModelFallback,
                    contextUsage = if (ctxWin != null && ctxWin > 0L) {
                        (contextUsage ?: ContextUsageSummary()).copy(contextWindowTokens = ctxWin)
                    } else contextUsage,
                )
            }

            is InboundEvent.TurnFailureNotice -> copy(
                rows = rows + TranscriptRow.FailureNotice(
                    id = "notice_${event.turnId ?: rows.size}_${rows.size}",
                    turnId = event.turnId,
                    kind = event.failureKind,
                    errorKind = event.failureErrorKind,
                    detail = event.message,
                ),
            )

            is InboundEvent.ContextCompaction -> {
                val existing = rows.indexOfFirst { it is TranscriptRow.Compaction && it.compactionId == event.compactionId }
                val existingRow = if (existing >= 0) rows[existing] as? TranscriptRow.Compaction else null
                if (existingRow != null && !acceptsCompactionPhase(existingRow.phase, event.phase)) {
                    this
                } else {
                    val row = TranscriptRow.Compaction(
                        id = "compact_${event.compactionId}",
                        turnId = event.turnId,
                        compactionId = event.compactionId,
                        phase = event.phase,
                        reason = event.reason ?: existingRow?.reason,
                    )
                    // Replace existing row for same compactionId, or remove stale older compaction dividers when succeeded
                    val nextRows = if (existing >= 0) {
                        rows.toMutableList().apply { this[existing] = row }
                    } else {
                        rows + row
                    }
                    val snap = event.contextSnapshot
                    val nextCtx = if (snap != null && snap.contextWindowTokens > 0L) {
                        (contextUsage ?: ContextUsageSummary()).copy(
                            usedTokens = snap.estimatedTokens,
                            contextWindowTokens = snap.contextWindowTokens,
                        )
                    } else contextUsage
                    copy(rows = nextRows, contextUsage = nextCtx)
                }
            }

            is InboundEvent.RecoveryState -> copy(recovery = toRecoveryBanner(event))

            is InboundEvent.RetryStatus -> {
                val nextRetry = when (event.state) {
                    "recovered", "cleared" -> null
                    else -> RetryBanner(
                        state = event.state,
                        errorKind = event.errorKind,
                        attempt = event.attempt,
                        maxAttempts = event.maxAttempts,
                        retryAfterS = event.retryAfterS,
                        nextRetryAtMs = event.nextRetryAtMs,
                        turnId = event.turnId,
                    )
                }
                copy(retry = nextRetry)
            }

            is InboundEvent.ErrorEvent -> {
                val updatedRows = rows.mapNotNull { row ->
                    when {
                        row is TranscriptRow.User && event.turnId != null && row.turnId == event.turnId ->
                            row.copy(deliveryStatus = DeliveryStatus.FAILED, deliveryErrorDetail = event.detail)
                        row is TranscriptRow.ActivityCluster && event.turnId != null && row.turnId == event.turnId && row.pending && row.entries.isEmpty() ->
                            null
                        row is TranscriptRow.ActivityCluster && (event.turnId == null || row.turnId == event.turnId) && row.isRunning ->
                            row.copy(isRunning = false, pending = false, hasError = true)
                        else -> row
                    }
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
                    waitingPrompts = if (event.turnId != null) waitingPrompts.filterNot { it.turnId == event.turnId } else waitingPrompts,
                )
            }

            else -> this
        }

        return updated.copy(seenPositions = nextSeen, lastSeqByTurn = nextLastSeq)
    }

    private fun reduceAgentMessage(event: InboundEvent.AgentMessage, nowMs: Long): TranscriptState {
        // Suppress silent system-command acks like `/model` preset switches when empty/side-channel
        if (event.sideChannel && event.turnId?.startsWith("webui-sys-") == true) {
            return this
        }
        if (event.kind == "reasoning") {
            return if (event.text.isNotBlank()) {
                replaceOrAppendClusterReasoning(event.turnId, event.text, streaming = false, nowMs = nowMs)
            } else this
        }
        if (event.isActivity || event.toolEvents.isNotEmpty() || !event.traceDetailRef.isNullOrBlank()) {
            val incomingCalls = event.toolEvents.mapIndexed { idx, w -> ToolCallItem.fromWire(w, idx) }
            val note = event.text.takeIf { it.isNotBlank() && event.isActivity }
            var state = appendClusterActivity(
                turnId = event.turnId,
                turnSeq = event.turnSeq,
                incomingCalls = incomingCalls,
                note = note,
                traceDetailRef = event.traceDetailRef,
                traceDetailBytes = event.traceDetailBytes,
                traceDetailCount = event.traceDetailCount,
                latencyMs = event.latencyMs,
                nowMs = nowMs,
            )
            if (event.fileEdits.isNotEmpty()) {
                state = state.appendClusterFileEdits(event.turnId, event.fileEdits, nowMs)
            }
            return state
        }

        // Standard assistant reply (text + optional media + optional file edits)
        var state = this
        if (event.fileEdits.isNotEmpty()) {
            state = state.appendClusterFileEdits(event.turnId, event.fileEdits, nowMs)
        }
        if (event.text.isNotBlank() || event.mediaUrls.isNotEmpty() || event.mediaAttachments.isNotEmpty()) {
            val settled = state.settleTrailingClusterForAnswer(event.turnId)
            val last = settled.rows.lastOrNull()
            val forkIdx = settled.userMessageCount
            val nextRows = if (last is TranscriptRow.Assistant && last.turnId == event.turnId && last.streaming) {
                settled.rows.dropLast(1) + last.copy(
                    text = event.text.ifBlank { last.text },
                    mediaUrls = (last.mediaUrls + event.mediaUrls).distinct(),
                    mediaAttachments = (last.mediaAttachments + event.mediaAttachments).distinctBy { it.url },
                    streaming = false,
                    renderAs = event.renderAs ?: last.renderAs,
                    sideChannel = event.sideChannel || last.sideChannel,
                    modelName = event.modelName ?: last.modelName,
                    responseSources = event.responseSources.ifEmpty { last.responseSources },
                    source = event.source ?: last.source,
                    responseInputIds = event.responseInputIds.ifEmpty { last.responseInputIds },
                    usage = event.usage ?: last.usage,
                    latencyMs = event.latencyMs ?: last.latencyMs,
                    forkBeforeUserIndex = forkIdx,
                )
            } else {
                settled.rows + TranscriptRow.Assistant(
                    id = "asst_${event.turnId ?: settled.rows.size}_${event.turnSeq ?: settled.rows.size}",
                    turnId = event.turnId,
                    text = event.text,
                    mediaUrls = event.mediaUrls,
                    mediaAttachments = event.mediaAttachments,
                    streaming = false,
                    renderAs = event.renderAs,
                    sideChannel = event.sideChannel,
                    modelName = event.modelName,
                    responseSources = event.responseSources,
                    source = event.source,
                    responseInputIds = event.responseInputIds,
                    usage = event.usage,
                    latencyMs = event.latencyMs,
                    forkBeforeUserIndex = forkIdx,
                    createdAtMs = event.createdAtMs ?: nowMs,
                )
            }
            val ctx = mergeContextUsage(settled.contextUsage, event.usage, event.usage?.contextWindowTokens)
            state = settled.copy(
                rows = nextRows,
                modelName = event.modelName ?: settled.modelName,
                contextUsage = ctx,
            )
        }
        return state
    }

    private fun settleTrailingClusterForAnswer(turnId: String?): TranscriptState {
        val last = rows.lastOrNull() as? TranscriptRow.ActivityCluster ?: return this
        if (turnId != null && last.turnId != turnId) return this
        // Remove empty pending placeholder when answer streams directly without reasoning/tools
        if (last.pending && last.entries.isEmpty() && last.calls.isEmpty() && last.fileEdits.isEmpty() && last.traceDetailRef == null) {
            return copy(rows = rows.dropLast(1))
        }
        val settledEntries = last.entries.map { entry ->
            if (entry is TrajectoryEntry.ReasoningStep && entry.streaming) entry.copy(streaming = false) else entry
        }
        return copy(
            rows = rows.dropLast(1) + last.copy(
                entries = settledEntries,
                isRunning = last.calls.any { it.state == ToolCallState.RUNNING },
                pending = false,
            ),
        )
    }

    private fun isLiveTurn(turnId: String?): Boolean =
        isWorking && (activeTurnId == null || turnId == null || activeTurnId == turnId)

    private fun findOrCreateCluster(turnId: String?, nowMs: Long): Pair<List<TranscriptRow>, TranscriptRow.ActivityCluster> {
        val last = rows.lastOrNull()
        if (last is TranscriptRow.ActivityCluster && last.turnId == turnId) {
            return rows.dropLast(1) to last
        }
        val cluster = TranscriptRow.ActivityCluster(
            id = "cluster_${turnId ?: rows.size}_${rows.size}",
            turnId = turnId,
            workingSinceMs = workingSinceMs ?: nowMs,
            isRunning = isLiveTurn(turnId),
            pending = false,
        )
        return rows to cluster
    }

    private fun appendClusterReasoning(
        turnId: String?,
        delta: String,
        textFromSeq: Int?,
        turnSeq: Int?,
        streaming: Boolean,
        nowMs: Long,
    ): TranscriptState {
        if (delta.isEmpty()) return copy(isWorking = true, workingSinceMs = workingSinceMs ?: nowMs)
        val (prefix, cluster) = findOrCreateCluster(turnId, nowMs)
        val isResumeSnapshot = textFromSeq != null && turnId != null
        val prevEntries = cluster.entries
        val lastEntry = prevEntries.lastOrNull()
        val nextEntries = if (lastEntry is TrajectoryEntry.ReasoningStep) {
            val nextText = if (isResumeSnapshot) delta else lastEntry.text + delta
            prevEntries.dropLast(1) + lastEntry.copy(text = nextText, streaming = streaming)
        } else {
            prevEntries + TrajectoryEntry.ReasoningStep(
                id = "reason_${turnId ?: prefix.size}_${prevEntries.size}",
                text = delta,
                streaming = streaming,
                createdAtMs = nowMs,
            )
        }
        val updatedCluster = cluster.copy(
            entries = nextEntries,
            isRunning = streaming || isLiveTurn(turnId) || cluster.calls.any { it.state == ToolCallState.RUNNING },
            pending = false,
        )
        val nextStartMap = if (turnId != null && turnSeq != null && !reasoningStartSeqByTurn.containsKey(turnId)) {
            reasoningStartSeqByTurn + (turnId to (textFromSeq ?: turnSeq))
        } else reasoningStartSeqByTurn
        return copy(
            rows = prefix + updatedCluster,
            isWorking = true,
            workingSinceMs = workingSinceMs ?: nowMs,
            reasoningStartSeqByTurn = nextStartMap,
        )
    }

    private fun replaceOrAppendClusterReasoning(
        turnId: String?,
        fullText: String,
        streaming: Boolean,
        nowMs: Long,
    ): TranscriptState {
        val (prefix, cluster) = findOrCreateCluster(turnId, nowMs)
        val prevEntries = cluster.entries
        val lastEntry = prevEntries.lastOrNull()
        val nextEntries = if (lastEntry is TrajectoryEntry.ReasoningStep) {
            prevEntries.dropLast(1) + lastEntry.copy(text = fullText, streaming = streaming)
        } else {
            prevEntries + TrajectoryEntry.ReasoningStep(
                id = "reason_${turnId ?: prefix.size}_${prevEntries.size}",
                text = fullText,
                streaming = streaming,
                createdAtMs = nowMs,
            )
        }
        val updatedCluster = cluster.copy(
            entries = nextEntries,
            isRunning = streaming || isLiveTurn(turnId) || cluster.calls.any { it.state == ToolCallState.RUNNING },
            pending = false,
        )
        return copy(rows = prefix + updatedCluster)
    }

    private fun finalizeClusterReasoning(turnId: String?): TranscriptState {
        val last = rows.lastOrNull() as? TranscriptRow.ActivityCluster ?: return this
        if (turnId != null && last.turnId != turnId) return this
        val nextEntries = last.entries.map { entry ->
            if (entry is TrajectoryEntry.ReasoningStep && entry.streaming) entry.copy(streaming = false) else entry
        }
        return copy(
            rows = rows.dropLast(1) + last.copy(
                entries = nextEntries,
                isRunning = isLiveTurn(last.turnId) || last.calls.any { it.state == ToolCallState.RUNNING },
            ),
        )
    }

    private fun appendClusterActivity(
        turnId: String?,
        turnSeq: Int?,
        incomingCalls: List<ToolCallItem>,
        note: String?,
        traceDetailRef: String?,
        traceDetailBytes: Int?,
        traceDetailCount: Int?,
        latencyMs: Long?,
        nowMs: Long,
    ): TranscriptState {
        val (prefix, cluster) = findOrCreateCluster(turnId, nowMs)
        val mergedCalls = mergeToolCalls(cluster.calls, incomingCalls)
        val mergedNotes = if (note != null && !cluster.notes.contains(note)) cluster.notes + note else cluster.notes

        val nextEntries = cluster.entries.toMutableList()
        for (call in incomingCalls) {
            val idx = nextEntries.indexOfFirst { it is TrajectoryEntry.ToolStep && it.call.id == call.id }
            val merged = mergedCalls.firstOrNull { it.id == call.id } ?: call
            if (idx >= 0) {
                nextEntries[idx] = TrajectoryEntry.ToolStep(merged)
            } else {
                nextEntries.add(TrajectoryEntry.ToolStep(merged))
            }
        }
        if (note != null && nextEntries.none { it is TrajectoryEntry.NoteStep && it.text == note }) {
            nextEntries.add(TrajectoryEntry.NoteStep("note_${turnId ?: prefix.size}_${turnSeq ?: nextEntries.size}", note))
        }

        val updatedCluster = cluster.copy(
            entries = nextEntries,
            calls = mergedCalls,
            notes = mergedNotes,
            traceDetailRef = traceDetailRef ?: cluster.traceDetailRef,
            traceDetailBytes = traceDetailBytes ?: cluster.traceDetailBytes,
            traceDetailCount = traceDetailCount ?: cluster.traceDetailCount,
            latencyMs = latencyMs ?: cluster.latencyMs,
            isRunning = isLiveTurn(turnId) ||
                mergedCalls.any { it.state == ToolCallState.RUNNING } ||
                nextEntries.any { it is TrajectoryEntry.ReasoningStep && it.streaming },
            hasError = cluster.hasError || mergedCalls.any { it.state == ToolCallState.FAILED },
            pending = false,
        )
        return copy(rows = prefix + updatedCluster)
    }

    private fun appendClusterFileEdits(
        turnId: String?,
        edits: List<FileEditWire>,
        nowMs: Long,
    ): TranscriptState {
        val (prefix, cluster) = findOrCreateCluster(turnId, nowMs)
        val mergedEdits = mergeFileEdits(cluster.fileEdits, edits)
        val nextEntries = cluster.entries.toMutableList()
        for (edit in edits) {
            val idx = nextEntries.indexOfFirst { entry ->
                entry is TrajectoryEntry.FileEditStep && (
                    (edit.callId != null && entry.edit.callId == edit.callId) ||
                        entry.edit.resolvedPath == edit.resolvedPath
                    )
            }
            if (idx >= 0) {
                nextEntries[idx] = TrajectoryEntry.FileEditStep(edit)
            } else {
                nextEntries.add(TrajectoryEntry.FileEditStep(edit))
            }
        }
        val updatedCluster = cluster.copy(
            entries = nextEntries,
            fileEdits = mergedEdits,
            isRunning = cluster.isRunning || isLiveTurn(turnId),
            hasError = cluster.hasError || edits.any { it.status.equals("error", ignoreCase = true) },
            pending = false,
        )
        return copy(rows = prefix + updatedCluster)
    }

    private fun hasStreamingAssistant(turnId: String?): Boolean {
        val last = rows.lastOrNull()
        return last is TranscriptRow.Assistant && last.streaming && (turnId == null || last.turnId == turnId)
    }

    private fun appendAssistant(
        turnId: String?,
        delta: String,
        textFromSeq: Int?,
        turnSeq: Int?,
        streaming: Boolean,
        source: MessageSourceWire?,
        responseSources: List<ResponseSourceWire>,
        responseInputIds: List<String>,
        nowMs: Long,
    ): TranscriptState {
        if (delta.isEmpty()) return copy(isWorking = true, workingSinceMs = workingSinceMs ?: nowMs)
        val settled = settleTrailingClusterForAnswer(turnId)
        val last = settled.rows.lastOrNull()
        val isResumeSnapshot = textFromSeq != null && turnId != null
        val forkIdx = settled.userMessageCount
        val nextRows = if (last is TranscriptRow.Assistant && last.turnId == turnId && last.streaming) {
            val nextText = if (isResumeSnapshot) delta else last.text + delta
            settled.rows.dropLast(1) + last.copy(
                text = nextText,
                source = source ?: last.source,
                responseSources = responseSources.ifEmpty { last.responseSources },
                responseInputIds = responseInputIds.ifEmpty { last.responseInputIds },
                forkBeforeUserIndex = forkIdx,
            )
        } else {
            settled.rows + TranscriptRow.Assistant(
                id = "asst_${turnId ?: settled.rows.size}_${settled.rows.size}",
                turnId = turnId,
                text = delta,
                streaming = streaming,
                source = source,
                responseSources = responseSources,
                responseInputIds = responseInputIds,
                forkBeforeUserIndex = forkIdx,
                createdAtMs = nowMs,
            )
        }
        val nextStartMap = if (turnId != null && turnSeq != null && !settled.streamStartSeqByTurn.containsKey(turnId)) {
            settled.streamStartSeqByTurn + (turnId to (textFromSeq ?: turnSeq))
        } else settled.streamStartSeqByTurn
        return settled.copy(
            rows = nextRows,
            isWorking = true,
            workingSinceMs = settled.workingSinceMs ?: nowMs,
            streamStartSeqByTurn = nextStartMap,
        )
    }

    private fun replaceOrAppendAssistant(
        turnId: String?,
        text: String,
        streaming: Boolean,
        modelName: String?,
        source: MessageSourceWire?,
        responseSources: List<ResponseSourceWire>,
        responseInputIds: List<String>,
        usage: TurnUsageWire?,
        nowMs: Long,
    ): TranscriptState {
        val settled = settleTrailingClusterForAnswer(turnId)
        val last = settled.rows.lastOrNull()
        val forkIdx = settled.userMessageCount
        val nextRows = if (last is TranscriptRow.Assistant && last.turnId == turnId && last.streaming) {
            settled.rows.dropLast(1) + last.copy(
                text = text,
                streaming = streaming,
                modelName = modelName ?: last.modelName,
                source = source ?: last.source,
                responseSources = responseSources.ifEmpty { last.responseSources },
                responseInputIds = responseInputIds.ifEmpty { last.responseInputIds },
                usage = usage ?: last.usage,
                forkBeforeUserIndex = forkIdx,
            )
        } else {
            settled.rows + TranscriptRow.Assistant(
                id = "asst_${turnId ?: settled.rows.size}_${settled.rows.size}",
                turnId = turnId,
                text = text,
                streaming = streaming,
                modelName = modelName,
                source = source,
                responseSources = responseSources,
                responseInputIds = responseInputIds,
                usage = usage,
                forkBeforeUserIndex = forkIdx,
                createdAtMs = nowMs,
            )
        }
        return settled.copy(rows = nextRows, modelName = modelName ?: settled.modelName)
    }

    private fun finalizeAssistant(
        turnId: String?,
        fullText: String?,
        keepStreaming: Boolean,
        modelName: String?,
        source: MessageSourceWire?,
        responseSources: List<ResponseSourceWire>,
        responseInputIds: List<String>,
        usage: TurnUsageWire?,
    ): TranscriptState {
        val last = rows.lastOrNull()
        if (last is TranscriptRow.Assistant && (turnId == null || last.turnId == turnId)) {
            return copy(
                rows = rows.dropLast(1) + last.copy(
                    text = if (!fullText.isNullOrEmpty()) fullText else last.text,
                    streaming = keepStreaming,
                    modelName = modelName ?: last.modelName,
                    source = source ?: last.source,
                    responseSources = responseSources.ifEmpty { last.responseSources },
                    responseInputIds = responseInputIds.ifEmpty { last.responseInputIds },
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
                    action = call.action ?: prev.action,
                    asyncKey = call.asyncKey ?: prev.asyncKey,
                    command = call.command ?: prev.command,
                    exitCode = call.exitCode ?: prev.exitCode,
                    timedOut = call.timedOut || prev.timedOut,
                    filePaths = call.filePaths.ifEmpty { prev.filePaths },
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

    private fun toRecoveryBanner(event: InboundEvent.RecoveryState): RecoveryBanner? =
        when (event.status) {
            "recovered", "dismissed", "cleared" -> null
            else -> RecoveryBanner(
                recoveryId = event.recoveryId,
                status = event.status,
                reason = event.reason,
                canContinue = event.canContinue != false,
                attempts = event.attempts,
                failureErrorKind = event.failureErrorKind,
                failureProvider = event.failureProvider,
                failureModel = event.failureModel,
                failureDetail = event.failureDetail,
                replyPreserved = event.replyPreserved == true,
            )
        }

    private fun mergeContextUsage(
        current: ContextUsageSummary?,
        usage: TurnUsageWire?,
        windowOverride: Long?,
    ): ContextUsageSummary? {
        if (usage == null && (windowOverride == null || windowOverride <= 0L)) return current
        val base = current ?: ContextUsageSummary()
        val used = usage?.contextTokens
            ?: usage?.promptTokens
            ?: usage?.totalTokens
            ?: base.usedTokens
        val win = (windowOverride ?: usage?.contextWindowTokens)?.takeIf { it > 0L } ?: base.contextWindowTokens
        if (used <= 0L && win <= 0L) return current
        return base.copy(
            usedTokens = used,
            contextWindowTokens = win,
            promptTokens = usage?.promptTokens ?: base.promptTokens,
            completionTokens = usage?.completionTokens ?: base.completionTokens,
            cachedTokens = usage?.cacheReadTokens ?: usage?.cachedTokens ?: base.cachedTokens,
            roundCount = usage?.requestCount ?: (base.roundCount + if (usage != null) 1 else 0),
        )
    }

    companion object {
        private val COMPACTION_TERMINAL_PHASES = setOf("succeeded", "failed", "cancelled")

        fun acceptsCompactionPhase(currentPhase: String, nextPhase: String): Boolean {
            if (currentPhase == nextPhase) return true
            if (currentPhase in COMPACTION_TERMINAL_PHASES && nextPhase == "started") return false
            return true
        }

        fun fromHistory(
            events: List<InboundEvent>,
            forkBoundaryIndex: Int? = null,
            activeTurnId: String? = null,
        ): TranscriptState {
            var state = TranscriptState(activeTurnId = activeTurnId, isWorking = !activeTurnId.isNullOrBlank())
            var boundaryInserted = false
            events.forEachIndexed { idx, ev ->
                if (forkBoundaryIndex != null && idx == forkBoundaryIndex) {
                    state = state.copy(rows = state.rows + TranscriptRow.ForkBoundary())
                    boundaryInserted = true
                }
                state = state.applyEvent(ev)
            }
            // Freshly forked chats have forkBoundaryIndex == events.size
            if (forkBoundaryIndex != null && !boundaryInserted && forkBoundaryIndex == events.size) {
                state = state.copy(rows = state.rows + TranscriptRow.ForkBoundary())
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
                            is TranscriptRow.ActivityCluster -> row.copy(
                                isRunning = false,
                                pending = false,
                                entries = row.entries.map { entry ->
                                    when (entry) {
                                        is TrajectoryEntry.ReasoningStep -> if (entry.streaming) entry.copy(streaming = false) else entry
                                        is TrajectoryEntry.ToolStep -> if (entry.call.state == ToolCallState.RUNNING) {
                                            entry.copy(call = entry.call.copy(state = ToolCallState.DONE))
                                        } else entry
                                        else -> entry
                                    }
                                },
                                calls = row.calls.map { c ->
                                    if (c.state == ToolCallState.RUNNING) c.copy(state = ToolCallState.DONE) else c
                                },
                            )
                            else -> row
                        }
                    },
                )
            }
            return state
        }

        /**
         * Merges REST history with any live WebSocket rows that arrived while the history HTTP request
         * was in flight, preventing the classic `openTopic` / reconnect race from dropping streaming rows.
         */
        fun mergeHistoryWithLive(history: TranscriptState, live: TranscriptState): TranscriptState {
            if (live.rows.isEmpty()) return history
            val historyTurnIds = history.rows.mapNotNull { it.turnId }.toSet()
            val extraLiveRows = live.rows.filter { row ->
                val tid = row.turnId
                (row is TranscriptRow.User && row.deliveryStatus == DeliveryStatus.SENDING && (tid == null || tid !in historyTurnIds)) ||
                    (tid != null && tid !in historyTurnIds && (
                        (row is TranscriptRow.Assistant && row.streaming) ||
                            (row is TranscriptRow.ActivityCluster && (row.isRunning || row.pending)) ||
                            row is TranscriptRow.User
                        ))
            }
            if (extraLiveRows.isEmpty()) {
                return history.copy(
                    recovery = history.recovery ?: live.recovery,
                    retry = live.retry ?: history.retry,
                    goalState = live.goalState ?: history.goalState,
                    contextUsage = history.contextUsage ?: live.contextUsage,
                    subagents = live.subagents.ifEmpty { history.subagents },
                    waitingPrompts = live.waitingPrompts,
                )
            }
            return history.copy(
                rows = history.rows + extraLiveRows,
                isWorking = history.isWorking || live.isWorking,
                workingSinceMs = history.workingSinceMs ?: live.workingSinceMs,
                activeTurnId = live.activeTurnId ?: history.activeTurnId,
                recovery = history.recovery ?: live.recovery,
                retry = live.retry ?: history.retry,
                goalState = live.goalState ?: history.goalState,
                contextUsage = history.contextUsage ?: live.contextUsage,
                subagents = live.subagents.ifEmpty { history.subagents },
                waitingPrompts = live.waitingPrompts,
                seenPositions = history.seenPositions + live.seenPositions,
                lastSeqByTurn = history.lastSeqByTurn + live.lastSeqByTurn,
            )
        }
    }
}
