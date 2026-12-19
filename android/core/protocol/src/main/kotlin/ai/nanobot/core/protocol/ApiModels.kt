package ai.nanobot.core.protocol

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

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
)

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
)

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
)

@Serializable
data class WorkspaceScopePayload(
    @SerialName("access_mode") val accessMode: String? = null,
    @SerialName("project_path") val projectPath: String? = null,
    @SerialName("project_name") val projectName: String? = null,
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
    val archived: Boolean = false,
    val updatedAt: String? = null,
    @SerialName("updated_at") val snakeUpdatedAt: String? = null,
    val createdAt: String? = null,
    @SerialName("created_at") val snakeCreatedAt: String? = null,
    val runStartedAt: String? = null,
    @SerialName("run_started_at") val snakeRunStartedAt: String? = null,
    val recoveryState: JsonElement? = null,
    @SerialName("recovery_state") val snakeRecoveryState: JsonElement? = null,
    val workspaceScope: WorkspaceScopePayload? = null,
    @SerialName("workspace_scope") val snakeWorkspaceScope: WorkspaceScopePayload? = null,
    val handle: SessionHandleWire? = null,
    @SerialName("automation_count") val automationCount: Int = 0,
    val modelName: String? = null,
    @SerialName("model_name") val snakeModelName: String? = null,
) {
    val resolvedChatId: String
        get() = chatId ?: snakeChatId ?: key.removePrefix("websocket:").removePrefix("webui:")
    val resolvedUpdatedAt: String? get() = updatedAt ?: snakeUpdatedAt ?: createdAt ?: snakeCreatedAt
    val resolvedRunStartedAt: String? get() = runStartedAt ?: snakeRunStartedAt
    val resolvedWorkspaceScope: WorkspaceScopePayload? get() = workspaceScope ?: snakeWorkspaceScope
    val resolvedModelName: String? get() = modelName ?: snakeModelName
    val hasRecovery: Boolean get() = recoveryState != null || snakeRecoveryState != null
}

@Serializable
data class SessionsResponse(
    val sessions: List<ChatSummaryWire> = emptyList(),
)

@Serializable
data class SidebarStatePayload(
    @SerialName("schema_version") val schemaVersion: Int? = null,
    @SerialName("pinned_keys") val pinnedKeys: List<String> = emptyList(),
    @SerialName("session_order") val sessionOrder: List<String> = emptyList(),
    @SerialName("title_overrides") val titleOverrides: Map<String, String> = emptyMap(),
    @SerialName("project_name_overrides") val projectNameOverrides: Map<String, String> = emptyMap(),
    @SerialName("tags_by_key") val tagsByKey: Map<String, List<String>> = emptyMap(),
    @SerialName("collapsed_groups") val collapsedGroups: List<String> = emptyList(),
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
)

@Serializable
data class WorkspacesPayload(
    @SerialName("default_access_mode") val defaultAccessMode: String = "default",
    @SerialName("default_scope") val defaultScope: WorkspaceScopePayload = WorkspaceScopePayload(),
    @SerialName("recent_projects") val recentProjects: List<ProjectDirectoryWire> = emptyList(),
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

@Serializable
data class CliAppWire(
    val name: String,
    @SerialName("display_name") val displayName: String? = null,
    val description: String? = null,
    val category: String? = null,
    @SerialName("logo_url") val logoUrl: String? = null,
    @SerialName("brand_color") val brandColor: String? = null,
    val installed: Boolean = false,
    val available: Boolean = false,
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
data class McpFieldWire(
    val key: String? = null,
    val name: String? = null,
    val label: String = "",
    val type: String? = null,
    val secret: Boolean = false,
    val required: Boolean = false,
    val value: String? = null,
    val placeholder: String? = null,
) {
    val resolvedKey: String get() = key ?: name ?: label
}

@Serializable
data class McpPresetWire(
    val name: String,
    @SerialName("display_name") val displayName: String? = null,
    val description: String? = null,
    val category: String? = null,
    @SerialName("logo_url") val logoUrl: String? = null,
    @SerialName("brand_color") val brandColor: String? = null,
    val source: String? = null,
    val transport: String? = null,
    val auth: String? = null,
    val enabled: Boolean = false,
    val installed: Boolean = false,
    val connected: Boolean = false,
    val status: String? = null,
    val error: String? = null,
    @SerialName("oauth_authenticated") val oauthAuthenticated: Boolean = false,
    val fields: List<McpFieldWire> = emptyList(),
    @SerialName("required_fields") val requiredFields: List<McpFieldWire> = emptyList(),
) {
    val allFields: List<McpFieldWire> get() = fields.ifEmpty { requiredFields }
}

@Serializable
data class McpPresetsResponse(
    val presets: List<McpPresetWire> = emptyList(),
    @SerialName("installed_count") val installedCount: Int = 0,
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
data class SkillDetailWire(
    val name: String,
    val description: String = "",
    val source: String = "",
    val enabled: Boolean = true,
    val deletable: Boolean = false,
    val available: Boolean = true,
    @SerialName("unavailable_reason") val unavailableReason: String? = null,
    @SerialName("raw_markdown") val rawMarkdown: String? = null,
)

@Serializable
data class SkillsResponse(
    val skills: List<SkillSummaryWire> = emptyList(),
)

@Serializable
data class MarketplaceSkillWire(
    val id: String = "",
    val name: String,
    val description: String? = null,
    val source: String = "",
    val provider: String = "skills_sh",
    val installs: Long? = null,
    val installed: Boolean = false,
    val version: String? = null,
)

@Serializable
data class MarketplaceResponse(
    val skills: List<MarketplaceSkillWire> = emptyList(),
    @SerialName("install_supported") val installSupported: Boolean = false,
)

@Serializable
data class ChannelFieldWire(
    val key: String = "",
    @SerialName("field") val fieldName: String = "",
    val label: String? = null,
    val kind: String? = null,
    val secret: Boolean = false,
    val required: Boolean = false,
    val placeholder: String? = null,
) {
    val resolvedKey: String get() = fieldName.ifBlank { key }
    val resolvedLabel: String get() = label?.ifBlank { null } ?: resolvedKey
    val isSecret: Boolean get() = secret || kind == "secret"
}

@Serializable
data class ChannelSetupWire(
    val fields: List<ChannelFieldWire> = emptyList(),
)

@Serializable
data class NanobotFeatureWire(
    val name: String,
    @SerialName("display_name") val displayName: String? = null,
    val description: String? = null,
    val type: String? = null,
    @SerialName("settings_visible") val settingsVisible: Boolean? = null,
    val enabled: Boolean = false,
    val installed: Boolean = false,
    val status: String? = null,
    val error: String? = null,
    val config: JsonObject? = null,
    val setup: ChannelSetupWire? = null,
    val fields: List<ChannelFieldWire> = emptyList(),
) {
    val allFields: List<ChannelFieldWire> get() = fields.ifEmpty { setup?.fields.orEmpty() }
}

@Serializable
data class FeaturesResponse(
    val features: List<NanobotFeatureWire> = emptyList(),
    @SerialName("enabled_count") val enabledCount: Int = 0,
)

@Serializable
data class ChannelPairingRequestWire(
    val code: String,
    val channel: String,
    @SerialName("sender_id") val senderId: String = "",
    @SerialName("sender_name") val senderName: String? = null,
)

@Serializable
data class ChannelPairingResponse(
    val requests: List<ChannelPairingRequestWire> = emptyList(),
)

@Serializable
data class AutomationScheduleWire(
    val kind: String? = null,
    @SerialName("at_ms") val atMs: Long? = null,
    @SerialName("every_ms") val everyMs: Long? = null,
    val expr: String? = null,
    val tz: String? = null,
)

@Serializable
data class AutomationJobWire(
    val id: String,
    val name: String = "",
    val kind: String? = null,
    val enabled: Boolean = true,
    val message: String? = null,
    val command: String? = null,
    @SerialName("chat_id") val chatId: String? = null,
    @SerialName("session_key") val sessionKey: String? = null,
    val channel: String? = null,
    val schedule: AutomationScheduleWire? = null,
    @SerialName("last_run_at_ms") val lastRunAtMs: Long? = null,
    @SerialName("next_run_at_ms") val nextRunAtMs: Long? = null,
    @SerialName("last_status") val lastStatus: String? = null,
    @SerialName("last_error") val lastError: String? = null,
)

@Serializable
data class AutomationsResponse(
    val jobs: List<AutomationJobWire> = emptyList(),
)

@Serializable
data class AutomationRunResultResponse(
    val response: String? = null,
)

@Serializable
data class ModelPresetWire(
    val name: String,
    val provider: String = "",
    val model: String = "",
    @SerialName("max_tokens") val maxTokens: Int? = null,
    @SerialName("context_window_tokens") val contextWindowTokens: Int? = null,
    val temperature: Double? = null,
    @SerialName("reasoning_effort") val reasoningEffort: String? = null,
    @SerialName("supports_images") val supportsImages: Boolean = false,
)

@Serializable
data class ProviderSummaryWire(
    val name: String = "",
    val label: String? = null,
    @SerialName("display_name") val displayName: String? = null,
    val configured: Boolean = false,
    @SerialName("has_api_key") val hasApiKey: Boolean = false,
    @SerialName("api_base") val apiBase: String? = null,
    val api: String? = null,
    val oauth: Boolean = false,
    @SerialName("oauth_authenticated") val oauthAuthenticated: Boolean = false,
    @SerialName("use_proxy") val useProxy: Boolean = false,
    val custom: Boolean = false,
) {
    val resolvedLabel: String get() = displayName ?: label ?: name
}

@Serializable
data class DailyUsageWire(
    val date: String,
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    @SerialName("input_tokens") val inputTokens: Long = 0L,
    @SerialName("output_tokens") val outputTokens: Long = 0L,
    @SerialName("cached_tokens") val cachedTokens: Long = 0L,
)

@Serializable
data class ProviderUsageWire(
    val provider: String,
    val model: String? = null,
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    val requests: Long = 0L,
)

@Serializable
data class UsageSnapshotWire(
    @SerialName("total_tokens") val totalTokens: Long = 0L,
    @SerialName("tokens_30d") val tokens30d: Long = 0L,
    @SerialName("tokens_365d") val tokens365d: Long = 0L,
    @SerialName("requests_30d") val requests30d: Long = 0L,
    @SerialName("requests_total") val requestsTotal: Long = 0L,
    @SerialName("cache_read_rate") val cacheReadRate: Double = 0.0,
    @SerialName("active_streak_days") val activeStreakDays: Int = 0,
    @SerialName("active_days_30d") val activeDays30d: Int = 0,
    @SerialName("providers_30d") val providers30d: List<ProviderUsageWire> = emptyList(),
    val daily: List<DailyUsageWire> = emptyList(),
)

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
)

@Serializable
data class StartMobilePairResponse(
    @SerialName("pair_id") val pairId: String,
    @SerialName("expires_at") val expiresAt: Long = 0L,
    val urls: List<String> = emptyList(),
    @SerialName("pairing_code") val pairingCode: String = "",
    @SerialName("pairing_uri") val pairingUri: String = "",
    @SerialName("lan_reachable") val lanReachable: Boolean = false,
)

@Serializable
data class SettingsPayloadWire(
    val agent: JsonObject? = null,
    @SerialName("model_presets") val modelPresets: List<ModelPresetWire> = emptyList(),
    @SerialName("model_call_order") val modelCallOrder: List<String> = emptyList(),
    @SerialName("model_call_order_editable") val modelCallOrderEditable: Boolean = false,
    val providers: JsonElement? = null,
    @SerialName("web_search") val webSearch: JsonObject? = null,
    @SerialName("image_generation") val imageGeneration: JsonObject? = null,
    val transcription: JsonObject? = null,
    val runtime: JsonObject? = null,
    @SerialName("runtime_config") val runtimeConfig: JsonObject? = null,
    val usage: UsageSnapshotWire? = null,
    val version: String? = null,
    @SerialName("requires_restart") val requiresRestart: Boolean = false,
) {
    fun parsedProviders(): List<ProviderSummaryWire> {
        val el = providers ?: return emptyList()
        return when (el) {
            is kotlinx.serialization.json.JsonArray -> el.mapNotNull { item ->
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
}
