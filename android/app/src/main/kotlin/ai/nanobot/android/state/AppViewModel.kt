package ai.nanobot.android.state

import ai.nanobot.core.design.ToastItem
import ai.nanobot.core.design.ToastTone
import ai.nanobot.core.gateway.AppPreferences
import ai.nanobot.core.gateway.DeviceRevokedException
import ai.nanobot.core.gateway.LanPairingClient
import ai.nanobot.core.gateway.LiveGatewayService
import ai.nanobot.core.gateway.ProfileStore
import ai.nanobot.core.model.*
import ai.nanobot.core.protocol.*
import android.app.Application
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import java.util.UUID

enum class RootTab { TOPICS, APPS, AUTOMATIONS }
enum class ExtensionsSection { TOOLS, SKILLS, CHANNELS }
enum class OverlaySurface { NONE, CHAT, SETTINGS }
enum class SettingsSubpage { HOME, APPEARANCE, USAGE, NOTIFICATIONS, MODELS, CAPABILITIES, SYSTEM, MOBILE_DEVICES, ABOUT }

data class ChatUiState(
    val chatId: String? = null,
    val sessionKey: String? = null,
    val title: String = "",
    val isTemporary: Boolean = false,
    val loading: Boolean = false,
    val transcript: TranscriptState = TranscriptState(),
    val beforeCursor: String? = null,
    val hasMoreBefore: Boolean = false,
    val draftText: String = "",
    val draftAttachments: List<DraftAttachment> = emptyList(),
    val quotedText: String? = null,
    val editingTurnId: String? = null,
    val selectedModel: String? = null,
    val workspaceScope: WorkspaceScopePayload? = null,
    val filePreview: FilePreviewPayload? = null,
    val traceDetailText: String? = null,
)

data class AdminUiState(
    val cliApps: List<CliAppWire> = emptyList(),
    val mcpPresets: List<McpPresetWire> = emptyList(),
    val skills: List<SkillSummaryWire> = emptyList(),
    val selectedSkillDetail: SkillDetailWire? = null,
    val marketplaceSkills: List<MarketplaceSkillWire> = emptyList(),
    val marketplaceInstallSupported: Boolean = false,
    val channels: List<NanobotFeatureWire> = emptyList(),
    val channelPairing: List<ChannelPairingRequestWire> = emptyList(),
    val automations: List<AutomationJobWire> = emptyList(),
    val automationOutput: Pair<String, String>? = null,
    val settings: SettingsPayloadWire? = null,
    val usage: UsageSnapshotWire? = null,
    val mobileDevices: MobileDevicesSnapshotWire? = null,
    val pairInvite: StartMobilePairResponse? = null,
    val appsLoading: Boolean = false,
    val busyKey: String? = null,
)

data class AppUiState(
    val initialized: Boolean = false,
    val profiles: List<GatewayProfile> = emptyList(),
    val activeProfileId: String? = null,
    val showGatewayManager: Boolean = false,
    val pendingDeepLinkCode: String? = null,
    val connectionStatus: ConnectionStatus = ConnectionStatus.IDLE,
    val bootstrap: BootstrapResponse? = null,
    val rootTab: RootTab = RootTab.TOPICS,
    val extensionsSection: ExtensionsSection = ExtensionsSection.TOOLS,
    val overlay: OverlaySurface = OverlaySurface.NONE,
    val settingsSubpage: SettingsSubpage = SettingsSubpage.HOME,
    val searchSheetOpen: Boolean = false,
    val preferences: AppPreferences = AppPreferences(),
    // Topics
    val openSessions: List<ChatSummaryWire> = emptyList(),
    val archivedSessions: List<ChatSummaryWire> = emptyList(),
    val sidebarState: SidebarStatePayload = SidebarStatePayload(),
    val activeDialogues: List<ActiveDialogueWire> = emptyList(),
    val sessionsLoading: Boolean = false,
    val searchResults: List<SearchMatchWire> = emptyList(),
    val searching: Boolean = false,
    // Reference data
    val commands: List<SlashCommandWire> = emptyList(),
    val workspaces: WorkspacesPayload? = null,
    val defaultModelName: String? = null,
    // Sub-states
    val chat: ChatUiState = ChatUiState(),
    val admin: AdminUiState = AdminUiState(),
    val toast: ToastItem? = null,
) {
    val activeProfile: GatewayProfile?
        get() = profiles.firstOrNull { it.id == activeProfileId } ?: profiles.firstOrNull()

    val showConnectScreen: Boolean
        get() = initialized && (profiles.isEmpty() || showGatewayManager)

    fun buildTopicCatalog(generalLabel: String): TopicCatalog = TopicCatalog.build(
        openSessions = openSessions,
        archivedSessions = archivedSessions,
        sidebarState = sidebarState,
        activeDialogues = activeDialogues,
        generalLabel = generalLabel,
    )
}

class AppViewModel(application: Application) : AndroidViewModel(application) {
    private val store = ProfileStore(application)
    val gateway: GatewayService = LiveGatewayService()

    private val _state = MutableStateFlow(AppUiState())
    val state: StateFlow<AppUiState> = _state.asStateFlow()

    private var toastJob: Job? = null

    init {
        val savedProfiles = store.loadProfiles()
        val savedActiveId = store.loadActiveProfileId()
        val savedPrefs = store.loadPreferences()
        _state.update {
            it.copy(
                initialized = true,
                profiles = savedProfiles,
                activeProfileId = savedActiveId ?: savedProfiles.firstOrNull()?.id,
                preferences = savedPrefs,
            )
        }

        // Observe connection status & bootstrap
        viewModelScope.launch {
            gateway.status.collect { status ->
                _state.update { it.copy(connectionStatus = status) }
                if (status == ConnectionStatus.OPEN) {
                    refreshWorkspaceData()
                }
            }
        }
        viewModelScope.launch {
            gateway.bootstrap.collect { boot ->
                _state.update {
                    it.copy(
                        bootstrap = boot,
                        defaultModelName = boot?.modelName ?: it.defaultModelName,
                    )
                }
            }
        }
        viewModelScope.launch {
            gateway.events.collect { ev -> routeInboundEvent(ev) }
        }

        // Auto-connect saved active profile
        _state.value.activeProfile?.let { connectToProfile(it) }
    }

    override fun onCleared() {
        gateway.disconnect()
        super.onCleared()
    }

    fun onAppForeground() = gateway.resumeTransport()
    fun onAppBackground() = gateway.suspendTransport()

    fun handleIncomingDeepLink(uriOrCode: String) {
        if (uriOrCode.isBlank()) return
        _state.update { it.copy(pendingDeepLinkCode = uriOrCode, showGatewayManager = true) }
        pairWithCode(uriOrCode, overrideHost = null)
    }

    fun clearPendingDeepLink() {
        _state.update { it.copy(pendingDeepLinkCode = null) }
    }

    fun showToast(message: String, tone: ToastTone = ToastTone.INFO) {
        val item = ToastItem(id = UUID.randomUUID().toString(), message = message, tone = tone)
        _state.update { it.copy(toast = item) }
        toastJob?.cancel()
        toastJob = viewModelScope.launch {
            delay(3600)
            _state.update { st -> if (st.toast?.id == item.id) st.copy(toast = null) else st }
        }
    }

    fun dismissToast() {
        toastJob?.cancel()
        _state.update { it.copy(toast = null) }
    }

    // ==================== Navigation ====================

    fun selectRootTab(tab: RootTab) {
        _state.update { it.copy(rootTab = tab, overlay = OverlaySurface.NONE) }
        if (tab == RootTab.APPS && _state.value.admin.cliApps.isEmpty()) refreshAppsHub()
        if (tab == RootTab.AUTOMATIONS && _state.value.admin.automations.isEmpty()) refreshAutomations()
    }

    fun openExtensions(section: ExtensionsSection) {
        _state.update {
            it.copy(
                rootTab = RootTab.APPS,
                extensionsSection = section,
                overlay = OverlaySurface.NONE,
            )
        }
        val admin = _state.value.admin
        val needsRefresh = when (section) {
            ExtensionsSection.TOOLS -> admin.cliApps.isEmpty() && admin.mcpPresets.isEmpty()
            ExtensionsSection.SKILLS -> admin.skills.isEmpty()
            ExtensionsSection.CHANNELS -> admin.channels.isEmpty()
        }
        if (needsRefresh) {
            refreshAppsHub()
        }
    }

    fun setExtensionsSection(section: ExtensionsSection) {
        _state.update { it.copy(extensionsSection = section) }
    }

    fun openSearchSheet(open: Boolean) {
        _state.update { it.copy(searchSheetOpen = open) }
        if (!open) {
            _state.update { it.copy(searchResults = emptyList(), searching = false) }
        }
    }

    fun returnToHomeOrChat() {
        val st = _state.value
        if (st.chat.chatId != null && st.overlay != OverlaySurface.CHAT) {
            _state.update { it.copy(overlay = OverlaySurface.CHAT) }
        } else {
            _state.update { it.copy(rootTab = RootTab.TOPICS, overlay = OverlaySurface.NONE) }
        }
    }

    fun openHome() {
        val chat = _state.value.chat
        if (_state.value.overlay == OverlaySurface.CHAT && chat.isTemporary && !chat.chatId.isNullOrBlank()) {
            gateway.discardTemporaryChat(chat.chatId)
        }
        _state.update { it.copy(rootTab = RootTab.TOPICS, overlay = OverlaySurface.NONE) }
    }

    fun toggleQuickTheme(currentlyDark: Boolean) {
        updatePreferences { it.copy(themeMode = if (currentlyDark) "light" else "dark") }
    }

    fun toggleQuickLocale(currentlyZh: Boolean) {
        updatePreferences { it.copy(locale = if (currentlyZh) "en" else "zh-CN") }
    }

    fun sendFromHomeComposer() {
        val current = _state.value.chat
        if (current.draftText.trim().isEmpty() && current.draftAttachments.isEmpty()) return
        _state.update {
            it.copy(
                overlay = OverlaySurface.CHAT,
                chat = it.chat.copy(
                    chatId = null,
                    sessionKey = null,
                    title = "",
                    transcript = TranscriptState(),
                    selectedModel = it.chat.selectedModel ?: it.defaultModelName,
                    workspaceScope = it.chat.workspaceScope ?: it.workspaces?.defaultScope,
                ),
            )
        }
        sendCurrentDraft()
    }

    fun openSettings(subpage: SettingsSubpage = SettingsSubpage.HOME) {
        _state.update { it.copy(overlay = OverlaySurface.SETTINGS, settingsSubpage = subpage) }
        refreshSettingsAll()
    }

    fun setSettingsSubpage(subpage: SettingsSubpage) {
        _state.update { it.copy(settingsSubpage = subpage) }
        if (subpage == SettingsSubpage.MOBILE_DEVICES) refreshMobileDevices()
        if (subpage == SettingsSubpage.USAGE) refreshUsage()
    }

    fun openGatewayManager(open: Boolean) {
        _state.update { it.copy(showGatewayManager = open) }
    }

    fun handleSystemBack(): Boolean {
        val s = _state.value
        if (s.searchSheetOpen) {
            openSearchSheet(false)
            return true
        }
        if (s.showGatewayManager && s.profiles.isNotEmpty()) {
            _state.update { it.copy(showGatewayManager = false) }
            return true
        }
        if (s.chat.filePreview != null) {
            _state.update { it.copy(chat = it.chat.copy(filePreview = null)) }
            return true
        }
        if (s.overlay == OverlaySurface.SETTINGS) {
            if (s.settingsSubpage != SettingsSubpage.HOME) {
                _state.update { it.copy(settingsSubpage = SettingsSubpage.HOME) }
            } else {
                _state.update { it.copy(overlay = OverlaySurface.NONE) }
            }
            return true
        }
        if (s.overlay == OverlaySurface.CHAT) {
            closeChat()
            return true
        }
        if (s.rootTab != RootTab.TOPICS) {
            _state.update { it.copy(rootTab = RootTab.TOPICS) }
            return true
        }
        return false
    }

    fun updatePreferences(transform: (AppPreferences) -> AppPreferences) {
        val next = transform(_state.value.preferences)
        store.savePreferences(next)
        _state.update { it.copy(preferences = next) }
    }

    // ==================== Pairing & Profiles ====================

    fun pairWithCode(rawCodeOrUri: String, overrideHost: String?, onError: (String) -> Unit = {}) {
        viewModelScope.launch {
            try {
                val profile = LanPairingClient.redeem(rawCodeOrUri, overrideHost)
                saveAndConnectProfile(profile)
                _state.update { it.copy(showGatewayManager = false, pendingDeepLinkCode = null) }
                showToast("Connected to ${profile.name}", ToastTone.SUCCESS)
            } catch (e: Exception) {
                val msg = e.message ?: "Pairing failed"
                onError(msg)
                showToast(msg, ToastTone.ERROR)
            }
        }
    }

    fun connectManual(url: String, secret: String, name: String?, onError: (String) -> Unit = {}) {
        viewModelScope.launch {
            try {
                val profile = LanPairingClient.verifyManualProfile(url, secret, name)
                saveAndConnectProfile(profile)
                _state.update { it.copy(showGatewayManager = false) }
                showToast("Connected to ${profile.name}", ToastTone.SUCCESS)
            } catch (e: Exception) {
                val msg = e.message ?: "Connection failed"
                onError(msg)
                showToast(msg, ToastTone.ERROR)
            }
        }
    }

    private fun saveAndConnectProfile(profile: GatewayProfile) {
        val existing = _state.value.profiles.filterNot { it.baseUrl == profile.baseUrl && it.deviceId == profile.deviceId }
        val updated = listOf(profile) + existing
        store.saveProfiles(updated)
        store.saveActiveProfileId(profile.id)
        _state.update { it.copy(profiles = updated, activeProfileId = profile.id) }
        connectToProfile(profile)
    }

    fun connectToProfile(profile: GatewayProfile) {
        store.saveActiveProfileId(profile.id)
        _state.update {
            it.copy(
                activeProfileId = profile.id,
                showGatewayManager = false,
                openSessions = emptyList(),
                archivedSessions = emptyList(),
                overlay = OverlaySurface.NONE,
            )
        }
        viewModelScope.launch {
            try {
                gateway.connect(profile)
            } catch (_: DeviceRevokedException) {
                showToast("Device revoked by gateway", ToastTone.ERROR)
            } catch (e: Exception) {
                showToast(e.message ?: "Could not reach ${profile.name}", ToastTone.ERROR)
            }
        }
    }

    fun removeProfile(profileId: String) {
        val remaining = _state.value.profiles.filterNot { it.id == profileId }
        store.saveProfiles(remaining)
        val wasActive = _state.value.activeProfileId == profileId
        val nextActive = if (wasActive) remaining.firstOrNull() else _state.value.activeProfile
        store.saveActiveProfileId(nextActive?.id)
        _state.update { it.copy(profiles = remaining, activeProfileId = nextActive?.id) }
        if (wasActive) {
            gateway.disconnect()
            if (nextActive != null) connectToProfile(nextActive)
        }
    }

    // ==================== Inbound Event Router ====================

    private fun routeInboundEvent(event: InboundEvent) {
        when (event) {
            is InboundEvent.ActiveDialogues -> {
                _state.update { it.copy(activeDialogues = event.rows) }
            }
            is InboundEvent.SidebarStateUpdated -> {
                _state.update { it.copy(sidebarState = event.state) }
            }
            is InboundEvent.SessionsChanged -> refreshSessions()
            is InboundEvent.SessionUpdated -> refreshSessions()
            is InboundEvent.RuntimeModelUpdated -> {
                _state.update { it.copy(defaultModelName = event.modelName) }
            }
            is InboundEvent.HistoryInvalidated -> {
                val activeId = _state.value.chat.chatId
                if (activeId != null && (event.chatId == activeId || _state.value.chat.sessionKey?.endsWith(event.chatId) == true)) {
                    reloadActiveThread()
                }
            }
            else -> Unit
        }

        // Route chat-scoped events to active ChatUiState
        val activeChatId = _state.value.chat.chatId
        val activeKey = _state.value.chat.sessionKey
        val evChat = event.chatId
        if (activeChatId != null && evChat != null && (evChat == activeChatId || activeKey == evChat || activeKey?.endsWith(":$evChat") == true)) {
            _state.update { st ->
                val nextTranscript = st.chat.transcript.applyEvent(event)
                st.copy(chat = st.chat.copy(transcript = nextTranscript))
            }
        }
    }

    // ==================== Workspace & Sessions ====================

    fun refreshWorkspaceData() {
        refreshSessions()
        refreshReferenceData()
        refreshAppsHub()
        refreshAutomations()
        refreshSettingsAll()
    }

    fun refreshSessions() {
        viewModelScope.launch {
            _state.update { it.copy(sessionsLoading = true) }
            try {
                val open = gateway.fetchSessions(archived = false)
                val archived = gateway.fetchSessions(archived = true)
                val sidebar = runCatching { gateway.fetchSidebarState() }.getOrDefault(_state.value.sidebarState)
                _state.update {
                    it.copy(
                        openSessions = open,
                        archivedSessions = archived,
                        sidebarState = sidebar,
                        sessionsLoading = false,
                    )
                }
            } catch (_: Exception) {
                _state.update { it.copy(sessionsLoading = false) }
            }
        }
    }

    private fun refreshReferenceData() {
        viewModelScope.launch {
            runCatching { gateway.fetchCommands() }.onSuccess { cmds ->
                _state.update { it.copy(commands = cmds) }
            }
            runCatching { gateway.fetchWorkspaces() }.onSuccess { ws ->
                _state.update { it.copy(workspaces = ws) }
            }
        }
    }

    fun searchMessages(query: String) {
        val q = query.trim()
        if (q.isEmpty()) {
            _state.update { it.copy(searchResults = emptyList(), searching = false) }
            return
        }
        viewModelScope.launch {
            _state.update { it.copy(searching = true) }
            try {
                val ids = _state.value.openSessions.map { it.key }
                val hits = gateway.searchSessions(q, ids)
                _state.update { it.copy(searchResults = hits, searching = false) }
            } catch (_: Exception) {
                _state.update { it.copy(searchResults = emptyList(), searching = false) }
            }
        }
    }

    fun togglePin(topicKey: String) {
        viewModelScope.launch {
            val prev = _state.value.sidebarState
            val pinned = prev.pinnedKeys.toMutableList()
            if (pinned.contains(topicKey)) pinned.remove(topicKey) else pinned.add(0, topicKey)
            val next = prev.copy(pinnedKeys = pinned)
            _state.update { it.copy(sidebarState = next) }
            runCatching { gateway.updateSidebarState(next) }.onFailure {
                _state.update { st -> st.copy(sidebarState = prev) }
                showToast(it.message ?: "Failed to update pin", ToastTone.ERROR)
            }
        }
    }

    fun renameTopic(topicKey: String, newTitle: String) {
        val trimmed = newTitle.trim()
        if (trimmed.isEmpty()) return
        viewModelScope.launch {
            val prev = _state.value.sidebarState
            val next = prev.copy(titleOverrides = prev.titleOverrides + (topicKey to trimmed))
            _state.update { it.copy(sidebarState = next) }
            runCatching { gateway.updateSidebarState(next) }.onFailure {
                _state.update { st -> st.copy(sidebarState = prev) }
                showToast(it.message ?: "Failed to rename", ToastTone.ERROR)
            }
        }
    }

    fun archiveTopics(keys: List<String>, archived: Boolean) {
        if (keys.isEmpty()) return
        viewModelScope.launch {
            runCatching { gateway.archiveSessions(keys, archived) }
                .onSuccess { refreshSessions() }
                .onFailure { showToast(it.message ?: "Archive failed", ToastTone.ERROR) }
        }
    }

    fun deleteTopics(keys: List<String>) {
        if (keys.isEmpty()) return
        viewModelScope.launch {
            keys.forEach { key ->
                runCatching { gateway.deleteSession(key) }
                    .onFailure { showToast(it.message ?: "Delete failed", ToastTone.ERROR) }
            }
            if (_state.value.chat.sessionKey in keys) {
                _state.update { it.copy(overlay = OverlaySurface.NONE, chat = ChatUiState()) }
            }
            refreshSessions()
        }
    }

    // ==================== Chat Actions ====================

    fun startBlankChat(temporary: Boolean = false, scope: WorkspaceScopePayload? = null) {
        _state.update {
            it.copy(
                overlay = OverlaySurface.CHAT,
                chat = ChatUiState(
                    isTemporary = temporary,
                    selectedModel = it.defaultModelName,
                    workspaceScope = scope ?: it.workspaces?.defaultScope,
                ),
            )
        }
    }

    fun openTopic(session: ChatSummaryWire, displayTitle: String? = null) {
        val chatId = session.resolvedChatId
        _state.update {
            it.copy(
                overlay = OverlaySurface.CHAT,
                chat = ChatUiState(
                    chatId = chatId,
                    sessionKey = session.key,
                    title = displayTitle ?: session.title ?: chatId,
                    loading = true,
                    selectedModel = session.resolvedModelName ?: it.defaultModelName,
                    workspaceScope = session.resolvedWorkspaceScope ?: it.workspaces?.defaultScope,
                ),
            )
        }
        gateway.attachChat(chatId)
        loadThread(session.key, before = null, prepend = false)
    }

    fun openTopicById(chatIdOrKey: String) {
        val found = _state.value.openSessions.firstOrNull { it.key == chatIdOrKey || it.resolvedChatId == chatIdOrKey }
            ?: _state.value.archivedSessions.firstOrNull { it.key == chatIdOrKey || it.resolvedChatId == chatIdOrKey }
        if (found != null) {
            openTopic(found)
        } else {
            val cleanId = chatIdOrKey.removePrefix("websocket:").removePrefix("webui:")
            _state.update {
                it.copy(
                    overlay = OverlaySurface.CHAT,
                    chat = ChatUiState(chatId = cleanId, sessionKey = chatIdOrKey, title = cleanId, loading = true),
                )
            }
            gateway.attachChat(cleanId)
            loadThread(chatIdOrKey, before = null, prepend = false)
        }
    }

    fun closeChat() {
        val chat = _state.value.chat
        if (chat.isTemporary && !chat.chatId.isNullOrBlank()) {
            gateway.discardTemporaryChat(chat.chatId)
        }
        _state.update { it.copy(overlay = OverlaySurface.NONE) }
    }

    fun reloadActiveThread() {
        val key = _state.value.chat.sessionKey ?: return
        loadThread(key, before = null, prepend = false)
    }

    fun loadOlderMessages() {
        val chat = _state.value.chat
        val key = chat.sessionKey ?: return
        val cursor = chat.beforeCursor ?: return
        if (!chat.hasMoreBefore || chat.loading) return
        loadThread(key, before = cursor, prepend = true)
    }

    private fun loadThread(sessionKey: String, before: String?, prepend: Boolean) {
        viewModelScope.launch {
            _state.update { it.copy(chat = it.chat.copy(loading = true)) }
            try {
                val res = gateway.fetchThread(sessionKey, limit = 80, before = before)
                val parsed = res.events.map { InboundEventParser.parseObject(it) }
                val historyState = TranscriptState.fromHistory(
                    events = parsed,
                    forkBoundaryIndex = res.forkBoundaryEventIndex,
                    activeTurnId = res.activeTurnId,
                )
                _state.update { st ->
                    val mergedTranscript = if (prepend) {
                        val existingIds = st.chat.transcript.rows.map { it.id }.toSet()
                        val olderRows = historyState.rows.filterNot { it.id in existingIds }
                        st.chat.transcript.copy(
                            rows = olderRows + st.chat.transcript.rows,
                            seenPositions = historyState.seenPositions + st.chat.transcript.seenPositions,
                        )
                    } else historyState

                    st.copy(
                        chat = st.chat.copy(
                            loading = false,
                            transcript = mergedTranscript,
                            beforeCursor = res.page?.beforeCursor,
                            hasMoreBefore = res.page?.hasMoreBefore == true,
                            workspaceScope = res.workspaceScope ?: st.chat.workspaceScope,
                        ),
                    )
                }
            } catch (e: Exception) {
                _state.update { it.copy(chat = it.chat.copy(loading = false)) }
                showToast(e.message ?: "Failed to load thread", ToastTone.ERROR)
            }
        }
    }

    fun setDraftText(text: String) {
        _state.update { it.copy(chat = it.chat.copy(draftText = text)) }
    }

    fun addDraftAttachment(att: DraftAttachment) {
        _state.update { it.copy(chat = it.chat.copy(draftAttachments = it.chat.draftAttachments + att)) }
    }

    fun removeDraftAttachment(index: Int) {
        _state.update { st ->
            val list = st.chat.draftAttachments.toMutableList()
            if (index in list.indices) list.removeAt(index)
            st.copy(chat = st.chat.copy(draftAttachments = list))
        }
    }

    fun setQuotedText(quote: String?) {
        _state.update { it.copy(chat = it.chat.copy(quotedText = quote)) }
    }

    fun startEditingMessage(turnId: String, originalText: String) {
        _state.update { it.copy(chat = it.chat.copy(editingTurnId = turnId, draftText = originalText)) }
    }

    fun cancelEditingMessage() {
        _state.update { it.copy(chat = it.chat.copy(editingTurnId = null)) }
    }

    fun toggleTemporaryChat() {
        val chat = _state.value.chat
        if (chat.chatId != null) return
        _state.update { it.copy(chat = it.chat.copy(isTemporary = !chat.isTemporary)) }
    }

    fun setChatModel(modelName: String) {
        _state.update { it.copy(chat = it.chat.copy(selectedModel = modelName)) }
    }

    fun setChatWorkspaceScope(scope: WorkspaceScopePayload) {
        val chatId = _state.value.chat.chatId
        _state.update { it.copy(chat = it.chat.copy(workspaceScope = scope)) }
        if (!chatId.isNullOrBlank()) {
            gateway.setWorkspaceScope(chatId, scope)
        }
    }

    fun sendCurrentDraft(overrideText: String? = null, intent: String? = null) {
        val current = _state.value.chat
        val raw = (overrideText ?: current.draftText).trim()
        val attachments = current.draftAttachments
        if (raw.isEmpty() && attachments.isEmpty()) return

        val isShell = raw.startsWith("!") && raw.length > 1
        val content = if (isShell) raw.removePrefix("!").trim() else raw
        val editingTurn = current.editingTurnId

        _state.update {
            it.copy(
                chat = it.chat.copy(
                    draftText = if (overrideText == null) "" else it.chat.draftText,
                    draftAttachments = emptyList(),
                    quotedText = null,
                    editingTurnId = null,
                ),
            )
        }

        viewModelScope.launch {
            try {
                var chatId = current.chatId
                if (chatId.isNullOrBlank()) {
                    chatId = if (current.isTemporary) {
                        gateway.createTemporaryChat()
                    } else {
                        gateway.createChat(current.workspaceScope)
                    }
                    val key = "websocket:$chatId"
                    _state.update {
                        it.copy(
                            chat = it.chat.copy(
                                chatId = chatId,
                                sessionKey = key,
                                title = content.take(40),
                            ),
                        )
                    }
                    gateway.attachChat(chatId)
                }

                if (!editingTurn.isNullOrBlank()) {
                    gateway.editMessage(chatId, content, editingTurn, "edit_${System.currentTimeMillis()}")
                    reloadActiveThread()
                    return@launch
                }

                val turnId = "turn_${UUID.randomUUID().toString().replace("-", "").take(12)}"
                _state.update { st ->
                    st.copy(chat = st.chat.copy(transcript = st.chat.transcript.withOptimisticUser(turnId, content)))
                }
                gateway.sendChatMessage(
                    chatId = chatId,
                    content = content,
                    turnId = turnId,
                    attachments = attachments,
                    quotedContext = current.quotedText,
                    intent = intent,
                    userShell = isShell,
                    modelName = current.selectedModel,
                    workspaceScope = current.workspaceScope,
                )
                refreshSessions()
            } catch (e: Exception) {
                // Restore unacknowledged prompt back into composer (matching iOS behavior!)
                _state.update { it.copy(chat = it.chat.copy(draftText = raw)) }
                showToast(e.message ?: "Failed to send message", ToastTone.ERROR)
            }
        }
    }

    fun stopActiveTurn() {
        val chatId = _state.value.chat.chatId ?: return
        gateway.stopTurn(chatId)
    }

    fun forkFromUserIndex(userIndex: Int) {
        val chatId = _state.value.chat.chatId ?: return
        viewModelScope.launch {
            try {
                val forkedId = gateway.forkChat(chatId, userIndex)
                val key = "websocket:$forkedId"
                _state.update {
                    it.copy(chat = ChatUiState(chatId = forkedId, sessionKey = key, title = "Forked topic", loading = true))
                }
                gateway.attachChat(forkedId)
                loadThread(key, before = null, prepend = false)
                refreshSessions()
                showToast("Forked into new topic", ToastTone.SUCCESS)
            } catch (e: Exception) {
                showToast(e.message ?: "Fork failed", ToastTone.ERROR)
            }
        }
    }

    fun handleRecovery(action: String, recoveryId: String) {
        val chatId = _state.value.chat.chatId ?: return
        viewModelScope.launch {
            runCatching { gateway.recoveryAction(action, chatId, recoveryId) }
                .onSuccess {
                    _state.update { it.copy(chat = it.chat.copy(transcript = it.chat.transcript.copy(recovery = null))) }
                }
                .onFailure { showToast(it.message ?: "Action failed", ToastTone.ERROR) }
        }
    }

    fun openFilePreview(path: String) {
        val key = _state.value.chat.sessionKey ?: return
        viewModelScope.launch {
            runCatching { gateway.fetchFilePreview(key, path) }
                .onSuccess { preview -> _state.update { it.copy(chat = it.chat.copy(filePreview = preview)) } }
                .onFailure { showToast(it.message ?: "Could not preview file", ToastTone.ERROR) }
        }
    }

    fun closeFilePreview() {
        _state.update { it.copy(chat = it.chat.copy(filePreview = null)) }
    }

    fun loadTraceDetail(ref: String) {
        val key = _state.value.chat.sessionKey ?: return
        viewModelScope.launch {
            runCatching { gateway.fetchTraceDetail(key, ref) }
                .onSuccess { obj -> _state.update { it.copy(chat = it.chat.copy(traceDetailText = obj.toString())) } }
                .onFailure { showToast(it.message ?: "Could not load trace", ToastTone.ERROR) }
        }
    }

    fun closeTraceDetail() {
        _state.update { it.copy(chat = it.chat.copy(traceDetailText = null)) }
    }

    // ==================== Extensions Hub ====================

    fun refreshAppsHub() {
        viewModelScope.launch {
            _state.update { it.copy(admin = it.admin.copy(appsLoading = true)) }
            coroutineScope {
                val jobs = listOf(
                    async {
                        runCatching { gateway.fetchChannels() }
                            .onSuccess { list -> _state.update { it.copy(admin = it.admin.copy(channels = list)) } }
                            .onFailure { err -> android.util.Log.e("NanobotVM", "fetchChannels failed", err) }
                    },
                    async {
                        runCatching { gateway.fetchSkills() }
                            .onSuccess { list -> _state.update { it.copy(admin = it.admin.copy(skills = list)) } }
                            .onFailure { err -> android.util.Log.e("NanobotVM", "fetchSkills failed", err) }
                    },
                    async {
                        runCatching { gateway.fetchChannelPairing() }
                            .onSuccess { list -> _state.update { it.copy(admin = it.admin.copy(channelPairing = list)) } }
                            .onFailure { err -> android.util.Log.e("NanobotVM", "fetchChannelPairing failed", err) }
                    },
                    async {
                        runCatching { gateway.fetchMcpPresets() }
                            .onSuccess { list -> _state.update { it.copy(admin = it.admin.copy(mcpPresets = list)) } }
                            .onFailure { err -> android.util.Log.e("NanobotVM", "fetchMcpPresets failed", err) }
                    },
                    async {
                        runCatching { gateway.fetchCliApps() }
                            .onSuccess { list -> _state.update { it.copy(admin = it.admin.copy(cliApps = list)) } }
                            .onFailure { err -> android.util.Log.e("NanobotVM", "fetchCliApps failed", err) }
                    },
                )
                jobs.awaitAll()
            }
            _state.update { it.copy(admin = it.admin.copy(appsLoading = false)) }
        }
    }

    fun runCliAppAction(action: String, name: String) = runAdminAction("cli:$name", "$name: $action done") {
        val updated = gateway.cliAppAction(action, name)
        _state.update { it.copy(admin = it.admin.copy(cliApps = updated)) }
    }

    fun runMcpAction(action: String, name: String, values: Map<String, String> = emptyMap()) =
        runAdminAction("mcp:$name", "$name updated") {
            val updated = gateway.mcpAction(action, name, values)
            _state.update { it.copy(admin = it.admin.copy(mcpPresets = updated)) }
        }

    fun addCustomMcp(name: String, transport: String, command: String, url: String) =
        runAdminAction("add-mcp", "Added $name") {
            val map = if (transport == "stdio") mapOf("name" to name, "type" to "stdio", "command" to command)
            else mapOf("name" to name, "type" to transport, "url" to url)
            val updated = gateway.addCustomMcp(map)
            _state.update { it.copy(admin = it.admin.copy(mcpPresets = updated)) }
        }

    fun importMcpJson(rawJson: String) = runAdminAction("import-mcp", "Imported MCP servers") {
        val updated = gateway.importMcpJson(rawJson)
        _state.update { it.copy(admin = it.admin.copy(mcpPresets = updated)) }
    }

    fun openSkillDetail(name: String) {
        viewModelScope.launch {
            runCatching { gateway.fetchSkillDetail(name) }
                .onSuccess { d -> _state.update { it.copy(admin = it.admin.copy(selectedSkillDetail = d)) } }
                .onFailure { showToast(it.message ?: "Failed to load skill", ToastTone.ERROR) }
        }
    }

    fun closeSkillDetail() {
        _state.update { it.copy(admin = it.admin.copy(selectedSkillDetail = null)) }
    }

    fun setSkillEnabled(name: String, enabled: Boolean) = runAdminAction("skill:$name", null) {
        val updated = gateway.setSkillEnabled(name, enabled)
        _state.update { st ->
            st.copy(
                admin = st.admin.copy(
                    skills = updated,
                    selectedSkillDetail = st.admin.selectedSkillDetail?.takeIf { it.name == name }?.copy(enabled = enabled)
                        ?: st.admin.selectedSkillDetail,
                ),
            )
        }
    }

    fun deleteSkill(name: String) = runAdminAction("skill-del:$name", "Deleted $name") {
        val updated = gateway.deleteSkill(name)
        _state.update { it.copy(admin = it.admin.copy(skills = updated, selectedSkillDetail = null)) }
    }

    fun loadMarketplace(query: String, provider: String = "all") {
        viewModelScope.launch {
            _state.update { it.copy(admin = it.admin.copy(busyKey = "marketplace")) }
            runCatching { gateway.fetchMarketplace(query, provider) }
                .onSuccess { res ->
                    _state.update {
                        it.copy(
                            admin = it.admin.copy(
                                marketplaceSkills = res.skills,
                                marketplaceInstallSupported = res.installSupported,
                                busyKey = null,
                            ),
                        )
                    }
                }
                .onFailure {
                    _state.update { st -> st.copy(admin = st.admin.copy(busyKey = null)) }
                    showToast(it.message ?: "Marketplace unavailable", ToastTone.ERROR)
                }
        }
    }

    fun installMarketplaceSkill(skill: MarketplaceSkillWire) = runAdminAction("mkt:${skill.name}", "Installed ${skill.name}") {
        val updated = gateway.installMarketplaceSkill(skill.provider, skill.source, skill.name, skill.version)
        _state.update { it.copy(admin = it.admin.copy(skills = updated)) }
    }

    fun setChannelEnabled(name: String, enabled: Boolean) = runAdminAction("ch:$name", null) {
        val updated = gateway.setChannelEnabled(name, enabled)
        _state.update { it.copy(admin = it.admin.copy(channels = updated)) }
    }

    fun configureChannel(name: String, values: Map<String, String?>, enable: Boolean? = null) =
        runAdminAction("ch-cfg:$name", "Saved $name") {
            gateway.configureChannel(name, values, enable)
            val updated = gateway.fetchChannels()
            _state.update { it.copy(admin = it.admin.copy(channels = updated)) }
        }

    fun decideChannelPairing(decision: String, code: String) = runAdminAction("pair:$code", "Updated pairing") {
        val updated = gateway.decideChannelPairing(decision, code)
        _state.update { it.copy(admin = it.admin.copy(channelPairing = updated)) }
    }

    // ==================== Automations ====================

    fun refreshAutomations() {
        viewModelScope.launch {
            runCatching { gateway.fetchAutomations() }.onSuccess { jobs ->
                _state.update { it.copy(admin = it.admin.copy(automations = jobs)) }
            }
        }
    }

    fun runAutomationAction(action: String, id: String) = runAdminAction("auto:$id", if (action == "run") "Triggered" else null) {
        val updated = gateway.automationAction(action, id)
        _state.update { it.copy(admin = it.admin.copy(automations = updated)) }
    }

    fun updateAutomation(id: String, name: String, message: String, cronExpr: String) =
        runAdminAction("auto-upd:$id", "Saved") {
            val updated = gateway.updateAutomation(id, name, message, cronExpr.ifBlank { null })
            _state.update { it.copy(admin = it.admin.copy(automations = updated)) }
        }

    fun inspectAutomationOutput(job: AutomationJobWire) {
        viewModelScope.launch {
            runCatching {
                gateway.fetchAutomationRunResult(job.id, job.lastRunAtMs ?: System.currentTimeMillis(), job.kind ?: "cron")
            }.onSuccess { output ->
                _state.update { it.copy(admin = it.admin.copy(automationOutput = job.name to (output ?: "(no output)"))) }
            }.onFailure {
                showToast(it.message ?: "No output available", ToastTone.ERROR)
            }
        }
    }

    fun closeAutomationOutput() {
        _state.update { it.copy(admin = it.admin.copy(automationOutput = null)) }
    }

    fun createAutomationFromPrompt(prompt: String) {
        if (prompt.isBlank()) return
        startBlankChat()
        sendCurrentDraft(overrideText = prompt, intent = "create_automation")
    }

    // ==================== Settings & Mobile Devices ====================

    fun refreshSettingsAll() {
        viewModelScope.launch {
            runCatching { gateway.fetchSettings() }.onSuccess { s ->
                _state.update { it.copy(admin = it.admin.copy(settings = s, usage = s.usage ?: it.admin.usage)) }
            }
            refreshUsage()
            refreshMobileDevices()
        }
    }

    fun refreshUsage() {
        viewModelScope.launch {
            runCatching { gateway.fetchUsage() }.onSuccess { u ->
                _state.update { it.copy(admin = it.admin.copy(usage = u)) }
            }
        }
    }

    fun refreshMobileDevices() {
        viewModelScope.launch {
            runCatching { gateway.fetchMobileDevices() }.onSuccess { m ->
                _state.update { it.copy(admin = it.admin.copy(mobileDevices = m)) }
            }
        }
    }

    fun saveModelPreset(
        originalName: String?,
        name: String,
        provider: String,
        model: String,
        maxTokens: Int?,
        temperature: Double?,
    ) = runAdminAction("save-preset", "Preset saved") {
        val map = mutableMapOf<String, JsonElement>(
            "name" to JsonPrimitive(name),
            "provider" to JsonPrimitive(provider),
            "model" to JsonPrimitive(model),
        )
        if (!originalName.isNullOrBlank()) map["original_name"] = JsonPrimitive(originalName)
        if (maxTokens != null) map["max_tokens"] = JsonPrimitive(maxTokens)
        if (temperature != null) map["temperature"] = JsonPrimitive(temperature)
        val updated = gateway.saveModelPreset(map, isUpdate = !originalName.isNullOrBlank())
        _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
    }

    fun deleteModelPreset(name: String) = runAdminAction("del-preset", "Deleted $name") {
        val updated = gateway.deleteModelPreset(name)
        _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
    }

    fun updateProvider(name: String, apiKey: String, apiBase: String, useProxy: Boolean) =
        runAdminAction("prov:$name", "Saved $name") {
            val map = mutableMapOf<String, JsonElement>(
                "provider" to JsonPrimitive(name),
                "use_proxy" to JsonPrimitive(useProxy),
            )
            if (apiKey.isNotBlank()) map["api_key"] = JsonPrimitive(apiKey)
            if (apiBase.isNotBlank()) map["api_base"] = JsonPrimitive(apiBase)
            val updated = gateway.updateProvider(map)
            _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
        }

    fun updateCapability(action: String, fields: Map<String, JsonElement>) =
        runAdminAction(action, "Saved") {
            val updated = gateway.updateCapability(action, fields)
            _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
        }

    fun updateRuntimeConfig(values: Map<String, JsonElement>) =
        runAdminAction("runtime-cfg", "Saved") {
            val updated = gateway.updateRuntimeConfig(values)
            _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
        }

    fun startMobilePairingInvite() = runAdminAction("mobile-pair", null) {
        val invite = gateway.startMobilePair()
        _state.update { it.copy(admin = it.admin.copy(pairInvite = invite)) }
        refreshMobileDevices()
    }

    fun clearPairInvite() {
        _state.update { it.copy(admin = it.admin.copy(pairInvite = null)) }
    }

    fun revokeMobileDevice(deviceId: String) = runAdminAction("revoke:$deviceId", "Device revoked") {
        gateway.revokeMobileDevice(deviceId)
        refreshMobileDevices()
    }

    fun enableMobileLan() = runAdminAction("enable-lan", "LAN access enabled") {
        val updated = gateway.enableMobileLan()
        _state.update { it.copy(admin = it.admin.copy(mobileDevices = updated)) }
    }

    private fun runAdminAction(key: String, successToast: String?, block: suspend () -> Unit) {
        viewModelScope.launch {
            _state.update { it.copy(admin = it.admin.copy(busyKey = key)) }
            try {
                block()
                if (!successToast.isNullOrBlank()) showToast(successToast, ToastTone.SUCCESS)
            } catch (e: Exception) {
                showToast(e.message ?: "Action failed", ToastTone.ERROR)
            } finally {
                _state.update { it.copy(admin = it.admin.copy(busyKey = null)) }
            }
        }
    }
}
