package ai.nanobot.core.protocol

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.longOrNull

val ProtocolJson: Json = Json {
    ignoreUnknownKeys = true
    isLenient = true
    coerceInputValues = true
    encodeDefaults = false
}

data class TurnPosition(
    val turnId: String,
    val turnSeq: Int,
)

@Serializable
data class MediaAttachmentWire(
    val url: String = "",
    val name: String? = null,
    val kind: String = "file",
    val document: String? = null,
) {
    val isImage: Boolean
        get() = kind == "image" || url.lowercase().let { u ->
            u.endsWith(".png") || u.endsWith(".jpg") || u.endsWith(".jpeg") || u.endsWith(".webp") || u.endsWith(".gif")
        }
    val isVideo: Boolean
        get() = kind == "video" || url.lowercase().let { u ->
            u.endsWith(".mp4") || u.endsWith(".webm") || u.endsWith(".mov")
        }
}

@Serializable
data class ResponseSourceWire(
    val provider: String = "",
    val model: String = "",
    val preset: String = "",
    val fallback: Boolean = false,
)

@Serializable
data class MessageSourceWire(
    val kind: String = "",
    val label: String? = null,
)

@Serializable
data class CliAppAttachmentWire(
    val name: String = "",
    @SerialName("display_name") val displayName: String? = null,
    val category: String? = null,
    @SerialName("entry_point") val entryPoint: String? = null,
    @SerialName("logo_url") val logoUrl: String? = null,
    @SerialName("brand_color") val brandColor: String? = null,
)

@Serializable
data class McpPresetAttachmentWire(
    val name: String = "",
    @SerialName("display_name") val displayName: String? = null,
    val category: String? = null,
    val transport: String? = null,
    val status: String? = null,
    val configured: Boolean = false,
    @SerialName("logo_url") val logoUrl: String? = null,
    @SerialName("brand_color") val brandColor: String? = null,
)

@Serializable
data class SessionMentionWire(
    val id: String? = null,
    val name: String = "",
    @SerialName("session_key") val sessionKey: String = "",
    val title: String = "",
)

@Serializable
data class GoalStateWire(
    val active: Boolean = false,
    val status: String? = null, // active | blocked
    @SerialName("ui_summary") val uiSummary: String? = null,
    val objective: String? = null,
    val recap: String? = null,
)

@Serializable
data class ToolEventWire(
    val phase: String? = null,
    @SerialName("call_id") val callId: String? = null,
    @SerialName("batch_id") val batchId: String? = null,
    val id: String? = null,
    val tool: String? = null,
    val name: String? = null,
    val status: String? = null,
    val summary: String? = null,
    val arguments: JsonElement? = null,
    val result: JsonElement? = null,
    val error: JsonElement? = null,
    @SerialName("error_code") val errorCode: String? = null,
    @SerialName("started_at_ms") val startedAtMs: Long? = null,
    @SerialName("elapsed_ms") val elapsedMs: Long? = null,
    val files: List<JsonElement> = emptyList(),
) {
    val resolvedName: String get() = name ?: tool ?: "tool"
    val resolvedCallId: String get() = callId ?: id ?: "${resolvedName}_${batchId.orEmpty()}"
}

@Serializable
data class FileDiffObjectWire(
    val format: String = "unified",
    val context: Int? = null,
    val truncated: Boolean = false,
    val text: String? = null,
)

@Serializable
data class TurnFileDiffWire(
    val added: Int = 0,
    val deleted: Int = 0,
    val diff: FileDiffObjectWire? = null,
)

@Serializable
data class FileEditWire(
    @SerialName("call_id") val callId: String? = null,
    val tool: String? = null,
    val path: String? = null,
    @SerialName("absolute_path") val absolutePath: String? = null,
    @SerialName("display_path") val displayPath: String? = null,
    val phase: String? = null,
    val added: Int? = null,
    val deleted: Int? = null,
    val removed: Int? = null,
    val approximate: Boolean = false,
    val status: String? = null,
    val operation: String? = null,
    val action: String? = null,
    val binary: Boolean = false,
    val pending: Boolean = false,
    val error: String? = null,
    @SerialName("diff") val diffRaw: JsonElement? = null,
    @SerialName("turn_diff") val turnDiff: TurnFileDiffWire? = null,
    val patch: String? = null,
    @SerialName("old_text") val oldText: String? = null,
    @SerialName("new_text") val newText: String? = null,
) {
    val resolvedPath: String get() = displayPath ?: path ?: "file"
    val resolvedAdded: Int get() = turnDiff?.added ?: added ?: 0
    val resolvedRemoved: Int get() = turnDiff?.deleted ?: deleted ?: removed ?: 0
    val resolvedOperation: String get() = operation ?: action ?: "edit"

    val diffObject: FileDiffObjectWire?
        get() = when (val raw = diffRaw) {
            is JsonObject -> runCatching { ProtocolJson.decodeFromJsonElement(FileDiffObjectWire.serializer(), raw) }.getOrNull()
            else -> null
        }

    val diff: String?
        get() = turnDiff?.diff?.text
            ?: diffObject?.text
            ?: (diffRaw as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() && it != "null" }
            ?: patch

    val diffTruncated: Boolean
        get() = turnDiff?.diff?.truncated == true || diffObject?.truncated == true
}

@Serializable
data class TurnUsageWire(
    @SerialName("prompt_tokens") val promptTokens: Long? = null,
    @SerialName("completion_tokens") val completionTokens: Long? = null,
    @SerialName("total_tokens") val totalTokens: Long? = null,
    @SerialName("cached_tokens") val cachedTokens: Long? = null,
    @SerialName("cache_read_tokens") val cacheReadTokens: Long? = null,
    @SerialName("cache_write_tokens") val cacheWriteTokens: Long? = null,
    @SerialName("context_tokens") val contextTokens: Long? = null,
    @SerialName("context_window_tokens") val contextWindowTokens: Long? = null,
    @SerialName("request_count") val requestCount: Int? = null,
    @SerialName("estimated_tokens") val estimatedTokens: Long? = null,
    @SerialName("generation_ms") val generationMs: Long? = null,
    @SerialName("measured_completion_tokens") val measuredCompletionTokens: Long? = null,
    @SerialName("ttft_ms") val ttftMs: Long? = null,
    @SerialName("timed_requests") val timedRequests: Int? = null,
    @SerialName("latency_ms") val latencyMs: Long? = null,
)

@Serializable
data class ActiveDialogueWire(
    val key: String,
    val sequence: Long = 0L,
    @SerialName("viewed_until_ms") val viewedUntilMs: Long? = null,
    @SerialName("active_until_ms") val activeUntilMs: Long? = null,
    val queued: Boolean = false,
    val unread: Boolean = false,
    val running: Boolean = false,
    val recovery: Boolean = false,
    val pinned: Boolean = false,
)

@Serializable
data class WebUIErrorWire(
    val status: Int = 500,
    val message: String = "",
)

sealed interface InboundEvent {
    val chatId: String? get() = null
    val position: TurnPosition? get() = null

    data class Ready(
        override val chatId: String,
        val clientId: String? = null,
        val upload: JsonObject? = null,
    ) : InboundEvent

    data class Attached(
        override val chatId: String,
        val requestId: String? = null,
        val temporary: Boolean? = null,
        val liveTurnIds: List<String> = emptyList(),
        val recoveryState: RecoveryState? = null,
        val usage: TurnUsageWire? = null,
    ) : InboundEvent

    data class MessageAccepted(
        override val chatId: String,
        val turnId: String,
        val startsTurn: Boolean? = null,
        val activeTurnId: String? = null,
        val waitingForModel: Boolean = false,
        val mediaAttachments: List<MediaAttachmentWire> = emptyList(),
        val startedAtMs: Long? = null,
    ) : InboundEvent {
        val runsTurn: Boolean get() = startsTurn == true || activeTurnId != null
    }

    data class UserMessage(
        override val chatId: String,
        val text: String,
        val turnId: String? = null,
        val turnSeq: Int? = null,
        val inputId: String? = null,
        val projectionId: String? = null,
        val startsTurn: Boolean? = null,
        val waitingForModel: Boolean = false,
        val activeTurnId: String? = null,
        val startedAtMs: Long? = null,
        val mediaUrls: List<String> = emptyList(),
        val mediaAttachments: List<MediaAttachmentWire> = emptyList(),
        val cliApps: List<CliAppAttachmentWire> = emptyList(),
        val mcpPresets: List<McpPresetAttachmentWire> = emptyList(),
        val sessionMentions: List<SessionMentionWire> = emptyList(),
        val createdAtMs: Long? = null,
    ) : InboundEvent {
        override val position: TurnPosition?
            get() = if (turnId != null && turnSeq != null) TurnPosition(turnId, turnSeq) else null
    }

    data class AgentMessage(
        override val chatId: String,
        val text: String,
        val kind: String? = null,
        val toolEvents: List<ToolEventWire> = emptyList(),
        val mediaUrls: List<String> = emptyList(),
        val mediaAttachments: List<MediaAttachmentWire> = emptyList(),
        val fileEdits: List<FileEditWire> = emptyList(),
        val sideChannel: Boolean = false,
        val renderAs: String? = null,
        val traceDetailRef: String? = null,
        val traceDetailBytes: Int? = null,
        val traceDetailCount: Int? = null,
        val turnId: String? = null,
        val turnSeq: Int? = null,
        val modelName: String? = null,
        val responseSources: List<ResponseSourceWire> = emptyList(),
        val source: MessageSourceWire? = null,
        val commandResult: JsonObject? = null,
        val responseInputIds: List<String> = emptyList(),
        val replyTo: String? = null,
        val latencyMs: Long? = null,
        val usage: TurnUsageWire? = null,
        val createdAtMs: Long? = null,
    ) : InboundEvent {
        val isActivity: Boolean get() = kind == "tool_hint" || kind == "progress"
        override val position: TurnPosition?
            get() = if (turnId != null && turnSeq != null) TurnPosition(turnId, turnSeq) else null
    }

    data class Delta(
        override val chatId: String,
        val text: String,
        val turnId: String? = null,
        val turnSeq: Int? = null,
        val textFromSeq: Int? = null,
        val streamId: String? = null,
        val source: MessageSourceWire? = null,
        val responseSources: List<ResponseSourceWire> = emptyList(),
        val responseInputIds: List<String> = emptyList(),
    ) : InboundEvent {
        override val position: TurnPosition?
            get() = if (turnId != null && turnSeq != null) TurnPosition(turnId, turnSeq) else null
    }

    data class StreamEnd(
        override val chatId: String,
        val text: String? = null,
        val resuming: Boolean? = null,
        val mergeNext: Boolean? = null,
        val turnId: String? = null,
        val turnSeq: Int? = null,
        val streamId: String? = null,
        val textFromSeq: Int? = null,
        val modelName: String? = null,
        val source: MessageSourceWire? = null,
        val responseSources: List<ResponseSourceWire> = emptyList(),
        val responseInputIds: List<String> = emptyList(),
        val usage: TurnUsageWire? = null,
    ) : InboundEvent {
        override val position: TurnPosition?
            get() = if (turnId != null && turnSeq != null) TurnPosition(turnId, turnSeq) else null
    }

    data class ReasoningDelta(
        override val chatId: String,
        val text: String,
        val turnId: String? = null,
        val turnSeq: Int? = null,
        val textFromSeq: Int? = null,
        val streamId: String? = null,
    ) : InboundEvent {
        override val position: TurnPosition?
            get() = if (turnId != null && turnSeq != null) TurnPosition(turnId, turnSeq) else null
    }

    data class ReasoningEnd(
        override val chatId: String,
        val text: String? = null,
        val resuming: Boolean? = null,
        val mergeNext: Boolean? = null,
        val turnId: String? = null,
        val turnSeq: Int? = null,
        val streamId: String? = null,
        val textFromSeq: Int? = null,
    ) : InboundEvent {
        override val position: TurnPosition?
            get() = if (turnId != null && turnSeq != null) TurnPosition(turnId, turnSeq) else null
    }

    data class FileEdits(
        override val chatId: String,
        val edits: List<FileEditWire>,
        val turnId: String? = null,
        val turnSeq: Int? = null,
    ) : InboundEvent {
        override val position: TurnPosition?
            get() = if (turnId != null && turnSeq != null) TurnPosition(turnId, turnSeq) else null
    }

    data class ModelRequest(
        override val chatId: String,
        val requestId: String = "",
        val runId: String = "",
        val sequence: Int = 0,
        val phase: String = "",
        val usage: TurnUsageWire? = null,
        val requestUsage: TurnUsageWire? = null,
        val roundUsages: List<TurnUsageWire> = emptyList(),
        val contextWindowTokens: Long? = null,
        val turnId: String? = null,
        val turnSeq: Int? = null,
    ) : InboundEvent {
        override val position: TurnPosition?
            get() = if (turnId != null && turnSeq != null) TurnPosition(turnId, turnSeq) else null
    }

    data class TurnEnd(
        override val chatId: String,
        val turnId: String? = null,
        val turnSeq: Int? = null,
        val outcome: String? = null,
        val failureKind: String? = null,
        val failureErrorKind: String? = null,
        val failureAttempts: Int? = null,
        val failureMessage: String? = null,
        val latencyMs: Long? = null,
        val usage: TurnUsageWire? = null,
        val roundUsages: List<TurnUsageWire> = emptyList(),
        val contextWindowTokens: Long? = null,
        val goalState: GoalStateWire? = null,
    ) : InboundEvent {
        override val position: TurnPosition?
            get() = if (turnId != null && turnSeq != null) TurnPosition(turnId, turnSeq) else null
    }

    data class GoalStatus(
        override val chatId: String,
        val running: Boolean,
        val turnId: String? = null,
        val startedAtMs: Long? = null,
    ) : InboundEvent

    data class GoalStateUpdated(
        override val chatId: String,
        val goalState: GoalStateWire,
    ) : InboundEvent

    data class HistoryInvalidated(override val chatId: String) : InboundEvent

    data class SessionUpdated(
        override val chatId: String,
        val scope: String? = null,
        val workspaceScope: WorkspaceScopePayload? = null,
    ) : InboundEvent

    data class TurnModelUpdated(
        override val chatId: String,
        val modelName: String,
        val modelPreset: String? = null,
        val fallback: Boolean = false,
        val reauthProvider: String? = null,
        val contextWindowTokens: Long? = null,
    ) : InboundEvent

    data class RuntimeModelUpdated(
        val modelName: String,
        val modelPreset: String? = null,
    ) : InboundEvent

    data class TurnFailureNotice(
        override val chatId: String,
        val failureKind: String,
        val failureErrorKind: String? = null,
        val message: String? = null,
        val turnId: String? = null,
    ) : InboundEvent

    data class ContextCompaction(
        override val chatId: String,
        val compactionId: String,
        val phase: String,
        val reason: String? = null,
        val turnId: String? = null,
        val turnSeq: Int? = null,
        val contextSnapshot: ContextInspectionWire? = null,
        val contextGraph: ContextGraphWire? = null,
    ) : InboundEvent

    data class RetryStatus(
        override val chatId: String,
        val state: String,
        val errorKind: String,
        val attempt: Int? = null,
        val maxAttempts: Int? = null,
        val retryAfterS: Int? = null,
        val nextRetryAtMs: Long? = null,
        val turnId: String? = null,
    ) : InboundEvent

    data class RecoveryState(
        override val chatId: String,
        val status: String,
        val recoveryId: String,
        val attempts: Int? = null,
        val reason: String? = null,
        val canContinue: Boolean? = null,
        val failureErrorKind: String? = null,
        val failureProvider: String? = null,
        val failureModel: String? = null,
        val failureDetail: String? = null,
        val replyPreserved: Boolean? = null,
        val turnId: String? = null,
    ) : InboundEvent

    data class WebUIResponse(
        val requestId: String,
        val ok: Boolean,
        val result: JsonElement? = null,
        val error: WebUIErrorWire? = null,
    ) : InboundEvent

    data class ActiveDialogues(
        val rows: List<ActiveDialogueWire>,
    ) : InboundEvent

    data class SidebarStateUpdated(
        val state: SidebarStatePayload,
    ) : InboundEvent

    data object SessionsChanged : InboundEvent
    data object PairingChanged : InboundEvent

    data class SubagentUpdated(
        override val chatId: String?,
        val payload: JsonObject,
    ) : InboundEvent

    data class TranscriptionResult(
        override val chatId: String? = null,
        val requestId: String? = null,
        val text: String = "",
    ) : InboundEvent

    data class TranscriptionError(
        override val chatId: String? = null,
        val requestId: String? = null,
        val error: String = "",
    ) : InboundEvent

    data class ErrorEvent(
        override val chatId: String? = null,
        val detail: String? = null,
        val turnId: String? = null,
        val requestId: String? = null,
    ) : InboundEvent

    data class Unknown(
        val name: String,
        val raw: JsonObject,
    ) : InboundEvent
}

object InboundEventParser {
    fun decode(rawJson: String): InboundEvent {
        val obj = ProtocolJson.parseToJsonElement(rawJson).jsonObject
        return parseObject(obj)
    }

    fun parseObject(obj: JsonObject): InboundEvent {
        val name = obj.str("event") ?: obj.str("type") ?: return InboundEvent.Unknown("", obj)
        return when (name) {
            "ready" -> InboundEvent.Ready(
                chatId = obj.str("chat_id").orEmpty(),
                clientId = obj.str("client_id"),
                upload = obj["upload"] as? JsonObject,
            )

            "attached" -> {
                val chatId = obj.str("chat_id").orEmpty()
                val liveTurns = (obj["live_turn_ids"] as? JsonArray)
                    ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                    .orEmpty()
                val recObj = obj["recovery_state"] as? JsonObject
                val rec = recObj?.let { parseRecoveryState(chatId, it) }
                InboundEvent.Attached(
                    chatId = chatId,
                    requestId = obj.str("request_id"),
                    temporary = obj.bool("temporary"),
                    liveTurnIds = liveTurns,
                    recoveryState = rec,
                    usage = parseUsage(obj["usage"]),
                )
            }

            "message_accepted" -> InboundEvent.MessageAccepted(
                chatId = obj.str("chat_id").orEmpty(),
                turnId = obj.str("turn_id").orEmpty(),
                startsTurn = obj.bool("starts_turn"),
                activeTurnId = obj.str("active_turn_id"),
                waitingForModel = obj.bool("waiting_for_model") == true,
                mediaAttachments = parseMediaAttachments(obj),
                startedAtMs = parseTimestampMs(obj["started_at"]),
            )

            "user_message" -> {
                val attachments = parseMediaAttachments(obj)
                InboundEvent.UserMessage(
                    chatId = obj.str("chat_id").orEmpty(),
                    text = obj.str("text") ?: obj.str("content").orEmpty(),
                    turnId = obj.str("turn_id"),
                    turnSeq = obj.int("turn_seq"),
                    inputId = obj.str("input_id"),
                    projectionId = obj.str("projection_id"),
                    startsTurn = obj.bool("starts_turn"),
                    waitingForModel = obj.bool("waiting_for_model") == true,
                    activeTurnId = obj.str("active_turn_id"),
                    startedAtMs = parseTimestampMs(obj["started_at"]),
                    mediaUrls = attachments.mapNotNull { it.url.ifBlank { null } },
                    mediaAttachments = attachments,
                    cliApps = parseList(obj["cli_apps"], CliAppAttachmentWire.serializer()),
                    mcpPresets = parseList(obj["mcp_presets"], McpPresetAttachmentWire.serializer()),
                    sessionMentions = parseList(obj["session_mentions"], SessionMentionWire.serializer()),
                    createdAtMs = obj.long("created_at_ms") ?: obj.long("timestamp"),
                )
            }

            "message" -> {
                val attachments = parseMediaAttachments(obj)
                val traceObj = obj["trace_detail"] as? JsonObject
                val traceRef = traceObj?.str("ref") ?: obj.str("trace_detail_ref")
                val sources = parseList(obj["response_sources"], ResponseSourceWire.serializer())
                InboundEvent.AgentMessage(
                    chatId = obj.str("chat_id").orEmpty(),
                    text = obj.str("text") ?: obj.str("content").orEmpty(),
                    kind = obj.str("kind"),
                    toolEvents = parseToolEvents(obj["tool_events"]),
                    mediaUrls = attachments.mapNotNull { it.url.ifBlank { null } },
                    mediaAttachments = attachments,
                    fileEdits = parseFileEdits(obj["file_edits"]),
                    sideChannel = obj.bool("side_channel") == true,
                    renderAs = obj.str("render_as"),
                    traceDetailRef = traceRef,
                    traceDetailBytes = traceObj?.int("bytes"),
                    traceDetailCount = traceObj?.int("traceCount") ?: traceObj?.int("trace_count"),
                    turnId = obj.str("turn_id"),
                    turnSeq = obj.int("turn_seq"),
                    modelName = obj.str("model_name") ?: sources.lastOrNull()?.model?.ifBlank { null },
                    responseSources = sources,
                    source = (obj["source"] as? JsonObject)?.let {
                        runCatching { ProtocolJson.decodeFromJsonElement(MessageSourceWire.serializer(), it) }.getOrNull()
                    },
                    commandResult = obj["command_result"] as? JsonObject,
                    responseInputIds = parseStringList(obj["response_input_ids"]),
                    replyTo = obj.str("reply_to"),
                    latencyMs = obj.long("latency_ms"),
                    usage = parseUsage(obj["usage"]),
                    createdAtMs = obj.long("created_at_ms") ?: obj.long("timestamp"),
                )
            }

            "delta" -> InboundEvent.Delta(
                chatId = obj.str("chat_id").orEmpty(),
                text = obj.str("text").orEmpty(),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
                textFromSeq = obj.int("text_from_seq"),
                streamId = obj.str("stream_id"),
                source = (obj["source"] as? JsonObject)?.let {
                    runCatching { ProtocolJson.decodeFromJsonElement(MessageSourceWire.serializer(), it) }.getOrNull()
                },
                responseSources = parseList(obj["response_sources"], ResponseSourceWire.serializer()),
                responseInputIds = parseStringList(obj["response_input_ids"]),
            )

            "stream_end" -> {
                val sources = parseList(obj["response_sources"], ResponseSourceWire.serializer())
                InboundEvent.StreamEnd(
                    chatId = obj.str("chat_id").orEmpty(),
                    text = obj.str("text"),
                    resuming = obj.bool("resuming"),
                    mergeNext = obj.bool("merge_next"),
                    turnId = obj.str("turn_id"),
                    turnSeq = obj.int("turn_seq"),
                    streamId = obj.str("stream_id"),
                    textFromSeq = obj.int("text_from_seq"),
                    modelName = obj.str("model_name") ?: sources.lastOrNull()?.model?.ifBlank { null },
                    source = (obj["source"] as? JsonObject)?.let {
                        runCatching { ProtocolJson.decodeFromJsonElement(MessageSourceWire.serializer(), it) }.getOrNull()
                    },
                    responseSources = sources,
                    responseInputIds = parseStringList(obj["response_input_ids"]),
                    usage = parseUsage(obj["usage"]),
                )
            }

            "reasoning_delta" -> InboundEvent.ReasoningDelta(
                chatId = obj.str("chat_id").orEmpty(),
                text = obj.str("text").orEmpty(),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
                textFromSeq = obj.int("text_from_seq"),
                streamId = obj.str("stream_id"),
            )

            "reasoning_end" -> InboundEvent.ReasoningEnd(
                chatId = obj.str("chat_id").orEmpty(),
                text = obj.str("text"),
                resuming = obj.bool("resuming"),
                mergeNext = obj.bool("merge_next"),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
                streamId = obj.str("stream_id"),
                textFromSeq = obj.int("text_from_seq"),
            )

            "file_edit" -> InboundEvent.FileEdits(
                chatId = obj.str("chat_id").orEmpty(),
                edits = parseFileEdits(obj["edits"] ?: obj["file_edits"]),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
            )

            "model_request" -> InboundEvent.ModelRequest(
                chatId = obj.str("chat_id").orEmpty(),
                requestId = obj.str("request_id").orEmpty(),
                runId = obj.str("run_id").orEmpty(),
                sequence = obj.int("sequence") ?: 0,
                phase = obj.str("phase").orEmpty(),
                usage = parseUsage(obj["usage"]),
                requestUsage = parseUsage(obj["request_usage"]),
                roundUsages = parseList(obj["round_usages"], TurnUsageWire.serializer()),
                contextWindowTokens = obj.long("context_window_tokens"),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
            )

            "turn_end" -> InboundEvent.TurnEnd(
                chatId = obj.str("chat_id").orEmpty(),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
                outcome = obj.str("outcome"),
                failureKind = obj.str("failure_kind"),
                failureErrorKind = obj.str("failure_error_kind"),
                failureAttempts = obj.int("failure_attempts"),
                failureMessage = obj.str("failure_message"),
                latencyMs = obj.long("latency_ms"),
                usage = parseUsage(obj["usage"]),
                roundUsages = parseList(obj["round_usages"], TurnUsageWire.serializer()),
                contextWindowTokens = obj.long("context_window_tokens"),
                goalState = parseGoalState(obj["goal_state"]),
            )

            "goal_status" -> InboundEvent.GoalStatus(
                chatId = obj.str("chat_id").orEmpty(),
                running = obj.str("status") == "running",
                turnId = obj.str("turn_id"),
                startedAtMs = parseTimestampMs(obj["started_at"]),
            )

            "goal_state" -> {
                val gs = parseGoalState(obj["goal_state"] ?: obj) ?: GoalStateWire()
                InboundEvent.GoalStateUpdated(
                    chatId = obj.str("chat_id").orEmpty(),
                    goalState = gs,
                )
            }

            "history_invalidated" -> InboundEvent.HistoryInvalidated(obj.str("chat_id").orEmpty())

            "session_updated" -> InboundEvent.SessionUpdated(
                chatId = obj.str("chat_id").orEmpty(),
                scope = obj.str("scope"),
                workspaceScope = (obj["workspace_scope"] as? JsonObject)?.let {
                    runCatching { ProtocolJson.decodeFromJsonElement(WorkspaceScopePayload.serializer(), it) }.getOrNull()
                },
            )

            "turn_model_updated" -> InboundEvent.TurnModelUpdated(
                chatId = obj.str("chat_id").orEmpty(),
                modelName = obj.str("model_name").orEmpty(),
                modelPreset = obj.str("model_preset"),
                fallback = obj.bool("fallback") == true,
                reauthProvider = obj.str("reauth_provider"),
                contextWindowTokens = obj.long("context_window_tokens"),
            )

            "runtime_model_updated" -> InboundEvent.RuntimeModelUpdated(
                modelName = obj.str("model_name").orEmpty(),
                modelPreset = obj.str("model_preset"),
            )

            "turn_failure_notice" -> InboundEvent.TurnFailureNotice(
                chatId = obj.str("chat_id").orEmpty(),
                failureKind = obj.str("failure_kind").orEmpty(),
                failureErrorKind = obj.str("failure_error_kind"),
                message = obj.str("message") ?: obj.str("detail"),
                turnId = obj.str("turn_id"),
            )

            "context_compaction" -> InboundEvent.ContextCompaction(
                chatId = obj.str("chat_id").orEmpty(),
                compactionId = obj.str("compaction_id").orEmpty(),
                phase = obj.str("phase").orEmpty(),
                reason = obj.str("reason"),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
                contextSnapshot = (obj["context_snapshot"] as? JsonObject)?.let {
                    runCatching { ProtocolJson.decodeFromJsonElement(ContextInspectionWire.serializer(), it) }.getOrNull()
                },
                contextGraph = (obj["context_graph"] as? JsonObject)?.let {
                    runCatching { ProtocolJson.decodeFromJsonElement(ContextGraphWire.serializer(), it) }.getOrNull()
                },
            )

            "retry_status" -> InboundEvent.RetryStatus(
                chatId = obj.str("chat_id").orEmpty(),
                state = obj.str("state").orEmpty(),
                errorKind = obj.str("error_kind").orEmpty(),
                attempt = obj.int("attempt"),
                maxAttempts = obj.int("max_attempts"),
                retryAfterS = obj.int("retry_after_s"),
                nextRetryAtMs = parseTimestampMs(obj["next_retry_at"]),
                turnId = obj.str("turn_id"),
            )

            "recovery_state" -> parseRecoveryState(obj.str("chat_id").orEmpty(), obj)

            "webui_response" -> {
                val errObj = obj["error"] as? JsonObject
                val err = errObj?.let {
                    WebUIErrorWire(
                        status = it.int("status") ?: 500,
                        message = it.str("message") ?: it.str("detail").orEmpty(),
                    )
                }
                InboundEvent.WebUIResponse(
                    requestId = obj.str("request_id").orEmpty(),
                    ok = obj.bool("ok") == true,
                    result = obj["result"],
                    error = err,
                )
            }

            "active_dialogues" -> {
                val arr = (obj["dialogues"] ?: obj["rows"] ?: obj["items"]) as? JsonArray
                val rows = arr?.mapNotNull { el ->
                    runCatching { ProtocolJson.decodeFromJsonElement(ActiveDialogueWire.serializer(), el) }.getOrNull()
                }.orEmpty()
                InboundEvent.ActiveDialogues(rows)
            }

            "sidebar_state_updated" -> {
                val stateEl = obj["state"] ?: JsonObject(emptyMap())
                val state = runCatching {
                    ProtocolJson.decodeFromJsonElement(SidebarStatePayload.serializer(), stateEl)
                }.getOrDefault(SidebarStatePayload())
                InboundEvent.SidebarStateUpdated(state)
            }

            "sessions_changed" -> InboundEvent.SessionsChanged
            "pairing_changed" -> InboundEvent.PairingChanged

            "subagent_task_update", "subagents_updated" -> InboundEvent.SubagentUpdated(
                chatId = obj.str("chat_id"),
                payload = obj,
            )

            "transcription_result" -> InboundEvent.TranscriptionResult(
                chatId = obj.str("chat_id"),
                requestId = obj.str("request_id"),
                text = obj.str("text").orEmpty(),
            )

            "transcription_error" -> InboundEvent.TranscriptionError(
                chatId = obj.str("chat_id"),
                requestId = obj.str("request_id"),
                error = obj.str("error") ?: obj.str("detail") ?: obj.str("message").orEmpty(),
            )

            "error" -> InboundEvent.ErrorEvent(
                chatId = obj.str("chat_id"),
                detail = obj.str("reason") ?: obj.str("detail") ?: obj.str("message"),
                turnId = obj.str("turn_id"),
                requestId = obj.str("request_id"),
            )

            else -> InboundEvent.Unknown(name, obj)
        }
    }

    private fun parseRecoveryState(chatId: String, obj: JsonObject): InboundEvent.RecoveryState =
        InboundEvent.RecoveryState(
            chatId = chatId,
            status = obj.str("status").orEmpty(),
            recoveryId = obj.str("recovery_id").orEmpty(),
            attempts = obj.int("attempts"),
            reason = obj.str("reason"),
            canContinue = obj.bool("can_continue"),
            failureErrorKind = obj.str("failure_error_kind"),
            failureProvider = obj.str("failure_provider"),
            failureModel = obj.str("failure_model"),
            failureDetail = obj.str("failure_detail"),
            replyPreserved = obj.bool("reply_preserved"),
            turnId = obj.str("turn_id"),
        )

    private fun parseGoalState(el: JsonElement?): GoalStateWire? {
        val obj = el as? JsonObject ?: return null
        return runCatching { ProtocolJson.decodeFromJsonElement(GoalStateWire.serializer(), obj) }.getOrNull()
    }

    private fun parseToolEvents(el: JsonElement?): List<ToolEventWire> =
        parseList(el, ToolEventWire.serializer())

    private fun parseFileEdits(el: JsonElement?): List<FileEditWire> =
        parseList(el, FileEditWire.serializer())

    private fun parseUsage(el: JsonElement?): TurnUsageWire? {
        val obj = el as? JsonObject ?: return null
        return runCatching { ProtocolJson.decodeFromJsonElement(TurnUsageWire.serializer(), obj) }.getOrNull()
    }

    private fun <T> parseList(el: JsonElement?, serializer: kotlinx.serialization.KSerializer<T>): List<T> {
        val arr = el as? JsonArray ?: return emptyList()
        return arr.mapNotNull { item ->
            runCatching { ProtocolJson.decodeFromJsonElement(serializer, item) }.getOrNull()
        }
    }

    private fun parseStringList(el: JsonElement?): List<String> {
        val arr = el as? JsonArray ?: return emptyList()
        return arr.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
    }

    /**
     * Always prefer signed HTTP `media_urls` over raw server filesystem paths in `media`.
     */
    private fun parseMediaAttachments(obj: JsonObject): List<MediaAttachmentWire> {
        val signedArr = obj["media_urls"] as? JsonArray
        val sourceArr = if (!signedArr.isNullOrEmpty()) signedArr else (obj["media"] as? JsonArray) ?: return emptyList()
        return sourceArr.mapNotNull { item ->
            when (item) {
                is JsonPrimitive -> item.contentOrNull?.takeIf { it.isNotBlank() }?.let { url ->
                    MediaAttachmentWire(url = url)
                }
                is JsonObject -> {
                    val url = item.str("url") ?: item.str("path") ?: return@mapNotNull null
                    MediaAttachmentWire(
                        url = url,
                        name = item.str("name"),
                        kind = item.str("kind") ?: "file",
                        document = item.str("document"),
                    )
                }
                else -> null
            }
        }
    }

    private fun parseTimestampMs(el: JsonElement?): Long? {
        val prim = el as? JsonPrimitive ?: return null
        val num = prim.doubleOrNull ?: return null
        if (!num.isFinite() || num <= 0.0) return null
        return if (num < 100_000_000_000.0) (num * 1000.0).toLong() else num.toLong()
    }
}

private fun JsonObject.str(key: String): String? =
    (this[key] as? JsonPrimitive)?.takeIf { it.isString || it.content != "null" }?.contentOrNull

private fun JsonObject.int(key: String): Int? =
    (this[key] as? JsonPrimitive)?.intOrNull

private fun JsonObject.long(key: String): Long? =
    (this[key] as? JsonPrimitive)?.longOrNull

private fun JsonObject.bool(key: String): Boolean? =
    (this[key] as? JsonPrimitive)?.booleanOrNull
