package ai.nanobot.android.state

import ai.nanobot.android.i18n.AppStrings
import ai.nanobot.core.design.ToastItem
import ai.nanobot.core.design.ToastTone
import ai.nanobot.core.gateway.AppPreferences
import ai.nanobot.core.gateway.DeviceRevokedException
import ai.nanobot.core.gateway.GatewayAuthRequiredException
import ai.nanobot.core.gateway.GatewayReachabilityException
import ai.nanobot.core.gateway.LanPairingClient
import ai.nanobot.core.gateway.LiveGatewayService
import ai.nanobot.core.gateway.ProfileStore
import ai.nanobot.core.model.*
import ai.nanobot.core.protocol.*
import android.app.Application
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import androidx.lifecycle.AndroidViewModel
import androidx.lifecycle.viewModelScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.*
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import java.io.File
import java.util.UUID

enum class RootTab { TOPICS, APPS, AUTOMATIONS }
enum class ExtensionsSection { TOOLS, SKILLS, CHANNELS }
enum class OverlaySurface { NONE, CHAT, SETTINGS }
enum class SettingsSubpage {
    HOME,
    APPEARANCE,
    USAGE,
    NOTIFICATIONS,
    MODELS,
    CAPABILITIES,
    SYSTEM,
    ADVANCED,
    MOBILE_DEVICES,
    ABOUT,
}

data class ToastMessage(
    val id: String = UUID.randomUUID().toString(),
    val message: String,
    val tone: ToastTone = ToastTone.INFO,
    val persistent: Boolean = false,
    val actionLabel: String? = null,
    val onAction: (() -> Unit)? = null,
    val durationMs: Long = 3600L,
) {
    fun toLegacyToastItem(): ToastItem = ToastItem(id = id, message = message, tone = tone)
}

data class TurnNotificationSignal(
    val chatId: String,
    val title: String,
    val body: String,
    val playSound: Boolean,
)

data class PendingAutomationDelete(
    val keys: List<String>,
    val automations: List<AutomationJobWire>,
)

data class SubagentThreadState(
    val task: SubagentTaskWire,
    val transcript: TranscriptState = TranscriptState(),
    val loading: Boolean = true,
)

data class ChatUiState(
    val chatId: String? = null,
    val sessionKey: String? = null,
    val title: String = "",
    val handle: String? = null,
    val isTemporary: Boolean = false,
    val isChannel: Boolean = false,
    val projectLocked: Boolean = false,
    val loading: Boolean = false,
    val transcript: TranscriptState = TranscriptState(),
    val beforeCursor: String? = null,
    val hasMoreBefore: Boolean = false,
    val draftText: String = "",
    val draftAttachments: List<DraftAttachment> = emptyList(),
    val quotedText: String? = null,
    val quotes: List<String> = emptyList(),
    val editingTurnId: String? = null,
    val editingSourceId: String? = null,
    val selectedModel: String? = null,
    val selectedModelPreset: String? = null,
    val workspaceScope: WorkspaceScopePayload? = null,
    val filePreview: FilePreviewPayload? = null,
    val traceDetailText: String? = null,
    val prompts: List<PromptSummaryWire> = emptyList(),
    val contextInspection: ContextInspectionWire? = null,
    val activeSubagentThread: SubagentThreadState? = null,
    val inThreadSearchMatches: List<SearchMatchWire> = emptyList(),
)

data class AdminUiState(
    val cliApps: List<CliAppWire> = emptyList(),
    val mcpPresets: List<McpPresetWire> = emptyList(),
    val mcpOAuthFlow: McpOAuthFlowWire? = null,
    val skills: List<SkillSummaryWire> = emptyList(),
    val selectedSkillDetail: SkillDetailWire? = null,
    val marketplaceSkills: List<MarketplaceSkillWire> = emptyList(),
    val marketplaceTrends: Map<String, List<Int>> = emptyMap(),
    val marketplaceInstallSupported: Boolean = false,
    val channels: List<NanobotFeatureWire> = emptyList(),
    val channelValidation: ChannelValidationWire? = null,
    val channelConnect: ChannelConnectWire? = null,
    val channelPairing: List<ChannelPairingRequestWire> = emptyList(),
    val automations: List<AutomationJobWire> = emptyList(),
    val automationChats: AutomationChatsResponse? = null,
    val automationOutput: Pair<String, String>? = null,
    val settings: SettingsPayloadWire? = null,
    val settingsError: String? = null,
    val usage: UsageSnapshotWire? = null,
    val usageError: String? = null,
    val providerModels: Map<String, ProviderModelsResponseWire> = emptyMap(),
    val providerOAuthFlow: ProviderOAuthResponseWire? = null,
    val sandboxCheck: SandboxCheckWire? = null,
    val versionCheck: VersionCheckResponseWire? = null,
    val checkingVersion: Boolean = false,
    val mobileDevices: MobileDevicesSnapshotWire? = null,
    val pairInvite: StartMobilePairResponse? = null,
    val appsLoading: Boolean = false,
    val busyKey: String? = null,
    val openCapabilityDialog: String? = null,
    val highlightedSettingKey: String? = null,
)

data class AppUiState(
    val initialized: Boolean = false,
    val profiles: List<GatewayProfile> = emptyList(),
    val activeProfileId: String? = null,
    val showGatewayManager: Boolean = false,
    val pairingBusy: Boolean = false,
    val pendingDeepLinkCode: String? = null,
    val connectionStatus: ConnectionStatus = ConnectionStatus.IDLE,
    val hostCompatibility: HostCompatibilityStatus = HostCompatibilityStatus.COMPATIBLE,
    val bootstrap: BootstrapResponse? = null,
    val rootTab: RootTab = RootTab.TOPICS,
    val extensionsSection: ExtensionsSection = ExtensionsSection.TOOLS,
    val overlay: OverlaySurface = OverlaySurface.NONE,
    val settingsSubpage: SettingsSubpage = SettingsSubpage.HOME,
    val searchSheetOpen: Boolean = false,
    val activeDialoguesSheetOpen: Boolean = false,
    val preferences: AppPreferences = AppPreferences(),
    // Topics & Sessions
    val openSessions: List<ChatSummaryWire> = emptyList(),
    val archivedSessions: List<ChatSummaryWire> = emptyList(),
    val temporarySessions: List<ChatSummaryWire> = emptyList(),
    val automationCounts: Map<String, Int> = emptyMap(),
    val sidebarState: SidebarStatePayload = SidebarStatePayload(),
    val activeDialogues: List<ActiveDialogueWire> = emptyList(),
    val sessionsLoading: Boolean = false,
    val searchResults: List<SearchMatchWire> = emptyList(),
    val searching: Boolean = false,
    val pendingAutomationDelete: PendingAutomationDelete? = null,
    // Reference data & Workspace browser
    val commands: List<SlashCommandWire> = emptyList(),
    val workspaces: WorkspacesPayload? = null,
    val workspaceBrowser: WorkspaceDirectoriesPayload? = null,
    val workspaceBrowserLoading: Boolean = false,
    val defaultModelName: String? = null,
    val defaultModelPreset: String? = null,
    // Sub-states
    val chat: ChatUiState = ChatUiState(),
    val admin: AdminUiState = AdminUiState(),
    val toast: ToastItem? = null,
    val toastMessage: ToastMessage? = null,
    val persistentNotice: ToastMessage? = null,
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
        defaultWorkspacePath = workspaces?.defaultScope?.projectPath,
        automationCounts = automationCounts,
    )
}

class AppViewModel(application: Application) : AndroidViewModel(application) {
    private val store = ProfileStore(application)
    val gateway: GatewayService = LiveGatewayService()

    private val _state = MutableStateFlow(AppUiState())
    val state: StateFlow<AppUiState> = _state.asStateFlow()

    private val _notificationSignals = MutableSharedFlow<TurnNotificationSignal>(extraBufferCapacity = 8)
    val notificationSignals: SharedFlow<TurnNotificationSignal> = _notificationSignals.asSharedFlow()

    private var toastJob: Job? = null
    private var lastHandledDeepLink: String? = null

    private fun strings(): AppStrings =
        AppStrings.forContext(getApplication(), _state.value.preferences.locale)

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

        // Observe connection status
        viewModelScope.launch {
            gateway.status.collect { status ->
                val prevStatus = _state.value.connectionStatus
                _state.update { it.copy(connectionStatus = status) }
                when (status) {
                    ConnectionStatus.OPEN -> {
                        clearConnectionPersistentNotice()
                        refreshWorkspaceData()
                        if (prevStatus != ConnectionStatus.IDLE && _state.value.overlay == OverlaySurface.CHAT && !_state.value.chat.sessionKey.isNullOrBlank()) {
                            reloadActiveThread()
                        }
                    }
                    ConnectionStatus.REVOKED -> {
                        val s = strings()
                        showPersistentNotice(
                            message = s.revokedNotice,
                            tone = ToastTone.ERROR,
                            actionLabel = s.scanQrTab,
                            onAction = { openGatewayManager(true) },
                        )
                    }
                    ConnectionStatus.RECONNECTING, ConnectionStatus.OFFLINE -> {
                        if (_state.value.profiles.isNotEmpty() && !_state.value.showGatewayManager) {
                            val s = strings()
                            showPersistentNotice(
                                message = s.offlineBannerTitle,
                                tone = ToastTone.ERROR,
                                actionLabel = s.retryNow,
                                onAction = { reconnectNow() },
                            )
                        }
                    }
                    else -> Unit
                }
            }
        }

        // Observe bootstrap & validate protocol compatibility (never reject solely on package version!)
        viewModelScope.launch {
            gateway.bootstrap.collect { boot ->
                val compat = boot?.assessCompatibility() ?: HostCompatibilityStatus.COMPATIBLE
                _state.update {
                    it.copy(
                        bootstrap = boot,
                        hostCompatibility = compat,
                        defaultModelName = boot?.modelName ?: it.defaultModelName,
                    )
                }
                if (boot != null && compat != HostCompatibilityStatus.COMPATIBLE) {
                    val s = strings()
                    showPersistentNotice(
                        message = "${s.compatibilityTitle(compat)}: ${s.compatibilityHint(compat)}",
                        tone = ToastTone.INFO,
                    )
                }
            }
        }

        // Observe inbound WS frames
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
    fun reconnectNow() = gateway.reconnectNow()

    fun handleIncomingDeepLink(uriOrCode: String) {
        val clean = uriOrCode.trim()
        if (clean.isBlank() || clean == lastHandledDeepLink || _state.value.pairingBusy) return
        lastHandledDeepLink = clean
        _state.update { it.copy(pendingDeepLinkCode = clean, showGatewayManager = true) }
        pairWithCode(clean, overrideHost = null)
    }

    fun clearPendingDeepLink() {
        lastHandledDeepLink = null
        _state.update { it.copy(pendingDeepLinkCode = null) }
    }

    fun showToast(
        message: String,
        tone: ToastTone = ToastTone.INFO,
        actionLabel: String? = null,
        onAction: (() -> Unit)? = null,
        durationMs: Long = 3600L,
    ) {
        val msg = ToastMessage(
            message = message,
            tone = tone,
            persistent = false,
            actionLabel = actionLabel,
            onAction = onAction,
            durationMs = durationMs,
        )
        _state.update { it.copy(toast = msg.toLegacyToastItem(), toastMessage = msg) }
        toastJob?.cancel()
        toastJob = viewModelScope.launch {
            delay(durationMs)
            _state.update { st ->
                if (st.toastMessage?.id == msg.id) st.copy(toast = null, toastMessage = null) else st
            }
        }
    }

    fun dismissToast() {
        toastJob?.cancel()
        _state.update { it.copy(toast = null, toastMessage = null) }
    }

    fun showPersistentNotice(
        message: String,
        tone: ToastTone = ToastTone.INFO,
        actionLabel: String? = null,
        onAction: (() -> Unit)? = null,
    ) {
        val msg = ToastMessage(
            message = message,
            tone = tone,
            persistent = true,
            actionLabel = actionLabel,
            onAction = onAction,
        )
        _state.update { it.copy(persistentNotice = msg) }
    }

    fun dismissPersistentNotice() {
        _state.update { it.copy(persistentNotice = null) }
    }

    private fun clearConnectionPersistentNotice() {
        _state.update { it.copy(persistentNotice = null) }
    }

    private fun localizedError(e: Throwable, fallback: String): String {
        val s = strings()
        return when (e) {
            is DeviceRevokedException -> s.revokedNotice
            is PairingCodecException -> s.pairingErrorMessage(e.code)
            is GatewayAuthRequiredException -> s.authRequiredError
            is GatewayReachabilityException -> s.unreachableError
            is AttachmentValidationException -> s.attachmentError(
                e.error,
                _state.value.bootstrap?.limits?.attachments?.resolvedMaxCount ?: AttachmentLimits.DEFAULT_MAX_COUNT,
            )
            else -> e.message?.takeIf { it.isNotBlank() && !it.startsWith("timeout:") && it != "not_connected" } ?: fallback
        }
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
        if (needsRefresh) refreshAppsHub()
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

    fun openActiveDialoguesSheet(open: Boolean) {
        _state.update { it.copy(activeDialoguesSheetOpen = open) }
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
        _state.update { st ->
            // Reset stale chatId on Home so TopBar Temporary Chat toggle & Home composer always start fresh.
            val keepTemp = if (st.chat.isTemporary && !st.chat.chatId.isNullOrBlank()) {
                val exists = st.temporarySessions.any { it.resolvedChatId == st.chat.chatId }
                if (!exists) {
                    st.temporarySessions + ChatSummaryWire(
                        key = st.chat.sessionKey ?: "websocket:${st.chat.chatId}",
                        chatId = st.chat.chatId,
                        title = st.chat.title.ifBlank { strings().temporaryTopic },
                        isTemporary = true,
                    )
                } else st.temporarySessions
            } else st.temporarySessions

            st.copy(
                rootTab = RootTab.TOPICS,
                overlay = OverlaySurface.NONE,
                temporarySessions = keepTemp,
                chat = st.chat.copy(
                    chatId = null,
                    sessionKey = null,
                    title = "",
                    isTemporary = false,
                    isChannel = false,
                    projectLocked = false,
                    editingTurnId = null,
                    editingSourceId = null,
                ),
            )
        }
    }

    fun closeTemporaryChat(chatId: String) {
        gateway.discardTemporaryChat(chatId)
        _state.update { st ->
            val nextTemp = st.temporarySessions.filterNot { it.resolvedChatId == chatId }
            val closingCurrent = st.chat.chatId == chatId
            st.copy(
                temporarySessions = nextTemp,
                overlay = if (closingCurrent) OverlaySurface.NONE else st.overlay,
                chat = if (closingCurrent) ChatUiState() else st.chat,
            )
        }
    }

    fun toggleQuickTheme(currentlyDark: Boolean) {
        updatePreferences { it.copy(themeMode = if (currentlyDark) "light" else "dark") }
    }

    fun setLocale(localeCode: String) {
        updatePreferences { it.copy(locale = localeCode) }
    }

    fun setCustomReadingTextSize(px: Int) {
        updatePreferences {
            it.copy(
                readingSize = "custom",
                customReadingTextSize = px.coerceIn(14, 28),
            )
        }
    }

    fun setBrandLogos(enabled: Boolean) {
        updatePreferences { it.copy(brandLogos = enabled) }
    }

    fun setReasoningEffort(effort: String?) {
        updatePreferences { it.copy(reasoningEffort = effort?.takeIf { e -> e.isNotBlank() && e != "auto" }) }
    }

    fun setCodexFastMode(enabled: Boolean) {
        updatePreferences { it.copy(codexFastMode = enabled) }
    }

    /**
     * Imports a gallery image into app-private storage (preserving PNG/WebP alpha for textures, max 6MB).
     */
    suspend fun importCustomBackgroundImage(uri: Uri, slot: String): String? =
        withContext(Dispatchers.IO) {
            runCatching {
                val app = getApplication<Application>()
                val cr = app.contentResolver
                val bytes = cr.openInputStream(uri)?.use { it.readBytes() } ?: return@runCatching null
                if (bytes.size > 6 * 1024 * 1024) {
                    showToast(strings().attachmentError(AttachmentValidationError.FILE_TOO_LARGE), ToastTone.ERROR)
                    return@runCatching null
                }
                val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
                BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
                if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@runCatching null
                val maxDim = maxOf(bounds.outWidth, bounds.outHeight).coerceAtLeast(1)
                var sample = 1
                while (maxDim / sample > 2560) sample *= 2

                val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sample }
                val bmp = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts) ?: return@runCatching null

                val dir = File(app.filesDir, "custom_backgrounds").apply { mkdirs() }
                val useLosslessOrWebp = slot.contains("texture", ignoreCase = true)
                val ext = if (useLosslessOrWebp) "webp" else "jpg"
                val outFile = File(dir, "bg_${slot}_${System.currentTimeMillis()}.$ext")
                outFile.outputStream().use { out ->
                    if (useLosslessOrWebp) {
                        val fmt = if (Build.VERSION.SDK_INT >= 30) Bitmap.CompressFormat.WEBP_LOSSY else @Suppress("DEPRECATION") Bitmap.CompressFormat.WEBP
                        bmp.compress(fmt, 92, out)
                    } else {
                        bmp.compress(Bitmap.CompressFormat.JPEG, 92, out)
                    }
                }
                bmp.recycle()
                outFile.absolutePath
            }.getOrNull()
        }

    fun applyCustomBackground(
        mode: String,
        wallpaperPath: String?,
        textureLightPath: String?,
        textureDarkPath: String?,
        blurDp: Int,
        fadePercent: Int,
    ) {
        val clampedBlur = blurDp.coerceIn(0, 20)
        val clampedFade = fadePercent.coerceIn(0, 100)
        val prevWallpaper = _state.value.preferences.customWallpaperPath
        val hasImage = when (mode) {
            "texture" -> !textureLightPath.isNullOrBlank() || !textureDarkPath.isNullOrBlank()
            else -> !wallpaperPath.isNullOrBlank()
        }
        updatePreferences { prefs ->
            prefs.copy(
                themeStyle = if (hasImage) "custom" else if (prefs.themeStyle == "custom") "plain" else prefs.themeStyle,
                customBackgroundMode = mode,
                customWallpaperPath = wallpaperPath,
                customTextureLightPath = textureLightPath,
                customTextureDarkPath = textureDarkPath,
                customWallpaperBlur = clampedBlur,
                customWallpaperFade = clampedFade,
                customBackgroundVersion = System.currentTimeMillis(),
            )
        }
        // Sync instance-shared wallpaper & style to gateway when in wallpaper mode
        if (mode == "wallpaper" && _state.value.connectionStatus == ConnectionStatus.OPEN) {
            viewModelScope.launch {
                runCatching { gateway.updateBackgroundStyle(clampedBlur, clampedFade) }
                if (wallpaperPath.isNullOrBlank() && !prevWallpaper.isNullOrBlank()) {
                    runCatching { gateway.deleteBackgroundImage() }
                } else if (!wallpaperPath.isNullOrBlank() && wallpaperPath != prevWallpaper) {
                    val file = File(wallpaperPath)
                    if (file.exists()) {
                        runCatching {
                            val bytes = withContext(Dispatchers.IO) { file.readBytes() }
                            gateway.uploadBackgroundImage(DraftAttachment(file.name, "image/jpeg", bytes))
                        }
                    }
                }
            }
        }
    }

    fun syncGatewayBackgroundStyle() {
        viewModelScope.launch {
            runCatching { gateway.fetchBackgroundStyle() }.onSuccess { style ->
                updatePreferences {
                    it.copy(
                        customWallpaperBlur = style.blur.coerceIn(0, 20),
                        customWallpaperFade = style.veil.coerceIn(0, 100),
                    )
                }
            }
        }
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
                    selectedModelPreset = it.chat.selectedModelPreset ?: it.defaultModelPreset,
                    workspaceScope = it.chat.workspaceScope ?: it.workspaces?.defaultScope,
                ),
            )
        }
        sendCurrentDraft()
    }

    fun openSettings(
        subpage: SettingsSubpage = SettingsSubpage.HOME,
        openCapabilityDialog: String? = null,
        highlightKey: String? = null,
    ) {
        _state.update {
            it.copy(
                overlay = OverlaySurface.SETTINGS,
                settingsSubpage = subpage,
                admin = it.admin.copy(
                    openCapabilityDialog = openCapabilityDialog,
                    highlightedSettingKey = highlightKey,
                ),
            )
        }
        refreshSettingsAll()
    }

    fun clearSettingsHighlight() {
        _state.update { it.copy(admin = it.admin.copy(openCapabilityDialog = null, highlightedSettingKey = null)) }
    }

    fun setSettingsSubpage(subpage: SettingsSubpage) {
        _state.update { it.copy(settingsSubpage = subpage) }
        if (subpage == SettingsSubpage.MOBILE_DEVICES || subpage == SettingsSubpage.SYSTEM) refreshMobileDevices()
        if (subpage == SettingsSubpage.USAGE) refreshUsage()
        if (subpage == SettingsSubpage.ABOUT && _state.value.admin.versionCheck == null) checkForUpdates()
    }

    fun openGatewayManager(open: Boolean) {
        _state.update { it.copy(showGatewayManager = open) }
    }

    fun handleSystemBack(): Boolean {
        val s = _state.value
        if (s.activeDialoguesSheetOpen) {
            openActiveDialoguesSheet(false)
            return true
        }
        if (s.searchSheetOpen) {
            openSearchSheet(false)
            return true
        }
        if (s.showGatewayManager && s.profiles.isNotEmpty()) {
            _state.update { it.copy(showGatewayManager = false) }
            return true
        }
        if (s.chat.activeSubagentThread != null) {
            closeSubagentThread()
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

    fun pairWithCode(
        rawCodeOrUri: String,
        overrideHost: String?,
        onSuccess: () -> Unit = {},
        onError: (String) -> Unit = {},
    ) {
        if (_state.value.pairingBusy) return
        _state.update { it.copy(pairingBusy = true) }
        viewModelScope.launch {
            try {
                val profile = LanPairingClient.redeem(rawCodeOrUri, overrideHost)
                saveAndConnectProfile(profile)
                _state.update { it.copy(showGatewayManager = false, pendingDeepLinkCode = null, pairingBusy = false) }
                lastHandledDeepLink = null
                onSuccess()
                showToast(strings().connectedTo(profile.name), ToastTone.SUCCESS)
            } catch (e: Exception) {
                val msg = localizedError(e, strings().actionFailed)
                _state.update { it.copy(pairingBusy = false) }
                lastHandledDeepLink = null
                onError(msg)
                showToast(msg, ToastTone.ERROR)
            }
        }
    }

    fun connectManual(
        url: String,
        secret: String,
        name: String?,
        onSuccess: () -> Unit = {},
        onError: (String) -> Unit = {},
    ) {
        if (_state.value.pairingBusy) return
        _state.update { it.copy(pairingBusy = true) }
        viewModelScope.launch {
            try {
                val profile = LanPairingClient.verifyManualProfile(url, secret, name)
                saveAndConnectProfile(profile)
                _state.update { it.copy(showGatewayManager = false, pairingBusy = false) }
                onSuccess()
                showToast(strings().connectedTo(profile.name), ToastTone.SUCCESS)
            } catch (e: Exception) {
                val msg = localizedError(e, strings().actionFailed)
                _state.update { it.copy(pairingBusy = false) }
                onError(msg)
                showToast(msg, ToastTone.ERROR)
            }
        }
    }

    private fun saveAndConnectProfile(profile: GatewayProfile) {
        // Dedupe by gatewayId first (prevents duplicate entries on re-pair), else by (baseUrl, deviceId).
        val existing = _state.value.profiles.filterNot { old ->
            (!profile.gatewayId.isNullOrBlank() && old.gatewayId == profile.gatewayId) ||
                (old.baseUrl == profile.baseUrl && old.deviceId == profile.deviceId)
        }
        val updated = listOf(profile) + existing
        store.saveProfiles(updated)
        store.saveActiveProfileId(profile.id)
        _state.update { it.copy(profiles = updated, activeProfileId = profile.id) }
        connectToProfile(profile)
    }

    fun renameProfile(profileId: String, newName: String) {
        val trimmed = newName.trim()
        if (trimmed.isEmpty()) return
        val updated = _state.value.profiles.map { if (it.id == profileId) it.copy(name = trimmed) else it }
        store.saveProfiles(updated)
        _state.update { it.copy(profiles = updated) }
    }

    fun disconnectActiveGateway() {
        gateway.disconnect()
        _state.update { it.copy(showGatewayManager = true, persistentNotice = null) }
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
                persistentNotice = null,
            )
        }
        viewModelScope.launch {
            try {
                gateway.connect(profile)
            } catch (e: Exception) {
                val msg = localizedError(e, strings().unreachableError)
                showToast(msg, ToastTone.ERROR)
                if (e is GatewayAuthRequiredException) {
                    _state.update { it.copy(showGatewayManager = true) }
                }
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
            is InboundEvent.PairingChanged -> refreshChannelPairing()
            is InboundEvent.SessionUpdated -> {
                refreshSessions()
                val activeId = _state.value.chat.chatId
                if (activeId != null && event.chatId == activeId && event.workspaceScope != null) {
                    _state.update { it.copy(chat = it.chat.copy(workspaceScope = event.workspaceScope)) }
                }
            }
            is InboundEvent.RuntimeModelUpdated -> {
                _state.update {
                    it.copy(
                        defaultModelName = event.modelName.ifBlank { it.defaultModelName },
                        defaultModelPreset = event.modelPreset ?: it.defaultModelPreset,
                    )
                }
            }
            is InboundEvent.HistoryInvalidated -> {
                val activeId = _state.value.chat.chatId
                if (activeId != null && (event.chatId == activeId || _state.value.chat.sessionKey?.endsWith(event.chatId) == true)) {
                    reloadActiveThread()
                }
            }
            is InboundEvent.TurnEnd -> maybeEmitNotification(event)
            is InboundEvent.RecoveryState -> {
                if (event.status == "awaiting_user" || event.status == "failed") {
                    maybeEmitRecoveryNotification(event)
                }
            }
            is InboundEvent.TurnModelUpdated -> {
                val reauth = event.reauthProvider
                if (event.fallback && !reauth.isNullOrBlank()) {
                    showToast(strings().reauthNotice(reauth), ToastTone.INFO)
                } else if (event.fallback && event.modelName.isNotBlank()) {
                    showToast(strings().fallbackModelNotice(event.modelPreset ?: event.modelName), ToastTone.INFO)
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
                st.copy(
                    chat = st.chat.copy(
                        transcript = nextTranscript,
                        selectedModel = nextTranscript.modelName ?: st.chat.selectedModel,
                        selectedModelPreset = nextTranscript.modelPreset ?: st.chat.selectedModelPreset,
                    ),
                )
            }
        }
    }

    private fun maybeEmitNotification(event: InboundEvent.TurnEnd) {
        val prefs = _state.value.preferences
        if (!prefs.notificationsEnabled) return
        val s = strings()
        val sessionTitle = _state.value.openSessions
            .firstOrNull { it.resolvedChatId == event.chatId }
            ?.title?.takeIf { it.isNotBlank() }
            ?: s.appName
        val failed = !event.failureKind.isNullOrBlank() || event.outcome == "failed"
        val body = when {
            failed -> s.notifyFailed
            prefs.notificationPreview -> {
                val reply = (_state.value.chat.transcript.rows.lastOrNull() as? TranscriptRow.Assistant)
                    ?.text?.trim()?.take(120)?.takeIf { it.isNotBlank() }
                reply ?: s.notifyCompleted
            }
            else -> s.notifyCompleted
        }
        _notificationSignals.tryEmit(
            TurnNotificationSignal(
                chatId = event.chatId,
                title = sessionTitle,
                body = body,
                playSound = prefs.notificationSound,
            ),
        )
    }

    private fun maybeEmitRecoveryNotification(event: InboundEvent.RecoveryState) {
        val prefs = _state.value.preferences
        if (!prefs.notificationsEnabled) return
        val s = strings()
        _notificationSignals.tryEmit(
            TurnNotificationSignal(
                chatId = event.chatId,
                title = s.appName,
                body = s.notifyInterrupted,
                playSound = prefs.notificationSound,
            ),
        )
    }

    // ==================== Workspace & Sessions ====================

    fun refreshWorkspaceData() {
        refreshSessions()
        refreshReferenceData()
        refreshAppsHub()
        refreshAutomations()
        refreshSettingsAll()
        syncGatewayBackgroundStyle()
    }

    fun refreshSessions() {
        viewModelScope.launch {
            _state.update { it.copy(sessionsLoading = true) }
            try {
                val open = gateway.fetchSessions(archived = false)
                val archived = gateway.fetchSessions(archived = true)
                val sidebar = runCatching { gateway.fetchSidebarState() }.getOrDefault(_state.value.sidebarState)
                val counts = runCatching { gateway.fetchAutomationCounts() }.getOrDefault(_state.value.automationCounts)
                _state.update {
                    it.copy(
                        openSessions = open,
                        archivedSessions = archived,
                        sidebarState = sidebar,
                        automationCounts = counts,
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

    fun browseWorkspaceDirectory(path: String, query: String = "", showHidden: Boolean = false) {
        viewModelScope.launch {
            _state.update { it.copy(workspaceBrowserLoading = true) }
            runCatching { gateway.fetchWorkspaceDirectories(path, query, showHidden) }
                .onSuccess { payload ->
                    _state.update { it.copy(workspaceBrowser = payload, workspaceBrowserLoading = false) }
                }
                .onFailure {
                    _state.update { st -> st.copy(workspaceBrowserLoading = false) }
                }
        }
    }

    fun toggleWorkspaceFavorite(path: String, pinned: Boolean) {
        viewModelScope.launch {
            runCatching { gateway.setWorkspaceFavorite(path, pinned) }
                .onSuccess { favs ->
                    _state.update { st ->
                        st.copy(workspaces = st.workspaces?.copy(favoriteProjects = favs))
                    }
                }
                .onFailure { showToast(localizedError(it, strings().actionFailed), ToastTone.ERROR) }
        }
    }

    fun resolveAndSelectWorkspacePath(path: String, onResolved: (ProjectDirectoryWire) -> Unit = {}) {
        viewModelScope.launch {
            runCatching { gateway.resolveWorkspaceProject(path) }
                .onSuccess { dir ->
                    val current = _state.value.chat.workspaceScope ?: _state.value.workspaces?.defaultScope
                    val nextScope = WorkspaceScopePayload(
                        accessMode = current?.normalizedAccessMode ?: WorkspaceScopePayload.ACCESS_MODE_RESTRICTED,
                        projectPath = dir.path,
                        projectName = dir.name,
                    )
                    setChatWorkspaceScope(nextScope)
                    onResolved(dir)
                }
                .onFailure { showToast(localizedError(it, strings().actionFailed), ToastTone.ERROR) }
        }
    }

    fun setHomeComposerScope(scope: WorkspaceScopePayload?) {
        if (_state.value.overlay == OverlaySurface.CHAT && _state.value.chat.chatId != null) return
        _state.update { it.copy(chat = it.chat.copy(workspaceScope = scope ?: it.workspaces?.defaultScope)) }
    }

    fun searchMessages(query: String, includeArchived: Boolean = false) {
        val parsed = ParsedSearchQuery.parse(query, includeArchivedDefault = includeArchived)
        val q = parsed.freeText.trim()
        if (q.isEmpty()) {
            _state.update { it.copy(searchResults = emptyList(), searching = false) }
            return
        }
        viewModelScope.launch {
            _state.update { it.copy(searching = true) }
            try {
                val st = _state.value
                val sessions = if (parsed.includeArchived) st.openSessions + st.archivedSessions else st.openSessions
                // Gateway requires bare chat_id (or channel.<alias>), NEVER "websocket:<id>".
                val chatIds = sessions.map { it.resolvedChatId }.filter { it.isNotBlank() }.distinct()
                val response = gateway.searchSessions(q, chatIds)
                _state.update { it.copy(searchResults = response.matches, searching = false) }
            } catch (_: Exception) {
                _state.update { it.copy(searchResults = emptyList(), searching = false) }
            }
        }
    }

    fun searchInActiveThread(query: String) {
        val chatId = _state.value.chat.chatId ?: return
        val q = query.trim()
        if (q.isEmpty()) {
            _state.update { it.copy(chat = it.chat.copy(inThreadSearchMatches = emptyList())) }
            return
        }
        viewModelScope.launch {
            runCatching { gateway.searchSessions(q, listOf(chatId), mode = "messages") }
                .onSuccess { res ->
                    _state.update { it.copy(chat = it.chat.copy(inThreadSearchMatches = res.matches)) }
                }
        }
    }

    fun togglePin(topicKey: String) {
        viewModelScope.launch {
            val prev = _state.value.sidebarState
            val pinned = prev.pinnedKeys.toMutableList()
            val isNowPinned = if (pinned.contains(topicKey)) {
                pinned.remove(topicKey)
                false
            } else {
                pinned.add(0, topicKey)
                true
            }
            val next = prev.copy(pinnedKeys = pinned)
            _state.update { it.copy(sidebarState = next) }
            gateway.updateActiveDialogue(topicKey, pinned = isNowPinned)
            runCatching { gateway.updateSidebarState(next) }.onFailure {
                _state.update { st -> st.copy(sidebarState = prev) }
                showToast(localizedError(it, strings().actionFailed), ToastTone.ERROR)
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
            if (_state.value.chat.sessionKey == topicKey) {
                _state.update { it.copy(chat = it.chat.copy(title = trimmed)) }
            }
            runCatching { gateway.updateSidebarState(next) }.onFailure {
                _state.update { st -> st.copy(sidebarState = prev) }
                showToast(localizedError(it, strings().renameFailed), ToastTone.ERROR)
            }
        }
    }

    fun renameProject(projectPath: String, newName: String) {
        val trimmed = newName.trim()
        if (projectPath.isBlank()) return
        viewModelScope.launch {
            val prev = _state.value.sidebarState
            val nextOverrides = if (trimmed.isEmpty()) prev.projectNameOverrides - projectPath
            else prev.projectNameOverrides + (projectPath to trimmed)
            val next = prev.copy(projectNameOverrides = nextOverrides)
            _state.update { it.copy(sidebarState = next) }
            runCatching { gateway.updateSidebarState(next) }.onFailure {
                _state.update { st -> st.copy(sidebarState = prev) }
                showToast(localizedError(it, strings().renameFailed), ToastTone.ERROR)
            }
        }
    }

    fun archiveTopics(keys: List<String>, archived: Boolean, allowUndo: Boolean = true) {
        if (keys.isEmpty()) return
        viewModelScope.launch {
            runCatching { gateway.archiveSessions(keys, archived) }
                .onSuccess {
                    refreshSessions()
                    if (allowUndo) {
                        val s = strings()
                        showToast(
                            message = s.archivedToast(keys.size, archived),
                            tone = ToastTone.INFO,
                            actionLabel = s.undo,
                            onAction = { archiveTopics(keys, !archived, allowUndo = false) },
                            durationMs = 5000L,
                        )
                    }
                }
                .onFailure { showToast(localizedError(it, strings().archiveFailed), ToastTone.ERROR) }
        }
    }

    fun restoreAllArchived() {
        val keys = _state.value.archivedSessions.map { it.key }
        if (keys.isNotEmpty()) archiveTopics(keys, archived = false, allowUndo = true)
    }

    fun deleteTopics(keys: List<String>, confirmedAutomationIds: List<String> = emptyList()) {
        // Channel sessions cannot be deleted (matches WebUI useSessionDeletion.tsx).
        val allSessions = (_state.value.openSessions + _state.value.archivedSessions).associateBy { it.key }
        val deletable = keys.filter { k -> allSessions[k]?.isChannelSession != true }
        if (deletable.isEmpty()) return

        viewModelScope.launch {
            val blockedAutomations = mutableListOf<AutomationJobWire>()
            val blockedKeys = mutableListOf<String>()
            val deletedKeys = mutableListOf<String>()
            var failCount = 0

            for (key in deletable) {
                runCatching { gateway.deleteSession(key, confirmedAutomationIds) }
                    .onSuccess { result ->
                        if (result.blockedByAutomations && !result.deleted) {
                            blockedKeys.add(key)
                            blockedAutomations.addAll(result.automations)
                        } else if (result.deleted) {
                            deletedKeys.add(key)
                        }
                    }
                    .onFailure { failCount++ }
            }

            if (blockedKeys.isNotEmpty()) {
                _state.update {
                    it.copy(
                        pendingAutomationDelete = PendingAutomationDelete(
                            keys = blockedKeys,
                            automations = blockedAutomations.distinctBy { a -> a.id },
                        ),
                    )
                }
            }
            if (failCount > 0) {
                showToast(strings().deleteFailedToast(failCount), ToastTone.ERROR)
            }
            if (_state.value.chat.sessionKey in deletedKeys) {
                _state.update { it.copy(overlay = OverlaySurface.NONE, chat = ChatUiState()) }
            }
            refreshSessions()
            if (confirmedAutomationIds.isNotEmpty() && deletedKeys.isNotEmpty()) {
                refreshAutomations()
            }
        }
    }

    fun confirmPendingAutomationDelete() {
        val pending = _state.value.pendingAutomationDelete ?: return
        _state.update { it.copy(pendingAutomationDelete = null) }
        deleteTopics(pending.keys, confirmedAutomationIds = pending.automations.map { it.id })
    }

    fun dismissPendingAutomationDelete() {
        _state.update { it.copy(pendingAutomationDelete = null) }
    }

    // ==================== Chat Actions ====================

    fun startBlankChat(temporary: Boolean = false, scope: WorkspaceScopePayload? = null) {
        _state.update {
            it.copy(
                overlay = OverlaySurface.CHAT,
                chat = ChatUiState(
                    isTemporary = temporary,
                    selectedModel = it.defaultModelName,
                    selectedModelPreset = it.defaultModelPreset,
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
                    title = displayTitle ?: session.title?.ifBlank { null } ?: chatId,
                    handle = session.handle?.name,
                    isTemporary = session.isTemporary,
                    isChannel = session.isChannelSession,
                    projectLocked = session.isProjectLocked,
                    loading = true,
                    selectedModel = session.resolvedModelName ?: it.defaultModelName,
                    selectedModelPreset = session.resolvedModelPreset ?: it.defaultModelPreset,
                    workspaceScope = session.resolvedWorkspaceScope ?: it.workspaces?.defaultScope,
                ),
            )
        }
        gateway.attachChat(chatId)
        if (!session.isTemporary) {
            gateway.updateActiveDialogue(session.key, viewed = true, unread = false)
        }
        loadThread(session.key, before = null, prepend = false)
        refreshSubagents(session.key)
    }

    fun openTopicById(chatIdOrKey: String) {
        val found = _state.value.openSessions.firstOrNull { it.key == chatIdOrKey || it.resolvedChatId == chatIdOrKey }
            ?: _state.value.archivedSessions.firstOrNull { it.key == chatIdOrKey || it.resolvedChatId == chatIdOrKey }
            ?: _state.value.temporarySessions.firstOrNull { it.key == chatIdOrKey || it.resolvedChatId == chatIdOrKey }
        if (found != null) {
            openTopic(found)
        } else {
            val cleanId = chatIdOrKey.removePrefix("websocket:").removePrefix("webui:")
            val key = if (chatIdOrKey.contains(':')) chatIdOrKey else "websocket:$cleanId"
            _state.update {
                it.copy(
                    overlay = OverlaySurface.CHAT,
                    chat = ChatUiState(chatId = cleanId, sessionKey = key, title = cleanId, loading = true),
                )
            }
            gateway.attachChat(cleanId)
            gateway.updateActiveDialogue(key, viewed = true, unread = false)
            loadThread(key, before = null, prepend = false)
        }
    }

    fun closeChat() {
        openHome()
    }

    fun reloadActiveThread() {
        val key = _state.value.chat.sessionKey ?: return
        loadThread(key, before = null, prepend = false)
        refreshSubagents(key)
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
                    // Guard against stale fetch finishing after user switched chats
                    if (st.chat.sessionKey != sessionKey) return@update st
                    val mergedTranscript = if (prepend) {
                        val existingIds = st.chat.transcript.rows.map { it.id }.toSet()
                        val olderRows = historyState.rows.filterNot { it.id in existingIds }
                        st.chat.transcript.copy(
                            rows = olderRows + st.chat.transcript.rows,
                            seenPositions = historyState.seenPositions + st.chat.transcript.seenPositions,
                        )
                    } else {
                        TranscriptState.mergeHistoryWithLive(historyState, st.chat.transcript)
                    }
                    st.copy(
                        chat = st.chat.copy(
                            loading = false,
                            transcript = mergedTranscript,
                            beforeCursor = res.page?.beforeCursor,
                            hasMoreBefore = res.page?.hasMoreBefore == true,
                            workspaceScope = res.workspaceScope ?: st.chat.workspaceScope,
                            projectLocked = st.chat.projectLocked || mergedTranscript.userMessageCount > 0,
                        ),
                    )
                }
            } catch (e: Exception) {
                _state.update { it.copy(chat = it.chat.copy(loading = false)) }
                showToast(localizedError(e, strings().historyLoadFailed), ToastTone.ERROR)
            }
        }
    }

    fun refreshPromptIndex() {
        val key = _state.value.chat.sessionKey ?: return
        viewModelScope.launch {
            runCatching { gateway.fetchPrompts(key) }.onSuccess { idx ->
                _state.update { it.copy(chat = it.chat.copy(prompts = idx.prompts)) }
            }
        }
    }

    fun refreshContextInspection() {
        val key = _state.value.chat.sessionKey ?: return
        viewModelScope.launch {
            runCatching { gateway.fetchContext(key) }.onSuccess { ctx ->
                _state.update { it.copy(chat = it.chat.copy(contextInspection = ctx)) }
            }
        }
    }

    fun cancelActiveGoal() {
        val chatId = _state.value.chat.chatId ?: return
        viewModelScope.launch {
            runCatching { gateway.sendSystemCommand(chatId, "/cancel_goal") }
                .onSuccess {
                    _state.update { st ->
                        st.copy(chat = st.chat.copy(transcript = st.chat.transcript.copy(goalState = null)))
                    }
                }
                .onFailure { showToast(localizedError(it, strings().actionFailed), ToastTone.ERROR) }
        }
    }

    // ==================== Subagents ====================

    fun refreshSubagents(sessionKey: String? = _state.value.chat.sessionKey) {
        val key = sessionKey ?: return
        viewModelScope.launch {
            runCatching { gateway.fetchSubagentTasks(key) }.onSuccess { tasks ->
                _state.update { st ->
                    if (st.chat.sessionKey != key) return@update st
                    st.copy(chat = st.chat.copy(transcript = st.chat.transcript.withSubagents(tasks)))
                }
            }
        }
    }

    fun openSubagentThread(task: SubagentTaskWire) {
        val parentKey = _state.value.chat.sessionKey ?: task.parentSessionKey
        _state.update {
            it.copy(chat = it.chat.copy(activeSubagentThread = SubagentThreadState(task = task, loading = true)))
        }
        viewModelScope.launch {
            runCatching { gateway.fetchSubagentThread(parentKey, task.taskId) }
                .onSuccess { res ->
                    val parsed = res.events.map { InboundEventParser.parseObject(it) }
                    val state = TranscriptState.fromHistory(parsed, activeTurnId = res.activeTurnId)
                    _state.update { st ->
                        st.copy(
                            chat = st.chat.copy(
                                activeSubagentThread = SubagentThreadState(task = task, transcript = state, loading = false),
                            ),
                        )
                    }
                }
                .onFailure {
                    _state.update { st ->
                        st.copy(chat = st.chat.copy(activeSubagentThread = st.chat.activeSubagentThread?.copy(loading = false)))
                    }
                    showToast(localizedError(it, strings().historyLoadFailed), ToastTone.ERROR)
                }
        }
    }

    fun closeSubagentThread() {
        _state.update { it.copy(chat = it.chat.copy(activeSubagentThread = null)) }
    }

    fun promoteSubagentTask(taskId: String) {
        val key = _state.value.chat.sessionKey ?: return
        viewModelScope.launch {
            runCatching { gateway.promoteSubagentTask(key, taskId) }
                .onSuccess { promoted ->
                    closeSubagentThread()
                    refreshSessions()
                    if (promoted.chatId.isNotBlank()) openTopicById(promoted.chatId)
                }
                .onFailure { showToast(localizedError(it, strings().actionFailed), ToastTone.ERROR) }
        }
    }

    fun cancelSubagentTask(taskId: String) {
        val key = _state.value.chat.sessionKey ?: return
        viewModelScope.launch {
            runCatching { gateway.cancelSubagentTask(key, taskId) }
                .onSuccess { refreshSubagents(key) }
                .onFailure { showToast(localizedError(it, strings().actionFailed), ToastTone.ERROR) }
        }
    }

    // ==================== Draft, Quotes, Model & Attachments ====================

    fun setDraftText(text: String) {
        _state.update { it.copy(chat = it.chat.copy(draftText = text)) }
    }

    fun addDraftAttachment(att: DraftAttachment) {
        val limits = _state.value.bootstrap?.limits?.attachments ?: AttachmentLimits()
        val existing = _state.value.chat.draftAttachments
        val s = strings()
        when {
            existing.size >= limits.resolvedMaxCount -> {
                showToast(s.attachmentError(AttachmentValidationError.TOO_MANY_FILES, limits.resolvedMaxCount), ToastTone.ERROR)
                return
            }
            att.isVideo && att.sizeBytes > limits.resolvedMaxVideoBytes -> {
                showToast(s.attachmentError(AttachmentValidationError.VIDEO_TOO_LARGE), ToastTone.ERROR)
                return
            }
            !att.isVideo && att.sizeBytes > limits.resolvedMaxFileBytes -> {
                showToast(s.attachmentError(AttachmentValidationError.FILE_TOO_LARGE), ToastTone.ERROR)
                return
            }
            existing.sumOf { it.sizeBytes } + att.sizeBytes > limits.resolvedMaxTotalBytes -> {
                showToast(s.attachmentError(AttachmentValidationError.TOTAL_TOO_LARGE), ToastTone.ERROR)
                return
            }
        }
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
        _state.update { st ->
            val clean = quote?.trim()?.take(4000)?.takeIf { it.isNotEmpty() }
            st.copy(
                chat = st.chat.copy(
                    quotedText = clean,
                    quotes = if (clean != null) listOf(clean) else emptyList(),
                ),
            )
        }
    }

    fun addQuote(quote: String) {
        val clean = quote.trim().take(4000)
        if (clean.isEmpty()) return
        _state.update { st ->
            val next = (st.chat.quotes + clean).distinct()
            st.copy(
                chat = st.chat.copy(
                    quotes = next,
                    quotedText = next.joinToString("\n\n"),
                ),
            )
        }
    }

    fun removeQuote(index: Int) {
        _state.update { st ->
            val next = st.chat.quotes.toMutableList().apply { if (index in indices) removeAt(index) }
            st.copy(
                chat = st.chat.copy(
                    quotes = next,
                    quotedText = next.joinToString("\n\n").ifBlank { null },
                ),
            )
        }
    }

    fun startEditingMessage(turnId: String, originalText: String, sourceId: String? = null) {
        _state.update {
            it.copy(
                chat = it.chat.copy(
                    editingTurnId = turnId,
                    editingSourceId = sourceId ?: "user:$turnId",
                    draftText = originalText,
                ),
            )
        }
    }

    fun cancelEditingMessage() {
        _state.update {
            it.copy(
                chat = it.chat.copy(
                    editingTurnId = null,
                    editingSourceId = null,
                    draftText = "",
                ),
            )
        }
    }

    /**
     * Inline edit + resend: always generates a brand-new `turn_id` and passes original `source_id`
     * (`input_id` or `"user:<old_turn_id>"`), matching `nanobot/webui/message_edit.py:132-174`.
     */
    fun editUserMessage(sourceId: String, newText: String) {
        val chatId = _state.value.chat.chatId ?: return
        val trimmed = newText.trim()
        if (trimmed.isEmpty()) return
        val freshTurnId = "turn_${UUID.randomUUID().toString().replace("-", "").take(12)}"
        viewModelScope.launch {
            runCatching {
                gateway.editMessage(chatId = chatId, text = trimmed, turnId = freshTurnId, sourceId = sourceId)
            }.onSuccess {
                _state.update { it.copy(chat = it.chat.copy(editingTurnId = null, editingSourceId = null)) }
                reloadActiveThread()
            }.onFailure {
                showToast(localizedError(it, strings().editFailed), ToastTone.ERROR)
            }
        }
    }

    fun toggleTemporaryChat() {
        val st = _state.value
        if (st.overlay == OverlaySurface.CHAT && st.chat.chatId != null) return
        _state.update { it.copy(chat = it.chat.copy(isTemporary = !it.chat.isTemporary)) }
    }

    /**
     * Switches model preset cleanly via `/model <preset>` system command (`switch-model-preset.ts`),
     * never sending invalid `model_options.model_name` on chat messages.
     */
    fun selectModelPreset(presetName: String, displayModel: String? = null) {
        val clean = presetName.trim()
        if (clean.isEmpty()) return
        val preset = _state.value.admin.settings?.modelPresets?.firstOrNull { it.name == clean }
        _state.update {
            it.copy(
                chat = it.chat.copy(
                    selectedModelPreset = clean,
                    selectedModel = displayModel ?: preset?.model ?: clean,
                ),
            )
        }
        val chatId = _state.value.chat.chatId
        if (!chatId.isNullOrBlank()) {
            viewModelScope.launch {
                runCatching { gateway.sendSystemCommand(chatId, "/model $clean") }
                    .onFailure { showToast(localizedError(it, strings().actionFailed), ToastTone.ERROR) }
            }
        }
    }

    /** Backwards-compatible alias for UI callers passing preset name or model ID. */
    fun setChatModel(modelOrPresetName: String) {
        val presets = _state.value.admin.settings?.modelPresets.orEmpty()
        val matched = presets.firstOrNull { it.name == modelOrPresetName || it.model == modelOrPresetName }
        if (matched != null) {
            selectModelPreset(matched.name, matched.model)
        } else {
            _state.update { it.copy(chat = it.chat.copy(selectedModel = modelOrPresetName)) }
        }
    }

    fun setChatWorkspaceScope(scope: WorkspaceScopePayload) {
        val normalized = scope.copy(accessMode = scope.normalizedAccessMode)
        val chatId = _state.value.chat.chatId
        _state.update { it.copy(chat = it.chat.copy(workspaceScope = normalized)) }
        if (!chatId.isNullOrBlank() && !_state.value.chat.isTemporary) {
            gateway.setWorkspaceScope(chatId, normalized)
        }
    }

    fun sendCurrentDraft(
        overrideText: String? = null,
        intent: String? = null,
        cliApps: List<CliAppAttachmentWire> = emptyList(),
        mcpPresets: List<McpPresetAttachmentWire> = emptyList(),
        sessionMentions: List<SessionMentionWire> = emptyList(),
    ) {
        val current = _state.value.chat
        val raw = (overrideText ?: current.draftText).trim()
        val attachments = current.draftAttachments
        if (raw.isEmpty() && attachments.isEmpty()) return

        // Preserve leading `!` for gateway user_shell validation (`inbound_commands.py:879-883`).
        val isShell = raw.startsWith("!") && raw.length > 1
        val content = raw
        val editingSource = current.editingSourceId ?: current.editingTurnId?.let { "user:$it" }
        val prefs = _state.value.preferences
        val activeLocale = strings().localeCode

        _state.update {
            it.copy(
                chat = it.chat.copy(
                    draftText = if (overrideText == null) "" else it.chat.draftText,
                    draftAttachments = emptyList(),
                    quotedText = null,
                    quotes = emptyList(),
                    editingTurnId = null,
                    editingSourceId = null,
                ),
            )
        }

        viewModelScope.launch {
            val turnId = "turn_${UUID.randomUUID().toString().replace("-", "").take(12)}"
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
                                projectLocked = true,
                            ),
                        )
                    }
                    gateway.attachChat(chatId)
                    // Apply chosen preset before first turn if user selected a non-default preset
                    val desiredPreset = current.selectedModelPreset
                    if (!desiredPreset.isNullOrBlank() && desiredPreset != _state.value.defaultModelPreset) {
                        runCatching { gateway.sendSystemCommand(chatId, "/model $desiredPreset") }
                    }
                }

                if (!editingSource.isNullOrBlank()) {
                    gateway.editMessage(chatId = chatId, text = content, turnId = turnId, sourceId = editingSource)
                    reloadActiveThread()
                    return@launch
                }

                val localMedia = attachments.map { att ->
                    MediaAttachmentWire(
                        url = att.localUri.orEmpty(),
                        name = att.name,
                        kind = when {
                            att.isImage -> "image"
                            att.isVideo -> "video"
                            else -> "file"
                        },
                    )
                }
                _state.update { st ->
                    st.copy(
                        chat = st.chat.copy(
                            transcript = st.chat.transcript.withOptimisticUser(
                                turnId = turnId,
                                text = content,
                                mediaAttachments = localMedia,
                                quotedText = current.quotedText,
                                isTemporary = current.isTemporary,
                            ),
                        ),
                    )
                }

                val modelOpts = if (!prefs.reasoningEffort.isNullOrBlank() || prefs.codexFastMode) {
                    SessionModelOptionsWire(
                        reasoningEffort = prefs.reasoningEffort,
                        codexFastMode = if (prefs.codexFastMode) "fast" else null,
                    )
                } else null

                gateway.sendChatMessage(
                    chatId = chatId,
                    content = content,
                    turnId = turnId,
                    attachments = attachments,
                    quotedContext = current.quotedText,
                    intent = intent,
                    userShell = isShell,
                    modelOptions = modelOpts,
                    workspaceScope = if (current.isTemporary) null else current.workspaceScope,
                    locale = activeLocale,
                    cliApps = cliApps,
                    mcpPresets = mcpPresets,
                    sessionMentions = sessionMentions,
                )
                refreshSessions()
            } catch (e: Exception) {
                _state.update { st ->
                    st.copy(
                        chat = st.chat.copy(
                            draftText = raw,
                            draftAttachments = attachments,
                            transcript = st.chat.transcript.markUserFailed(turnId, e.message),
                        ),
                    )
                }
                showToast(localizedError(e, strings().actionFailed), ToastTone.ERROR)
            }
        }
    }

    fun stopActiveTurn() {
        val chatId = _state.value.chat.chatId ?: return
        gateway.stopTurn(chatId)
    }

    /**
     * Forks after a completed assistant reply (`beforeUserIndex = nextUserIndex`, preserving that prompt+reply).
     */
    fun forkFromAssistant(beforeUserIndex: Int) {
        val chatId = _state.value.chat.chatId ?: return
        val sourceTitle = _state.value.chat.title.ifBlank { chatId }
        val forkedTitle = strings().forkTitle(sourceTitle)
        viewModelScope.launch {
            try {
                val forkedId = gateway.forkChat(chatId, beforeUserIndex, title = forkedTitle)
                val key = "websocket:$forkedId"
                _state.update {
                    it.copy(chat = ChatUiState(chatId = forkedId, sessionKey = key, title = forkedTitle, loading = true))
                }
                gateway.attachChat(forkedId)
                loadThread(key, before = null, prepend = false)
                refreshSessions()
                showToast(forkedTitle, ToastTone.SUCCESS)
            } catch (e: Exception) {
                showToast(localizedError(e, strings().actionFailed), ToastTone.ERROR)
            }
        }
    }

    /** Backwards-compatible alias. */
    fun forkFromUserIndex(userIndex: Int) = forkFromAssistant(userIndex)

    fun handleRecovery(action: String, recoveryId: String) {
        val chatId = _state.value.chat.chatId ?: return
        viewModelScope.launch {
            runCatching { gateway.recoveryAction(action, chatId, recoveryId) }
                .onSuccess {
                    _state.update { it.copy(chat = it.chat.copy(transcript = it.chat.transcript.copy(recovery = null))) }
                }
                .onFailure { showToast(localizedError(it, strings().actionFailed), ToastTone.ERROR) }
        }
    }

    fun openFilePreview(path: String) {
        val key = _state.value.chat.sessionKey ?: return
        viewModelScope.launch {
            runCatching { gateway.fetchFilePreview(key, path) }
                .onSuccess { preview -> _state.update { it.copy(chat = it.chat.copy(filePreview = preview)) } }
                .onFailure { showToast(localizedError(it, strings().filePreviewFailed), ToastTone.ERROR) }
        }
    }

    fun closeFilePreview() {
        _state.update { it.copy(chat = it.chat.copy(filePreview = null)) }
    }

    /**
     * Hydrates a deferred `trace_detail` ref INLINE into the target `ActivityCluster` row.
     */
    fun hydrateTraceDetail(rowId: String, ref: String) {
        val key = _state.value.chat.sessionKey ?: return
        _state.update { st ->
            st.copy(chat = st.chat.copy(transcript = st.chat.transcript.markTraceHydrating(rowId, true)))
        }
        viewModelScope.launch {
            runCatching { gateway.fetchTraceDetail(key, ref) }
                .onSuccess { payload ->
                    val events = payload.events.map { InboundEventParser.parseObject(it) }
                    _state.update { st ->
                        st.copy(chat = st.chat.copy(transcript = st.chat.transcript.hydrateTraceCluster(rowId, events)))
                    }
                }
                .onFailure { err ->
                    _state.update { st ->
                        st.copy(chat = st.chat.copy(transcript = st.chat.transcript.markTraceHydrating(rowId, false)))
                    }
                    showToast(localizedError(err, strings().traceLoadFailed), ToastTone.ERROR)
                }
        }
    }

    /** Backwards-compatible wrapper that also hydrates matching cluster row inline when present. */
    fun loadTraceDetail(ref: String) {
        val matchingRow = _state.value.chat.transcript.rows
            .filterIsInstance<TranscriptRow.ActivityCluster>()
            .firstOrNull { it.traceDetailRef == ref }
        if (matchingRow != null) {
            hydrateTraceDetail(matchingRow.id, ref)
            return
        }
        val key = _state.value.chat.sessionKey ?: return
        viewModelScope.launch {
            runCatching { gateway.fetchTraceDetail(key, ref) }
                .onSuccess { payload ->
                    _state.update { it.copy(chat = it.chat.copy(traceDetailText = payload.events.joinToString("\n"))) }
                }
                .onFailure { showToast(localizedError(it, strings().traceLoadFailed), ToastTone.ERROR) }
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

    fun refreshChannelPairing() {
        viewModelScope.launch {
            runCatching { gateway.fetchChannelPairing() }.onSuccess { list ->
                _state.update { it.copy(admin = it.admin.copy(channelPairing = list)) }
            }
        }
    }

    fun runCliAppAction(action: String, name: String) = runAdminAction("cli:$name", strings().savedSettingsToast) {
        val updated = gateway.cliAppAction(action, name)
        _state.update { it.copy(admin = it.admin.copy(cliApps = updated)) }
    }

    fun runMcpAction(action: String, name: String, values: Map<String, String> = emptyMap()) {
        val normalizedAction = when (action) {
            "configure" -> "enable"
            "disconnect" -> "remove"
            else -> action
        }
        val jsonValues: Map<String, JsonElement> = values.mapValues { JsonPrimitive(it.value) }
        runAdminAction("mcp:$name", strings().savedSettingsToast) {
            val updated = gateway.mcpAction(normalizedAction, name, jsonValues)
            _state.update { it.copy(admin = it.admin.copy(mcpPresets = updated)) }
        }
    }

    fun updateMcpTools(name: String, enabledTools: List<String>) =
        runAdminAction("mcp-tools:$name", strings().savedSettingsToast) {
            val updated = gateway.updateMcpTools(name, enabledTools)
            _state.update { it.copy(admin = it.admin.copy(mcpPresets = updated)) }
        }

    fun addCustomMcp(
        name: String,
        transport: String,
        command: String,
        url: String,
        extra: Map<String, JsonElement> = emptyMap(),
    ) = runAdminAction("add-mcp", strings().savedSettingsToast) {
        val map = mutableMapOf<String, JsonElement>(
            "name" to JsonPrimitive(name.trim()),
            "transport" to JsonPrimitive(transport),
        )
        if (transport == "stdio") {
            map["command"] = JsonPrimitive(command.trim())
        } else {
            map["url"] = JsonPrimitive(url.trim())
        }
        map.putAll(extra)
        val updated = gateway.addCustomMcp(map)
        _state.update { it.copy(admin = it.admin.copy(mcpPresets = updated)) }
    }

    fun importMcpJson(rawJson: String) = runAdminAction("import-mcp", strings().savedSettingsToast) {
        val updated = gateway.importMcpJson(rawJson)
        _state.update { it.copy(admin = it.admin.copy(mcpPresets = updated)) }
    }

    fun startMcpOAuth(name: String, reset: Boolean = false, values: Map<String, String> = emptyMap()) =
        runAdminAction("mcp-oauth:$name", null) {
            val flow = gateway.startMcpOAuth(name, reset, values)
            _state.update { it.copy(admin = it.admin.copy(mcpOAuthFlow = flow)) }
        }

    fun pollMcpOAuth(flowId: String) {
        viewModelScope.launch {
            runCatching { gateway.fetchMcpOAuthStatus(flowId) }.onSuccess { flow ->
                _state.update { it.copy(admin = it.admin.copy(mcpOAuthFlow = flow)) }
                if (flow.status == "connected" || flow.status == "authorized") {
                    runCatching { gateway.fetchMcpPresets() }.onSuccess { list ->
                        _state.update { it.copy(admin = it.admin.copy(mcpPresets = list)) }
                    }
                }
            }
        }
    }

    fun completeMcpOAuth(flowId: String, callbackUrl: String) =
        runAdminAction("mcp-oauth-complete", strings().savedSettingsToast) {
            val flow = gateway.completeMcpOAuth(flowId, callbackUrl)
            val presets = gateway.fetchMcpPresets()
            _state.update { it.copy(admin = it.admin.copy(mcpOAuthFlow = flow, mcpPresets = presets)) }
        }

    fun cancelMcpOAuth(flowId: String) {
        viewModelScope.launch {
            runCatching { gateway.cancelMcpOAuth(flowId) }
            _state.update { it.copy(admin = it.admin.copy(mcpOAuthFlow = null)) }
        }
    }

    fun openSkillDetail(name: String) {
        viewModelScope.launch {
            runCatching { gateway.fetchSkillDetail(name) }
                .onSuccess { d -> _state.update { it.copy(admin = it.admin.copy(selectedSkillDetail = d)) } }
                .onFailure { showToast(localizedError(it, strings().skillLoadFailed), ToastTone.ERROR) }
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

    fun deleteSkill(name: String) = runAdminAction("skill-del:$name", strings().savedSettingsToast) {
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
                    if (_state.value.admin.marketplaceTrends.isEmpty()) {
                        runCatching { gateway.fetchMarketplaceTrends() }.onSuccess { trends ->
                            _state.update { st -> st.copy(admin = st.admin.copy(marketplaceTrends = trends)) }
                        }
                    }
                }
                .onFailure {
                    _state.update { st -> st.copy(admin = st.admin.copy(busyKey = null)) }
                    showToast(localizedError(it, strings().marketplaceUnavailable), ToastTone.ERROR)
                }
        }
    }

    fun installMarketplaceSkill(skill: MarketplaceSkillWire) =
        runAdminAction("mkt:${skill.resolvedSkillId}", strings().savedSettingsToast) {
            val updated = gateway.installMarketplaceSkill(skill.provider, skill.source, skill.resolvedSkillId, skill.version)
            _state.update { it.copy(admin = it.admin.copy(skills = updated)) }
        }

    fun setChannelEnabled(
        name: String,
        enabled: Boolean,
        instanceId: String? = null,
        installOnly: Boolean = false,
    ) = runAdminAction("ch:$name", null) {
        val updated = gateway.setChannelEnabled(name, enabled, instanceId, installOnly)
        _state.update { it.copy(admin = it.admin.copy(channels = updated)) }
    }

    fun configureChannel(
        name: String,
        values: Map<String, String?>,
        enable: Boolean? = null,
        instanceId: String? = null,
    ) = runAdminAction("ch-cfg:$name", strings().savedSettingsToast) {
        gateway.configureChannel(name, values, enable, instanceId)
        val updated = gateway.fetchChannels()
        _state.update { it.copy(admin = it.admin.copy(channels = updated)) }
    }

    fun validateChannel(name: String, values: Map<String, String?> = emptyMap(), instanceId: String? = null) =
        runAdminAction("ch-val:$name", null) {
            val res = gateway.validateChannel(name, values, instanceId)
            _state.update { it.copy(admin = it.admin.copy(channelValidation = res)) }
        }

    fun clearChannelValidation() {
        _state.update { it.copy(admin = it.admin.copy(channelValidation = null)) }
    }

    fun startChannelConnect(channel: String, params: Map<String, JsonElement> = emptyMap()) =
        runAdminAction("ch-conn:$channel", null) {
            val res = gateway.startChannelConnect(channel, params)
            _state.update { it.copy(admin = it.admin.copy(channelConnect = res)) }
        }

    fun pollChannelConnect(channel: String, sessionId: String) {
        viewModelScope.launch {
            runCatching { gateway.pollChannelConnect(channel, sessionId) }.onSuccess { res ->
                _state.update { st ->
                    val refreshedChannels = res.nanobotFeatures?.features
                        ?.filter { it.type == "channel" && it.settingsVisible != false }
                        ?: st.admin.channels
                    st.copy(admin = st.admin.copy(channelConnect = res, channels = refreshedChannels))
                }
            }
        }
    }

    fun cancelChannelConnect(channel: String, sessionId: String) {
        viewModelScope.launch {
            runCatching { gateway.cancelChannelConnect(channel, sessionId) }
            _state.update { it.copy(admin = it.admin.copy(channelConnect = null)) }
        }
    }

    fun decideChannelPairing(decision: String, code: String) =
        runAdminAction("pair:$code", strings().savedSettingsToast) {
            val updated = gateway.decideChannelPairing(decision, code)
            _state.update { it.copy(admin = it.admin.copy(channelPairing = updated)) }
        }

    // ==================== Automations ====================

    fun refreshAutomations() {
        viewModelScope.launch {
            runCatching { gateway.fetchAutomations() }.onSuccess { jobs ->
                _state.update { it.copy(admin = it.admin.copy(automations = jobs)) }
            }
            runCatching { gateway.fetchAutomationCounts() }.onSuccess { counts ->
                _state.update { it.copy(automationCounts = counts) }
            }
        }
    }

    fun runAutomationAction(action: String, id: String) =
        runAdminAction("auto:$id", if (action == "run") strings().automationTriggered else null) {
            val updated = gateway.automationAction(action, id)
            _state.update { it.copy(admin = it.admin.copy(automations = updated)) }
        }

    fun updateAutomationSchedule(
        id: String,
        name: String? = null,
        message: String? = null,
        schedule: AutomationScheduleWire? = null,
    ) = runAdminAction("auto-upd:$id", strings().savedSettingsToast) {
        val updated = gateway.updateAutomation(id, name, message, schedule)
        _state.update { it.copy(admin = it.admin.copy(automations = updated)) }
    }

    /** Backwards-compatible 4-arg overload. */
    fun updateAutomation(id: String, name: String, message: String, cronExpr: String) =
        updateAutomationSchedule(
            id = id,
            name = name.ifBlank { null },
            message = message.ifBlank { null },
            schedule = cronExpr.ifBlank { null }?.let { AutomationScheduleWire(kind = "cron", expr = it) },
        )

    fun loadAutomationChats(id: String) {
        viewModelScope.launch {
            runCatching { gateway.fetchAutomationChats(id) }
                .onSuccess { chats -> _state.update { it.copy(admin = it.admin.copy(automationChats = chats)) } }
                .onFailure { showToast(localizedError(it, strings().actionFailed), ToastTone.ERROR) }
        }
    }

    fun changeAutomationChat(id: String, targetId: String, revision: String, message: String) =
        runAdminAction("auto-chat:$id", strings().savedSettingsToast) {
            val updated = gateway.changeAutomationChat(id, targetId, revision, message)
            _state.update { it.copy(admin = it.admin.copy(automations = updated, automationChats = null)) }
        }

    fun inspectAutomationOutput(job: AutomationJobWire, runAtMs: Long? = null) {
        val ts = runAtMs ?: job.lastRunAtMs ?: System.currentTimeMillis()
        viewModelScope.launch {
            runCatching {
                gateway.fetchAutomationRunResult(job.id, ts, job.resolvedResultKind)
            }.onSuccess { output ->
                _state.update {
                    it.copy(admin = it.admin.copy(automationOutput = job.name to (output ?: strings().automationNoOutput)))
                }
            }.onFailure {
                showToast(localizedError(it, strings().automationNoOutput), ToastTone.ERROR)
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

    // ==================== Settings, Models, Providers, Usage, Updates, Mobile Devices ====================

    fun refreshSettingsAll() {
        viewModelScope.launch {
            runCatching { gateway.fetchSettings() }
                .onSuccess { s ->
                    val agent = s.parsedAgent()
                    _state.update {
                        it.copy(
                            defaultModelName = agent?.model?.ifBlank { null } ?: it.defaultModelName,
                            defaultModelPreset = agent?.modelPreset ?: it.defaultModelPreset,
                            admin = it.admin.copy(
                                settings = s,
                                settingsError = null,
                                usage = s.usage ?: it.admin.usage,
                                sandboxCheck = s.advanced?.execSandboxStatus ?: it.admin.sandboxCheck,
                            ),
                        )
                    }
                    if (s.requiresRestart) {
                        val str = strings()
                        showPersistentNotice(
                            message = str.restartRequired,
                            tone = ToastTone.INFO,
                            actionLabel = str.restartNanobot,
                            onAction = { restartGateway() },
                        )
                    }
                }
                .onFailure { err ->
                    _state.update { it.copy(admin = it.admin.copy(settingsError = localizedError(err, strings().settingsLoadError))) }
                }
            refreshUsage()
            refreshMobileDevices()
        }
    }

    fun refreshUsage(useEtag: Boolean = true) {
        viewModelScope.launch {
            val cachedRev = if (useEtag) _state.value.admin.usage?.revision else null
            runCatching { gateway.fetchUsage(cachedRev) }
                .onSuccess { u ->
                    if (u != null) {
                        _state.update { it.copy(admin = it.admin.copy(usage = u, usageError = null)) }
                    }
                }
                .onFailure { err ->
                    _state.update { it.copy(admin = it.admin.copy(usageError = localizedError(err, strings().actionFailed))) }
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
        maxTokensAuto: Boolean = false,
        contextWindowTokens: Int? = null,
        supportsImages: Boolean? = null,
        reasoningEffort: String? = null,
        codexFastMode: String? = null,
        api: String? = null,
    ) = runAdminAction("save-preset", strings().modelPresetSaved) {
        val isUpdate = !originalName.isNullOrBlank()
        // Gateway update requires original name in `name` and renamed target in `new_name`.
        val map = mutableMapOf<String, JsonElement>(
            "name" to JsonPrimitive(if (isUpdate) originalName!! else name),
            "provider" to JsonPrimitive(provider),
            "model" to JsonPrimitive(model),
        )
        if (isUpdate && name.isNotBlank() && name != originalName) {
            map["new_name"] = JsonPrimitive(name)
        }
        when {
            maxTokensAuto -> map["max_tokens"] = JsonPrimitive("auto")
            maxTokens != null -> map["max_tokens"] = JsonPrimitive(maxTokens)
        }
        if (contextWindowTokens != null && contextWindowTokens > 0) map["context_window_tokens"] = JsonPrimitive(contextWindowTokens)
        if (temperature != null) map["temperature"] = JsonPrimitive(temperature)
        if (supportsImages != null) map["supports_images"] = JsonPrimitive(supportsImages)
        if (reasoningEffort != null) map["reasoning_effort"] = JsonPrimitive(reasoningEffort)
        if (codexFastMode != null) map["codex_fast_mode"] = JsonPrimitive(codexFastMode)
        if (!api.isNullOrBlank()) map["api"] = JsonPrimitive(api)
        val updated = gateway.saveModelPreset(map, isUpdate = isUpdate)
        _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
    }

    fun deleteModelPreset(name: String) = runAdminAction("del-preset", strings().savedSettingsToast) {
        val updated = gateway.deleteModelPreset(name)
        _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
    }

    fun updateModelCallOrder(order: List<String>) = runAdminAction("call-order", strings().savedSettingsToast) {
        val updated = gateway.updateModelCallOrder(order)
        _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
    }

    fun migrateModelConfigurations() = runAdminAction("migrate-models", strings().savedSettingsToast) {
        val updated = gateway.migrateModelConfigurations()
        _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
    }

    fun loadProviderModels(provider: String, refresh: Boolean = false) {
        if (provider.isBlank()) return
        viewModelScope.launch {
            runCatching { gateway.fetchProviderModels(provider, refresh) }
                .onSuccess { catalog ->
                    _state.update { st ->
                        st.copy(admin = st.admin.copy(providerModels = st.admin.providerModels + (provider to catalog)))
                    }
                }
                .onFailure { showToast(localizedError(it, strings().actionFailed), ToastTone.ERROR) }
        }
    }

    fun updateProvider(
        name: String,
        apiKey: String,
        apiBase: String,
        useProxy: Boolean,
        extra: Map<String, JsonElement> = emptyMap(),
    ) = runAdminAction("prov:$name", strings().savedSettingsToast) {
        val map = mutableMapOf<String, JsonElement>(
            "provider" to JsonPrimitive(name),
            "use_proxy" to JsonPrimitive(useProxy),
        )
        if (apiKey.isNotBlank()) map["api_key"] = JsonPrimitive(apiKey)
        if (apiBase.isNotBlank()) map["api_base"] = JsonPrimitive(apiBase)
        map.putAll(extra)
        val updated = gateway.updateProvider(map)
        _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
    }

    fun createProvider(payload: Map<String, JsonElement>) =
        runAdminAction("prov-create", strings().savedSettingsToast) {
            val updated = gateway.createProvider(payload)
            _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
        }

    fun testProviderConnection(payload: Map<String, JsonElement>, onResult: (ProviderTestResultWire) -> Unit = {}) =
        runAdminAction("prov-test", null) {
            val res = gateway.testProviderConnection(payload)
            onResult(res)
            showToast(
                res.message?.ifBlank { null } ?: if (res.ok) strings().connected else strings().actionFailed,
                if (res.ok) ToastTone.SUCCESS else ToastTone.ERROR,
            )
        }

    fun loginProviderOAuth(provider: String) = runAdminAction("prov-oauth:$provider", null) {
        val res = gateway.loginProviderOAuth(provider, remoteBrowser = true)
        _state.update { it.copy(admin = it.admin.copy(providerOAuthFlow = res)) }
    }

    fun completeProviderOAuth(provider: String, flowId: String, authorizationResponse: String? = null, cancel: Boolean = false) =
        runAdminAction("prov-oauth-complete", if (cancel) null else strings().savedSettingsToast) {
            gateway.completeProviderOAuth(provider, flowId, authorizationResponse, cancel)
            _state.update { it.copy(admin = it.admin.copy(providerOAuthFlow = null)) }
            if (!cancel) refreshSettingsAll()
        }

    fun logoutProviderOAuth(provider: String) = runAdminAction("prov-logout:$provider", strings().savedSettingsToast) {
        val updated = gateway.logoutProviderOAuth(provider)
        _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
    }

    fun updateCapability(action: String, fields: Map<String, JsonElement>) =
        runAdminAction(action, strings().savedSettingsToast) {
            val updated = gateway.updateCapability(action, fields)
            _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
        }

    fun updateRuntimeConfig(values: Map<String, JsonElement>) =
        runAdminAction("runtime-cfg", strings().savedSettingsToast) {
            val updated = gateway.updateRuntimeConfig(values)
            _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
        }

    fun updateNetworkSafety(allowLocalServiceAccess: Boolean, defaultAccessMode: String) =
        runAdminAction("net-safety", strings().savedSettingsToast) {
            val updated = gateway.updateNetworkSafety(allowLocalServiceAccess, defaultAccessMode)
            _state.update { it.copy(admin = it.admin.copy(settings = updated)) }
        }

    fun checkSandbox() = runAdminAction("sandbox-check", null) {
        val result = gateway.checkSandbox()
        _state.update { it.copy(admin = it.admin.copy(sandboxCheck = result)) }
    }

    fun checkForUpdates() {
        viewModelScope.launch {
            _state.update { it.copy(admin = it.admin.copy(checkingVersion = true)) }
            runCatching { gateway.fetchVersionCheck(channelStatus = true) }
                .onSuccess { res ->
                    _state.update { it.copy(admin = it.admin.copy(versionCheck = res, checkingVersion = false)) }
                }
                .onFailure { err ->
                    _state.update { it.copy(admin = it.admin.copy(checkingVersion = false)) }
                    showToast(localizedError(err, strings().actionFailed), ToastTone.ERROR)
                }
        }
    }

    fun setUpdateChannel(channel: String, revision: Int) =
        runAdminAction("update-channel", strings().savedSettingsToast) {
            gateway.changeUpdateChannel(channel, revision)
            checkForUpdates()
        }

    fun restartGateway() {
        viewModelScope.launch {
            val chatId = _state.value.chat.chatId
                ?: _state.value.openSessions.firstOrNull { !it.isChannelSession }?.resolvedChatId
                ?: runCatching { gateway.createTemporaryChat() }.getOrNull()
                ?: return@launch
            runCatching { gateway.sendSystemCommand(chatId, "/restart") }
                .onSuccess {
                    dismissPersistentNotice()
                    showToast(strings().reconnecting, ToastTone.INFO)
                }
                .onFailure { showToast(localizedError(it, strings().actionFailed), ToastTone.ERROR) }
        }
    }

    fun stopGatewayInstance() = runAdminAction("gateway-stop", strings().offline) {
        gateway.stopGatewayInstance()
    }

    fun startMobilePairingInvite(label: String? = null) = runAdminAction("mobile-pair", null) {
        val invite = gateway.startMobilePair(label)
        _state.update { it.copy(admin = it.admin.copy(pairInvite = invite)) }
        refreshMobileDevices()
    }

    /** Cancels active pairing invite on the gateway before dismissing locally (no dangling invites!). */
    fun clearPairInvite() {
        val pairId = _state.value.admin.pairInvite?.pairId
        _state.update { it.copy(admin = it.admin.copy(pairInvite = null)) }
        if (!pairId.isNullOrBlank()) {
            viewModelScope.launch {
                runCatching { gateway.cancelMobilePair(pairId) }
                refreshMobileDevices()
            }
        }
    }

    fun revokeMobileDevice(deviceId: String) {
        val devName = _state.value.admin.mobileDevices?.devices?.firstOrNull { it.deviceId == deviceId }?.name ?: deviceId
        runAdminAction("revoke:$deviceId", strings().deviceRevokedToast(devName)) {
            gateway.revokeMobileDevice(deviceId)
            refreshMobileDevices()
        }
    }

    fun deleteMobileDevice(deviceId: String) {
        val devName = _state.value.admin.mobileDevices?.devices?.firstOrNull { it.deviceId == deviceId }?.name ?: deviceId
        runAdminAction("del-dev:$deviceId", strings().deviceDeletedToast(devName)) {
            gateway.deleteMobileDevice(deviceId)
            refreshMobileDevices()
        }
    }

    fun renameMobileDevice(deviceId: String, name: String) =
        runAdminAction("ren-dev:$deviceId", strings().savedSettingsToast) {
            gateway.renameMobileDevice(deviceId, name)
            refreshMobileDevices()
        }

    fun enableMobileLan() = runAdminAction("enable-lan", strings().lanEnabledRestart) {
        val updated = gateway.enableMobileLan()
        _state.update { it.copy(admin = it.admin.copy(mobileDevices = updated)) }
        if (updated.requiresRestart) {
            val str = strings()
            showPersistentNotice(
                message = str.lanEnabledRestart,
                tone = ToastTone.INFO,
                actionLabel = str.restartNanobot,
                onAction = { restartGateway() },
            )
        }
    }

    private fun runAdminAction(key: String, successToast: String?, block: suspend () -> Unit) {
        viewModelScope.launch {
            _state.update { it.copy(admin = it.admin.copy(busyKey = key)) }
            try {
                block()
                if (!successToast.isNullOrBlank()) showToast(successToast, ToastTone.SUCCESS)
            } catch (e: Exception) {
                showToast(localizedError(e, strings().actionFailed), ToastTone.ERROR)
            } finally {
                _state.update { it.copy(admin = it.admin.copy(busyKey = null)) }
            }
        }
    }
}
