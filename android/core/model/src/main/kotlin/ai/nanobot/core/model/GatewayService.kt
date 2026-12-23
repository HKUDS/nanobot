package ai.nanobot.core.model

import ai.nanobot.core.protocol.*
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject

enum class ConnectionStatus { IDLE, CONNECTING, OPEN, RECONNECTING, OFFLINE, REVOKED }

enum class AttachmentValidationError {
    TOO_MANY_FILES,
    FILE_TOO_LARGE,
    VIDEO_TOO_LARGE,
    TOTAL_TOO_LARGE,
    UPLOAD_UNAVAILABLE,
    UPLOAD_FAILED,
}

class AttachmentValidationException(
    val error: AttachmentValidationError,
    message: String = error.name,
) : IllegalArgumentException(message)

data class DraftAttachment(
    val name: String,
    val mimeType: String,
    val bytes: ByteArray,
    val localUri: String? = null,
) {
    val isImage: Boolean get() = mimeType.startsWith("image/", ignoreCase = true)
    val isVideo: Boolean get() = mimeType.startsWith("video/", ignoreCase = true)
    val sizeBytes: Long get() = bytes.size.toLong()
}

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
    fun reconnectNow()

    fun mediaUrl(relativeOrAbsolute: String): String
    fun backgroundImageUrl(): String

    // --- Chat & Sessions ---
    suspend fun fetchSessions(archived: Boolean? = null): List<ChatSummaryWire>
    suspend fun searchSessions(
        query: String,
        chatIds: List<String>,
        mode: String? = null,
        messageCursor: String? = null,
        channelCursor: String? = null,
    ): SessionSearchResponse
    suspend fun fetchThread(
        sessionKey: String,
        limit: Int = 80,
        before: String? = null,
        after: String? = null,
    ): ThreadResponse
    suspend fun fetchTraceDetail(sessionKey: String, ref: String): TraceDetailResponseWire
    suspend fun fetchPrompts(sessionKey: String): PromptIndexResponse
    suspend fun fetchContext(sessionKey: String): ContextInspectionWire
    suspend fun fetchFilePreview(sessionKey: String, path: String): FilePreviewPayload
    suspend fun fetchSidebarState(): SidebarStatePayload
    suspend fun updateSidebarState(state: SidebarStatePayload): SidebarStatePayload
    suspend fun archiveSessions(keys: List<String>, archived: Boolean)
    suspend fun deleteSession(
        key: String,
        confirmedAutomationIds: List<String> = emptyList(),
    ): SessionDeleteResultWire
    suspend fun createChat(workspaceScope: WorkspaceScopePayload? = null): String
    suspend fun createTemporaryChat(): String
    suspend fun forkChat(sourceChatId: String, beforeUserIndex: Int, title: String? = null): String
    fun discardTemporaryChat(chatId: String)
    fun attachChat(chatId: String)
    fun setWorkspaceScope(chatId: String, scope: WorkspaceScopePayload)
    fun updateActiveDialogue(
        key: String,
        viewed: Boolean? = null,
        unread: Boolean? = null,
        queued: Boolean? = null,
        pinned: Boolean? = null,
    )
    suspend fun sendChatMessage(
        chatId: String,
        content: String,
        turnId: String,
        attachments: List<DraftAttachment> = emptyList(),
        quotedContext: String? = null,
        intent: String? = null,
        userShell: Boolean = false,
        modelOptions: SessionModelOptionsWire? = null,
        workspaceScope: WorkspaceScopePayload? = null,
        locale: String? = null,
        cliApps: List<CliAppAttachmentWire> = emptyList(),
        mcpPresets: List<McpPresetAttachmentWire> = emptyList(),
        sessionMentions: List<SessionMentionWire> = emptyList(),
    )
    suspend fun sendSystemCommand(
        chatId: String,
        command: String,
        timeoutMs: Long = 8_000L,
    ): InboundEvent.AgentMessage?
    suspend fun editMessage(chatId: String, text: String, turnId: String, sourceId: String)
    suspend fun recoveryAction(action: String, chatId: String, recoveryId: String)
    fun stopTurn(chatId: String)

    // --- Subagents ---
    suspend fun fetchSubagentTasks(sessionKey: String): List<SubagentTaskWire>
    suspend fun fetchSubagentThread(sessionKey: String, taskId: String): ThreadResponse
    suspend fun fetchSubagentTraceDetail(sessionKey: String, taskId: String, ref: String): TraceDetailResponseWire
    suspend fun promoteSubagentTask(sessionKey: String, taskId: String): PromotedSubagentResponse
    suspend fun cancelSubagentTask(sessionKey: String, taskId: String): SubagentTaskWire

    // --- Commands & Workspaces ---
    suspend fun fetchCommands(): List<SlashCommandWire>
    suspend fun fetchWorkspaces(): WorkspacesPayload
    suspend fun fetchWorkspaceDirectories(
        path: String,
        query: String = "",
        showHidden: Boolean = false,
        allowPartial: Boolean = false,
    ): WorkspaceDirectoriesPayload
    suspend fun setWorkspaceFavorite(path: String, pinned: Boolean): List<ProjectDirectoryWire>
    suspend fun resolveWorkspaceProject(path: String): ProjectDirectoryWire

    // --- Extensions (CLI Apps, MCP, Skills, Channels) ---
    suspend fun fetchCliApps(installedOnly: Boolean = false): List<CliAppWire>
    suspend fun cliAppAction(action: String, name: String): List<CliAppWire>
    suspend fun fetchMcpPresets(): List<McpPresetWire>
    suspend fun mcpAction(action: String, name: String, values: Map<String, JsonElement> = emptyMap()): List<McpPresetWire>
    suspend fun updateMcpTools(name: String, enabledTools: List<String>): List<McpPresetWire>
    suspend fun addCustomMcp(values: Map<String, JsonElement>): List<McpPresetWire>
    suspend fun importMcpJson(configJson: String): List<McpPresetWire>
    suspend fun startMcpOAuth(name: String, reset: Boolean = false, values: Map<String, String> = emptyMap()): McpOAuthFlowWire
    suspend fun fetchMcpOAuthStatus(flowId: String): McpOAuthFlowWire
    suspend fun completeMcpOAuth(flowId: String, callbackUrl: String): McpOAuthFlowWire
    suspend fun cancelMcpOAuth(flowId: String): McpOAuthFlowWire
    suspend fun fetchSkills(): List<SkillSummaryWire>
    suspend fun fetchSkillDetail(name: String): SkillDetailWire
    suspend fun setSkillEnabled(name: String, enabled: Boolean): List<SkillSummaryWire>
    suspend fun deleteSkill(name: String): List<SkillSummaryWire>
    suspend fun fetchMarketplace(query: String, provider: String): MarketplaceResponse
    suspend fun fetchMarketplaceTrends(): Map<String, List<Int>>
    suspend fun installMarketplaceSkill(provider: String, source: String, skillId: String, version: String?): List<SkillSummaryWire>
    suspend fun fetchChannels(): List<NanobotFeatureWire>
    suspend fun setChannelEnabled(
        name: String,
        enabled: Boolean,
        instanceId: String? = null,
        installOnly: Boolean = false,
    ): List<NanobotFeatureWire>
    suspend fun configureChannel(
        name: String,
        values: Map<String, String?>,
        enable: Boolean? = null,
        instanceId: String? = null,
    )
    suspend fun validateChannel(
        name: String,
        values: Map<String, String?> = emptyMap(),
        instanceId: String? = null,
    ): ChannelValidationWire
    suspend fun startChannelConnect(channel: String, params: Map<String, JsonElement> = emptyMap()): ChannelConnectWire
    suspend fun pollChannelConnect(channel: String, sessionId: String, params: Map<String, String> = emptyMap()): ChannelConnectWire
    suspend fun cancelChannelConnect(channel: String, sessionId: String): ChannelConnectWire
    suspend fun fetchChannelPairing(): List<ChannelPairingRequestWire>
    suspend fun decideChannelPairing(decision: String, code: String): List<ChannelPairingRequestWire>

    // --- Automations ---
    suspend fun fetchAutomations(): List<AutomationJobWire>
    suspend fun fetchAutomationCounts(): Map<String, Int>
    suspend fun fetchSessionAutomations(sessionKey: String): List<AutomationJobWire>
    suspend fun fetchAutomationChats(id: String): AutomationChatsResponse
    suspend fun changeAutomationChat(id: String, targetId: String, revision: String, message: String): List<AutomationJobWire>
    suspend fun automationAction(action: String, id: String): List<AutomationJobWire>
    suspend fun updateAutomation(
        id: String,
        name: String? = null,
        message: String? = null,
        schedule: AutomationScheduleWire? = null,
    ): List<AutomationJobWire>
    suspend fun fetchAutomationRunResult(id: String, runAtMs: Long, kind: String = "cron"): String?

    // --- Settings, Models, Providers, Usage, Updates, Background, Mobile Devices ---
    suspend fun fetchSettings(): SettingsPayloadWire
    suspend fun fetchUsage(cachedRevision: String? = null): UsageSnapshotWire?
    suspend fun saveModelPreset(payload: Map<String, JsonElement>, isUpdate: Boolean): SettingsPayloadWire
    suspend fun deleteModelPreset(name: String): SettingsPayloadWire
    suspend fun migrateModelConfigurations(): SettingsPayloadWire
    suspend fun updateModelCallOrder(order: List<String>): SettingsPayloadWire
    suspend fun fetchProviderModels(provider: String, refresh: Boolean = false): ProviderModelsResponseWire
    suspend fun fetchAutomaticModelApi(provider: String, model: String, reasoningEffort: String = ""): AutomaticModelApiWire
    suspend fun updateProvider(payload: Map<String, JsonElement>): SettingsPayloadWire
    suspend fun createProvider(payload: Map<String, JsonElement>): SettingsPayloadWire
    suspend fun testProviderConnection(payload: Map<String, JsonElement>): ProviderTestResultWire
    suspend fun loginProviderOAuth(provider: String, remoteBrowser: Boolean = true): ProviderOAuthResponseWire
    suspend fun completeProviderOAuth(
        provider: String,
        flowId: String,
        authorizationResponse: String? = null,
        cancel: Boolean = false,
    ): ProviderOAuthResponseWire
    suspend fun logoutProviderOAuth(provider: String): SettingsPayloadWire
    suspend fun updateCapability(action: String, payload: Map<String, JsonElement>): SettingsPayloadWire
    suspend fun updateRuntimeConfig(values: Map<String, JsonElement>): SettingsPayloadWire
    suspend fun updateNetworkSafety(allowLocalServiceAccess: Boolean, defaultAccessMode: String): SettingsPayloadWire
    suspend fun checkSandbox(): SandboxCheckWire
    suspend fun fetchVersionCheck(channelStatus: Boolean = true): VersionCheckResponseWire
    suspend fun changeUpdateChannel(channel: String, revision: Int): ReleaseStatusWire?
    suspend fun stopGatewayInstance()
    suspend fun fetchBackgroundStyle(): BackgroundStyleWire
    suspend fun updateBackgroundStyle(blur: Int, veil: Int): BackgroundStyleWire
    suspend fun uploadBackgroundImage(attachment: DraftAttachment)
    suspend fun deleteBackgroundImage()
    suspend fun fetchMobileDevices(): MobileDevicesSnapshotWire
    suspend fun startMobilePair(label: String? = null): StartMobilePairResponse
    suspend fun cancelMobilePair(pairId: String)
    suspend fun revokeMobileDevice(deviceId: String)
    suspend fun deleteMobileDevice(deviceId: String)
    suspend fun renameMobileDevice(deviceId: String, name: String)
    suspend fun enableMobileLan(): MobileDevicesSnapshotWire
}
