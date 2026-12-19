package ai.nanobot.core.model

import ai.nanobot.core.protocol.*
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

enum class ConnectionStatus { IDLE, CONNECTING, OPEN, RECONNECTING, OFFLINE, REVOKED }

data class DraftAttachment(
    val name: String,
    val mimeType: String,
    val bytes: ByteArray,
)

/**
 * Clean port interface separating domain/UI layers from OkHttp transport and storage adapters.
 */
interface GatewayService {
    val status: StateFlow<ConnectionStatus>
    val bootstrap: StateFlow<BootstrapResponse?>
    val events: SharedFlow<InboundEvent>
    val baseUrl: String

    suspend fun connect(profile: GatewayProfile): BootstrapResponse
    fun disconnect()
    fun suspendTransport()
    fun resumeTransport()

    fun mediaUrl(relativeOrAbsolute: String): String

    // --- Chat & Sessions ---
    suspend fun fetchSessions(archived: Boolean? = null): List<ChatSummaryWire>
    suspend fun searchSessions(query: String, chatIds: List<String>): List<SearchMatchWire>
    suspend fun fetchThread(sessionKey: String, limit: Int = 60, before: String? = null): ThreadResponse
    suspend fun fetchTraceDetail(sessionKey: String, ref: String): JsonObject
    suspend fun fetchFilePreview(sessionKey: String, path: String): FilePreviewPayload
    suspend fun fetchSidebarState(): SidebarStatePayload
    suspend fun updateSidebarState(state: SidebarStatePayload): SidebarStatePayload
    suspend fun archiveSessions(keys: List<String>, archived: Boolean)
    suspend fun deleteSession(key: String)
    suspend fun createChat(workspaceScope: WorkspaceScopePayload? = null): String
    suspend fun createTemporaryChat(): String
    suspend fun forkChat(sourceChatId: String, beforeUserIndex: Int, title: String? = null): String
    fun discardTemporaryChat(chatId: String)
    fun attachChat(chatId: String)
    fun setWorkspaceScope(chatId: String, scope: WorkspaceScopePayload)
    suspend fun sendChatMessage(
        chatId: String,
        content: String,
        turnId: String,
        attachments: List<DraftAttachment> = emptyList(),
        quotedContext: String? = null,
        intent: String? = null,
        userShell: Boolean = false,
        modelName: String? = null,
        workspaceScope: WorkspaceScopePayload? = null,
    )
    suspend fun editMessage(chatId: String, text: String, turnId: String, sourceId: String)
    suspend fun recoveryAction(action: String, chatId: String, recoveryId: String)
    fun stopTurn(chatId: String)

    // --- Commands & Workspaces ---
    suspend fun fetchCommands(): List<SlashCommandWire>
    suspend fun fetchWorkspaces(): WorkspacesPayload

    // --- Extensions (CLI Apps, MCP, Skills, Channels) ---
    suspend fun fetchCliApps(): List<CliAppWire>
    suspend fun cliAppAction(action: String, name: String): List<CliAppWire>
    suspend fun fetchMcpPresets(): List<McpPresetWire>
    suspend fun mcpAction(action: String, name: String, values: Map<String, String> = emptyMap()): List<McpPresetWire>
    suspend fun addCustomMcp(values: Map<String, String>): List<McpPresetWire>
    suspend fun importMcpJson(configJson: String): List<McpPresetWire>
    suspend fun fetchSkills(): List<SkillSummaryWire>
    suspend fun fetchSkillDetail(name: String): SkillDetailWire
    suspend fun setSkillEnabled(name: String, enabled: Boolean): List<SkillSummaryWire>
    suspend fun deleteSkill(name: String): List<SkillSummaryWire>
    suspend fun fetchMarketplace(query: String, provider: String): MarketplaceResponse
    suspend fun installMarketplaceSkill(provider: String, source: String, skill: String, version: String?): List<SkillSummaryWire>
    suspend fun fetchChannels(): List<NanobotFeatureWire>
    suspend fun setChannelEnabled(name: String, enabled: Boolean): List<NanobotFeatureWire>
    suspend fun configureChannel(name: String, values: Map<String, String?>, enable: Boolean? = null)
    suspend fun fetchChannelPairing(): List<ChannelPairingRequestWire>
    suspend fun decideChannelPairing(decision: String, code: String): List<ChannelPairingRequestWire>

    // --- Automations ---
    suspend fun fetchAutomations(): List<AutomationJobWire>
    suspend fun automationAction(action: String, id: String): List<AutomationJobWire>
    suspend fun updateAutomation(id: String, name: String?, message: String?, cronExpr: String?): List<AutomationJobWire>
    suspend fun fetchAutomationRunResult(id: String, runAtMs: Long, kind: String = "cron"): String?

    // --- Settings, Models, Usage, Mobile Devices ---
    suspend fun fetchSettings(): SettingsPayloadWire
    suspend fun fetchUsage(): UsageSnapshotWire
    suspend fun saveModelPreset(payload: Map<String, JsonElement>, isUpdate: Boolean): SettingsPayloadWire
    suspend fun deleteModelPreset(name: String): SettingsPayloadWire
    suspend fun updateModelCallOrder(order: List<String>): SettingsPayloadWire
    suspend fun updateProvider(payload: Map<String, JsonElement>): SettingsPayloadWire
    suspend fun updateCapability(action: String, payload: Map<String, JsonElement>): SettingsPayloadWire
    suspend fun updateRuntimeConfig(values: Map<String, JsonElement>): SettingsPayloadWire
    suspend fun fetchMobileDevices(): MobileDevicesSnapshotWire
    suspend fun startMobilePair(): StartMobilePairResponse
    suspend fun revokeMobileDevice(deviceId: String)
    suspend fun deleteMobileDevice(deviceId: String)
    suspend fun enableMobileLan(): MobileDevicesSnapshotWire
}
