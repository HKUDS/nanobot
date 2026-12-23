package ai.nanobot.core.protocol

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.doubleOrNull
import kotlinx.serialization.json.intOrNull
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.longOrNull
import java.time.Instant

const val SUPPORTED_WEBUI_PROTOCOL = 1
const val CAPABILITY_CORE = "webui.core.v1"
const val CAPABILITY_BINARY_ATTACHMENTS = "webui.attachments.binary.v1"
const val CAPABILITY_MOBILE_DEVICES = "webui.mobile-devices.v1"
const val CAPABILITY_SUBAGENTS = "webui.subagents.v1"
const val CAPABILITY_MODEL_OPTIONS = "webui.model-options.v1"
const val CAPABILITY_GATEWAY_STOP = "webui.gateway-stop.v1"
const val CAPABILITY_SANDBOX_SETTINGS = "webui.sandbox-settings.v1"
const val CAPABILITY_PROMPT_NAVIGATION = "webui.prompt-navigation.v1"
const val CAPABILITY_UPDATE_CHANNELS = "webui.update-channels.v1"

enum class HostCompatibilityStatus {
    COMPATIBLE,
    UNKNOWN,
    UPDATE_HOST,
    UPDATE_CLIENT,
}

@Serializable
data class GatewayProfile(
    val id: String,
    val name: String,
    val baseUrl: String,
    val authKind: AuthKind,
    val deviceId: String? = null,
    val deviceSecret: String? = null,
    val secret: String? = null,
    val gatewayId: String? = null,
    val lastConnectedAt: Long = 0L,
) {
    @Serializable
    enum class AuthKind {
        @SerialName("device") DEVICE,
        @SerialName("secret") SECRET,
        @SerialName("none") NONE,
    }
}

@Serializable
data class PairingRedeemResponse(
    @SerialName("device_id") val deviceId: String,
    @SerialName("device_secret") val deviceSecret: String,
    val name: String = "",
    val platform: String = "android",
    val model: String = "",
    @SerialName("created_at") val createdAt: Long = 0L,
    @SerialName("gateway_id") val gatewayId: String = "",
    @SerialName("gateway_name") val gatewayName: String = "",
)

@Serializable
data class BootstrapResponse(
    val token: String? = null,
    @SerialName("api_token") val apiToken: String? = null,
    @SerialName("ws_path") val wsPath: String = "/ws",
    @SerialName("ws_url") val wsUrl: String? = null,
    @SerialName("expires_in") val expiresIn: Int? = null,
    @SerialName("model_name") val modelName: String? = null,
    val limits: BootstrapLimits? = null,
    val terminal: TerminalIdentity? = null,
) {
    fun assessCompatibility(): HostCompatibilityStatus =
        terminal?.webui?.assessCompatibility() ?: HostCompatibilityStatus.UNKNOWN

    fun hasCapability(capability: String): Boolean =
        terminal?.webui?.capabilities?.contains(capability) == true
}

@Serializable
data class BootstrapLimits(
    val transport: TransportLimits? = null,
    val message: MessageLimits? = null,
    val attachments: AttachmentLimits? = null,
)

@Serializable
data class TransportLimits(
    @SerialName("max_frame_bytes") val maxFrameBytes: Int? = null,
)

@Serializable
data class MessageLimits(
    @SerialName("max_text_bytes") val maxTextBytes: Int? = null,
)

@Serializable
data class AttachmentLimits(
    @SerialName("max_count") val maxCount: Int? = null,
    @SerialName("max_file_bytes") val maxFileBytes: Long? = null,
    @SerialName("max_total_bytes") val maxTotalBytes: Long? = null,
    @SerialName("max_video_bytes") val maxVideoBytes: Long? = null,
) {
    val resolvedMaxCount: Int get() = (maxCount ?: DEFAULT_MAX_COUNT).coerceAtLeast(1)
    val resolvedMaxFileBytes: Long get() = (maxFileBytes ?: DEFAULT_MAX_FILE_BYTES).coerceAtLeast(1L)
    val resolvedMaxTotalBytes: Long get() = (maxTotalBytes ?: DEFAULT_MAX_TOTAL_BYTES).coerceAtLeast(1L)
    val resolvedMaxVideoBytes: Long get() = (maxVideoBytes ?: DEFAULT_MAX_VIDEO_BYTES).coerceAtLeast(1L)

    companion object {
        const val DEFAULT_MAX_COUNT = 4
        const val DEFAULT_MAX_FILE_BYTES = 6L * 1024L * 1024L
        const val DEFAULT_MAX_TOTAL_BYTES = 24L * 1024L * 1024L
        const val DEFAULT_MAX_VIDEO_BYTES = 20L * 1024L * 1024L
    }
}

@Serializable
data class TerminalIdentity(
    val gatewayId: String? = null,
    val protocolVersion: Int? = null,
    val webui: WebUIContractInfo? = null,
)

@Serializable
data class WebUIContractInfo(
    val version: String? = null,
    @SerialName("min_protocol") val minProtocol: Int? = null,
    @SerialName("max_protocol") val maxProtocol: Int? = null,
    val capabilities: List<String> = emptyList(),
) {
    fun assessCompatibility(
        supportedProtocol: Int = SUPPORTED_WEBUI_PROTOCOL,
        requiredCapability: String = CAPABILITY_CORE,
    ): HostCompatibilityStatus {
        val min = minProtocol ?: return HostCompatibilityStatus.UNKNOWN
        val max = maxProtocol ?: return HostCompatibilityStatus.UNKNOWN
        if (min < 1 || min > max) return HostCompatibilityStatus.UNKNOWN
        return when {
            min > supportedProtocol -> HostCompatibilityStatus.UPDATE_CLIENT
            max < supportedProtocol || requiredCapability !in capabilities -> HostCompatibilityStatus.UPDATE_HOST
            else -> HostCompatibilityStatus.COMPATIBLE
        }
    }
}

@Serializable
data class WorkspaceScopePayload(
    @SerialName("access_mode") val accessMode: String? = null,
    @SerialName("project_path") val projectPath: String? = null,
    @SerialName("project_name") val projectName: String? = null,
) {
    val normalizedAccessMode: String
        get() = when (accessMode?.lowercase()) {
            "full", "full_access" -> ACCESS_MODE_FULL
            "restricted", "workspace", "default", null, "" -> ACCESS_MODE_RESTRICTED
            else -> accessMode
        }

    val isFullAccess: Boolean get() = normalizedAccessMode == ACCESS_MODE_FULL

    companion object {
        const val ACCESS_MODE_RESTRICTED = "restricted"
        const val ACCESS_MODE_FULL = "full"
    }
}

@Serializable
data class SessionModelOptionsWire(
    @SerialName("reasoning_effort") val reasoningEffort: String? = null,
    @SerialName("codex_fast_mode") val codexFastMode: String? = null,
)

@Serializable
data class SessionHandleWire(
    val name: String? = null,
)

@Serializable
data class ChatSummaryWire(
    val key: String,
    val chatId: String? = null,
    @SerialName("chat_id") val snakeChatId: String? = null,
    val title: String? = null,
    val preview: String? = null,
    val kind: String? = null,
    @SerialName("channel_platform_enabled") val channelPlatformEnabled: Boolean? = null,
    val archived: Boolean = false,
    @SerialName("temporary") val isTemporary: Boolean = false,
    val unread: Boolean = false,
    @SerialName("has_unread") val hasUnread: Boolean = false,
    val updatedAt: String? = null,
    @SerialName("updated_at") val snakeUpdatedAt: String? = null,
    val createdAt: String? = null,
    @SerialName("created_at") val snakeCreatedAt: String? = null,
    @SerialName("runStartedAt") val runStartedAtRaw: JsonElement? = null,
    @SerialName("run_started_at") val snakeRunStartedAtRaw: JsonElement? = null,
    val recoveryState: JsonElement? = null,
    @SerialName("recovery_state") val snakeRecoveryState: JsonElement? = null,
    val workspaceScope: WorkspaceScopePayload? = null,
    @SerialName("workspace_scope") val snakeWorkspaceScope: WorkspaceScopePayload? = null,
    @SerialName("project_locked") val projectLocked: Boolean? = null,
    val handle: SessionHandleWire? = null,
    @SerialName("parent_session_key") val parentSessionKey: String? = null,
    @SerialName("parent_handle") val parentHandle: String? = null,
    @SerialName("automation_count") val automationCount: Int = 0,
    val modelName: String? = null,
    @SerialName("model_name") val snakeModelName: String? = null,
    @SerialName("model_preset") val modelPreset: String? = null,
    @SerialName("model_options") val modelOptions: SessionModelOptionsWire? = null,
) {
    val isChannelSession: Boolean get() = kind == "channel"
    val channel: String get() = key.substringBefore(':', "websocket")
    val resolvedChatId: String
        get() = chatId?.ifBlank { null }
            ?: snakeChatId?.ifBlank { null }
            ?: key.removePrefix("websocket:").removePrefix("webui:")
    val resolvedUpdatedAt: String? get() = updatedAt ?: snakeUpdatedAt ?: createdAt ?: snakeCreatedAt
    val resolvedWorkspaceScope: WorkspaceScopePayload? get() = workspaceScope ?: snakeWorkspaceScope
    val resolvedModelName: String? get() = modelName ?: snakeModelName
    val resolvedModelPreset: String? get() = modelPreset?.ifBlank { null }
    val hasRecovery: Boolean
        get() = !isChannelSession && (
            (recoveryState != null && recoveryState !is kotlinx.serialization.json.JsonNull) ||
                (snakeRecoveryState != null && snakeRecoveryState !is kotlinx.serialization.json.JsonNull)
            )
    val isUnread: Boolean get() = unread || hasUnread
    val isProjectLocked: Boolean get() = isChannelSession || (projectLocked == true)

    val runStartedAtMs: Long?
        get() = parseEpochMsOrIso(snakeRunStartedAtRaw ?: runStartedAtRaw)

    val resolvedRunStartedAt: String?
        get() = (snakeRunStartedAtRaw ?: runStartedAtRaw)?.let { el ->
            (el as? JsonPrimitive)?.contentOrNull?.takeIf { it.isNotBlank() && it != "null" }
        }

    companion object {
        fun parseEpochMsOrIso(el: JsonElement?): Long? {
            val prim = el as? JsonPrimitive ?: return null
            if (!prim.isString) {
                val num = prim.doubleOrNull ?: return null
                if (!num.isFinite() || num <= 0.0) return null
                // Gateway emits float epoch seconds (e.g. 1766194210.123); handle ms if > 1e11.
                return if (num < 100_000_000_000.0) (num * 1000.0).toLong() else num.toLong()
            }
            val raw = prim.contentOrNull?.trim()?.takeIf { it.isNotEmpty() && it != "null" } ?: return null
            raw.toDoubleOrNull()?.let { num ->
                if (!num.isFinite() || num <= 0.0) return null
                return if (num < 100_000_000_000.0) (num * 1000.0).toLong() else num.toLong()
            }
            return runCatching { Instant.parse(raw).toEpochMilli() }.getOrNull()?.takeIf { it > 0L }
        }
    }
}

@Serializable
data class SessionsResponse(
    val sessions: List<ChatSummaryWire> = emptyList(),
)

@Serializable
data class SessionDeleteResultWire(
    val deleted: Boolean = false,
    @SerialName("blocked_by_automations") val blockedByAutomations: Boolean = false,
    val automations: List<AutomationJobWire> = emptyList(),
)

@Serializable
data class SidebarStatePayload(
    @SerialName("schema_version") val schemaVersion: Int? = null,
    @SerialName("pinned_keys") val pinnedKeys: List<String> = emptyList(),
    @SerialName("session_order") val sessionOrder: List<String> = emptyList(),
    @SerialName("title_overrides") val titleOverrides: Map<String, String> = emptyMap(),
    @SerialName("project_name_overrides") val projectNameOverrides: Map<String, String> = emptyMap(),
    @SerialName("tags_by_key") val tagsByKey: Map<String, List<String>> = emptyMap(),
    @SerialName("collapsed_groups") val collapsedGroups: Map<String, Boolean> = emptyMap(),
    val workbench: JsonElement? = null,
    val view: JsonElement? = null,
    @SerialName("updated_at") val updatedAt: String? = null,
)

@Serializable
data class ThreadPageInfo(
    @SerialName("before_cursor") val beforeCursor: String? = null,
    @SerialName("has_more_before") val hasMoreBefore: Boolean = false,
    @SerialName("after_cursor") val afterCursor: String? = null,
    @SerialName("has_more_after") val hasMoreAfter: Boolean = false,
)

@Serializable
data class ThreadResponse(
    val revision: String? = null,
    val events: List<JsonObject> = emptyList(),
    @SerialName("fork_boundary_event_index") val forkBoundaryEventIndex: Int? = null,
    @SerialName("active_turn_id") val activeTurnId: String? = null,
    val page: ThreadPageInfo? = null,
    @SerialName("workspace_scope") val workspaceScope: WorkspaceScopePayload? = null,
    @SerialName("context_graphs") val contextGraphs: JsonObject? = null,
    @SerialName("context_graph_nodes") val contextGraphNodes: JsonArray? = null,
    @SerialName("context_graph_edges") val contextGraphEdges: JsonArray? = null,
)

@Serializable
data class TraceDetailResponseWire(
    @SerialName("message_id") val messageId: String = "",
    val events: List<JsonObject> = emptyList(),
)

@Serializable
data class PromptSummaryWire(
    val id: String,
    val inputId: String? = null,
    val preview: String = "",
    val answerPreview: String = "",
    val cursor: String = "",
    val createdAt: Long = 0L,
    val turnId: String = "",
)

@Serializable
data class PromptIndexResponse(
    val prompts: List<PromptSummaryWire> = emptyList(),
    val revision: String? = null,
    val replaceFrom: Int = 0,
)

@Serializable
data class ContextGraphNodeWire(
    val path: String = "",
    val name: String = "",
    val state: String = "loaded",
    val tokens: Long = 0L,
)

@Serializable
data class ContextGraphEdgeWire(
    val source: String = "",
    val target: String = "",
)

@Serializable
data class ContextGraphWire(
    val nodes: List<ContextGraphNodeWire> = emptyList(),
    val edges: List<ContextGraphEdgeWire> = emptyList(),
)

@Serializable
data class ContextInspectionWire(
    val graph: ContextGraphWire = ContextGraphWire(),
    @SerialName("estimated_tokens") val estimatedTokens: Long = 0L,
    @SerialName("context_window_tokens") val contextWindowTokens: Long = 0L,
)

@Serializable
data class SearchMatchWire(
    val chatId: String = "",
    val messageId: String = "",
    val preview: String = "",
    val cursor: String = "",
    val createdAt: Long? = null,
)

@Serializable
data class SessionSearchResponse(
    val matches: List<SearchMatchWire> = emptyList(),
    val nextChannel: String? = null,
    val channelCursor: String? = null,
    val messageCursor: String? = null,
    val hasMore: Boolean = false,
    val generation: String? = null,
)

@Serializable
data class SlashCommandWire(
    val command: String,
    val title: String = "",
    val description: String = "",
    val icon: String? = null,
    @SerialName("arg_hint") val argHint: String? = null,
    val lifecycle: String = "send",
    @SerialName("accepts_args") val acceptsArgs: Boolean = false,
)

@Serializable
data class CommandsResponse(
    val commands: List<SlashCommandWire> = emptyList(),
)

@Serializable
data class ProjectDirectoryWire(
    val name: String,
    val path: String,
    val fixed: Boolean = false,
)

@Serializable
data class WorkspaceHostWire(
    val name: String = "",
    val platform: String = "",
)

@Serializable
data class WorkspaceLocationsWire(
    val home: String = "",
    val desktop: String? = null,
    val drives: List<ProjectDirectoryWire> = emptyList(),
)

@Serializable
data class WorkspaceControlsWire(
    @SerialName("can_change_project") val canChangeProject: Boolean = true,
    @SerialName("can_browse_directories") val canBrowseDirectories: Boolean = false,
    @SerialName("can_resolve_project") val canResolveProject: Boolean = false,
    @SerialName("can_manage_favorites") val canManageFavorites: Boolean = false,
)

@Serializable
data class WorkspaceDirectoriesPayload(
    val partial: Boolean = false,
    val path: String = "",
    val parent: String? = null,
    val entries: List<ProjectDirectoryWire> = emptyList(),
    val truncated: Boolean = false,
    val host: String = "",
    val platform: String = "",
)

@Serializable
data class WorkspacesPayload(
    @SerialName("schema_version") val schemaVersion: Int = 1,
    @SerialName("default_access_mode") val defaultAccessMode: String = "default",
    @SerialName("default_scope") val defaultScope: WorkspaceScopePayload = WorkspaceScopePayload(),
    @SerialName("recent_projects") val recentProjects: List<ProjectDirectoryWire> = emptyList(),
    @SerialName("favorite_projects") val favoriteProjects: List<ProjectDirectoryWire> = emptyList(),
    val host: WorkspaceHostWire? = null,
    val locations: WorkspaceLocationsWire? = null,
    val controls: WorkspaceControlsWire = WorkspaceControlsWire(),
)

@Serializable
data class WorkspaceFavoritesResponse(
    @SerialName("favorite_projects") val favoriteProjects: List<ProjectDirectoryWire> = emptyList(),
)

@Serializable
data class FilePreviewPayload(
    val path: String = "",
    @SerialName("display_path") val displayPath: String? = null,
    val size: Long? = null,
    val kind: String? = null,
    val language: String? = null,
    val content: String? = null,
    val truncated: Boolean = false,
    @SerialName("mime_type") val mimeType: String? = null,
    @SerialName("data_url") val dataUrl: String? = null,
)

// ==================== Subagents ====================

@Serializable
data class SubagentTaskWire(
    @SerialName("task_id") val taskId: String,
    @SerialName("session_key") val sessionKey: String = "",
    @SerialName("parent_session_key") val parentSessionKey: String = "",
    val title: String = "",
    @SerialName("task_description") val taskDescription: String = "",
    @SerialName("model_preset") val modelPreset: String? = null,
    val state: String = "queued",
    val promoted: Boolean = false,
    val revision: Int = 0,
    @SerialName("origin_turn_id") val originTurnId: String? = null,
    @SerialName("origin_message_id") val originMessageId: String? = null,
    @SerialName("created_at") val createdAt: Double = 0.0,
    @SerialName("completed_at") val completedAt: Double? = null,
    @SerialName("elapsed_seconds") val elapsedSeconds: Double = 0.0,
    val result: String? = null,
    @SerialName("stop_reason") val stopReason: String? = null,
    val error: String? = null,
) {
    val isActive: Boolean get() = state == "queued" || state == "running" || state == "stopping"
}

@Serializable
data class SubagentTasksResponse(
    val tasks: List<SubagentTaskWire> = emptyList(),
)

@Serializable
data class PromotedSubagentResponse(
    @SerialName("chat_id") val chatId: String = "",
    @SerialName("session_key") val sessionKey: String = "",
    @SerialName("parent_session_key") val parentSessionKey: String = "",
    val task: SubagentTaskWire? = null,
)

// ==================== Extensions (CLI Apps, MCP, Skills, Channels) ====================

@Serializable
data class CliAppWire(
    val name: String,
    @SerialName("display_name") val displayName: String? = null,
    val description: String? = null,
    val category: String? = null,
    @SerialName("logo_url") val logoUrl: String? = null,
    @SerialName("brand_color") val brandColor: String? = null,
    @SerialName("entry_point") val entryPoint: String? = null,
    @SerialName("docs_url") val docsUrl: String? = null,
    val status: String? = null,
    val installed: Boolean = false,
    val available: Boolean = false,
    @SerialName("install_supported") val installSupported: Boolean = true,
    val version: String? = null,
    @SerialName("update_available") val updateAvailable: Boolean = false,
    @SerialName("skill_installed") val skillInstalled: Boolean = false,
)

@Serializable
data class CliAppsResponse(
    val apps: List<CliAppWire> = emptyList(),
    @SerialName("installed_count") val installedCount: Int = 0,
)

@Serializable
data class AgentPluginSkillWire(
    val name: String = "",
    val description: String = "",
)

@Serializable
data class McpFieldWire(
    val key: String? = null,
    val name: String? = null,
    val label: String = "",
    val type: String? = null,
    val secret: Boolean = false,
    val required: Boolean = false,
    val configured: Boolean = false,
    val value: String? = null,
    val placeholder: String? = null,
    @SerialName("env_var") val envVar: String? = null,
) {
    val resolvedKey: String get() = key ?: name ?: label
}

@Serializable
data class McpPresetWire(
    val name: String,
    @SerialName("display_name") val displayName: String? = null,
    val description: String? = null,
    val category: String? = null,
    @SerialName("docs_url") val docsUrl: String? = null,
    @SerialName("logo_url") val logoUrl: String? = null,
    @SerialName("brand_color") val brandColor: String? = null,
    val source: String? = null,
    val transport: String? = null,
    val auth: String? = null,
    @SerialName("use_proxy") val useProxy: Boolean = false,
    val enabled: Boolean = false,
    val installed: Boolean = false,
    val configured: Boolean = false,
    val available: Boolean = false,
    @SerialName("install_supported") val installSupported: Boolean = true,
    val connected: Boolean = false,
    val status: String? = null,
    @SerialName("runtime_status") val runtimeStatus: String? = null,
    @SerialName("connection_summary") val connectionSummary: String? = null,
    @SerialName("tool_count") val toolCount: Int? = null,
    @SerialName("tool_names") val toolNames: List<String> = emptyList(),
    @SerialName("tool_descriptions") val toolDescriptions: Map<String, String> = emptyMap(),
    @SerialName("enabled_tools") val enabledTools: List<String> = emptyList(),
    @SerialName("managed_by_cli") val managedByCli: String? = null,
    @SerialName("plugin_skills") val pluginSkills: List<AgentPluginSkillWire> = emptyList(),
    @SerialName("plugin_servers") val pluginServers: List<String> = emptyList(),
    val error: String? = null,
    @SerialName("oauth_authenticated") val oauthAuthenticated: Boolean = false,
    val fields: List<McpFieldWire> = emptyList(),
    @SerialName("required_fields") val requiredFields: List<McpFieldWire> = emptyList(),
) {
    val allFields: List<McpFieldWire> get() = fields.ifEmpty { requiredFields }
    val isConnected: Boolean get() = connected || runtimeStatus == "connected"
    val isConnecting: Boolean get() = runtimeStatus == "connecting"
    val isFailed: Boolean get() = runtimeStatus == "failed"
    val isOAuth: Boolean get() = auth == "oauth" || transport == "oauth"
    val isReady: Boolean get() = isConnected || (configured && (enabled || status == "configured"))
}

@Serializable
data class McpOAuthFlowWire(
    @SerialName("flow_id") val flowId: String = "",
    val name: String = "",
    val status: String = "",
    @SerialName("expires_in") val expiresIn: Int = 0,
    @SerialName("authorization_url") val authorizationUrl: String? = null,
    @SerialName("completion_input") val completionInput: String? = null,
    val error: String? = null,
)

@Serializable
data class McpPresetsResponse(
    val presets: List<McpPresetWire> = emptyList(),
    @SerialName("installed_count") val installedCount: Int = 0,
    @SerialName("proxy_configured") val proxyConfigured: Boolean = false,
)

@Serializable
data class SkillSummaryWire(
    val name: String,
    val description: String = "",
    val source: String = "",
    val enabled: Boolean = true,
    val deletable: Boolean = false,
    val available: Boolean = true,
    @SerialName("unavailable_reason") val unavailableReason: String? = null,
)

@Serializable
data class SkillRequirementsWire(
    val bins: List<String> = emptyList(),
    val env: List<String> = emptyList(),
    @SerialName("missing_bins") val missingBins: List<String> = emptyList(),
    @SerialName("missing_env") val missingEnv: List<String> = emptyList(),
)

@Serializable
data class SkillInstallOptionWire(
    val id: String = "",
    val kind: String = "",
    val label: String = "",
    val command: String = "",
)

@Serializable
data class SkillDetailWire(
    val name: String,
    val description: String = "",
    val source: String = "",
    val enabled: Boolean = true,
    val deletable: Boolean = false,
    val available: Boolean = true,
    @SerialName("unavailable_reason") val unavailableReason: String? = null,
    val requirements: SkillRequirementsWire? = null,
    @SerialName("install_options") val installOptions: List<SkillInstallOptionWire> = emptyList(),
    @SerialName("raw_markdown") val rawMarkdown: String? = null,
)

@Serializable
data class SkillsResponse(
    val skills: List<SkillSummaryWire> = emptyList(),
)

@Serializable
data class MarketplaceSkillWire(
    val id: String = "",
    @SerialName("skill_id") val skillId: String = "",
    val name: String,
    val description: String? = null,
    val source: String = "",
    val provider: String = "skills_sh",
    val installs: Long? = null,
    val downloads: Long? = null,
    val url: String = "",
    val installed: Boolean = false,
    @SerialName("installation_status") val installationStatus: String? = null,
    @SerialName("install_supported") val installSupported: Boolean = false,
    val metric: String = "",
    val version: String? = null,
    val verified: Boolean = false,
    @SerialName("requires_api_key") val requiresApiKey: Boolean = false,
    val rank: Int? = null,
) {
    val resolvedSkillId: String get() = skillId.ifBlank { name }
    val resolvedStatus: String
        get() = installationStatus ?: if (installed) "installed" else "available"
}

@Serializable
data class MarketplaceResponse(
    val skills: List<MarketplaceSkillWire> = emptyList(),
    @SerialName("install_supported") val installSupported: Boolean = false,
    val provider: String? = null,
    val period: String? = null,
)

@Serializable
data class MarketplaceTrendsResponse(
    val trends: Map<String, List<Int>> = emptyMap(),
)

@Serializable
data class ChannelFieldWire(
    val key: String = "",
    @SerialName("field") val fieldName: String = "",
    val label: String? = null,
    val kind: String? = null,
    val choices: List<String> = emptyList(),
    val secret: Boolean = false,
    val required: Boolean = false,
    @SerialName("default_value") val defaultValue: String? = null,
    val inheritable: Boolean = false,
    val placeholder: String? = null,
) {
    val resolvedKey: String get() = fieldName.ifBlank { key }
    val resolvedI18nKey: String get() = key.ifBlank { fieldName }
    val resolvedLabel: String get() = label?.ifBlank { null } ?: resolvedKey
    val isSecret: Boolean get() = secret || kind == "secret"
}

@Serializable
data class ChannelRequirementWire(
    val alternatives: List<List<String>> = emptyList(),
)

@Serializable
data class ChannelSetupWire(
    val fields: List<ChannelFieldWire> = emptyList(),
    val requirements: List<ChannelRequirementWire> = emptyList(),
    @SerialName("official_url") val officialUrl: String? = null,
    @SerialName("verifies_connection") val verifiesConnection: Boolean = false,
)

@Serializable
data class ChannelInstanceWire(
    val id: String = "",
    val name: String = "",
    @SerialName("display_name") val displayName: String? = null,
    @SerialName("avatar_url") val avatarUrl: String? = null,
    val enabled: Boolean = false,
    val running: Boolean = false,
    @SerialName("runtime_status") val runtimeStatus: String? = null,
    @SerialName("runtime_error") val runtimeError: String? = null,
    val configured: Boolean = false,
    @SerialName("config_values") val configValues: Map<String, String> = emptyMap(),
    @SerialName("configured_fields") val configuredFields: List<String> = emptyList(),
)

@Serializable
data class ChannelValidationCheckWire(
    val id: String = "",
    val label: String = "",
    val status: String = "",
    val message: String? = null,
    @SerialName("action_url") val actionUrl: String? = null,
)

@Serializable
data class ChannelIdentityWire(
    val name: String? = null,
    val workspace: String? = null,
    val account: String? = null,
    @SerialName("avatar_url") val avatarUrl: String? = null,
)

@Serializable
data class ChannelValidationWire(
    val name: String = "",
    val status: String = "",
    val checks: List<ChannelValidationCheckWire> = emptyList(),
    val identity: ChannelIdentityWire? = null,
    @SerialName("missing_fields") val missingFields: List<String> = emptyList(),
    @SerialName("can_enable") val canEnable: Boolean = false,
    @SerialName("requires_restart") val requiresRestart: Boolean = false,
    @SerialName("checked_at") val checkedAt: String? = null,
    val message: String? = null,
)

@Serializable
data class ChannelConnectWire(
    @SerialName("session_id") val sessionId: String = "",
    @SerialName("instance_id") val instanceId: String? = null,
    val status: String = "pending",
    val message: String? = null,
    @SerialName("qr_url") val qrUrl: String? = null,
    @SerialName("interval_ms") val intervalMs: Long? = null,
    @SerialName("expires_at_ms") val expiresAtMs: Long? = null,
    val retrying: Boolean = false,
    @SerialName("nanobot_features") val nanobotFeatures: FeaturesResponse? = null,
)

@Serializable
data class NanobotFeatureWire(
    val name: String,
    @SerialName("display_name") val displayName: String? = null,
    val description: String? = null,
    val capabilities: List<String> = emptyList(),
    val webui: String? = null,
    val type: String? = null,
    @SerialName("settings_visible") val settingsVisible: Boolean? = null,
    val enabled: Boolean = false,
    val running: Boolean = false,
    @SerialName("runtime_status") val runtimeStatus: String? = null,
    @SerialName("runtime_error") val runtimeError: String? = null,
    val configured: Boolean = false,
    @SerialName("config_values") val configValues: Map<String, String> = emptyMap(),
    @SerialName("configured_fields") val configuredFields: List<String> = emptyList(),
    val instances: List<ChannelInstanceWire> = emptyList(),
    val installed: Boolean = false,
    @SerialName("requires_dependencies") val requiresDependencies: Boolean = false,
    val dependencies: List<String> = emptyList(),
    val ready: Boolean = false,
    val status: String? = null,
    @SerialName("install_supported") val installSupported: Boolean = false,
    @SerialName("requires_restart") val requiresRestart: Boolean = false,
    @SerialName("restart_pending") val restartPending: Boolean = false,
    val error: String? = null,
    val config: JsonObject? = null,
    val setup: ChannelSetupWire? = null,
    val fields: List<ChannelFieldWire> = emptyList(),
) {
    val allFields: List<ChannelFieldWire> get() = fields.ifEmpty { setup?.fields.orEmpty() }
    val resolvedError: String? get() = runtimeError?.ifBlank { null } ?: error?.ifBlank { null }
    val hasSavedConfig: Boolean
        get() = configured || configuredFields.isNotEmpty() || configValues.isNotEmpty() || config != null
    val supportsQrConnect: Boolean
        get() = "qr_connect" in capabilities || name in setOf("whatsapp", "weixin", "wechat", "feishu", "qq", "linear")

    fun fieldValue(fieldKey: String): String {
        configValues[fieldKey]?.let { return it }
        return (config?.get(fieldKey) as? JsonPrimitive)?.contentOrNull.orEmpty()
    }

    fun isFieldConfigured(fieldKey: String): Boolean =
        fieldKey in configuredFields || fieldValue(fieldKey).isNotBlank()
}

@Serializable
data class FeaturesResponse(
    val features: List<NanobotFeatureWire> = emptyList(),
    @SerialName("enabled_count") val enabledCount: Int = 0,
    @SerialName("requires_restart") val requiresRestart: Boolean = false,
)

@Serializable
data class ChannelPairingRequestWire(
    val code: String,
    val channel: String,
    @SerialName("sender_id") val senderId: String = "",
    @SerialName("sender_name") val senderName: String? = null,
    @SerialName("created_at_ms") val createdAtMs: Long? = null,
    @SerialName("expires_at_ms") val expiresAtMs: Long? = null,
    @SerialName("expires_in_seconds") val expiresInSeconds: Int? = null,
    @SerialName("delivery_status") val deliveryStatus: String? = null,
)

@Serializable
data class ChannelPairingResponse(
    val requests: List<ChannelPairingRequestWire> = emptyList(),
)

// ==================== Automations ====================

@Serializable
data class AutomationScheduleWire(
    val kind: String? = null,
    @SerialName("at_ms") val atMs: Long? = null,
    @SerialName("every_ms") val everyMs: Long? = null,
    val expr: String? = null,
    val tz: String? = null,
)

@Serializable
data class AutomationPayloadWire(
    val message: String? = null,
    val kind: String? = null,
    val command: String? = null,
)

@Serializable
data class AutomationRunHistoryWire(
    @SerialName("run_at_ms") val runAtMs: Long = 0L,
    val status: String = "",
    @SerialName("duration_ms") val durationMs: Long? = null,
    val error: String? = null,
    @SerialName("webui_session_key") val webuiSessionKey: String? = null,
)

@Serializable
data class AutomationStateWire(
    @SerialName("next_run_at_ms") val nextRunAtMs: Long? = null,
    @SerialName("last_run_at_ms") val lastRunAtMs: Long? = null,
    @SerialName("last_status") val lastStatus: String? = null,
    @SerialName("last_error") val lastError: String? = null,
    val pending: Boolean = false,
    @SerialName("run_history") val runHistory: List<AutomationRunHistoryWire> = emptyList(),
)

@Serializable
data class AutomationOriginWire(
    @SerialName("session_key") val sessionKey: String? = null,
    val channel: String = "",
    @SerialName("chat_id") val chatId: String? = null,
    val title: String? = null,
    val preview: String? = null,
)

@Serializable
data class AutomationTriggerWire(
    val id: String = "",
    val command: String = "",
)

@Serializable
data class AutomationJobWire(
    val id: String,
    val name: String = "",
    val kind: String? = null,
    val enabled: Boolean = true,
    val protected: Boolean = false,
    @SerialName("delete_after_run") val deleteAfterRun: Boolean = false,
    @SerialName("chat_binding_revision") val chatBindingRevision: String? = null,
    @SerialName("created_at_ms") val createdAtMs: Long? = null,
    @SerialName("updated_at_ms") val updatedAtMs: Long? = null,
    val schedule: AutomationScheduleWire? = null,
    val payload: AutomationPayloadWire? = null,
    val state: AutomationStateWire? = null,
    val origin: AutomationOriginWire? = null,
    val trigger: AutomationTriggerWire? = null,
    // Flat fallbacks for any legacy responses or unit-test literals:
    @SerialName("message") val flatMessage: String? = null,
    @SerialName("command") val flatCommand: String? = null,
    @SerialName("chat_id") val flatChatId: String? = null,
    @SerialName("session_key") val flatSessionKey: String? = null,
    @SerialName("channel") val flatChannel: String? = null,
    @SerialName("last_run_at_ms") val flatLastRunAtMs: Long? = null,
    @SerialName("next_run_at_ms") val flatNextRunAtMs: Long? = null,
    @SerialName("last_status") val flatLastStatus: String? = null,
    @SerialName("last_error") val flatLastError: String? = null,
) {
    val message: String? get() = payload?.message ?: flatMessage
    val command: String? get() = trigger?.command?.ifBlank { null } ?: payload?.command ?: flatCommand
    val chatId: String? get() = origin?.chatId ?: flatChatId
    val sessionKey: String? get() = origin?.sessionKey ?: flatSessionKey
    val channel: String? get() = origin?.channel?.ifBlank { null } ?: flatChannel
    val lastRunAtMs: Long? get() = state?.lastRunAtMs ?: flatLastRunAtMs
    val nextRunAtMs: Long? get() = state?.nextRunAtMs ?: flatNextRunAtMs
    val lastStatus: String? get() = state?.lastStatus ?: flatLastStatus
    val lastError: String? get() = state?.lastError ?: flatLastError
    val runHistory: List<AutomationRunHistoryWire> get() = state?.runHistory.orEmpty()
    val isPending: Boolean get() = state?.pending == true
    val isLocalTrigger: Boolean get() = kind == "local_trigger" || payload?.kind == "local_trigger" || schedule?.kind == "local"
    val resolvedResultKind: String get() = if (isLocalTrigger) "local_trigger" else "cron"
}

@Serializable
data class AutomationsResponse(
    val jobs: List<AutomationJobWire> = emptyList(),
)

@Serializable
data class AutomationCountsResponse(
    val counts: Map<String, Int> = emptyMap(),
)

@Serializable
data class AutomationChatWire(
    val id: String = "",
    val title: String = "",
    val channel: String = "",
    val unavailable: Boolean = false,
)

@Serializable
data class AutomationChatsResponse(
    val revision: String = "",
    val current: AutomationChatWire? = null,
    val chats: List<AutomationChatWire> = emptyList(),
)

@Serializable
data class AutomationRunResultResponse(
    val response: String? = null,
)

// ==================== Settings, Models, Providers, Usage, Updates ====================

@Serializable
data class VersionInfoWire(
    val current: String = "",
    val commit: String? = null,
) {
    val shortCommit: String? get() = commit?.trim()?.take(7)?.takeIf { it.isNotEmpty() }
    val formatted: String
        get() = when {
            current.isBlank() -> ""
            shortCommit != null -> "v$current ($shortCommit)"
            else -> "v$current"
        }
}

@Serializable
data class ModelPresetWire(
    val name: String,
    val active: Boolean = false,
    @SerialName("is_default") val isDefault: Boolean = false,
    val provider: String = "",
    @SerialName("resolved_provider") val resolvedProvider: String? = null,
    val model: String = "",
    @SerialName("max_tokens") val maxTokensRaw: JsonElement? = null,
    @SerialName("context_window_tokens") val contextWindowTokens: Int? = null,
    val temperature: Double? = null,
    @SerialName("reasoning_effort") val reasoningEffort: String? = null,
    @SerialName("reasoning_effort_values") val reasoningEffortValues: List<String> = emptyList(),
    @SerialName("codex_fast_mode") val codexFastMode: String? = null,
    @SerialName("model_options") val modelOptionsRaw: JsonObject? = null,
    @SerialName("supports_images") val supportsImages: Boolean = false,
    @SerialName("api") val apiRaw: JsonElement? = null,
    @SerialName("extra_headers") val extraHeaders: Map<String, String>? = null,
    @SerialName("extra_query") val extraQuery: Map<String, String>? = null,
    @SerialName("extra_body") val extraBody: JsonObject? = null,
) {
    val maxTokens: Int?
        get() = (maxTokensRaw as? JsonPrimitive)?.intOrNull

    val isMaxTokensAuto: Boolean
        get() = (maxTokensRaw as? JsonPrimitive)?.contentOrNull.equals("auto", ignoreCase = true)

    val maxTokensDisplay: String
        get() = when {
            isMaxTokensAuto -> "auto"
            maxTokens != null -> maxTokens.toString()
            else -> ""
        }

    val effectiveProvider: String
        get() = resolvedProvider?.takeIf { it.isNotBlank() && !it.equals("auto", ignoreCase = true) }
            ?: provider.takeIf { it.isNotBlank() && !it.equals("auto", ignoreCase = true) }
            ?: model.substringBefore('/', missingDelimiterValue = "").takeIf { it.isNotBlank() }
            ?: provider
}

@Serializable
data class ProviderSummaryWire(
    val name: String = "",
    val label: String? = null,
    @SerialName("display_name") val displayName: String? = null,
    val configured: Boolean = false,
    @SerialName("auth_type") val authType: String? = null,
    @SerialName("is_custom") val isCustom: Boolean = false,
    val custom: Boolean = false,
    @SerialName("is_inference_platform") val isInferencePlatform: Boolean = false,
    @SerialName("endpoint_presets") val endpointPresets: JsonObject? = null,
    @SerialName("api_key_required") val apiKeyRequired: Boolean = true,
    @SerialName("connection_test_supported") val connectionTestSupported: Boolean = false,
    @SerialName("has_api_key") val hasApiKey: Boolean = false,
    @SerialName("api_key_hint") val apiKeyHint: String? = null,
    @SerialName("api_base") val apiBase: String? = null,
    @SerialName("default_api_base") val defaultApiBase: String? = null,
    @SerialName("model_selectable") val modelSelectable: Boolean = false,
    @SerialName("model_catalog") val modelCatalog: String? = null,
    @SerialName("request_apis") val requestApis: List<String> = emptyList(),
    @SerialName("adapter_request_apis") val adapterRequestApis: List<String> = emptyList(),
    @SerialName("provider_api_configurable") val providerApiConfigurable: Boolean = false,
    @SerialName("supports_output_limit") val supportsOutputLimit: Boolean = true,
    @SerialName("codex_fast_mode_supported") val codexFastModeSupported: Boolean = false,
    @SerialName("codex_ultrafast_models") val codexUltrafastModels: List<String> = emptyList(),
    @SerialName("api") val apiRaw: JsonElement? = null,
    val oauth: Boolean = false,
    @SerialName("oauth_authenticated") val oauthAuthenticated: Boolean = false,
    @SerialName("oauth_account") val oauthAccount: String? = null,
    @SerialName("oauth_expires_at") val oauthExpiresAt: Double? = null,
    @SerialName("oauth_login_supported") val oauthLoginSupported: Boolean = false,
    @SerialName("use_proxy") val useProxy: Boolean = false,
    @SerialName("advanced_fields") val advancedFields: List<String> = emptyList(),
    @SerialName("extra_headers") val extraHeaders: Map<String, String>? = null,
    @SerialName("extra_body") val extraBody: JsonObject? = null,
    @SerialName("extra_query") val extraQuery: Map<String, String>? = null,
    @SerialName("thinking_style") val thinkingStyle: String? = null,
    val region: String? = null,
    val profile: String? = null,
) {
    val resolvedLabel: String get() = displayName?.ifBlank { null } ?: label?.ifBlank { null } ?: name
    val isOAuth: Boolean get() = oauth || authType == "oauth" || oauthLoginSupported
    val isOAuthSignedIn: Boolean get() = oauthAuthenticated || !oauthAccount.isNullOrBlank()
    val isCustomProvider: Boolean get() = isCustom || custom

    val api: String?
        get() = when (apiRaw) {
            is JsonPrimitive -> apiRaw.contentOrNull?.takeIf { it.isNotBlank() && it != "null" }
            is JsonObject -> (apiRaw["preferred_api"] as? JsonPrimitive)?.contentOrNull
                ?: (apiRaw["api"] as? JsonPrimitive)?.contentOrNull
            else -> null
        }

    val supportedApis: List<String>
        get() = when (apiRaw) {
            is JsonObject -> (apiRaw["supported_apis"] as? JsonArray)
                ?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }
                ?: requestApis
            else -> requestApis
        }
}

@Serializable
data class ProviderModelEntryWire(
    val id: String = "",
    val name: String? = null,
    @SerialName("context_window_tokens") val contextWindowTokens: Int? = null,
    @SerialName("supports_images") val supportsImages: Boolean? = null,
    @SerialName("reasoning_effort_values") val reasoningEffortValues: List<String> = emptyList(),
)

@Serializable
data class ProviderModelsResponseWire(
    val provider: String = "",
    @SerialName("catalog_kind") val catalogKind: String? = null,
    val models: List<ProviderModelEntryWire> = emptyList(),
)

@Serializable
data class AutomaticModelApiWire(
    val provider: String = "",
    val api: String = "",
)

@Serializable
data class ProviderTestResultWire(
    val ok: Boolean = false,
    val message: String? = null,
    val model: String? = null,
    @SerialName("latency_ms") val latencyMs: Long? = null,
)

@Serializable
data class ProviderOAuthResponseWire(
    @SerialName("flow_id") val flowId: String? = null,
    val status: String? = null,
    @SerialName("authorization_url") val authorizationUrl: String? = null,
    @SerialName("user_code") val userCode: String? = null,
    @SerialName("verification_uri") val verificationUri: String? = null,
    @SerialName("completion_input") val completionInput: String? = null,
    val message: String? = null,
    val error: String? = null,
)

@Serializable
data class AgentSettingsWire(
    val model: String = "",
    val provider: String = "",
    @SerialName("resolved_provider") val resolvedProvider: String? = null,
    @SerialName("has_api_key") val hasApiKey: Boolean = false,
    @SerialName("model_preset") val modelPreset: String? = null,
    @SerialName("max_tokens") val maxTokensRaw: JsonElement? = null,
    @SerialName("context_window_tokens") val contextWindowTokens: Int = 0,
    val temperature: Double = 0.0,
    @SerialName("reasoning_effort") val reasoningEffort: String? = null,
    @SerialName("supports_images") val supportsImages: Boolean = false,
    val timezone: String = "",
    @SerialName("tool_hint_max_length") val toolHintMaxLength: Int = 120,
)

@Serializable
data class WebSearchProviderOptionWire(
    val name: String = "",
    val label: String = "",
    val credential: String = "none",
)

@Serializable
data class WebSearchSettingsWire(
    val provider: String = "",
    @SerialName("api_key_hint") val apiKeyHint: String? = null,
    @SerialName("base_url") val baseUrl: String? = null,
    @SerialName("max_results") val maxResults: Int = 5,
    val timeout: Int = 15,
    val providers: List<WebSearchProviderOptionWire> = emptyList(),
)

@Serializable
data class WebFetchSettingsWire(
    @SerialName("use_jina_reader") val useJinaReader: Boolean = false,
)

@Serializable
data class WebSearchNestedWire(
    @SerialName("max_results") val maxResults: Int = 5,
    val timeout: Int = 15,
)

@Serializable
data class WebSettingsWire(
    val enable: Boolean = false,
    @SerialName("use_proxy") val useProxy: Boolean = false,
    @SerialName("user_agent") val userAgent: String? = null,
    val search: WebSearchNestedWire = WebSearchNestedWire(),
    val fetch: WebFetchSettingsWire = WebFetchSettingsWire(),
)

@Serializable
data class ImageGenProviderOptionWire(
    val name: String = "",
    val label: String = "",
    val configured: Boolean = false,
    @SerialName("auth_type") val authType: String? = null,
    @SerialName("api_key_hint") val apiKeyHint: String? = null,
    @SerialName("api_base") val apiBase: String? = null,
    @SerialName("default_api_base") val defaultApiBase: String? = null,
    val models: List<String> = emptyList(),
    @SerialName("default_model") val defaultModel: String? = null,
    @SerialName("uses_images_api") val usesImagesApi: Boolean = false,
)

@Serializable
data class ImageGenerationSettingsWire(
    val enabled: Boolean = false,
    val provider: String = "",
    @SerialName("provider_configured") val providerConfigured: Boolean = false,
    val model: String = "",
    @SerialName("default_aspect_ratio") val defaultAspectRatio: String = "",
    @SerialName("default_image_size") val defaultImageSize: String = "",
    @SerialName("max_images_per_turn") val maxImagesPerTurn: Int = 1,
    @SerialName("save_dir") val saveDir: String = "",
    @SerialName("request_overrides_supported") val requestOverridesSupported: Boolean = false,
    @SerialName("extra_headers") val extraHeaders: Map<String, String>? = null,
    @SerialName("extra_body") val extraBody: JsonObject? = null,
    val providers: List<ImageGenProviderOptionWire> = emptyList(),
)

@Serializable
data class TranscriptionProviderOptionWire(
    val name: String = "",
    val label: String = "",
    val configured: Boolean = false,
    @SerialName("api_key_hint") val apiKeyHint: String? = null,
    @SerialName("api_base") val apiBase: String? = null,
    @SerialName("default_api_base") val defaultApiBase: String? = null,
)

@Serializable
data class TranscriptionSettingsWire(
    val enabled: Boolean = false,
    val provider: String = "",
    @SerialName("provider_configured") val providerConfigured: Boolean = false,
    val model: String = "",
    val language: String? = null,
    @SerialName("max_duration_sec") val maxDurationSec: Int = 120,
    @SerialName("max_upload_mb") val maxUploadMb: Int = 25,
    val providers: List<TranscriptionProviderOptionWire> = emptyList(),
)

@Serializable
data class RuntimeDreamWire(
    val schedule: String = "",
)

@Serializable
data class RuntimeInfoWire(
    @SerialName("config_path") val configPath: String = "",
    @SerialName("workspace_path") val workspacePath: String = "",
    @SerialName("gateway_host") val gatewayHost: String = "",
    @SerialName("gateway_port") val gatewayPort: Int = 0,
    val dream: RuntimeDreamWire = RuntimeDreamWire(),
)

@Serializable
data class ObservabilityWire(
    val provider: String = "langfuse",
    val configured: Boolean = false,
    @SerialName("base_url") val baseUrl: String = "",
)

@Serializable
data class SandboxCheckWire(
    val state: String = "unchecked",
    val reason: String = "",
    val launcher: String? = null,
    val revision: String = "",
    @SerialName("supported_backend") val supportedBackend: String? = null,
)

@Serializable
data class SandboxCheckResponseWire(
    val sandbox: SandboxCheckWire = SandboxCheckWire(),
)

@Serializable
data class WorkspaceSandboxWire(
    @SerialName("restrict_to_workspace") val restrictToWorkspace: Boolean = false,
    @SerialName("workspace_root") val workspaceRoot: String = "",
    val level: String = "off",
    val enforced: Boolean = false,
    val provider: String = "",
    @SerialName("provider_label") val providerLabel: String = "",
    val summary: String = "",
)

@Serializable
data class AdvancedSettingsWire(
    @SerialName("restrict_to_workspace") val restrictToWorkspace: Boolean = false,
    @SerialName("workspace_sandbox") val workspaceSandbox: WorkspaceSandboxWire? = null,
    @SerialName("ssrf_whitelist_count") val ssrfWhitelistCount: Int = 0,
    @SerialName("webui_allow_local_service_access") val webuiAllowLocalServiceAccess: Boolean = false,
    @SerialName("allow_local_preview_access") val allowLocalPreviewAccess: Boolean = false,
    @SerialName("webui_default_access_mode") val webuiDefaultAccessMode: String = "default",
    @SerialName("private_service_protection_enabled") val privateServiceProtectionEnabled: Boolean = false,
    @SerialName("mcp_server_count") val mcpServerCount: Int = 0,
    @SerialName("exec_enabled") val execEnabled: Boolean = true,
    @SerialName("exec_max_runtime_limit") val execMaxRuntimeLimit: Int? = null,
    @SerialName("exec_sandbox") val execSandbox: String? = null,
    @SerialName("exec_sandbox_status") val execSandboxStatus: SandboxCheckWire? = null,
    @SerialName("exec_path_prepend_set") val execPathPrependSet: Boolean = false,
    @SerialName("exec_path_append_set") val execPathAppendSet: Boolean = false,
)

@Serializable
data class EnvironmentInfoWire(
    @SerialName("python_version") val pythonVersion: String = "",
    val os: String = "",
    @SerialName("os_version") val osVersion: String = "",
    val architecture: String = "",
)

@Serializable
data class DocsInfoWire(
    val version: String = "",
    @SerialName("base_url") val baseUrl: String = "",
    @SerialName("chat_apps_url") val chatAppsUrl: String = "",
    @SerialName("latest_url") val latestUrl: String? = null,
)

@Serializable
data class ReleaseStatusWire(
    val channel: String = "stable",
    val revision: Int = 0,
    val currentVersion: String = "",
    val state: String = "current",
)

@Serializable
data class UpdateAvailableWire(
    val currentVersion: String = "",
    val latestVersion: String = "",
    val pypiUrl: String? = null,
    val releaseUrl: String? = null,
)

@Serializable
data class VersionCheckResponseWire(
    @SerialName("installation_method") val installationMethod: String? = null,
    val releaseStatus: ReleaseStatusWire? = null,
    @SerialName("can_change_channel") val canChangeChannel: Boolean = false,
    val updateAvailable: UpdateAvailableWire? = null,
)

@Serializable
data class BackgroundStyleWire(
    val blur: Int = 5,
    val veil: Int = 88,
)

// ==================== Token Usage ====================

@Serializable
data class SourceUsageWire(
    @SerialName("input_tokens") val inputTokens: Long = 0L,
    @SerialName("output_tokens") val outputTokens: Long = 0L,
    @SerialName("cache_read_tokens") val cacheReadTokens: Long = 0L,
    @SerialName("cache_write_tokens") val cacheWriteTokens: Long = 0L,
    @SerialName("cache_read_observed_input_tokens") val cacheReadObservedInputTokens: Long = 0L,
    @SerialName("cache_write_observed_input_tokens") val cacheWriteObservedInputTokens: Long = 0L,
    @SerialName("cache_miss_tokens") val cacheMissTokens: Long = 0L,
    @SerialName("cache_unknown_tokens") val cacheUnknownTokens: Long = 0L,
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    val requests: Long = 0L,
    @SerialName("failed_requests") val failedRequests: Long = 0L,
)

@Serializable
data class DailyUsageWire(
    val date: String,
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    @SerialName("input_tokens") val inputTokens: Long = 0L,
    @SerialName("output_tokens") val outputTokens: Long = 0L,
    @SerialName("cache_read_tokens") val cacheReadTokens: Long = 0L,
    @SerialName("cache_write_tokens") val cacheWriteTokens: Long = 0L,
    @SerialName("cache_read_observed_input_tokens") val cacheReadObservedInputTokens: Long = 0L,
    @SerialName("cache_write_observed_input_tokens") val cacheWriteObservedInputTokens: Long = 0L,
    @SerialName("cache_miss_tokens") val cacheMissTokens: Long = 0L,
    @SerialName("cache_unknown_tokens") val cacheUnknownTokens: Long = 0L,
    val requests: Long = 0L,
    @SerialName("successful_requests") val successfulRequests: Long = 0L,
    @SerialName("failed_requests") val failedRequests: Long = 0L,
    @SerialName("reported_tokens") val reportedTokens: Long = 0L,
    @SerialName("estimated_tokens") val estimatedTokens: Long = 0L,
    val sources: Map<String, SourceUsageWire> = emptyMap(),
    @SerialName("cached_tokens") val legacyCachedTokens: Long = 0L,
) {
    val cachedTokens: Long get() = if (cacheReadTokens > 0L) cacheReadTokens else legacyCachedTokens
}

@Serializable
data class ProviderUsageWire(
    val provider: String,
    val model: String? = null,
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    @SerialName("input_tokens") val inputTokens: Long = 0L,
    @SerialName("output_tokens") val outputTokens: Long = 0L,
    @SerialName("cache_read_tokens") val cacheReadTokens: Long = 0L,
    @SerialName("cache_write_tokens") val cacheWriteTokens: Long = 0L,
    @SerialName("cache_read_observed_input_tokens") val cacheReadObservedInputTokens: Long = 0L,
    val requests: Long = 0L,
    @SerialName("successful_requests") val successfulRequests: Long = 0L,
    @SerialName("failed_requests") val failedRequests: Long = 0L,
    @SerialName("generation_ms") val generationMs: Long = 0L,
    @SerialName("measured_output_tokens") val measuredOutputTokens: Long = 0L,
    @SerialName("ttft_ms") val ttftMs: Long = 0L,
    @SerialName("timed_requests") val timedRequests: Long = 0L,
    @SerialName("duration_ms") val durationMs: Long = 0L,
) {
    val cacheHitRate: Double?
        get() = if (cacheReadObservedInputTokens > 0L) {
            (cacheReadTokens.toDouble() / cacheReadObservedInputTokens.toDouble()).coerceIn(0.0, 1.0)
        } else null

    val tokensPerSecond: Double?
        get() = if (generationMs > 0L && measuredOutputTokens > 0L) {
            measuredOutputTokens.toDouble() / (generationMs.toDouble() / 1000.0)
        } else null

    val avgTtftSeconds: Double?
        get() = if (timedRequests > 0L && ttftMs > 0L) {
            (ttftMs.toDouble() / timedRequests.toDouble()) / 1000.0
        } else null
}

@Serializable
data class ModelDayUsageWire(
    val date: String = "",
    val provider: String = "",
    val model: String = "",
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    val requests: Long = 0L,
    @SerialName("measured_output_tokens") val measuredOutputTokens: Long = 0L,
    @SerialName("generation_ms") val generationMs: Long = 0L,
    @SerialName("ttft_ms") val ttftMs: Long = 0L,
    @SerialName("timed_requests") val timedRequests: Long = 0L,
    @SerialName("cache_read_tokens") val cacheReadTokens: Long = 0L,
    @SerialName("cache_read_observed_input_tokens") val cacheReadObservedInputTokens: Long = 0L,
)

@Serializable
data class UsageSnapshotWire(
    val revision: String? = null,
    @SerialName("range_start") val rangeStart: String? = null,
    @SerialName("range_end") val rangeEnd: String? = null,
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    @SerialName("total_tokens_30d") val totalTokens30d: Long = 0L,
    @SerialName("total_tokens_365d") val totalTokens365d: Long = 0L,
    @SerialName("peak_day_tokens") val peakDayTokens: Long = 0L,
    @SerialName("current_streak_days") val currentStreakDays: Int = 0,
    @SerialName("longest_streak_days") val longestStreakDays: Int = 0,
    @SerialName("active_days_30d") val activeDays30d: Int = 0,
    @SerialName("requests_30d") val requests30d: Long = 0L,
    @SerialName("failed_requests_30d") val failedRequests30d: Long = 0L,
    @SerialName("reported_tokens_30d") val reportedTokens30d: Long = 0L,
    @SerialName("estimated_tokens_30d") val estimatedTokens30d: Long = 0L,
    @SerialName("cache_read_tokens_30d") val cacheReadTokens30d: Long = 0L,
    @SerialName("cache_read_observed_input_tokens_30d") val cacheReadObservedInputTokens30d: Long = 0L,
    @SerialName("cache_read_rate_30d") val cacheReadRate30d: Double? = null,
    @SerialName("providers_30d") val providers30d: List<ProviderUsageWire> = emptyList(),
    @SerialName("model_days_30d") val modelDays30d: List<ModelDayUsageWire> = emptyList(),
    val days: List<DailyUsageWire> = emptyList(),
    @SerialName("updated_at") val updatedAt: String? = null,
    // Legacy aliases in case a mock fixture sends old names:
    @SerialName("tokens_30d") val legacyTokens30d: Long = 0L,
    @SerialName("tokens_365d") val legacyTokens365d: Long = 0L,
    @SerialName("cache_read_rate") val legacyCacheReadRate: Double? = null,
    @SerialName("active_streak_days") val legacyActiveStreakDays: Int = 0,
    @SerialName("daily") val legacyDaily: List<DailyUsageWire> = emptyList(),
) {
    val tokens30d: Long get() = if (totalTokens30d > 0L) totalTokens30d else legacyTokens30d
    val tokens365d: Long get() = if (totalTokens365d > 0L) totalTokens365d else legacyTokens365d
    val activeStreakDays: Int get() = if (currentStreakDays > 0) currentStreakDays else legacyActiveStreakDays
    val cacheReadRate: Double get() = cacheReadRate30d ?: legacyCacheReadRate ?: 0.0
    val daily: List<DailyUsageWire> get() = days.ifEmpty { legacyDaily }
}

// ==================== Mobile Devices ====================

@Serializable
data class MobileDeviceWire(
    @SerialName("device_id") val deviceId: String,
    val name: String = "",
    val platform: String = "",
    val model: String = "",
    @SerialName("created_at") val createdAt: Long = 0L,
    @SerialName("last_seen_at") val lastSeenAt: Long = 0L,
    @SerialName("revoked_at") val revokedAt: Long? = null,
)

@Serializable
data class PendingPairWire(
    @SerialName("pair_id") val pairId: String,
    val label: String = "",
    @SerialName("created_at") val createdAt: Long = 0L,
    @SerialName("expires_at") val expiresAt: Long = 0L,
)

@Serializable
data class MobileDevicesSnapshotWire(
    val devices: List<MobileDeviceWire> = emptyList(),
    @SerialName("pending_pairs") val pendingPairs: List<PendingPairWire> = emptyList(),
    @SerialName("lan_urls") val lanUrls: List<String> = emptyList(),
    @SerialName("listening_host") val listeningHost: String = "",
    @SerialName("listening_port") val listeningPort: Int = 0,
    @SerialName("lan_reachable") val lanReachable: Boolean = false,
    @SerialName("gateway_id") val gatewayId: String = "",
    @SerialName("gateway_name") val gatewayName: String = "",
    val changed: Boolean = false,
    @SerialName("requires_restart") val requiresRestart: Boolean = false,
)

@Serializable
data class StartMobilePairResponse(
    @SerialName("pair_id") val pairId: String,
    val label: String = "",
    @SerialName("created_at") val createdAt: Long = 0L,
    @SerialName("expires_at") val expiresAt: Long = 0L,
    val urls: List<String> = emptyList(),
    @SerialName("pairing_code") val pairingCode: String = "",
    @SerialName("pairing_uri") val pairingUri: String = "",
    @SerialName("listening_host") val listeningHost: String = "",
    @SerialName("listening_port") val listeningPort: Int = 0,
    @SerialName("lan_reachable") val lanReachable: Boolean = false,
    @SerialName("gateway_id") val gatewayId: String = "",
    @SerialName("gateway_name") val gatewayName: String = "",
)

// ==================== Settings Root ====================

@Serializable
data class SettingsPayloadWire(
    val agent: JsonObject? = null,
    @SerialName("model_presets") val modelPresets: List<ModelPresetWire> = emptyList(),
    @SerialName("model_call_order") val modelCallOrder: List<String> = emptyList(),
    @SerialName("model_call_order_editable") val modelCallOrderEditable: Boolean = false,
    @SerialName("image_fallback_configured") val imageFallbackConfigured: Boolean = false,
    @SerialName("model_configuration_migratable") val modelConfigurationMigratable: Boolean = false,
    val providers: JsonElement? = null,
    val web: WebSettingsWire? = null,
    @SerialName("web_search") val webSearch: JsonObject? = null,
    @SerialName("image_generation") val imageGeneration: JsonObject? = null,
    val transcription: JsonObject? = null,
    val observability: ObservabilityWire? = null,
    val runtime: JsonObject? = null,
    @SerialName("runtime_config") val runtimeConfig: JsonObject? = null,
    val advanced: AdvancedSettingsWire? = null,
    val usage: UsageSnapshotWire? = null,
    @SerialName("version") val versionRaw: JsonElement? = null,
    val environment: EnvironmentInfoWire? = null,
    val docs: DocsInfoWire? = null,
    @SerialName("requires_restart") val requiresRestart: Boolean = false,
    @SerialName("restart_required_sections") val restartRequiredSections: List<String> = emptyList(),
    @SerialName("restart_required_reasons") val restartRequiredReasons: List<String> = emptyList(),
) {
    val versionInfo: VersionInfoWire?
        get() = when (val v = versionRaw) {
            is JsonObject -> runCatching { ProtocolJson.decodeFromJsonElement(VersionInfoWire.serializer(), v) }.getOrNull()
            is JsonPrimitive -> v.contentOrNull?.takeIf { it.isNotBlank() && it != "null" }?.let { VersionInfoWire(current = it) }
            else -> null
        }

    val version: String?
        get() = versionInfo?.formatted?.ifBlank { null }

    fun parsedAgent(): AgentSettingsWire? =
        agent?.let { runCatching { ProtocolJson.decodeFromJsonElement(AgentSettingsWire.serializer(), it) }.getOrNull() }

    fun parsedWebSearch(): WebSearchSettingsWire? =
        webSearch?.let { runCatching { ProtocolJson.decodeFromJsonElement(WebSearchSettingsWire.serializer(), it) }.getOrNull() }

    fun parsedImageGeneration(): ImageGenerationSettingsWire? =
        imageGeneration?.let { runCatching { ProtocolJson.decodeFromJsonElement(ImageGenerationSettingsWire.serializer(), it) }.getOrNull() }

    fun parsedTranscription(): TranscriptionSettingsWire? =
        transcription?.let { runCatching { ProtocolJson.decodeFromJsonElement(TranscriptionSettingsWire.serializer(), it) }.getOrNull() }

    fun parsedRuntime(): RuntimeInfoWire? =
        runtime?.let { runCatching { ProtocolJson.decodeFromJsonElement(RuntimeInfoWire.serializer(), it) }.getOrNull() }

    fun parsedProviders(): List<ProviderSummaryWire> {
        val el = providers ?: return emptyList()
        return when (el) {
            is JsonArray -> el.mapNotNull { item ->
                runCatching { ProtocolJson.decodeFromJsonElement(ProviderSummaryWire.serializer(), item) }.getOrNull()
            }
            is JsonObject -> el.entries.mapNotNull { (key, value) ->
                runCatching {
                    val decoded = ProtocolJson.decodeFromJsonElement(ProviderSummaryWire.serializer(), value)
                    if (decoded.name.isBlank()) decoded.copy(name = key) else decoded
                }.getOrNull()
            }
            else -> emptyList()
        }
    }

    fun runtimeString(path: String): String =
        (runtimeConfig?.get(path) as? JsonPrimitive)?.contentOrNull.orEmpty()

    fun runtimeBoolean(path: String, default: Boolean = false): Boolean =
        (runtimeConfig?.get(path) as? JsonPrimitive)?.booleanOrNull ?: default

    fun runtimeInt(path: String): Int? =
        (runtimeConfig?.get(path) as? JsonPrimitive)?.intOrNull

    fun runtimeStringList(path: String): List<String> =
        (runtimeConfig?.get(path) as? JsonArray)?.mapNotNull { (it as? JsonPrimitive)?.contentOrNull }.orEmpty()
}
