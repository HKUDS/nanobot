package ai.nanobot.core.gateway

import ai.nanobot.core.model.ConnectionStatus
import ai.nanobot.core.model.DraftAttachment
import ai.nanobot.core.model.GatewayService
import ai.nanobot.core.protocol.*
import android.util.Base64
import kotlinx.coroutines.*
import kotlinx.coroutines.channels.BufferOverflow
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.serialization.DeserializationStrategy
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
        failAllPending("Disconnected from gateway")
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

    override fun mediaUrl(relativeOrAbsolute: String): String {
        if (relativeOrAbsolute.isBlank()) return ""
        if (relativeOrAbsolute.startsWith("http://", ignoreCase = true) ||
            relativeOrAbsolute.startsWith("https://", ignoreCase = true) ||
            relativeOrAbsolute.startsWith("data:", ignoreCase = true)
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

    private suspend fun refreshBootstrap(): BootstrapResponse = withContext(Dispatchers.IO) {
        val profile = activeProfile ?: throw IllegalStateException("No gateway profile configured")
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
        val wsScheme = if (profile.baseUrl.startsWith("https://", ignoreCase = true)) "wss://" else "ws://"
        val hostPart = profile.baseUrl.removePrefix("https://").removePrefix("http://").trimEnd('/')
        val cleanPath = if (boot.wsPath.startsWith("/")) boot.wsPath else "/${boot.wsPath}"
        val tokenParam = if (wsToken.isNotBlank()) "&token=${urlEncode(wsToken)}" else ""
        val wsUrl = "$wsScheme$hostPart$cleanPath?client_id=nanobot-android$tokenParam"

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

    private fun handleSocketDrop(code: Int) {
        if (code == 4001) {
            manuallyClosed.set(true)
            _status.value = ConnectionStatus.REVOKED
            failAllPending("Device revoked")
            return
        }
        if (manuallyClosed.get() || suspended.get()) {
            if (manuallyClosed.get()) _status.value = ConnectionStatus.OFFLINE
            return
        }
        failAllPending("Connection lost")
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
                uploadUrlPath = (up?.get("url") as? JsonPrimitive)?.contentOrNull
                uploadToken = (up?.get("token") as? JsonPrimitive)?.contentOrNull
            }
            is InboundEvent.Attached -> {
                if (event.chatId.isNotBlank()) attachedChats.add(event.chatId)
                event.requestId?.let { reqId ->
                    pendingChatCreations.remove(reqId)?.complete(event.chatId)
                }
            }
            is InboundEvent.WebUIResponse -> {
                val deferred = pendingMutations.remove(event.requestId)
                if (deferred != null) {
                    if (event.ok) deferred.complete(event.result)
                    else deferred.completeExceptionally(
                        GatewayHttpException(event.error?.status ?: 500, event.error?.message ?: "Request failed"),
                    )
                }
            }
            is InboundEvent.ErrorEvent -> {
                event.requestId?.let { reqId ->
                    val err = IllegalStateException(event.detail ?: "Gateway error")
                    pendingChatCreations.remove(reqId)?.completeExceptionally(err)
                    pendingMutations.remove(reqId)?.completeExceptionally(err)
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
            throw IllegalStateException("Not connected to gateway")
        }
        return try {
            withTimeout(timeoutMs) { deferred.await() }
        } catch (e: TimeoutCancellationException) {
            pendingMutations.remove(reqId)
            throw IllegalStateException("Gateway request timed out ($action)")
        }
    }

    private suspend fun <T> fetchJson(
        path: String,
        deserializer: DeserializationStrategy<T>,
        postBody: JsonObject? = null,
        timeoutSec: Long = 25L,
    ): T = withContext(Dispatchers.IO) {
        val base = baseUrl.ifBlank { throw IllegalStateException("Not connected to a gateway") }
        val callClient = if (timeoutSec != 30L) {
            httpClient.newBuilder().readTimeout(timeoutSec, TimeUnit.SECONDS).build()
        } else httpClient

        fun buildReq(token: String): Request {
            val b = Request.Builder().url("$base$path")
            if (token.isNotBlank()) b.header("Authorization", "Bearer $token")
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

    override suspend fun searchSessions(query: String, chatIds: List<String>): List<SearchMatchWire> {
        val body = buildJsonObject {
            put("query", query)
            putJsonArray("chatIds") { chatIds.take(4096).forEach { add(it) } }
        }
        return fetchJson("/api/session-search", SessionSearchResponse.serializer(), postBody = body).matches
    }

    override suspend fun fetchThread(sessionKey: String, limit: Int, before: String?): ThreadResponse {
        val beforeParam = if (!before.isNullOrBlank()) "&before=${urlEncode(before)}" else ""
        return fetchJson(
            "/api/sessions/${urlEncode(sessionKey)}/webui-thread?direction=latest&limit=$limit$beforeParam",
            ThreadResponse.serializer(),
        )
    }

    override suspend fun fetchTraceDetail(sessionKey: String, ref: String): JsonObject =
        fetchJson(
            "/api/sessions/${urlEncode(sessionKey)}/webui-thread/trace-detail?ref=${urlEncode(ref)}",
            JsonObject.serializer(),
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

    override suspend fun deleteSession(key: String) {
        requestMutation("session.delete", buildJsonObject { put("key", key) })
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
            throw IllegalStateException("Not connected to gateway")
        }
        return try {
            withTimeout(15_000L) { deferred.await() }
        } catch (_: TimeoutCancellationException) {
            pendingChatCreations.remove(reqId)
            throw IllegalStateException("Timed out creating topic")
        }
    }

    override suspend fun createChat(workspaceScope: WorkspaceScopePayload?): String = createChatFrame {
        put("type", "new_chat")
        if (workspaceScope != null) {
            put("workspace_scope", ProtocolJson.encodeToJsonElement(WorkspaceScopePayload.serializer(), workspaceScope))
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
        sendRaw(
            buildJsonObject {
                put("type", "set_workspace_scope")
                put("chat_id", chatId)
                put("workspace_scope", ProtocolJson.encodeToJsonElement(WorkspaceScopePayload.serializer(), scope))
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
        modelName: String?,
        workspaceScope: WorkspaceScopePayload?,
    ) {
        val uploadedMedia = attachments.map { uploadAttachmentOrInline(it) }
        val frame = buildJsonObject {
            put("type", "message")
            put("chat_id", chatId)
            put("content", content)
            put("webui", true)
            put("turn_id", turnId)
            if (uploadedMedia.isNotEmpty()) {
                putJsonArray("media") { uploadedMedia.forEach { add(it) } }
            }
            if (!quotedContext.isNullOrBlank()) put("quoted_context", quotedContext)
            if (!intent.isNullOrBlank()) put("intent", intent)
            if (userShell) put("user_shell", true)
            if (!modelName.isNullOrBlank()) {
                putJsonObject("model_options") { put("model_name", modelName) }
            }
            if (workspaceScope != null) {
                put("workspace_scope", ProtocolJson.encodeToJsonElement(WorkspaceScopePayload.serializer(), workspaceScope))
            }
        }
        if (!sendRaw(frame)) {
            throw IllegalStateException("Not connected to gateway")
        }
    }

    private suspend fun uploadAttachmentOrInline(att: DraftAttachment): JsonElement = withContext(Dispatchers.IO) {
        val upPath = uploadUrlPath
        if (!upPath.isNullOrBlank() && baseUrl.isNotBlank()) {
            runCatching {
                val targetUrl = if (upPath.startsWith("http")) upPath else "$baseUrl${if (upPath.startsWith("/")) "" else "/"}$upPath"
                val multipart = MultipartBody.Builder()
                    .setType(MultipartBody.FORM)
                    .addFormDataPart("file", att.name, att.bytes.toRequestBody(att.mimeType.toMediaType()))
                    .build()
                val reqBuilder = Request.Builder().url(targetUrl).post(multipart)
                val tok = uploadToken?.takeIf { it.isNotBlank() } ?: apiToken
                if (tok.isNotBlank()) reqBuilder.header("Authorization", "Bearer $tok")
                httpClient.newCall(reqBuilder.build()).execute().use { resp ->
                    if (resp.isSuccessful) {
                        val txt = resp.body?.string().orEmpty()
                        val obj = ProtocolJson.parseToJsonElement(txt).jsonObject
                        return@withContext obj
                    }
                }
            }
        }
        val b64 = Base64.encodeToString(att.bytes, Base64.NO_WRAP)
        JsonPrimitive("data:${att.mimeType};base64,$b64")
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
                put("turn_id", "stop_${System.currentTimeMillis()}")
            },
        )
    }

    // ==================== Commands & Workspaces ====================

    override suspend fun fetchCommands(): List<SlashCommandWire> =
        fetchJson("/api/commands", CommandsResponse.serializer()).commands

    override suspend fun fetchWorkspaces(): WorkspacesPayload =
        fetchJson("/api/workspaces?locations=1", WorkspacesPayload.serializer())

    // ==================== Extensions ====================

    override suspend fun fetchCliApps(): List<CliAppWire> =
        fetchJson("/api/settings/cli-apps", CliAppsResponse.serializer()).apps

    override suspend fun cliAppAction(action: String, name: String): List<CliAppWire> {
        val timeout = if (action == "install" || action == "update") 150_000L else 25_000L
        val res = requestMutation("settings.cli_app.$action", buildJsonObject { put("name", name) }, timeout)
        return res?.let { runCatching { ProtocolJson.decodeFromJsonElement(CliAppsResponse.serializer(), it).apps }.getOrNull() }
            ?: fetchCliApps()
    }

    override suspend fun fetchMcpPresets(): List<McpPresetWire> =
        fetchJson("/api/settings/mcp-presets", McpPresetsResponse.serializer()).presets

    override suspend fun mcpAction(action: String, name: String, values: Map<String, String>): List<McpPresetWire> {
        val payload = buildJsonObject {
            put("name", name)
            values.forEach { (k, v) -> put(k, v) }
        }
        val res = requestMutation("settings.mcp.$action", payload)
        return res?.let { runCatching { ProtocolJson.decodeFromJsonElement(McpPresetsResponse.serializer(), it).presets }.getOrNull() }
            ?: fetchMcpPresets()
    }

    override suspend fun addCustomMcp(values: Map<String, String>): List<McpPresetWire> {
        val payload = buildJsonObject { values.forEach { (k, v) -> put(k, v) } }
        requestMutation("settings.mcp.custom", payload)
        return fetchMcpPresets()
    }

    override suspend fun importMcpJson(configJson: String): List<McpPresetWire> {
        requestMutation("settings.mcp.import", buildJsonObject { put("config", configJson) })
        return fetchMcpPresets()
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

    override suspend fun installMarketplaceSkill(
        provider: String,
        source: String,
        skill: String,
        version: String?,
    ): List<SkillSummaryWire> {
        requestMutation(
            "skill.install",
            buildJsonObject {
                put("provider", provider)
                put("source", source)
                put("skill", skill)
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
                    { it.name != "websocket" },
                    { !it.enabled },
                    { (it.displayName ?: it.name).lowercase() },
                ),
            )

    override suspend fun setChannelEnabled(name: String, enabled: Boolean): List<NanobotFeatureWire> {
        val action = if (enabled) "settings.feature.enable" else "settings.feature.disable"
        requestMutation(action, buildJsonObject { put("name", name) }, timeoutMs = 120_000L)
        return fetchChannels()
    }

    override suspend fun configureChannel(name: String, values: Map<String, String?>, enable: Boolean?) {
        requestMutation(
            "settings.channel.configure",
            buildJsonObject {
                put("name", name)
                putJsonObject("values") {
                    values.forEach { (k, v) -> if (v == null) put(k, JsonNull) else put(k, v) }
                }
                if (enable != null) put("enable", enable)
            },
            timeoutMs = 120_000L,
        )
    }

    override suspend fun fetchChannelPairing(): List<ChannelPairingRequestWire> =
        fetchJson("/api/settings/pairing", ChannelPairingResponse.serializer()).requests

    override suspend fun decideChannelPairing(decision: String, code: String): List<ChannelPairingRequestWire> {
        requestMutation("settings.pairing.$decision", buildJsonObject { put("code", code) })
        return fetchChannelPairing()
    }

    // ==================== Automations ====================

    override suspend fun fetchAutomations(): List<AutomationJobWire> =
        fetchJson("/api/webui/automations", AutomationsResponse.serializer()).jobs

    override suspend fun automationAction(action: String, id: String): List<AutomationJobWire> {
        requestMutation("automation.$action", buildJsonObject { put("id", id) })
        return fetchAutomations()
    }

    override suspend fun updateAutomation(
        id: String,
        name: String?,
        message: String?,
        cronExpr: String?,
    ): List<AutomationJobWire> {
        requestMutation(
            "automation.update",
            buildJsonObject {
                put("id", id)
                putJsonObject("values") {
                    if (!name.isNullOrBlank()) put("name", name)
                    if (message != null) put("message", message)
                    if (!cronExpr.isNullOrBlank()) {
                        putJsonObject("schedule") {
                            put("kind", "cron")
                            put("expr", cronExpr)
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

    // ==================== Settings, Usage, Mobile Devices ====================

    override suspend fun fetchSettings(): SettingsPayloadWire =
        fetchJson("/api/settings", SettingsPayloadWire.serializer())

    override suspend fun fetchUsage(): UsageSnapshotWire =
        fetchJson("/api/settings/usage?details=true", UsageSnapshotWire.serializer())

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

    override suspend fun updateModelCallOrder(order: List<String>): SettingsPayloadWire {
        requestMutation("settings.model_call_order.update", buildJsonObject { putJsonArray("order") { order.forEach { add(it) } } })
        return fetchSettings()
    }

    override suspend fun updateProvider(payload: Map<String, JsonElement>): SettingsPayloadWire {
        requestMutation("settings.provider.update", JsonObject(payload))
        return fetchSettings()
    }

    override suspend fun updateCapability(action: String, payload: Map<String, JsonElement>): SettingsPayloadWire {
        requestMutation(action, JsonObject(payload))
        return fetchSettings()
    }

    override suspend fun updateRuntimeConfig(values: Map<String, JsonElement>): SettingsPayloadWire {
        requestMutation("settings.runtime_config.update", buildJsonObject { put("values", JsonObject(values)) })
        return fetchSettings()
    }

    override suspend fun fetchMobileDevices(): MobileDevicesSnapshotWire =
        fetchJson("/api/mobile/devices", MobileDevicesSnapshotWire.serializer())

    override suspend fun startMobilePair(): StartMobilePairResponse {
        val res = requestMutation("mobile_devices.pair_start", JsonObject(emptyMap()))
            ?: throw IllegalStateException("Empty response from pair_start")
        return ProtocolJson.decodeFromJsonElement(StartMobilePairResponse.serializer(), res)
    }

    override suspend fun revokeMobileDevice(deviceId: String) {
        requestMutation("mobile_devices.revoke", buildJsonObject { put("device_id", deviceId) })
    }

    override suspend fun deleteMobileDevice(deviceId: String) {
        requestMutation("mobile_devices.delete", buildJsonObject { put("device_id", deviceId) })
    }

    override suspend fun enableMobileLan(): MobileDevicesSnapshotWire {
        requestMutation("mobile_devices.enable_lan", JsonObject(emptyMap()))
        return fetchMobileDevices()
    }

    private fun urlEncode(value: String): String =
        URLEncoder.encode(value, StandardCharsets.UTF_8.name()).replace("+", "%20")
}
