package ai.nanobot.core.gateway

import ai.nanobot.core.model.AttachmentValidationError
import ai.nanobot.core.model.AttachmentValidationException
import ai.nanobot.core.model.ConnectionStatus
import ai.nanobot.core.model.DraftAttachment
import ai.nanobot.core.model.GatewayService
import ai.nanobot.core.protocol.*
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.DeserializationStrategy
import kotlinx.serialization.builtins.ListSerializer
import kotlinx.serialization.json.*
import okhttp3.*
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.RequestBody.Companion.toRequestBody
import java.net.URLEncoder
import java.nio.charset.StandardCharsets
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

class LiveGatewayService : GatewayService {
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    private val fallbackClientId = "android-${UUID.randomUUID().toString().replace("-", "").take(12)}"

    private val httpClient = OkHttpClient.Builder()
        .connectTimeout(10, TimeUnit.SECONDS)
        .readTimeout(30, TimeUnit.SECONDS)
        .writeTimeout(30, TimeUnit.SECONDS)
        .pingInterval(25, TimeUnit.SECONDS)
        .build()

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)

    private val _status = MutableStateFlow(ConnectionStatus.IDLE)
    override val status: StateFlow<ConnectionStatus> = _status.asStateFlow()

    private val _bootstrap = MutableStateFlow<BootstrapResponse?>(null)
    override val bootstrap: StateFlow<BootstrapResponse?> = _bootstrap.asStateFlow()

    private val _events = MutableSharedFlow<InboundEvent>(
        replay = 0,
        extraBufferCapacity = 256,
        onBufferOverflow = BufferOverflow.DROP_OLDEST,
    )
    override val events: SharedFlow<InboundEvent> = _events.asSharedFlow()

    @Volatile private var activeProfile: GatewayProfile? = null
    @Volatile private var apiToken: String = ""
    @Volatile private var wsToken: String = ""
    @Volatile private var socket: WebSocket? = null
    @Volatile private var uploadUrlPath: String? = null
    @Volatile private var uploadToken: String? = null

    private val attachedChats = ConcurrentHashMap.newKeySet<String>()
    private val pendingMutations = ConcurrentHashMap<String, CompletableDeferred<JsonElement?>>()
    private val pendingChatCreations = ConcurrentHashMap<String, CompletableDeferred<String>>()
    private val pendingSystemCommands = ConcurrentHashMap<String, CompletableDeferred<InboundEvent.AgentMessage?>>()

    private val manuallyClosed = AtomicBoolean(true)
    private val suspended = AtomicBoolean(false)
    private val reconnectAttempt = AtomicInteger(0)
    @Volatile private var reconnectJob: Job? = null

    override val baseUrl: String
        get() = activeProfile?.baseUrl.orEmpty()

    override suspend fun connect(profile: GatewayProfile): BootstrapResponse {
        disconnect()
        activeProfile = profile
        manuallyClosed.set(false)
        suspended.set(false)
        reconnectAttempt.set(0)
        _status.value = ConnectionStatus.CONNECTING

        val boot = refreshBootstrap()
        openWebSocket(boot)
        return boot
    }

    override fun disconnect() {
        manuallyClosed.set(true)
        reconnectJob?.cancel()
        reconnectJob = null
        socket?.close(1000, "client_disconnect")
        socket = null
        attachedChats.clear()
        apiToken = ""
        wsToken = ""
        uploadUrlPath = null
        uploadToken = null
        _bootstrap.value = null
        failAllPending("disconnected")
        _status.value = ConnectionStatus.IDLE
    }

    override fun suspendTransport() {
        if (manuallyClosed.get()) return
        suspended.set(true)
        reconnectJob?.cancel()
        reconnectJob = null
        socket?.close(1000, "app_background")
        socket = null
    }

    override fun resumeTransport() {
        if (manuallyClosed.get() || activeProfile == null) return
        val wasSuspended = suspended.getAndSet(false)
        if (!wasSuspended && _status.value == ConnectionStatus.OPEN) return
        scheduleReconnect(immediate = true)
    }

    override fun reconnectNow() {
        if (activeProfile == null || _status.value == ConnectionStatus.REVOKED) return
        manuallyClosed.set(false)
        suspended.set(false)
        reconnectAttempt.set(0)
        scheduleReconnect(immediate = true)
    }

    override fun mediaUrl(relativeOrAbsolute: String): String {
        if (relativeOrAbsolute.isBlank()) return ""
        if (relativeOrAbsolute.startsWith("http://", ignoreCase = true) ||
            relativeOrAbsolute.startsWith("https://", ignoreCase = true) ||
            relativeOrAbsolute.startsWith("data:", ignoreCase = true) ||
            relativeOrAbsolute.startsWith("content:", ignoreCase = true) ||
            relativeOrAbsolute.startsWith("file:", ignoreCase = true)
        ) return relativeOrAbsolute
        val base = baseUrl
        if (base.isBlank()) return relativeOrAbsolute
        val prefix = if (relativeOrAbsolute.startsWith("/")) "" else "/"
        val url = "$base$prefix$relativeOrAbsolute"
        return if (apiToken.isNotBlank() && !url.contains("token=")) {
            val sep = if (url.contains('?')) '&' else '?'
            "$url${sep}token=${urlEncode(apiToken)}"
        } else url
    }

    override fun backgroundImageUrl(): String = mediaUrl("/api/settings/background")

    private suspend fun refreshBootstrap(): BootstrapResponse = withContext(Dispatchers.IO) {
        val profile = activeProfile ?: throw IllegalStateException("no_profile")
        val builder = Request.Builder().url("${profile.baseUrl}/webui/bootstrap").get()
        when (profile.authKind) {
            GatewayProfile.AuthKind.DEVICE -> {
                if (!profile.deviceId.isNullOrBlank() && !profile.deviceSecret.isNullOrBlank()) {
                    builder.header("X-Nanobot-Device-Id", profile.deviceId!!)
                    builder.header("X-Nanobot-Device-Secret", profile.deviceSecret!!)
                }
            }
            GatewayProfile.AuthKind.SECRET -> {
                if (!profile.secret.isNullOrBlank()) {
                    builder.header("X-Nanobot-Auth", profile.secret!!)
                }
            }
            GatewayProfile.AuthKind.NONE -> Unit
        }
        httpClient.newCall(builder.build()).execute().use { resp ->
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                if (resp.code == 401 && text.contains("device_revoked", ignoreCase = true)) {
                    _status.value = ConnectionStatus.REVOKED
                    throw DeviceRevokedException()
                }
                if (resp.code == 401 || resp.code == 403) {
                    val localhostOnly = text.contains("localhost", ignoreCase = true)
                    throw GatewayAuthRequiredException(localhostOnly = localhostOnly, message = text.ifBlank { "HTTP ${resp.code}" })
                }
                throw GatewayHttpException(resp.code, text.ifBlank { "HTTP ${resp.code}" })
            }
            val boot = ProtocolJson.decodeFromString(BootstrapResponse.serializer(), text)
            _bootstrap.value = boot
            apiToken = boot.apiToken.orEmpty()
            wsToken = boot.token.orEmpty()
            boot
        }
    }

    private fun openWebSocket(boot: BootstrapResponse) {
        val profile = activeProfile ?: return
        val clientId = profile.deviceId?.takeIf { it.isNotBlank() }?.let { "android-$it" } ?: fallbackClientId
        val wsUrl = buildWebSocketUrl(profile.baseUrl, boot, clientId)

        socket?.close(1000, "replacing")
        val req = Request.Builder().url(wsUrl).build()
        socket = httpClient.newWebSocket(
            req,
            object : WebSocketListener() {
                override fun onOpen(webSocket: WebSocket, response: Response) {
                    if (socket !== webSocket) return
                    reconnectAttempt.set(0)
                    _status.value = ConnectionStatus.OPEN
                    sendRaw(buildJsonObject { put("type", "get_active_dialogues") })
                    for (chatId in attachedChats) {
                        sendRaw(
                            buildJsonObject {
                                put("type", "attach")
                                put("chat_id", chatId)
                                put("include_streams", true)
                            },
                        )
                    }
                }

                override fun onMessage(webSocket: WebSocket, text: String) {
                    if (socket !== webSocket) return
                    handleIncomingFrame(text)
                }

                override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                    if (socket !== webSocket) return
                    socket = null
                    handleSocketDrop(code)
                }

                override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                    if (socket !== webSocket) return
                    socket = null
                    val code = response?.code ?: 1006
                    handleSocketDrop(code)
                }
            },
        )
    }

    private fun buildWebSocketUrl(base: String, boot: BootstrapResponse, clientId: String): String {
        val rawWs = boot.wsUrl?.takeIf { it.isNotBlank() }
        val baseWsUrl = if (rawWs != null && (rawWs.startsWith("ws://", true) || rawWs.startsWith("wss://", true))) {
            rawWs
        } else {
            val wsScheme = if (base.startsWith("https://", ignoreCase = true)) "wss://" else "ws://"
            val hostPart = base.removePrefix("https://").removePrefix("http://").trimEnd('/')
            val cleanPath = if (boot.wsPath.startsWith("/")) boot.wsPath else "/${boot.wsPath}"
            "$wsScheme$hostPart$cleanPath"
        }
        val sep = if (baseWsUrl.contains('?')) '&' else '?'
        val tokenParam = if (wsToken.isNotBlank() && !baseWsUrl.contains("token=")) "&token=${urlEncode(wsToken)}" else ""
        return "$baseWsUrl${sep}client_id=${urlEncode(clientId)}$tokenParam"
    }

    private fun handleSocketDrop(code: Int) {
        if (code == 4001) {
            manuallyClosed.set(true)
            _status.value = ConnectionStatus.REVOKED
            failAllPending("device_revoked")
            return
        }
        if (manuallyClosed.get() || suspended.get()) {
            if (manuallyClosed.get()) _status.value = ConnectionStatus.OFFLINE
            return
        }
        failAllPending("connection_lost")
        scheduleReconnect(immediate = false)
    }

    private fun scheduleReconnect(immediate: Boolean) {
        if (manuallyClosed.get() || suspended.get() || activeProfile == null) return
        reconnectJob?.cancel()
        _status.value = ConnectionStatus.RECONNECTING
        reconnectJob = scope.launch {
            val attempt = if (immediate) 0 else reconnectAttempt.incrementAndGet()
            val delayMs = if (immediate) 0L else minOf(12_000L, 600L * (1L shl minOf(attempt, 4)))
            if (delayMs > 0L) delay(delayMs)
            if (manuallyClosed.get() || suspended.get()) return@launch
            try {
                val boot = refreshBootstrap()
                openWebSocket(boot)
            } catch (_: DeviceRevokedException) {
                manuallyClosed.set(true)
                _status.value = ConnectionStatus.REVOKED
            } catch (_: GatewayAuthRequiredException) {
                // Stop infinite 401 retry loop when secret rotated; UI prompts re-auth.
                manuallyClosed.set(true)
                _status.value = ConnectionStatus.OFFLINE
            } catch (_: Exception) {
                if (!manuallyClosed.get() && !suspended.get()) {
                    scheduleReconnect(immediate = false)
                }
            }
        }
    }

    private fun handleIncomingFrame(raw: String) {
        val event = runCatching { InboundEventParser.decode(raw) }.getOrNull() ?: return
        when (event) {
            is InboundEvent.Ready -> {
                val up = event.upload
                uploadUrlPath = (up?.get("path") as? JsonPrimitive)?.contentOrNull
                    ?: (up?.get("url") as? JsonPrimitive)?.contentOrNull
                uploadToken = (up?.get("token") as? JsonPrimitive)?.contentOrNull
            }
            is InboundEvent.Attached -> {
                if (event.chatId.isNotBlank()) attachedChats.add(event.chatId)
                event.requestId?.let { reqId ->
                    pendingChatCreations.remove(reqId)?.complete(event.chatId)
                }
            }
            is InboundEvent.AgentMessage -> {
                val tid = event.turnId
                if (tid != null && pendingSystemCommands.containsKey(tid)) {
                    pendingSystemCommands.remove(tid)?.complete(event)
                }
            }
            is InboundEvent.WebUIResponse -> {
                val deferred = pendingMutations.remove(event.requestId)
                if (deferred != null) {
                    if (event.ok) deferred.complete(event.result)
                    else deferred.completeExceptionally(
                        GatewayHttpException(event.error?.status ?: 500, event.error?.message ?: "HTTP ${event.error?.status ?: 500}"),
                    )
                }
            }
            is InboundEvent.ErrorEvent -> {
                event.requestId?.let { reqId ->
                    val err = IllegalStateException(event.detail ?: "gateway_error")
                    pendingChatCreations.remove(reqId)?.completeExceptionally(err)
                    pendingMutations.remove(reqId)?.completeExceptionally(err)
                }
                event.turnId?.let { tid ->
                    pendingSystemCommands.remove(tid)?.completeExceptionally(
                        IllegalStateException(event.detail ?: "gateway_error"),
                    )
                }
            }
            else -> Unit
        }
        _events.tryEmit(event)
    }

    private fun failAllPending(reason: String) {
        val ex = IllegalStateException(reason)
        pendingMutations.forEach { (k, v) ->
            pendingMutations.remove(k)
            v.completeExceptionally(ex)
        }
        pendingChatCreations.forEach { (k, v) ->
            pendingChatCreations.remove(k)
            v.completeExceptionally(ex)
        }
        pendingSystemCommands.forEach { (k, v) ->
            pendingSystemCommands.remove(k)
            v.completeExceptionally(ex)
        }
    }

    private fun sendRaw(obj: JsonObject): Boolean {
        val ws = socket ?: return false
        return ws.send(obj.toString())
    }

    private suspend fun requestMutation(
        action: String,
        payload: JsonObject = JsonObject(emptyMap()),
        timeoutMs: Long = 25_000L,
    ): JsonElement? {
        val reqId = "req_${UUID.randomUUID().toString().replace("-", "").take(12)}"
        val deferred = CompletableDeferred<JsonElement?>()
        pendingMutations[reqId] = deferred
        val frame = buildJsonObject {
            put("type", "webui_request")
            put("request_id", reqId)
            put("action", action)
            put("payload", payload)
        }
        if (!sendRaw(frame)) {
            pendingMutations.remove(reqId)
            throw IllegalStateException("not_connected")
        }
        return try {
            withTimeout(timeoutMs) { deferred.await() }
        } catch (_: TimeoutCancellationException) {
            pendingMutations.remove(reqId)
            throw IllegalStateException("timeout:$action")
        }
    }

    private suspend fun <T> fetchJson(
        path: String,
        deserializer: DeserializationStrategy<T>,
        postBody: JsonObject? = null,
        timeoutSec: Long = 25L,
        ifNoneMatch: String? = null,
    ): T = withContext(Dispatchers.IO) {
        val base = baseUrl.ifBlank { throw IllegalStateException("not_connected") }
        val callClient = if (timeoutSec != 30L) {
            httpClient.newBuilder().readTimeout(timeoutSec, TimeUnit.SECONDS).build()
        } else httpClient

        fun buildReq(token: String): Request {
            val b = Request.Builder().url("$base$path")
            if (token.isNotBlank()) b.header("Authorization", "Bearer $token")
            if (!ifNoneMatch.isNullOrBlank()) b.header("If-None-Match", ifNoneMatch)
            if (postBody != null) b.post(postBody.toString().toRequestBody(jsonMedia))
            else b.get()
            return b.build()
        }

        callClient.newCall(buildReq(apiToken)).execute().use { first ->
            if (first.code == 401 && activeProfile != null && _status.value != ConnectionStatus.REVOKED) {
                refreshBootstrap()
                callClient.newCall(buildReq(apiToken)).execute().use { retry ->
                    val text = retry.body?.string().orEmpty()
                    if (!retry.isSuccessful) throw GatewayHttpException(retry.code, text.ifBlank { "HTTP ${retry.code}" })
                    return@withContext ProtocolJson.decodeFromString(deserializer, text)
                }
            }
            val text = first.body?.string().orEmpty()
            if (!first.isSuccessful) throw GatewayHttpException(first.code, text.ifBlank { "HTTP ${first.code}" })
            ProtocolJson.decodeFromString(deserializer, text)
        }
    }

    // ==================== Sessions & Chat ====================

    override suspend fun fetchSessions(archived: Boolean?): List<ChatSummaryWire> {
        val q = when (archived) {
            true -> "?archived=true"
            false -> "?archived=false"
            null -> ""
        }
        return fetchJson("/api/sessions$q", SessionsResponse.serializer()).sessions
    }

    override suspend fun searchSessions(
        query: String,
        chatIds: List<String>,
        mode: String?,
        messageCursor: String?,
        channelCursor: String?,
    ): SessionSearchResponse {
        val body = buildJsonObject {
            put("query", query)
            putJsonArray("chatIds") { chatIds.take(4096).forEach { add(it) } }
            if (!mode.isNullOrBlank()) put("mode", mode)
            if (!messageCursor.isNullOrBlank()) put("messageCursor", messageCursor)
            if (!channelCursor.isNullOrBlank()) put("channelCursor", channelCursor)
        }
        return fetchJson("/api/session-search", SessionSearchResponse.serializer(), postBody = body)
    }

    override suspend fun fetchThread(
        sessionKey: String,
        limit: Int,
        before: String?,
        after: String?,
    ): ThreadResponse {
        val params = buildString {
            append("direction=latest&limit=").append(limit)
            append("&include_model_requests=1&context_graph_encoding=references-v1")
            if (!before.isNullOrBlank()) append("&before=").append(urlEncode(before))
            if (!after.isNullOrBlank()) append("&after=").append(urlEncode(after))
        }
        return fetchJson(
            "/api/sessions/${urlEncode(sessionKey)}/webui-thread?$params",
            ThreadResponse.serializer(),
        )
    }

    override suspend fun fetchTraceDetail(sessionKey: String, ref: String): TraceDetailResponseWire =
        fetchJson(
            "/api/sessions/${urlEncode(sessionKey)}/webui-thread/trace-detail?ref=${urlEncode(ref)}",
            TraceDetailResponseWire.serializer(),
        )

    override suspend fun fetchPrompts(sessionKey: String): PromptIndexResponse =
        fetchJson(
            "/api/sessions/${urlEncode(sessionKey)}/webui-thread/prompts",
            PromptIndexResponse.serializer(),
        )

    override suspend fun fetchContext(sessionKey: String): ContextInspectionWire =
        fetchJson(
            "/api/sessions/${urlEncode(sessionKey)}/context",
            ContextInspectionWire.serializer(),
        )

    override suspend fun fetchFilePreview(sessionKey: String, path: String): FilePreviewPayload =
        fetchJson(
            "/api/sessions/${urlEncode(sessionKey)}/file-preview?path=${urlEncode(path)}",
            FilePreviewPayload.serializer(),
        )

    override suspend fun fetchSidebarState(): SidebarStatePayload =
        fetchJson("/api/webui/sidebar-state", SidebarStatePayload.serializer())

    override suspend fun updateSidebarState(state: SidebarStatePayload): SidebarStatePayload {
        val el = ProtocolJson.encodeToJsonElement(SidebarStatePayload.serializer(), state)
        val res = requestMutation("sidebar.update", buildJsonObject { put("state", el) })
        return res?.let { runCatching { ProtocolJson.decodeFromJsonElement(SidebarStatePayload.serializer(), it) }.getOrNull() }
            ?: state
    }

    override suspend fun archiveSessions(keys: List<String>, archived: Boolean) {
        requestMutation(
            "sessions.archive",
            buildJsonObject {
                putJsonArray("keys") { keys.forEach { add(it) } }
                put("archived", archived)
            },
        )
    }

    override suspend fun deleteSession(
        key: String,
        confirmedAutomationIds: List<String>,
    ): SessionDeleteResultWire {
        val payload = buildJsonObject {
            put("key", key)
            if (confirmedAutomationIds.isNotEmpty()) {
                putJsonArray("confirmed_automation_ids") { confirmedAutomationIds.forEach { add(it) } }
            }
        }
        val res = requestMutation("session.delete", payload)
        return res?.let { runCatching { ProtocolJson.decodeFromJsonElement(SessionDeleteResultWire.serializer(), it) }.getOrNull() }
            ?: SessionDeleteResultWire(deleted = true)
    }

    private suspend fun createChatFrame(builder: JsonObjectBuilder.(String) -> Unit): String {
        val reqId = "chat_${UUID.randomUUID().toString().replace("-", "").take(10)}"
        val deferred = CompletableDeferred<String>()
        pendingChatCreations[reqId] = deferred
        val frame = buildJsonObject {
            put("request_id", reqId)
            builder(reqId)
        }
        if (!sendRaw(frame)) {
            pendingChatCreations.remove(reqId)
            throw IllegalStateException("not_connected")
        }
        return try {
            withTimeout(15_000L) { deferred.await() }
        } catch (_: TimeoutCancellationException) {
            pendingChatCreations.remove(reqId)
            throw IllegalStateException("timeout:create_chat")
        }
    }

    override suspend fun createChat(workspaceScope: WorkspaceScopePayload?): String = createChatFrame {
        put("type", "new_chat")
        if (workspaceScope != null) {
            val normalized = workspaceScope.copy(accessMode = workspaceScope.normalizedAccessMode)
            put("workspace_scope", ProtocolJson.encodeToJsonElement(WorkspaceScopePayload.serializer(), normalized))
        }
    }

    override suspend fun createTemporaryChat(): String = createChatFrame {
        put("type", "new_temporary_chat")
    }

    override suspend fun forkChat(sourceChatId: String, beforeUserIndex: Int, title: String?): String = createChatFrame {
        put("type", "fork_chat")
        put("source_chat_id", sourceChatId)
        put("before_user_index", beforeUserIndex)
        if (!title.isNullOrBlank()) put("title", title)
    }

    override fun discardTemporaryChat(chatId: String) {
        attachedChats.remove(chatId)
        sendRaw(buildJsonObject { put("type", "discard_temporary_chat"); put("chat_id", chatId) })
    }

    override fun attachChat(chatId: String) {
        attachedChats.add(chatId)
        sendRaw(
            buildJsonObject {
                put("type", "attach")
                put("chat_id", chatId)
                put("include_streams", true)
            },
        )
    }

    override fun setWorkspaceScope(chatId: String, scope: WorkspaceScopePayload) {
        val normalized = scope.copy(accessMode = scope.normalizedAccessMode)
        sendRaw(
            buildJsonObject {
                put("type", "set_workspace_scope")
                put("chat_id", chatId)
                put("workspace_scope", ProtocolJson.encodeToJsonElement(WorkspaceScopePayload.serializer(), normalized))
            },
        )
    }

    override fun updateActiveDialogue(
        key: String,
        viewed: Boolean?,
        unread: Boolean?,
        queued: Boolean?,
        pinned: Boolean?,
    ) {
        sendRaw(
            buildJsonObject {
                put("type", "update_active_dialogue")
                put("key", key)
                if (viewed == true) put("viewed", true)
                if (unread != null) put("unread", unread)
                if (queued != null) put("queued", queued)
                if (pinned != null) put("pinned", pinned)
            },
        )
    }

    override suspend fun sendChatMessage(
        chatId: String,
        content: String,
        turnId: String,
        attachments: List<DraftAttachment>,
        quotedContext: String?,
        intent: String?,
        userShell: Boolean,
        modelOptions: SessionModelOptionsWire?,
        workspaceScope: WorkspaceScopePayload?,
        locale: String?,
        cliApps: List<CliAppAttachmentWire>,
        mcpPresets: List<McpPresetAttachmentWire>,
        sessionMentions: List<SessionMentionWire>,
    ) {
        val uploadedMedia = if (attachments.isNotEmpty()) {
            validateAttachments(attachments)
            attachments.map { uploadBinaryAttachment(it) }
        } else emptyList()

        val frame = buildJsonObject {
            put("type", "message")
            put("chat_id", chatId)
            put("content", content)
            put("webui", true)
            put("turn_id", turnId)
            if (!locale.isNullOrBlank()) put("locale", locale)
            if (uploadedMedia.isNotEmpty()) {
                putJsonArray("media") { uploadedMedia.forEach { add(it) } }
            }
            if (!quotedContext.isNullOrBlank()) put("quoted_context", quotedContext)
            if (!intent.isNullOrBlank()) put("intent", intent)
            if (userShell) put("user_shell", true)
            val re = modelOptions?.reasoningEffort
            val cf = modelOptions?.codexFastMode
            if (!re.isNullOrBlank() || !cf.isNullOrBlank()) {
                putJsonObject("model_options") {
                    if (!re.isNullOrBlank()) put("reasoning_effort", re)
                    if (!cf.isNullOrBlank()) put("codex_fast_mode", cf)
                }
            }
            if (workspaceScope != null) {
                val normalized = workspaceScope.copy(accessMode = workspaceScope.normalizedAccessMode)
                put("workspace_scope", ProtocolJson.encodeToJsonElement(WorkspaceScopePayload.serializer(), normalized))
            }
            if (cliApps.isNotEmpty()) {
                put("cli_apps", ProtocolJson.encodeToJsonElement(ListSerializer(CliAppAttachmentWire.serializer()), cliApps))
            }
            if (mcpPresets.isNotEmpty()) {
                put("mcp_presets", ProtocolJson.encodeToJsonElement(ListSerializer(McpPresetAttachmentWire.serializer()), mcpPresets))
            }
            if (sessionMentions.isNotEmpty()) {
                put("session_mentions", ProtocolJson.encodeToJsonElement(ListSerializer(SessionMentionWire.serializer()), sessionMentions))
            }
        }
        if (!sendRaw(frame)) {
            throw IllegalStateException("not_connected")
        }
    }

    override suspend fun sendSystemCommand(
        chatId: String,
        command: String,
        timeoutMs: Long,
    ): InboundEvent.AgentMessage? {
        val turnId = "webui-sys-${UUID.randomUUID()}"
        val deferred = CompletableDeferred<InboundEvent.AgentMessage?>()
        pendingSystemCommands[turnId] = deferred
        val frame = buildJsonObject {
            put("type", "message")
            put("chat_id", chatId)
            put("content", command.trim())
            put("webui", true)
            put("turn_id", turnId)
        }
        if (!sendRaw(frame)) {
            pendingSystemCommands.remove(turnId)
            throw IllegalStateException("not_connected")
        }
        return try {
            withTimeout(timeoutMs) { deferred.await() }
        } catch (_: TimeoutCancellationException) {
            pendingSystemCommands.remove(turnId)
            null
        }
    }

    private fun validateAttachments(attachments: List<DraftAttachment>) {
        val limits = _bootstrap.value?.limits?.attachments ?: AttachmentLimits()
        if (attachments.size > limits.resolvedMaxCount) {
            throw AttachmentValidationException(AttachmentValidationError.TOO_MANY_FILES)
        }
        var total = 0L
        for (att in attachments) {
            val size = att.sizeBytes
            if (att.isVideo) {
                if (size > limits.resolvedMaxVideoBytes) {
                    throw AttachmentValidationException(AttachmentValidationError.VIDEO_TOO_LARGE)
                }
            } else if (size > limits.resolvedMaxFileBytes) {
                throw AttachmentValidationException(AttachmentValidationError.FILE_TOO_LARGE)
            }
            total += size
        }
        if (total > limits.resolvedMaxTotalBytes) {
            throw AttachmentValidationException(AttachmentValidationError.TOTAL_TOO_LARGE)
        }
    }

    /**
     * Binary attachment upload matching `nanobot/channels/websocket/attachment_http.py:57-62`:
     * POST raw binary body with `Content-Type: <mime>`, `Authorization: Bearer <upload_token>`,
     * and `X-Attachment-Name: <urlencoded>`, returning `{"reference": "...", "name": "..."}`.
     */
    private suspend fun uploadBinaryAttachment(att: DraftAttachment): JsonObject = withContext(Dispatchers.IO) {
        val upPath = uploadUrlPath?.takeIf { it.isNotBlank() } ?: "/api/attachments"
        val base = baseUrl.ifBlank { throw AttachmentValidationException(AttachmentValidationError.UPLOAD_UNAVAILABLE) }
        val targetUrl = if (upPath.startsWith("http://", true) || upPath.startsWith("https://", true)) {
            upPath
        } else {
            val prefix = if (upPath.startsWith("/")) "" else "/"
            "$base$prefix$upPath"
        }
        val mediaType = runCatching { att.mimeType.ifBlank { "application/octet-stream" }.toMediaType() }
            .getOrElse { "application/octet-stream".toMediaType() }
        val reqBuilder = Request.Builder()
            .url(targetUrl)
            .post(att.bytes.toRequestBody(mediaType))
            .header("X-Attachment-Name", urlEncode(att.name.ifBlank { "attachment" }))
        val tok = uploadToken?.takeIf { it.isNotBlank() } ?: apiToken
        if (tok.isNotBlank()) {
            reqBuilder.header("Authorization", "Bearer $tok")
        }
        httpClient.newCall(reqBuilder.build()).execute().use { resp ->
            val txt = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                throw AttachmentValidationException(
                    AttachmentValidationError.UPLOAD_FAILED,
                    txt.ifBlank { "HTTP ${resp.code}" },
                )
            }
            val parsed = runCatching { ProtocolJson.parseToJsonElement(txt).jsonObject }.getOrNull()
                ?: throw AttachmentValidationException(AttachmentValidationError.UPLOAD_FAILED)
            val reference = (parsed["reference"] as? JsonPrimitive)?.contentOrNull
                ?: throw AttachmentValidationException(AttachmentValidationError.UPLOAD_FAILED)
            buildJsonObject {
                put("reference", reference)
                if (att.name.isNotBlank()) put("name", att.name)
            }
        }
    }

    override suspend fun editMessage(chatId: String, text: String, turnId: String, sourceId: String) {
        requestMutation(
            "chat.edit",
            buildJsonObject {
                put("chat_id", chatId)
                put("text", text)
                put("turn_id", turnId)
                put("source_id", sourceId)
            },
        )
    }

    override suspend fun recoveryAction(action: String, chatId: String, recoveryId: String) {
        requestMutation(
            "recovery.$action",
            buildJsonObject {
                put("chat_id", chatId)
                put("recovery_id", recoveryId)
            },
        )
    }

    override fun stopTurn(chatId: String) {
        sendRaw(
            buildJsonObject {
                put("type", "message")
                put("chat_id", chatId)
                put("content", "/stop")
                put("webui", true)
                put("turn_id", "stop_${System.currentTimeMillis()}")
            },
        )
    }

    // ==================== Subagents ====================

    override suspend fun fetchSubagentTasks(sessionKey: String): List<SubagentTaskWire> =
        fetchJson(
            "/api/sessions/${urlEncode(sessionKey)}/subagents",
            SubagentTasksResponse.serializer(),
        ).tasks

    override suspend fun fetchSubagentThread(sessionKey: String, taskId: String): ThreadResponse =
        fetchJson(
            "/api/sessions/${urlEncode(sessionKey)}/subagents/${urlEncode(taskId)}/webui-thread",
            ThreadResponse.serializer(),
        )

    override suspend fun fetchSubagentTraceDetail(sessionKey: String, taskId: String, ref: String): TraceDetailResponseWire =
        fetchJson(
            "/api/sessions/${urlEncode(sessionKey)}/subagents/${urlEncode(taskId)}/webui-thread/trace-detail?ref=${urlEncode(ref)}",
            TraceDetailResponseWire.serializer(),
        )

    override suspend fun promoteSubagentTask(sessionKey: String, taskId: String): PromotedSubagentResponse {
        val res = requestMutation(
            "subagent.promote",
            buildJsonObject {
                put("session_key", sessionKey)
                put("task_id", taskId)
            },
        ) ?: throw IllegalStateException("empty_subagent_promote")
        return ProtocolJson.decodeFromJsonElement(PromotedSubagentResponse.serializer(), res)
    }

    override suspend fun cancelSubagentTask(sessionKey: String, taskId: String): SubagentTaskWire {
        val res = requestMutation(
            "subagent.cancel",
            buildJsonObject {
                put("session_key", sessionKey)
                put("task_id", taskId)
            },
        ) ?: throw IllegalStateException("empty_subagent_cancel")
        val taskEl = (res as? JsonObject)?.get("task") ?: res
        return ProtocolJson.decodeFromJsonElement(SubagentTaskWire.serializer(), taskEl)
    }

    // ==================== Commands & Workspaces ====================

    override suspend fun fetchCommands(): List<SlashCommandWire> =
        fetchJson("/api/commands", CommandsResponse.serializer()).commands

    override suspend fun fetchWorkspaces(): WorkspacesPayload =
        fetchJson("/api/workspaces?locations=1", WorkspacesPayload.serializer())

    override suspend fun fetchWorkspaceDirectories(
        path: String,
        query: String,
        showHidden: Boolean,
        allowPartial: Boolean,
    ): WorkspaceDirectoriesPayload {
        val params = "path=${urlEncode(path)}&q=${urlEncode(query)}&hidden=${if (showHidden) "1" else "0"}&partial=${if (allowPartial) "1" else "0"}"
        return fetchJson("/api/workspaces/directories?$params", WorkspaceDirectoriesPayload.serializer())
    }

    override suspend fun setWorkspaceFavorite(path: String, pinned: Boolean): List<ProjectDirectoryWire> {
        val res = requestMutation(
            "workspace.favorite",
            buildJsonObject {
                put("path", path)
                put("pinned", pinned)
            },
        )
        return res?.let {
            runCatching { ProtocolJson.decodeFromJsonElement(WorkspaceFavoritesResponse.serializer(), it).favoriteProjects }.getOrNull()
        } ?: fetchWorkspaces().favoriteProjects
    }

    override suspend fun resolveWorkspaceProject(path: String): ProjectDirectoryWire {
        val res = requestMutation("workspace.resolve_project", buildJsonObject { put("path", path) })
            ?: throw IllegalStateException("empty_resolve_project")
        return ProtocolJson.decodeFromJsonElement(ProjectDirectoryWire.serializer(), res)
    }

    // ==================== Extensions ====================

    override suspend fun fetchCliApps(installedOnly: Boolean): List<CliAppWire> {
        val q = if (installedOnly) "?installed_only=1" else ""
        return fetchJson("/api/settings/cli-apps$q", CliAppsResponse.serializer()).apps
    }

    override suspend fun cliAppAction(action: String, name: String): List<CliAppWire> {
        val timeout = if (action == "install" || action == "update") 150_000L else 25_000L
        val res = requestMutation("settings.cli_app.$action", buildJsonObject { put("name", name) }, timeout)
        return res?.let { runCatching { ProtocolJson.decodeFromJsonElement(CliAppsResponse.serializer(), it).apps }.getOrNull() }
            ?: fetchCliApps()
    }

    override suspend fun fetchMcpPresets(): List<McpPresetWire> =
        fetchJson("/api/settings/mcp-presets", McpPresetsResponse.serializer()).presets

    override suspend fun mcpAction(
        action: String,
        name: String,
        values: Map<String, JsonElement>,
    ): List<McpPresetWire> {
        val payload = buildJsonObject {
            put("name", name)
            values.forEach { (k, v) -> put(k, v) }
        }
        val res = requestMutation("settings.mcp.$action", payload, timeoutMs = 60_000L)
        return res?.let { runCatching { ProtocolJson.decodeFromJsonElement(McpPresetsResponse.serializer(), it).presets }.getOrNull() }
            ?: fetchMcpPresets()
    }

    override suspend fun updateMcpTools(name: String, enabledTools: List<String>): List<McpPresetWire> {
        val res = requestMutation(
            "settings.mcp.tools",
            buildJsonObject {
                put("name", name)
                putJsonArray("enabled_tools") { enabledTools.forEach { add(it) } }
            },
        )
        return res?.let { runCatching { ProtocolJson.decodeFromJsonElement(McpPresetsResponse.serializer(), it).presets }.getOrNull() }
            ?: fetchMcpPresets()
    }

    override suspend fun addCustomMcp(values: Map<String, JsonElement>): List<McpPresetWire> {
        requestMutation("settings.mcp.custom", JsonObject(values))
        return fetchMcpPresets()
    }

    override suspend fun importMcpJson(configJson: String): List<McpPresetWire> {
        requestMutation("settings.mcp.import", buildJsonObject { put("config", configJson) })
        return fetchMcpPresets()
    }

    override suspend fun startMcpOAuth(
        name: String,
        reset: Boolean,
        values: Map<String, String>,
    ): McpOAuthFlowWire {
        val payload = buildJsonObject {
            values.forEach { (k, v) -> put(k, v) }
            put("name", name)
            if (reset) put("reset", true)
        }
        val res = requestMutation("settings.mcp.oauth_start", payload, timeoutMs = 30_000L)
            ?: throw IllegalStateException("empty_oauth_start")
        return ProtocolJson.decodeFromJsonElement(McpOAuthFlowWire.serializer(), res)
    }

    override suspend fun fetchMcpOAuthStatus(flowId: String): McpOAuthFlowWire =
        fetchJson("/api/settings/mcp-oauth/status?flow_id=${urlEncode(flowId)}", McpOAuthFlowWire.serializer())

    override suspend fun completeMcpOAuth(flowId: String, callbackUrl: String): McpOAuthFlowWire {
        val res = requestMutation(
            "settings.mcp.oauth_complete",
            buildJsonObject {
                put("flow_id", flowId)
                put("callback_url", callbackUrl)
            },
        ) ?: throw IllegalStateException("empty_oauth_complete")
        return ProtocolJson.decodeFromJsonElement(McpOAuthFlowWire.serializer(), res)
    }

    override suspend fun cancelMcpOAuth(flowId: String): McpOAuthFlowWire {
        val res = requestMutation("settings.mcp.oauth_cancel", buildJsonObject { put("flow_id", flowId) })
            ?: throw IllegalStateException("empty_oauth_cancel")
        return ProtocolJson.decodeFromJsonElement(McpOAuthFlowWire.serializer(), res)
    }

    override suspend fun fetchSkills(): List<SkillSummaryWire> =
        fetchJson("/api/webui/skills", SkillsResponse.serializer()).skills

    override suspend fun fetchSkillDetail(name: String): SkillDetailWire =
        fetchJson("/api/webui/skills/${urlEncode(name)}", SkillDetailWire.serializer())

    override suspend fun setSkillEnabled(name: String, enabled: Boolean): List<SkillSummaryWire> {
        requestMutation("skill.update", buildJsonObject { put("name", name); put("enabled", enabled) })
        return fetchSkills()
    }

    override suspend fun deleteSkill(name: String): List<SkillSummaryWire> {
        requestMutation("skill.delete", buildJsonObject { put("name", name) })
        return fetchSkills()
    }

    override suspend fun fetchMarketplace(query: String, provider: String): MarketplaceResponse {
        val path = if (query.isBlank()) {
            "/api/webui/skills/trending?provider=${urlEncode(provider)}"
        } else {
            "/api/webui/skills/search?q=${urlEncode(query)}&provider=${urlEncode(provider)}"
        }
        return fetchJson(path, MarketplaceResponse.serializer())
    }

    override suspend fun fetchMarketplaceTrends(): Map<String, List<Int>> =
        fetchJson("/api/webui/skills/trends", MarketplaceTrendsResponse.serializer()).trends

    override suspend fun installMarketplaceSkill(
        provider: String,
        source: String,
        skillId: String,
        version: String?,
    ): List<SkillSummaryWire> {
        requestMutation(
            "skill.install",
            buildJsonObject {
                put("provider", provider)
                put("source", source)
                put("skill", skillId)
                if (!version.isNullOrBlank()) put("version", version)
            },
            timeoutMs = 150_000L,
        )
        return fetchSkills()
    }

    override suspend fun fetchChannels(): List<NanobotFeatureWire> =
        fetchJson("/api/settings/nanobot-features", FeaturesResponse.serializer())
            .features
            .filter { it.type == "channel" && it.settingsVisible != false }
            .sortedWith(
                compareBy<NanobotFeatureWire>(
                    { !it.enabled },
                    { (it.displayName ?: it.name).lowercase() },
                ),
            )

    override suspend fun setChannelEnabled(
        name: String,
        enabled: Boolean,
        instanceId: String?,
        installOnly: Boolean,
    ): List<NanobotFeatureWire> {
        val action = if (enabled || installOnly) "settings.feature.enable" else "settings.feature.disable"
        requestMutation(
            action,
            buildJsonObject {
                put("name", name)
                if (!instanceId.isNullOrBlank()) put("instance_id", instanceId)
                if (installOnly) put("install_only", true)
            },
            timeoutMs = 120_000L,
        )
        return fetchChannels()
    }

    override suspend fun configureChannel(
        name: String,
        values: Map<String, String?>,
        enable: Boolean?,
        instanceId: String?,
    ) {
        requestMutation(
            "settings.channel.configure",
            buildJsonObject {
                put("name", name)
                putJsonObject("values") {
                    values.forEach { (k, v) -> if (v == null) put(k, JsonNull) else put(k, v) }
                }
                if (enable != null) put("enable", enable)
                if (!instanceId.isNullOrBlank()) put("instance_id", instanceId)
            },
            timeoutMs = 120_000L,
        )
    }

    override suspend fun validateChannel(
        name: String,
        values: Map<String, String?>,
        instanceId: String?,
    ): ChannelValidationWire {
        val res = requestMutation(
            "settings.channel.validate",
            buildJsonObject {
                put("name", name)
                putJsonObject("values") {
                    values.forEach { (k, v) -> if (v == null) put(k, JsonNull) else put(k, v) }
                }
                if (!instanceId.isNullOrBlank()) put("instance_id", instanceId)
            },
            timeoutMs = 30_000L,
        ) ?: throw IllegalStateException("empty_channel_validate")
        return ProtocolJson.decodeFromJsonElement(ChannelValidationWire.serializer(), res)
    }

    override suspend fun startChannelConnect(
        channel: String,
        params: Map<String, JsonElement>,
    ): ChannelConnectWire {
        val payload = buildJsonObject {
            params.forEach { (k, v) -> put(k, v) }
            put("channel", channel)
        }
        val res = requestMutation("settings.channel.connect.start", payload, timeoutMs = 120_000L)
            ?: throw IllegalStateException("empty_channel_connect_start")
        return ProtocolJson.decodeFromJsonElement(ChannelConnectWire.serializer(), res)
    }

    override suspend fun pollChannelConnect(
        channel: String,
        sessionId: String,
        params: Map<String, String>,
    ): ChannelConnectWire {
        val payload = buildJsonObject {
            put("channel", channel)
            put("session_id", sessionId)
            params.forEach { (k, v) -> if (k != "session_id") put(k, v) }
        }
        val res = requestMutation("settings.channel.connect.poll", payload, timeoutMs = 120_000L)
            ?: throw IllegalStateException("empty_channel_connect_poll")
        return ProtocolJson.decodeFromJsonElement(ChannelConnectWire.serializer(), res)
    }

    override suspend fun cancelChannelConnect(channel: String, sessionId: String): ChannelConnectWire {
        val res = requestMutation(
            "settings.channel.connect.cancel",
            buildJsonObject {
                put("channel", channel)
                put("session_id", sessionId)
            },
        ) ?: throw IllegalStateException("empty_channel_connect_cancel")
        return ProtocolJson.decodeFromJsonElement(ChannelConnectWire.serializer(), res)
    }

    override suspend fun fetchChannelPairing(): List<ChannelPairingRequestWire> =
        fetchJson("/api/settings/pairing", ChannelPairingResponse.serializer()).requests

    override suspend fun decideChannelPairing(decision: String, code: String): List<ChannelPairingRequestWire> {
        val normalized = when (decision.lowercase()) {
            "reject", "deny" -> "deny"
            else -> "approve"
        }
        requestMutation("settings.pairing.$normalized", buildJsonObject { put("code", code) })
        return fetchChannelPairing()
    }

    // ==================== Automations ====================

    override suspend fun fetchAutomations(): List<AutomationJobWire> =
        fetchJson("/api/webui/automations", AutomationsResponse.serializer()).jobs

    override suspend fun fetchAutomationCounts(): Map<String, Int> =
        fetchJson("/api/webui/automations/counts", AutomationCountsResponse.serializer()).counts

    override suspend fun fetchSessionAutomations(sessionKey: String): List<AutomationJobWire> =
        fetchJson(
            "/api/sessions/${urlEncode(sessionKey)}/automations",
            AutomationsResponse.serializer(),
        ).jobs

    override suspend fun fetchAutomationChats(id: String): AutomationChatsResponse =
        fetchJson(
            "/api/webui/automations/chats?id=${urlEncode(id)}",
            AutomationChatsResponse.serializer(),
        )

    override suspend fun changeAutomationChat(
        id: String,
        targetId: String,
        revision: String,
        message: String,
    ): List<AutomationJobWire> {
        requestMutation(
            "automation.change_chat",
            buildJsonObject {
                put("id", id)
                putJsonObject("values") {
                    put("target_id", targetId)
                    put("revision", revision)
                    put("message", message)
                }
            },
        )
        return fetchAutomations()
    }

    override suspend fun automationAction(action: String, id: String): List<AutomationJobWire> {
        requestMutation("automation.$action", buildJsonObject { put("id", id) })
        return fetchAutomations()
    }

    override suspend fun updateAutomation(
        id: String,
        name: String?,
        message: String?,
        schedule: AutomationScheduleWire?,
    ): List<AutomationJobWire> {
        requestMutation(
            "automation.update",
            buildJsonObject {
                put("id", id)
                putJsonObject("values") {
                    if (!name.isNullOrBlank()) put("name", name)
                    if (!message.isNullOrBlank()) put("message", message)
                    val schedKind = schedule?.kind
                    if (schedule != null && !schedKind.isNullOrBlank()) {
                        putJsonObject("schedule") {
                            put("kind", schedKind)
                            schedule.atMs?.let { put("at_ms", it) }
                            schedule.everyMs?.let { put("every_ms", it) }
                            schedule.expr?.takeIf { it.isNotBlank() }?.let { put("expr", it) }
                            schedule.tz?.takeIf { it.isNotBlank() }?.let { put("tz", it) }
                        }
                    }
                }
            },
        )
        return fetchAutomations()
    }

    override suspend fun fetchAutomationRunResult(id: String, runAtMs: Long, kind: String): String? =
        fetchJson(
            "/api/webui/automations/result?id=${urlEncode(id)}&run_at_ms=$runAtMs&kind=${urlEncode(kind)}",
            AutomationRunResultResponse.serializer(),
        ).response

    // ==================== Settings, Models, Providers, Usage, Updates, Background ====================

    override suspend fun fetchSettings(): SettingsPayloadWire =
        fetchJson("/api/settings", SettingsPayloadWire.serializer())

    override suspend fun fetchUsage(cachedRevision: String?): UsageSnapshotWire? = withContext(Dispatchers.IO) {
        val base = baseUrl.ifBlank { throw IllegalStateException("not_connected") }
        fun buildReq(token: String): Request {
            val b = Request.Builder().url("$base/api/settings/usage?details=true").get()
            if (token.isNotBlank()) b.header("Authorization", "Bearer $token")
            if (!cachedRevision.isNullOrBlank()) b.header("If-None-Match", "W/\"$cachedRevision\"")
            return b.build()
        }
        httpClient.newCall(buildReq(apiToken)).execute().use { resp ->
            if (resp.code == 304) return@withContext null
            if (resp.code == 401 && activeProfile != null && _status.value != ConnectionStatus.REVOKED) {
                refreshBootstrap()
                httpClient.newCall(buildReq(apiToken)).execute().use { retry ->
                    if (retry.code == 304) return@withContext null
                    val text = retry.body?.string().orEmpty()
                    if (!retry.isSuccessful) throw GatewayHttpException(retry.code, text.ifBlank { "HTTP ${retry.code}" })
                    return@withContext ProtocolJson.decodeFromString(UsageSnapshotWire.serializer(), text)
                }
            }
            val text = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) throw GatewayHttpException(resp.code, text.ifBlank { "HTTP ${resp.code}" })
            ProtocolJson.decodeFromString(UsageSnapshotWire.serializer(), text)
        }
    }

    override suspend fun saveModelPreset(payload: Map<String, JsonElement>, isUpdate: Boolean): SettingsPayloadWire {
        val action = if (isUpdate) "settings.model_configuration.update" else "settings.model_configuration.create"
        val body = buildJsonObject {
            put("include_usage", false)
            if (!isUpdate) put("append_to_order", true)
            payload.forEach { (k, v) -> put(k, v) }
        }
        requestMutation(action, body)
        return fetchSettings()
    }

    override suspend fun deleteModelPreset(name: String): SettingsPayloadWire {
        requestMutation("settings.model_configuration.delete", buildJsonObject { put("name", name) })
        return fetchSettings()
    }

    override suspend fun migrateModelConfigurations(): SettingsPayloadWire {
        requestMutation("settings.model_configuration.migrate", JsonObject(emptyMap()))
        return fetchSettings()
    }

    override suspend fun updateModelCallOrder(order: List<String>): SettingsPayloadWire {
        requestMutation("settings.model_call_order.update", buildJsonObject { putJsonArray("order") { order.forEach { add(it) } } })
        return fetchSettings()
    }

    override suspend fun fetchProviderModels(provider: String, refresh: Boolean): ProviderModelsResponseWire {
        val ref = if (refresh) "&refresh=1" else ""
        return fetchJson(
            "/api/settings/provider-models?provider=${urlEncode(provider)}$ref",
            ProviderModelsResponseWire.serializer(),
        )
    }

    override suspend fun fetchAutomaticModelApi(
        provider: String,
        model: String,
        reasoningEffort: String,
    ): AutomaticModelApiWire =
        fetchJson(
            "/api/settings/model-api?provider=${urlEncode(provider)}&model=${urlEncode(model)}&reasoning_effort=${urlEncode(reasoningEffort)}",
            AutomaticModelApiWire.serializer(),
        )

    override suspend fun updateProvider(payload: Map<String, JsonElement>): SettingsPayloadWire {
        requestMutation("settings.provider.update", JsonObject(payload))
        return fetchSettings()
    }

    override suspend fun createProvider(payload: Map<String, JsonElement>): SettingsPayloadWire {
        requestMutation("settings.provider.create", JsonObject(payload))
        return fetchSettings()
    }

    override suspend fun testProviderConnection(payload: Map<String, JsonElement>): ProviderTestResultWire {
        val res = requestMutation("settings.provider.test", JsonObject(payload), timeoutMs = 45_000L)
            ?: return ProviderTestResultWire(ok = false)
        return runCatching { ProtocolJson.decodeFromJsonElement(ProviderTestResultWire.serializer(), res) }
            .getOrDefault(ProviderTestResultWire(ok = true))
    }

    override suspend fun loginProviderOAuth(provider: String, remoteBrowser: Boolean): ProviderOAuthResponseWire {
        val res = requestMutation(
            "settings.provider.oauth_login",
            buildJsonObject {
                put("provider", provider)
                if (remoteBrowser) put("remote_browser", true)
            },
            timeoutMs = 30_000L,
        ) ?: return ProviderOAuthResponseWire()
        return runCatching { ProtocolJson.decodeFromJsonElement(ProviderOAuthResponseWire.serializer(), res) }
            .getOrDefault(ProviderOAuthResponseWire(status = "completed"))
    }

    override suspend fun completeProviderOAuth(
        provider: String,
        flowId: String,
        authorizationResponse: String?,
        cancel: Boolean,
    ): ProviderOAuthResponseWire {
        val res = requestMutation(
            "settings.provider.oauth_complete",
            buildJsonObject {
                put("provider", provider)
                put("flow_id", flowId)
                if (!authorizationResponse.isNullOrBlank()) put("authorization_response", authorizationResponse)
                if (cancel) put("cancel", true)
            },
            timeoutMs = 30_000L,
        ) ?: return ProviderOAuthResponseWire()
        return runCatching { ProtocolJson.decodeFromJsonElement(ProviderOAuthResponseWire.serializer(), res) }
            .getOrDefault(ProviderOAuthResponseWire(status = "completed"))
    }

    override suspend fun logoutProviderOAuth(provider: String): SettingsPayloadWire {
        requestMutation("settings.provider.oauth_logout", buildJsonObject { put("provider", provider) })
        return fetchSettings()
    }

    override suspend fun updateCapability(action: String, payload: Map<String, JsonElement>): SettingsPayloadWire {
        val normalizedAction = when (action) {
            "update_web_search" -> "settings.web_search.update"
            "update_image_generation" -> "settings.image_generation.update"
            "update_transcription" -> "settings.transcription.update"
            else -> action
        }
        requestMutation(normalizedAction, JsonObject(payload))
        return fetchSettings()
    }

    override suspend fun updateRuntimeConfig(values: Map<String, JsonElement>): SettingsPayloadWire {
        requestMutation("settings.runtime_config.update", buildJsonObject { put("values", JsonObject(values)) })
        return fetchSettings()
    }

    override suspend fun updateNetworkSafety(
        allowLocalServiceAccess: Boolean,
        defaultAccessMode: String,
    ): SettingsPayloadWire {
        requestMutation(
            "settings.network_safety.update",
            buildJsonObject {
                put("webui_allow_local_service_access", allowLocalServiceAccess)
                put("webui_default_access_mode", defaultAccessMode)
            },
        )
        return fetchSettings()
    }

    override suspend fun checkSandbox(): SandboxCheckWire {
        val res = requestMutation("settings.sandbox.check", JsonObject(emptyMap()), timeoutMs = 30_000L)
            ?: return SandboxCheckWire()
        return runCatching { ProtocolJson.decodeFromJsonElement(SandboxCheckResponseWire.serializer(), res).sandbox }
            .getOrElse {
                runCatching { ProtocolJson.decodeFromJsonElement(SandboxCheckWire.serializer(), res) }
                    .getOrDefault(SandboxCheckWire())
            }
    }

    override suspend fun fetchVersionCheck(channelStatus: Boolean): VersionCheckResponseWire {
        val q = if (channelStatus) "?channel_status=1" else ""
        return fetchJson("/api/settings/version-check$q", VersionCheckResponseWire.serializer(), timeoutSec = 90L)
    }

    override suspend fun changeUpdateChannel(channel: String, revision: Int): ReleaseStatusWire? {
        val res = requestMutation(
            "settings.nanobot.update.channel",
            buildJsonObject {
                put("channel", channel)
                put("revision", revision)
            },
        )
        return res?.let { runCatching { ProtocolJson.decodeFromJsonElement(ReleaseStatusWire.serializer(), it) }.getOrNull() }
    }

    override suspend fun stopGatewayInstance() {
        requestMutation("gateway.stop", JsonObject(emptyMap()))
    }

    override suspend fun fetchBackgroundStyle(): BackgroundStyleWire =
        fetchJson("/api/settings/background-style", BackgroundStyleWire.serializer())

    override suspend fun updateBackgroundStyle(blur: Int, veil: Int): BackgroundStyleWire {
        requestMutation(
            "background.style",
            buildJsonObject {
                put("blur", blur.coerceIn(0, 20))
                put("veil", veil.coerceIn(0, 100))
            },
        )
        return BackgroundStyleWire(blur.coerceIn(0, 20), veil.coerceIn(0, 100))
    }

    override suspend fun uploadBackgroundImage(attachment: DraftAttachment) {
        val uploaded = uploadBinaryAttachment(attachment)
        val ref = (uploaded["reference"] as? JsonPrimitive)?.contentOrNull
            ?: throw AttachmentValidationException(AttachmentValidationError.UPLOAD_FAILED)
        requestMutation("background.update", buildJsonObject { put("reference", ref) })
    }

    override suspend fun deleteBackgroundImage() {
        requestMutation("background.delete", JsonObject(emptyMap()))
    }

    // ==================== Mobile Devices ====================

    override suspend fun fetchMobileDevices(): MobileDevicesSnapshotWire =
        fetchJson("/api/mobile/devices", MobileDevicesSnapshotWire.serializer())

    override suspend fun startMobilePair(label: String?): StartMobilePairResponse {
        val payload = buildJsonObject {
            if (!label.isNullOrBlank()) put("label", label)
        }
        val res = requestMutation("mobile_devices.pair_start", payload)
            ?: throw IllegalStateException("empty_pair_start")
        return ProtocolJson.decodeFromJsonElement(StartMobilePairResponse.serializer(), res)
    }

    override suspend fun cancelMobilePair(pairId: String) {
        requestMutation("mobile_devices.pair_cancel", buildJsonObject { put("pair_id", pairId) })
    }

    override suspend fun revokeMobileDevice(deviceId: String) {
        requestMutation("mobile_devices.revoke", buildJsonObject { put("device_id", deviceId) })
    }

    override suspend fun deleteMobileDevice(deviceId: String) {
        requestMutation("mobile_devices.delete", buildJsonObject { put("device_id", deviceId) })
    }

    override suspend fun renameMobileDevice(deviceId: String, name: String) {
        requestMutation(
            "mobile_devices.rename",
            buildJsonObject {
                put("device_id", deviceId)
                put("name", name)
            },
        )
    }

    override suspend fun enableMobileLan(): MobileDevicesSnapshotWire {
        requestMutation("mobile_devices.enable_lan", JsonObject(emptyMap()))
        return fetchMobileDevices()
    }

    private fun urlEncode(value: String): String =
        URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20")
}
