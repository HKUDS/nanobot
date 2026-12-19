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
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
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
    @SerialName("elapsed_ms") val elapsedMs: Long? = null,
) {
    val resolvedName: String get() = name ?: tool ?: "tool"
    val resolvedCallId: String get() = callId ?: id ?: "${resolvedName}_${batchId.orEmpty()}"
}

@Serializable
data class FileEditWire(
    @SerialName("call_id") val callId: String? = null,
    val path: String? = null,
    @SerialName("display_path") val displayPath: String? = null,
    val added: Int? = null,
    val deleted: Int? = null,
    val removed: Int? = null,
    val status: String? = null,
    val operation: String? = null,
    val action: String? = null,
    val diff: String? = null,
    val patch: String? = null,
    @SerialName("old_text") val oldText: String? = null,
    @SerialName("new_text") val newText: String? = null,
) {
    val resolvedPath: String get() = displayPath ?: path ?: "file"
    val resolvedRemoved: Int get() = deleted ?: removed ?: 0
    val resolvedOperation: String get() = operation ?: action ?: "edit"
}

@Serializable
data class TurnUsageWire(
    @SerialName("prompt_tokens") val promptTokens: Long? = null,
    @SerialName("completion_tokens") val completionTokens: Long? = null,
    @SerialName("total_tokens") val totalTokens: Long? = null,
    @SerialName("cached_tokens") val cachedTokens: Long? = null,
    @SerialName("cache_read_tokens") val cacheReadTokens: Long? = null,
    @SerialName("context_window_tokens") val contextWindowTokens: Long? = null,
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
    val message: String = "Unknown error",
)

sealed interface InboundEvent {
    val chatId: String? get() = null
    val position: TurnPosition? get() = null

    data class Ready(
        override val chatId: String,
        val upload: JsonObject? = null,
    ) : InboundEvent

    data class Attached(
        override val chatId: String,
        val requestId: String? = null,
    ) : InboundEvent

    data class MessageAccepted(
        override val chatId: String,
        val turnId: String,
        val startsTurn: Boolean? = null,
        val activeTurnId: String? = null,
    ) : InboundEvent {
        val runsTurn: Boolean get() = startsTurn == true || activeTurnId != null
    }

    data class UserMessage(
        override val chatId: String,
        val text: String,
        val turnId: String? = null,
        val turnSeq: Int? = null,
        val startsTurn: Boolean? = null,
        val mediaUrls: List<String> = emptyList(),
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
        val fileEdits: List<FileEditWire> = emptyList(),
        val sideChannel: Boolean = false,
        val renderAs: String? = null,
        val traceDetailRef: String? = null,
        val turnId: String? = null,
        val turnSeq: Int? = null,
        val modelName: String? = null,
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
        val streamId: String? = null,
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

    data class TurnEnd(
        override val chatId: String,
        val turnId: String? = null,
        val turnSeq: Int? = null,
        val outcome: String? = null,
        val failureKind: String? = null,
        val failureErrorKind: String? = null,
        val failureAttempts: Int? = null,
        val latencyMs: Long? = null,
        val usage: TurnUsageWire? = null,
    ) : InboundEvent {
        override val position: TurnPosition?
            get() = if (turnId != null && turnSeq != null) TurnPosition(turnId, turnSeq) else null
    }

    data class GoalStatus(
        override val chatId: String,
        val running: Boolean,
        val turnId: String? = null,
    ) : InboundEvent

    data class HistoryInvalidated(override val chatId: String) : InboundEvent
    data class SessionUpdated(override val chatId: String) : InboundEvent
    data class TurnModelUpdated(override val chatId: String, val modelName: String) : InboundEvent
    data class RuntimeModelUpdated(val modelName: String) : InboundEvent

    data class TurnFailureNotice(
        override val chatId: String,
        val failureKind: String,
        val failureErrorKind: String? = null,
        val message: String? = null,
    ) : InboundEvent

    data class ContextCompaction(
        override val chatId: String,
        val compactionId: String,
        val phase: String,
        val reason: String? = null,
    ) : InboundEvent

    data class RetryStatus(
        override val chatId: String,
        val state: String,
        val errorKind: String,
        val attempt: Int? = null,
        val maxAttempts: Int? = null,
        val retryAfterS: Int? = null,
    ) : InboundEvent

    data class RecoveryState(
        override val chatId: String,
        val status: String,
        val recoveryId: String,
        val attempts: Int? = null,
        val reason: String? = null,
        val canContinue: Boolean? = null,
        val failureErrorKind: String? = null,
        val replyPreserved: Boolean? = null,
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

    data class SubagentUpdated(
        override val chatId: String?,
        val payload: JsonObject,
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
                upload = obj["upload"] as? JsonObject,
            )

            "attached" -> InboundEvent.Attached(
                chatId = obj.str("chat_id").orEmpty(),
                requestId = obj.str("request_id"),
            )

            "message_accepted" -> InboundEvent.MessageAccepted(
                chatId = obj.str("chat_id").orEmpty(),
                turnId = obj.str("turn_id").orEmpty(),
                startsTurn = obj.bool("starts_turn"),
                activeTurnId = obj.str("active_turn_id"),
            )

            "user_message" -> InboundEvent.UserMessage(
                chatId = obj.str("chat_id").orEmpty(),
                text = obj.str("text") ?: obj.str("content").orEmpty(),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
                startsTurn = obj.bool("starts_turn"),
                mediaUrls = parseMediaUrls(obj),
                createdAtMs = obj.long("created_at_ms") ?: obj.long("timestamp"),
            )

            "message" -> InboundEvent.AgentMessage(
                chatId = obj.str("chat_id").orEmpty(),
                text = obj.str("text") ?: obj.str("content").orEmpty(),
                kind = obj.str("kind"),
                toolEvents = parseToolEvents(obj["tool_events"]),
                mediaUrls = parseMediaUrls(obj),
                fileEdits = parseFileEdits(obj["file_edits"]),
                sideChannel = obj.bool("side_channel") == true,
                renderAs = obj.str("render_as"),
                traceDetailRef = obj.str("trace_detail_ref"),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
                modelName = obj.str("model_name"),
                usage = parseUsage(obj["usage"]),
                createdAtMs = obj.long("created_at_ms") ?: obj.long("timestamp"),
            )

            "delta" -> InboundEvent.Delta(
                chatId = obj.str("chat_id").orEmpty(),
                text = obj.str("text").orEmpty(),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
                streamId = obj.str("stream_id"),
            )

            "stream_end" -> InboundEvent.StreamEnd(
                chatId = obj.str("chat_id").orEmpty(),
                text = obj.str("text"),
                resuming = obj.bool("resuming"),
                mergeNext = obj.bool("merge_next"),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
                streamId = obj.str("stream_id"),
                textFromSeq = obj.int("text_from_seq"),
                modelName = obj.str("model_name"),
                usage = parseUsage(obj["usage"]),
            )

            "reasoning_delta" -> InboundEvent.ReasoningDelta(
                chatId = obj.str("chat_id").orEmpty(),
                text = obj.str("text").orEmpty(),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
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

            "turn_end" -> InboundEvent.TurnEnd(
                chatId = obj.str("chat_id").orEmpty(),
                turnId = obj.str("turn_id"),
                turnSeq = obj.int("turn_seq"),
                outcome = obj.str("outcome"),
                failureKind = obj.str("failure_kind"),
                failureErrorKind = obj.str("failure_error_kind"),
                failureAttempts = obj.int("failure_attempts"),
                latencyMs = obj.long("latency_ms"),
                usage = parseUsage(obj["usage"]),
            )

            "goal_status" -> InboundEvent.GoalStatus(
                chatId = obj.str("chat_id").orEmpty(),
                running = obj.str("status") == "running",
                turnId = obj.str("turn_id"),
            )

            "history_invalidated" -> InboundEvent.HistoryInvalidated(obj.str("chat_id").orEmpty())
            "session_updated" -> InboundEvent.SessionUpdated(obj.str("chat_id").orEmpty())

            "turn_model_updated" -> InboundEvent.TurnModelUpdated(
                chatId = obj.str("chat_id").orEmpty(),
                modelName = obj.str("model_name").orEmpty(),
            )

            "runtime_model_updated" -> InboundEvent.RuntimeModelUpdated(
                modelName = obj.str("model_name").orEmpty(),
            )

            "turn_failure_notice" -> InboundEvent.TurnFailureNotice(
                chatId = obj.str("chat_id").orEmpty(),
                failureKind = obj.str("failure_kind").orEmpty(),
                failureErrorKind = obj.str("failure_error_kind"),
                message = obj.str("message") ?: obj.str("detail"),
            )

            "context_compaction" -> InboundEvent.ContextCompaction(
                chatId = obj.str("chat_id").orEmpty(),
                compactionId = obj.str("compaction_id").orEmpty(),
                phase = obj.str("phase").orEmpty(),
                reason = obj.str("reason"),
            )

            "retry_status" -> InboundEvent.RetryStatus(
                chatId = obj.str("chat_id").orEmpty(),
                state = obj.str("state").orEmpty(),
                errorKind = obj.str("error_kind").orEmpty(),
                attempt = obj.int("attempt"),
                maxAttempts = obj.int("max_attempts"),
                retryAfterS = obj.int("retry_after_s"),
            )

            "recovery_state" -> InboundEvent.RecoveryState(
                chatId = obj.str("chat_id").orEmpty(),
                status = obj.str("status").orEmpty(),
                recoveryId = obj.str("recovery_id").orEmpty(),
                attempts = obj.int("attempts"),
                reason = obj.str("reason"),
                canContinue = obj.bool("can_continue"),
                failureErrorKind = obj.str("failure_error_kind"),
                replyPreserved = obj.bool("reply_preserved"),
            )

            "webui_response" -> {
                val errObj = obj["error"] as? JsonObject
                val err = errObj?.let {
                    WebUIErrorWire(
                        status = it.int("status") ?: 500,
                        message = it.str("message") ?: it.str("detail") ?: "Request failed",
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

            "subagent_task_update", "subagents_updated" -> InboundEvent.SubagentUpdated(
                chatId = obj.str("chat_id"),
                payload = obj,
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

    private fun parseToolEvents(el: JsonElement?): List<ToolEventWire> {
        val arr = el as? JsonArray ?: return emptyList()
        return arr.mapNotNull { item ->
            runCatching { ProtocolJson.decodeFromJsonElement(ToolEventWire.serializer(), item) }.getOrNull()
        }
    }

    private fun parseFileEdits(el: JsonElement?): List<FileEditWire> {
        val arr = el as? JsonArray ?: return emptyList()
        return arr.mapNotNull { item ->
            runCatching { ProtocolJson.decodeFromJsonElement(FileEditWire.serializer(), item) }.getOrNull()
        }
    }

    private fun parseUsage(el: JsonElement?): TurnUsageWire? {
        val obj = el as? JsonObject ?: return null
        return runCatching { ProtocolJson.decodeFromJsonElement(TurnUsageWire.serializer(), obj) }.getOrNull()
    }

    private fun parseMediaUrls(obj: JsonObject): List<String> {
        val arr = (obj["media"] ?: obj["media_urls"]) as? JsonArray ?: return emptyList()
        return arr.mapNotNull { item ->
            when (item) {
                is JsonPrimitive -> item.contentOrNull
                is JsonObject -> item.str("url") ?: item.str("path")
                else -> null
            }
        }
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
