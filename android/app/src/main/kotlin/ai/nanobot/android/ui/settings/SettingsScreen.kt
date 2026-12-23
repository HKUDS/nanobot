package ai.nanobot.android.ui.settings

import ai.nanobot.android.i18n.AppStrings
import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.i18n.SupportedWebUiLocales
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.state.SettingsSubpage
import ai.nanobot.android.ui.chrome.PopoverActionRow
import ai.nanobot.android.ui.chrome.WorkspaceTopBar
import ai.nanobot.core.design.*
import ai.nanobot.core.design.R as DesignR
import ai.nanobot.core.protocol.*
import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.icu.text.MeasureFormat
import android.icu.util.Measure
import android.icu.util.MeasureUnit
import android.net.Uri
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.Send
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder
import java.text.NumberFormat
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale
import java.util.TimeZone
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.pow
import kotlin.math.roundToInt

/**
 * Full WebUI-parity native Jetpack Compose Settings hub covering all 9 WebUI sections
 * (Overview, Usage, Appearance, Notifications, Models, Capabilities, System + Mobile Devices,
 * Advanced, About) plus multi-word dual-language ranked search across 70+ individual settings.
 */
@Composable
fun SettingsScreen(
    uiState: AppUiState,
    vm: AppViewModel,
    onSendTestNotification: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val subpage = uiState.settingsSubpage
    val settings = uiState.admin.settings
    var sectionMenuOpen by remember { mutableStateOf(false) }
    var searchOpen by remember { mutableStateOf(false) }
    var searchQuery by remember { mutableStateOf("") }

    LaunchedEffect(Unit) {
        vm.refreshSettingsAll()
    }

    // Auto-clear search highlight ring after brief attention window
    val highlightedKey = uiState.admin.highlightedSettingKey
    LaunchedEffect(highlightedKey) {
        if (!highlightedKey.isNullOrBlank()) {
            delay(2800L)
            vm.clearSettingsHighlight()
        }
    }

    // Exact 9 WebUI settings navigation sections (Mobile Devices is embedded in System,
    // while SettingsSubpage.MOBILE_DEVICES remains supported for external deep links).
    val sections: List<Triple<SettingsSubpage, ImageVector, String>> = listOf(
        Triple(SettingsSubpage.HOME, Icons.Outlined.Dashboard, strings.overviewLabel),
        Triple(SettingsSubpage.USAGE, Icons.Outlined.ShowChart, strings.tokenUsage),
        Triple(SettingsSubpage.APPEARANCE, Icons.Outlined.Palette, strings.appearance),
        Triple(SettingsSubpage.NOTIFICATIONS, Icons.Outlined.Notifications, strings.notifications),
        Triple(SettingsSubpage.MODELS, Icons.Outlined.Layers, strings.modelsAndProviders),
        Triple(SettingsSubpage.CAPABILITIES, Icons.Outlined.AutoAwesome, strings.capabilities),
        Triple(SettingsSubpage.SYSTEM, Icons.Outlined.Dns, strings.systemSettings),
        Triple(SettingsSubpage.ADVANCED, Icons.Outlined.Tune, strings.advancedSettings),
        Triple(SettingsSubpage.ABOUT, Icons.Outlined.Info, strings.about),
    )

    val currentTitle = when (subpage) {
        SettingsSubpage.MOBILE_DEVICES -> strings.mobileDevices
        else -> sections.firstOrNull { it.first == subpage }?.third ?: strings.overviewLabel
    }

    val searchIndex = remember(strings.localeCode, settings) {
        buildSettingsSearchItems(strings = strings, settings = settings)
    }
    val searchHits = remember(searchIndex, searchQuery) {
        matchSettingsSearchItems(items = searchIndex, rawQuery = searchQuery, limit = 8)
    }

    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()

    LiquidBackdropHost(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.canvas),
        backdrop = {
            ThemeBackdrop(hero = false)

            LazyColumn(
                modifier = Modifier.fillMaxSize(),
                contentPadding = PaddingValues(
                    start = 16.dp,
                    end = 16.dp,
                    top = statusTop + 56.dp,
                    bottom = navBottom + 28.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(16.dp),
            ) {
                // Centered WebUI Settings section dropdown + right Search trigger
                item(key = "settings-subheader") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 2.dp),
                        ) {
                            Row(
                                modifier = Modifier
                                    .align(Alignment.Center)
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(if (sectionMenuOpen) colors.secondary else Color.Transparent)
                                    .clickable { sectionMenuOpen = !sectionMenuOpen }
                                    .padding(horizontal = 12.dp, vertical = 6.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Text(
                                    text = currentTitle,
                                    color = colors.ink,
                                    fontSize = 15.5.sp,
                                    fontWeight = FontWeight.Medium,
                                )
                                Icon(
                                    imageVector = if (sectionMenuOpen) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                                    contentDescription = null,
                                    tint = colors.muted,
                                    modifier = Modifier.size(18.dp),
                                )
                            }

                            Box(
                                modifier = Modifier
                                    .align(Alignment.CenterEnd)
                                    .size(34.dp)
                                    .clip(CircleShape)
                                    .clickable {
                                        searchOpen = !searchOpen
                                        if (!searchOpen) searchQuery = ""
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = if (searchOpen) Icons.Rounded.Close else Icons.Outlined.Search,
                                    contentDescription = strings.rawText("settings.search.trigger"),
                                    tint = colors.ink.copy(alpha = 0.85f),
                                    modifier = Modifier.size(19.dp),
                                )
                            }
                        }

                        if (searchOpen) {
                            WebSearchField(
                                value = searchQuery,
                                onValueChange = { searchQuery = it },
                                placeholder = strings.searchSettingsPlaceholder,
                            )
                            if (searchQuery.isNotBlank()) {
                                SurfaceGroup(cornerRadius = 18.dp) {
                                    if (searchHits.isEmpty()) {
                                        QuietEmptyState(title = strings.noMatches)
                                    } else {
                                        searchHits.forEachIndexed { idx, hit ->
                                            if (idx > 0) GroupHairline()
                                            Row(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .clickable {
                                                        searchOpen = false
                                                        searchQuery = ""
                                                        vm.openSettings(
                                                            subpage = hit.subpage,
                                                            openCapabilityDialog = hit.featureDialog,
                                                            highlightKey = hit.targetId,
                                                        )
                                                    }
                                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                            ) {
                                                Text(
                                                    text = hit.title,
                                                    color = colors.ink,
                                                    fontSize = 14.sp,
                                                    fontWeight = FontWeight.Medium,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                    modifier = Modifier.weight(1f),
                                                )
                                                Text(
                                                    text = hit.sectionLabel,
                                                    color = colors.muted,
                                                    fontSize = 12.sp,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                // Settings load error card with Retry CTA
                if (uiState.admin.settingsError != null && settings == null) {
                    item(key = "settings-load-error") {
                        SurfaceGroup(cornerRadius = 20.dp, bordered = true) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                SettingsIconBox(icon = Icons.Outlined.ErrorOutline, tint = colors.danger)
                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = strings.settingsLoadError,
                                        color = colors.ink,
                                        fontSize = 14.sp,
                                        fontWeight = FontWeight.Medium,
                                    )
                                    val detail = uiState.admin.settingsError
                                    if (!detail.isNullOrBlank() && detail != strings.settingsLoadError) {
                                        Text(
                                            text = detail,
                                            color = colors.muted,
                                            fontSize = 12.sp,
                                            maxLines = 2,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                                SettingsCompactButton(
                                    label = strings.retry,
                                    primary = true,
                                    onClick = { vm.refreshSettingsAll() },
                                )
                            }
                        }
                    }
                }

                // Inline restart notice when gateway flags pending restart changes
                if (settings?.requiresRestart == true) {
                    item(key = "settings-restart-notice") {
                        SurfaceGroup(cornerRadius = 20.dp, bordered = true) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 16.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                SettingsIconBox(icon = Icons.Outlined.RestartAlt, tint = colors.warning)
                                Text(
                                    text = strings.restartRequired,
                                    color = colors.ink,
                                    fontSize = 13.5.sp,
                                    modifier = Modifier.weight(1f),
                                )
                                SettingsCompactButton(
                                    label = strings.restartNanobot,
                                    primary = true,
                                    onClick = { vm.restartGateway() },
                                )
                            }
                        }
                    }
                }

                when (subpage) {
                    SettingsSubpage.HOME -> item(key = "home") { SettingsOverviewContent(uiState, vm) }
                    SettingsSubpage.USAGE -> item(key = "usage") { UsageContent(uiState, vm) }
                    SettingsSubpage.APPEARANCE -> item(key = "appearance") { AppearanceContent(uiState, vm) }
                    SettingsSubpage.NOTIFICATIONS -> item(key = "notifications") {
                        NotificationsContent(uiState, vm, onSendTestNotification)
                    }
                    SettingsSubpage.MODELS -> item(key = "models") { ModelsContent(uiState, vm) }
                    SettingsSubpage.CAPABILITIES -> item(key = "capabilities") { CapabilitiesContent(uiState, vm) }
                    SettingsSubpage.SYSTEM -> item(key = "system") { SystemContent(uiState, vm) }
                    SettingsSubpage.ADVANCED -> item(key = "advanced") { AdvancedContent(uiState, vm) }
                    SettingsSubpage.MOBILE_DEVICES -> item(key = "mobile") {
                        MobileDevicesSection(uiState = uiState, vm = vm)
                    }
                    SettingsSubpage.ABOUT -> item(key = "about") { AboutContent(uiState, vm) }
                }
            }
        },
        overlay = {
            LiquidGlassPopoverOverlay(
                expanded = sectionMenuOpen,
                onDismiss = { sectionMenuOpen = false },
                alignment = Alignment.TopCenter,
                topPadding = statusTop + 98.dp,
                width = 228.dp,
            ) {
                sections.forEach { (dest, icon, label) ->
                    PopoverActionRow(
                        icon = icon,
                        label = label,
                        selected = dest == subpage || (dest == SettingsSubpage.SYSTEM && subpage == SettingsSubpage.MOBILE_DEVICES),
                        onClick = {
                            sectionMenuOpen = false
                            searchOpen = false
                            searchQuery = ""
                            vm.setSettingsSubpage(dest)
                        },
                    )
                }
            }

            WorkspaceTopBar(
                uiState = uiState,
                vm = vm,
                breadcrumbLabel = strings.settingsTitle,
                showBackCapsule = true,
            )
        },
    )
}

// ==================== Full 70+ Row Settings Search Index ====================

private data class SettingsSearchItem(
    val id: String,
    val subpage: SettingsSubpage,
    val title: String,
    val sectionLabel: String,
    val targetId: String? = null,
    val featureDialog: String? = null,
    val titleLower: String,
    val pathLower: String,
    val pathLeafLower: String,
    val searchText: String,
)

private data class StaticSearchEntry(
    val id: String,
    val subpage: SettingsSubpage,
    val sectionKey: String,
    val labelKey: String,
    val helpKeys: List<String> = emptyList(),
    val sectionLabelKey: String? = null,
    val targetId: String? = id,
    val featureDialog: String? = null,
    val requiresSettings: Boolean = false,
)

private data class RuntimeFieldSpec(
    val group: String,
    val path: String,
    val page: String,
    val options: List<String> = emptyList(),
    val isIdleCompaction: Boolean = false,
)

private val STATIC_SEARCH_ENTRIES: List<StaticSearchEntry> = listOf(
    StaticSearchEntry("appearance:theme", SettingsSubpage.APPEARANCE, "appearance", "settings.rows.theme", listOf("settings.appearance.system", "settings.values.light", "settings.values.dark")),
    StaticSearchEntry("appearance:style", SettingsSubpage.APPEARANCE, "appearance", "settings.appearance.style", listOf("settings.appearance.paper", "settings.appearance.sunset", "settings.appearance.customStyle", "settings.appearance.texture", "settings.appearance.wallpaper", "settings.appearance.background", "settings.appearance.backgroundBlur", "settings.appearance.backgroundFade")),
    StaticSearchEntry("appearance:reading-size", SettingsSubpage.APPEARANCE, "appearance", "settings.rows.readingTextSize", listOf("settings.appearance.reading", "settings.appearance.readingHelp", "settings.appearance.customSize")),
    StaticSearchEntry("appearance:code-wrap", SettingsSubpage.APPEARANCE, "appearance", "settings.rows.codeWrap", listOf("settings.help.codeWrap")),
    StaticSearchEntry("appearance:streaming-text", SettingsSubpage.APPEARANCE, "appearance", "settings.rows.streamingText", listOf("settings.appearance.streamLetterHelp", "settings.appearance.streamWordHelp", "settings.appearance.streamPhraseHelp")),
    StaticSearchEntry("appearance:language", SettingsSubpage.APPEARANCE, "appearance", "settings.rows.language"),
    StaticSearchEntry("appearance:brand-logos", SettingsSubpage.APPEARANCE, "appearance", "settings.rows.brandLogos", listOf("settings.legal.thirdPartyBrands")),
    StaticSearchEntry("appearance:activity-mode", SettingsSubpage.APPEARANCE, "appearance", "settings.rows.activityMode", listOf("settings.appearance.process", "settings.appearance.processHelp", "settings.appearance.autoHelp", "settings.appearance.expandedHelp")),
    StaticSearchEntry("appearance:file-edit-display", SettingsSubpage.APPEARANCE, "appearance", "settings.rows.fileEditDisplay", listOf("settings.appearance.summaryHelp", "settings.appearance.diffHelp", "settings.appearance.collapsedHelp")),
    StaticSearchEntry("notifications:browser", SettingsSubpage.NOTIFICATIONS, "notifications", "settings.rows.browserNotifications", listOf("settings.help.browserNotifications")),
    StaticSearchEntry("notifications:reply-preview", SettingsSubpage.NOTIFICATIONS, "notifications", "settings.rows.notificationReplyPreview", listOf("settings.help.notificationReplyPreview")),
    StaticSearchEntry("notifications:sound", SettingsSubpage.NOTIFICATIONS, "notifications", "settings.rows.notificationSound", listOf("settings.help.notificationSound")),
    StaticSearchEntry("section:usage", SettingsSubpage.USAGE, "usage", "settings.nav.usage", listOf("settings.usage.cacheHitRate", "settings.usage.bySource", "settings.usage.modelsArenaTitle"), sectionLabelKey = "settings.sidebar.title", targetId = null),
    StaticSearchEntry("models:presets", SettingsSubpage.MODELS, "models", "settings.models.presets", listOf("settings.models.newPresetHelp", "settings.models.reasoningEffort", "settings.rows.contextWindow", "settings.models.temperature", "settings.models.maxTokens", "settings.models.imageInput"), requiresSettings = true),
    StaticSearchEntry("models:new-preset", SettingsSubpage.MODELS, "models", "settings.models.newPreset", listOf("settings.models.newPresetHelp"), requiresSettings = true),
    StaticSearchEntry("models:providers", SettingsSubpage.MODELS, "models", "settings.providers.manageProviders", listOf("settings.nav.providers", "settings.byok.apiKey"), requiresSettings = true),
    StaticSearchEntry("capabilities:image", SettingsSubpage.CAPABILITIES, "capabilities", "settings.rows.imageGeneration", requiresSettings = true),
    StaticSearchEntry("image:model", SettingsSubpage.CAPABILITIES, "capabilities", "settings.rows.imageModel", sectionLabelKey = "settings.rows.imageGeneration", featureDialog = "image", requiresSettings = true),
    StaticSearchEntry("image:aspect-ratio", SettingsSubpage.CAPABILITIES, "capabilities", "settings.rows.defaultAspectRatio", sectionLabelKey = "settings.rows.imageGeneration", featureDialog = "image", requiresSettings = true),
    StaticSearchEntry("image:size", SettingsSubpage.CAPABILITIES, "capabilities", "settings.rows.defaultImageSize", sectionLabelKey = "settings.rows.imageGeneration", featureDialog = "image", requiresSettings = true),
    StaticSearchEntry("image:max-images", SettingsSubpage.CAPABILITIES, "capabilities", "settings.rows.maxImagesPerTurn", sectionLabelKey = "settings.rows.imageGeneration", featureDialog = "image", requiresSettings = true),
    StaticSearchEntry("capabilities:voice", SettingsSubpage.CAPABILITIES, "capabilities", "settings.rows.transcription", listOf("settings.help.transcription"), requiresSettings = true),
    StaticSearchEntry("voice:language", SettingsSubpage.CAPABILITIES, "capabilities", "settings.rows.transcriptionLanguage", listOf("settings.help.transcriptionLanguage"), sectionLabelKey = "settings.rows.transcription", featureDialog = "voice", requiresSettings = true),
    StaticSearchEntry("voice:duration", SettingsSubpage.CAPABILITIES, "capabilities", "settings.rows.voiceDuration", sectionLabelKey = "settings.rows.transcription", featureDialog = "voice", requiresSettings = true),
    StaticSearchEntry("voice:upload", SettingsSubpage.CAPABILITIES, "capabilities", "settings.rows.voiceUpload", sectionLabelKey = "settings.rows.transcription", featureDialog = "voice", requiresSettings = true),
    StaticSearchEntry("web:provider", SettingsSubpage.CAPABILITIES, "capabilities", "settings.byok.webSearch.provider", listOf("settings.sections.webSearch", "settings.byok.apiKey", "settings.byok.webSearch.baseUrl"), sectionLabelKey = "settings.runtimeConfig.groups.web.title", featureDialog = "browser", requiresSettings = true),
    StaticSearchEntry("web:max-results", SettingsSubpage.CAPABILITIES, "capabilities", "settings.rows.maxResults", sectionLabelKey = "settings.runtimeConfig.groups.web.title", featureDialog = "browser", requiresSettings = true),
    StaticSearchEntry("web:timeout", SettingsSubpage.CAPABILITIES, "capabilities", "settings.rows.timeout", sectionLabelKey = "settings.runtimeConfig.groups.web.title", featureDialog = "browser", requiresSettings = true),
    StaticSearchEntry("web:jina-reader", SettingsSubpage.CAPABILITIES, "capabilities", "settings.rows.jinaReader", listOf("settings.help.jinaReader"), sectionLabelKey = "settings.runtimeConfig.groups.web.title", featureDialog = "browser", requiresSettings = true),
    StaticSearchEntry("runtime:mobile-devices", SettingsSubpage.SYSTEM, "runtime", "mobileDevices.section", listOf("mobileDevices.pairTitle", "mobileDevices.enableLan", "mobileDevices.dialogTitle")),
    StaticSearchEntry("advanced:local-service-access", SettingsSubpage.ADVANCED, "advanced", "settings.rows.localServiceAccess", listOf("settings.help.localServiceAccess"), requiresSettings = true),
    StaticSearchEntry("advanced:default-access", SettingsSubpage.ADVANCED, "advanced", "settings.rows.webuiDefaultAccess", listOf("settings.help.webuiDefaultAccess", "settings.values.defaultPermission", "settings.values.fullAccess"), requiresSettings = true),
    StaticSearchEntry("runtime:config-path", SettingsSubpage.SYSTEM, "runtime", "settings.rows.configPath", listOf("settings.rows.workspacePath", "settings.rows.gateway", "settings.rows.restart"), requiresSettings = true),
    StaticSearchEntry("about:version", SettingsSubpage.ABOUT, "about", "settings.about.version", listOf("settings.about.checkForUpdates", "updates.channel.receivePreview", "settings.about.sourceCode", "settings.about.documentation", "settings.about.reportIssue")),
)

private val RUNTIME_SEARCH_FIELDS: List<RuntimeFieldSpec> = listOf(
    RuntimeFieldSpec("observability", "agents.defaults.langfuse_enabled", "runtime"),
    RuntimeFieldSpec("identity", "agents.defaults.timezone_mode", "runtime", listOf("manual", "auto")),
    RuntimeFieldSpec("identity", "agents.defaults.timezone", "runtime"),
    RuntimeFieldSpec("memory", "agents.defaults.dream.enabled", "memory"),
    RuntimeFieldSpec("execution", "agents.defaults.provider_retry_mode", "advanced", listOf("standard", "persistent")),
    RuntimeFieldSpec("execution", "agents.defaults.max_tool_iterations", "advanced"),
    RuntimeFieldSpec("execution", "agents.defaults.max_concurrent_subagents", "advanced"),
    RuntimeFieldSpec("execution", "agents.defaults.max_tool_result_chars", "advanced"),
    RuntimeFieldSpec("execution", "agents.defaults.tool_hint_max_length", "advanced"),
    RuntimeFieldSpec("execution", "tools.max_session_messages_per_minute", "advanced"),
    RuntimeFieldSpec("sessions", "agents.defaults.session_ttl_minutes", "runtime", isIdleCompaction = true),
    RuntimeFieldSpec("tools", "tools.exec.enable", "runtime"),
    RuntimeFieldSpec("tools", "tools.file.enable", "runtime"),
    RuntimeFieldSpec("web", "tools.web.enable", "browser"),
    RuntimeFieldSpec("shell", "tools.exec.timeout", "advanced"),
    RuntimeFieldSpec("shell", "tools.exec.path_prepend", "advanced"),
    RuntimeFieldSpec("shell", "tools.exec.path_append", "advanced"),
    RuntimeFieldSpec("shell", "tools.exec.sandbox", "advanced", listOf("bwrap", "seatbelt")),
    RuntimeFieldSpec("shell", "tools.exec.sandbox_launcher", "advanced"),
    RuntimeFieldSpec("shell", "tools.exec.sandbox_ro_binds", "advanced"),
    RuntimeFieldSpec("shell", "tools.exec.sandbox_rw_binds", "advanced"),
    RuntimeFieldSpec("shell", "tools.exec.allowed_env_keys", "advanced"),
    RuntimeFieldSpec("shell", "tools.exec.allow_patterns", "advanced"),
    RuntimeFieldSpec("shell", "tools.exec.deny_patterns", "advanced"),
    RuntimeFieldSpec("proxy", "network.proxy", "advanced"),
    RuntimeFieldSpec("network", "tools.web.use_proxy", "network"),
    RuntimeFieldSpec("network", "tools.web.user_agent", "network"),
    RuntimeFieldSpec("safety", "tools.restrict_to_workspace", "advanced"),
    RuntimeFieldSpec("safety", "tools.webui_allow_remote_package_install", "advanced"),
    RuntimeFieldSpec("safety", "tools.ssrf_whitelist", "advanced"),
    RuntimeFieldSpec("cli", "tools.cli_apps.install_timeout", "advanced"),
    RuntimeFieldSpec("cli", "tools.cli_apps.run_timeout", "advanced"),
    RuntimeFieldSpec("cli", "tools.cli_apps.catalog_ttl_seconds", "advanced"),
    RuntimeFieldSpec("gateway", "gateway.host", "advanced"),
    RuntimeFieldSpec("gateway", "gateway.port", "advanced"),
    RuntimeFieldSpec("gateway", "gateway.restart_mode", "advanced", listOf("auto", "exec", "spawn", "exit")),
    RuntimeFieldSpec("storage", "tools.image_generation.save_dir", "image"),
)

private fun buildSettingsSearchItems(
    strings: AppStrings,
    settings: SettingsPayloadWire?,
): List<SettingsSearchItem> {
    fun localizedCopy(keys: List<String>): List<String> = buildList {
        for (k in keys) {
            if (!strings.hasKey(k)) continue
            val active = strings.rawText(k)
            if (active.isNotBlank()) add(active)
            val en = strings.rawEnglish(k)
            if (en.isNotBlank() && en != active) add(en)
        }
    }

    fun makeItem(
        id: String,
        subpage: SettingsSubpage,
        title: String,
        sectionLabel: String,
        targetId: String? = null,
        featureDialog: String? = null,
        configPath: String = "",
        extraCopy: List<String> = emptyList(),
    ): SettingsSearchItem {
        val pathLower = configPath.lowercase(Locale.ROOT)
        val leafLower = configPath.substringAfterLast('.').lowercase(Locale.ROOT)
        val joined = buildList {
            add(title)
            add(sectionLabel)
            if (configPath.isNotBlank()) {
                add(configPath)
                add(configPath.replace('.', ' ').replace('_', ' '))
            }
            addAll(extraCopy)
        }.joinToString(" ").lowercase(Locale.ROOT)
        return SettingsSearchItem(
            id = id,
            subpage = subpage,
            title = title,
            sectionLabel = sectionLabel,
            targetId = targetId,
            featureDialog = featureDialog,
            titleLower = title.lowercase(Locale.ROOT),
            pathLower = pathLower,
            pathLeafLower = leafLower,
            searchText = joined,
        )
    }

    val items = mutableListOf<SettingsSearchItem>()
    val providers = settings?.parsedProviders().orEmpty()
    val webSearchProviders = settings?.parsedWebSearch()?.providers.orEmpty()

    for (entry in STATIC_SEARCH_ENTRIES) {
        if (entry.requiresSettings && settings == null) continue
        val sectionKey = entry.sectionLabelKey ?: "settings.nav.${entry.sectionKey}"
        val dynamicCopy = when (entry.id) {
            "models:providers" -> providers.flatMap { listOf(it.name, it.resolvedLabel) }
            "web:provider" -> webSearchProviders.flatMap { listOf(it.name, it.label) }
            else -> emptyList()
        }
        items.add(
            makeItem(
                id = entry.id,
                subpage = entry.subpage,
                title = strings.rawText(entry.labelKey),
                sectionLabel = strings.rawText(sectionKey),
                targetId = entry.targetId,
                featureDialog = entry.featureDialog,
                extraCopy = localizedCopy(listOf(entry.labelKey, sectionKey) + entry.helpKeys) + dynamicCopy,
            ),
        )
    }

    if (settings != null) {
        for (field in RUNTIME_SEARCH_FIELDS) {
            val fieldKey = field.path.replace('.', '_')
            val title: String
            val copyKeys: List<String>
            when {
                field.path == "agents.defaults.langfuse_enabled" -> {
                    title = "Langfuse"
                    copyKeys = listOf("settings.observability.title", "settings.observability.allow", "settings.observability.environment")
                }
                field.isIdleCompaction -> {
                    title = strings.rawText("settings.runtimeConfig.idleCompaction.label")
                    copyKeys = listOf(
                        "settings.runtimeConfig.idleCompaction.label",
                        "settings.runtimeConfig.idleCompaction.help",
                        "settings.runtimeConfig.groups.${field.group}.title",
                    )
                }
                field.path == "tools.exec.sandbox_launcher" -> {
                    title = strings.rawText("settings.sandbox.path")
                    copyKeys = listOf("settings.sandbox.title", "settings.sandbox.path", "settings.sandbox.pathHelp")
                }
                else -> {
                    title = strings.rawText("settings.runtimeConfig.fields.$fieldKey.label")
                    copyKeys = listOf(
                        "settings.runtimeConfig.fields.$fieldKey.label",
                        "settings.runtimeConfig.fields.$fieldKey.help",
                        "settings.runtimeConfig.groups.${field.group}.title",
                    )
                }
            }

            val subpage: SettingsSubpage
            val sectionLabelKey: String
            var featureDialog: String? = null
            when (field.page) {
                "runtime" -> {
                    subpage = SettingsSubpage.SYSTEM
                    sectionLabelKey = "settings.nav.runtime"
                }
                "memory", "browser" -> {
                    subpage = SettingsSubpage.CAPABILITIES
                    sectionLabelKey = "settings.nav.capabilities"
                }
                "network" -> {
                    subpage = SettingsSubpage.CAPABILITIES
                    sectionLabelKey = "settings.runtimeConfig.groups.web.title"
                    featureDialog = "browser"
                }
                "image" -> {
                    subpage = SettingsSubpage.CAPABILITIES
                    sectionLabelKey = "settings.rows.imageGeneration"
                    featureDialog = "image"
                }
                else -> {
                    subpage = SettingsSubpage.ADVANCED
                    sectionLabelKey = "settings.nav.advanced"
                }
            }

            items.add(
                makeItem(
                    id = "runtime:${field.path}",
                    subpage = subpage,
                    title = title,
                    sectionLabel = strings.rawText(sectionLabelKey),
                    targetId = "runtime-${field.path}",
                    featureDialog = featureDialog,
                    configPath = field.path,
                    extraCopy = localizedCopy(copyKeys + sectionLabelKey) + field.options,
                ),
            )
        }
    }

    return items
}

private fun matchSettingsSearchItems(
    items: List<SettingsSearchItem>,
    rawQuery: String,
    limit: Int = 8,
): List<SettingsSearchItem> {
    val queryLower = rawQuery.trim().lowercase(Locale.ROOT)
    if (queryLower.isEmpty()) return emptyList()
    val words = queryLower.split(Regex("\\s+")).filter { it.isNotEmpty() }
    val scored = mutableListOf<Triple<SettingsSearchItem, Int, Int>>()
    items.forEachIndexed { idx, item ->
        if (words.all { item.searchText.contains(it) }) {
            val score = when {
                item.titleLower == queryLower || item.pathLower == queryLower || item.pathLeafLower == queryLower -> 0
                item.titleLower.startsWith(queryLower) || item.pathLower.startsWith(queryLower) || item.pathLeafLower.startsWith(queryLower) -> 1
                item.titleLower.contains(queryLower) || (item.pathLower.isNotEmpty() && item.pathLower.contains(queryLower)) -> 2
                else -> 3
            }
            scored.add(Triple(item, score, idx))
        }
    }
    scored.sortWith(compareBy<Triple<SettingsSearchItem, Int, Int>> { it.second }.thenBy { it.third })
    return scored.take(limit).map { it.first }
}

// ==================== Token Usage Analytics Engine ====================

private data class UsageDailySlot(
    val date: String,
    val usage: DailyUsageWire?,
)

private data class UsageWindowMetrics(
    val total30d: Long,
    val dailyAverage30d: Double,
    val total365d: Long,
    val cacheRead30d: Long,
    val cacheHitRate: Double?,
    val requests30d: Long,
    val successRate: Double?,
    val peakDay: Long,
)

private data class HeatmapCell(
    val date: String,
    val usage: DailyUsageWire?,
    val tokens: Long,
    val level: Int, // 0..5
    val future: Boolean,
    val isToday: Boolean,
)

private data class HeatmapGrid(
    val weeks: Int,
    val columns: List<List<HeatmapCell>>,
    val months: List<Pair<Int, String>>,
    val windowTotal: Long,
    val peakTokens: Long,
)

private data class WeeklyBucket(
    val startDate: String,
    val endDate: String,
    val totalTokens: Long,
    val requests: Long,
    val activeDays: Int,
    val deltaRatio: Double?,
)

private data class SourceShare(
    val source: String, // user, dream, cron, api, system, other
    val tokens: Long,
    val share: Double,
)

private fun todayIsoInTimezone(timeZone: String?): LocalDate {
    val zone = if (!timeZone.isNullOrBlank()) {
        runCatching { ZoneId.of(timeZone) }.getOrDefault(ZoneId.systemDefault())
    } else {
        ZoneId.systemDefault()
    }
    return LocalDate.now(zone)
}

private fun parseIsoDateOrNull(iso: String): LocalDate? = runCatching { LocalDate.parse(iso) }.getOrNull()

private fun tokenSegments(day: DailyUsageWire?): List<Long> {
    if (day == null) return listOf(0L, 0L, 0L, 0L, 0L, 0L)
    val observed = day.cacheReadObservedInputTokens
    val hasExplicitMiss = day.cacheMissTokens > 0L || day.cacheUnknownTokens > 0L || day.cacheWriteTokens > 0L
    val cachedInput = day.cacheReadTokens.coerceAtLeast(0L)
    val cacheWrite = if (hasExplicitMiss) day.cacheWriteTokens.coerceAtLeast(0L) else 0L
    val cacheMiss = if (hasExplicitMiss) day.cacheMissTokens.coerceAtLeast(0L) else (observed - cachedInput).coerceAtLeast(0L)
    val cacheUnknown = if (hasExplicitMiss) day.cacheUnknownTokens.coerceAtLeast(0L) else (day.inputTokens - observed).coerceAtLeast(0L)
    val output = day.outputTokens.coerceAtLeast(0L)
    val other = (day.totalTokens - day.inputTokens - day.outputTokens).coerceAtLeast(0L)
    return listOf(cachedInput, cacheWrite, cacheMiss, cacheUnknown, output, other)
}

private fun buildDailyWindow(usage: UsageSnapshotWire?, today: LocalDate, count: Int): List<UsageDailySlot> {
    val byDate = usage?.daily?.associateBy { it.date }.orEmpty()
    return (0 until count).map { idx ->
        val d = today.minusDays((count - 1 - idx).toLong()).toString()
        UsageDailySlot(date = d, usage = byDate[d])
    }
}

private fun summarizeWindowMetrics(usage: UsageSnapshotWire?, days: List<UsageDailySlot>): UsageWindowMetrics {
    val sum30 = days.sumOf { it.usage?.totalTokens ?: 0L }
    val total30d = if (usage != null && usage.tokens30d > 0L) usage.tokens30d else sum30
    val dailyAverage30d = total30d.toDouble() / max(1, days.size).toDouble()
    val total365d = usage?.tokens365d?.takeIf { it > 0L }
        ?: usage?.daily?.sumOf { it.totalTokens }
        ?: total30d
    val cacheRead30d = usage?.cacheReadTokens30d?.takeIf { it > 0L }
        ?: days.sumOf { it.usage?.cachedTokens ?: 0L }
    val cacheObserved30d = usage?.cacheReadObservedInputTokens30d?.takeIf { it > 0L }
        ?: days.sumOf { it.usage?.cacheReadObservedInputTokens ?: 0L }
    val cacheHitRate: Double? = usage?.cacheReadRate30d
        ?: if (cacheObserved30d > 0L) (cacheRead30d.toDouble() / cacheObserved30d.toDouble()).coerceIn(0.0, 1.0) else null
    val requests30d = usage?.requests30d?.takeIf { it > 0L }
        ?: days.sumOf { it.usage?.requests ?: 0L }
    val failed30d = usage?.failedRequests30d
        ?: days.sumOf { it.usage?.failedRequests ?: 0L }
    val successRate = if (requests30d > 0L) ((requests30d - failed30d).coerceAtLeast(0L).toDouble() / requests30d.toDouble()) else null
    val peakDay = max(usage?.peakDayTokens ?: 0L, days.maxOfOrNull { it.usage?.totalTokens ?: 0L } ?: 0L)
    return UsageWindowMetrics(
        total30d = total30d,
        dailyAverage30d = dailyAverage30d,
        total365d = total365d,
        cacheRead30d = cacheRead30d,
        cacheHitRate = cacheHitRate,
        requests30d = requests30d,
        successRate = successRate,
        peakDay = peakDay,
    )
}

private fun intensityLevel(tokens: Long, scaleMax: Double): Int {
    if (tokens <= 0L || scaleMax <= 0.0) return 0
    val perceptual = min(1.0, tokens.toDouble() / scaleMax).pow(0.56)
    return when {
        perceptual >= 0.88 -> 5
        perceptual >= 0.68 -> 4
        perceptual >= 0.46 -> 3
        perceptual >= 0.24 -> 2
        else -> 1
    }
}

private fun buildHeatmapGrid(usage: UsageSnapshotWire?, today: LocalDate, weeks: Int, locale: Locale): HeatmapGrid {
    val byDate = usage?.daily?.associateBy { it.date }.orEmpty()
    val isoDow = today.dayOfWeek.value - 1 // Monday=0..Sunday=6
    val startMonday = today.minusDays(isoDow.toLong()).minusWeeks((weeks - 1).toLong())

    var peakTokens = 0L
    var windowTotal = 0L
    val activeValues = mutableListOf<Long>()

    data class RawCell(val date: String, val localDate: LocalDate, val usage: DailyUsageWire?, val tokens: Long, val future: Boolean)

    val rawCols = (0 until weeks).map { col ->
        (0 until 7).map { row ->
            val ld = startMonday.plusDays((col * 7 + row).toLong())
            val iso = ld.toString()
            val future = ld.isAfter(today)
            val u = if (future) null else byDate[iso]
            val tokens = u?.totalTokens ?: 0L
            if (!future && tokens > 0L) {
                windowTotal += tokens
                activeValues.add(tokens)
                if (tokens > peakTokens) peakTokens = tokens
            }
            RawCell(iso, ld, u, tokens, future)
        }
    }

    var scaleMax = peakTokens.toDouble()
    if (activeValues.size >= 12) {
        activeValues.sort()
        val p94 = activeValues[min(activeValues.lastIndex, (activeValues.size * 0.94).toInt())]
        scaleMax = max(1.0, min(peakTokens.toDouble(), p94 * 1.15))
    }

    val columns = rawCols.map { col ->
        col.map { cell ->
            HeatmapCell(
                date = cell.date,
                usage = cell.usage,
                tokens = cell.tokens,
                level = if (cell.future) 0 else intensityLevel(cell.tokens, scaleMax),
                future = cell.future,
                isToday = cell.localDate == today,
            )
        }
    }

    val monthFmt = DateTimeFormatter.ofPattern("MMM", locale)
    val months = mutableListOf<Pair<Int, String>>()
    var lastMonth = -1
    rawCols.forEachIndexed { colIdx, col ->
        val firstDay = col.first().localDate
        if (firstDay.monthValue != lastMonth) {
            if (months.isEmpty() || colIdx - months.last().first >= 3) {
                months.add(colIdx to firstDay.format(monthFmt))
            }
            lastMonth = firstDay.monthValue
        }
    }

    return HeatmapGrid(
        weeks = weeks,
        columns = columns,
        months = months,
        windowTotal = windowTotal,
        peakTokens = peakTokens,
    )
}

private fun buildWeeklyBuckets(usage: UsageSnapshotWire?, today: LocalDate, weeks: Int): List<WeeklyBucket> {
    val byDate = usage?.daily?.associateBy { it.date }.orEmpty()
    val isoDow = today.dayOfWeek.value - 1
    val thisMonday = today.minusDays(isoDow.toLong())
    val raw = (0 until weeks).map { idx ->
        val monday = thisMonday.minusWeeks((weeks - 1 - idx).toLong())
        val sunday = monday.plusDays(6)
        var total = 0L
        var reqs = 0L
        var active = 0
        for (d in 0..6) {
            val ld = monday.plusDays(d.toLong())
            if (ld.isAfter(today)) continue
            val u = byDate[ld.toString()]
            if (u != null && u.totalTokens > 0L) {
                total += u.totalTokens
                reqs += u.requests
                active += 1
            }
        }
        WeeklyBucket(
            startDate = monday.toString(),
            endDate = (if (sunday.isAfter(today)) today else sunday).toString(),
            totalTokens = total,
            requests = reqs,
            activeDays = active,
            deltaRatio = null,
        )
    }
    return raw.mapIndexed { idx, bucket ->
        val prev = raw.getOrNull(idx - 1)?.totalTokens ?: 0L
        val delta = if (idx > 0 && prev > 0L) (bucket.totalTokens - prev).toDouble() / prev.toDouble() else null
        bucket.copy(deltaRatio = delta)
    }
}

private fun buildSourceShares(days: List<UsageDailySlot>): List<SourceShare> {
    val knownKeys = listOf("user", "dream", "cron", "api", "system")
    val totals = LinkedHashMap<String, Long>()
    for (slot in days) {
        val u = slot.usage ?: continue
        var accounted = 0L
        u.sources.forEach { (k, src) ->
            val key = if (k in knownKeys) k else "other"
            totals[key] = (totals[key] ?: 0L) + src.totalTokens
            accounted += src.totalTokens
        }
        val rem = (u.totalTokens - accounted).coerceAtLeast(0L)
        if (rem > 0L && u.sources.isNotEmpty()) {
            totals["other"] = (totals["other"] ?: 0L) + rem
        }
    }
    val grand = totals.values.sum()
    if (grand <= 0L) return emptyList()
    val ordered = (knownKeys + "other").mapNotNull { k ->
        val v = totals[k] ?: 0L
        if (v > 0L) SourceShare(source = k, tokens = v, share = v.toDouble() / grand.toDouble()) else null
    }
    return ordered
}

private fun usageModelSeriesColors(colors: NanobotColors): List<Color> = listOf(
    colors.brand,
    if (colors.isDark) Color(0xFF91D6DE) else Color(0xFF207781),
    if (colors.isDark) Color(0xFFC6C9E4) else Color(0xFF50598E),
    if (colors.isDark) Color(0xFFFBCB89) else Color(0xFFF4A949),
    if (colors.isDark) Color(0xFF6EE7B7) else Color(0xFF059669),
    colors.muted.copy(alpha = 0.65f),
)

private fun usageSourceColor(source: String, colors: NanobotColors): Color = when (source) {
    "user" -> colors.brand
    "dream" -> colors.teal
    "cron" -> colors.indigo
    "api" -> if (colors.isDark) Color(0xFFFBCB89) else Color(0xFFC6681B)
    "system" -> colors.muted.copy(alpha = 0.72f)
    else -> colors.muted.copy(alpha = 0.42f)
}

private fun usageSourceLabel(source: String, strings: AppStrings): String = when (source) {
    "user" -> strings.rawText("settings.usage.sources.user")
    "dream" -> strings.rawText("settings.usage.sources.dream")
    "cron" -> strings.rawText("settings.usage.sources.cron")
    "api" -> strings.rawText("settings.usage.sources.api")
    "system" -> strings.rawText("settings.usage.sources.system")
    else -> strings.rawText("settings.usage.unclassified")
}

private fun heatmapLevelColor(level: Int, colors: NanobotColors): Color = when (level) {
    0 -> colors.secondary.copy(alpha = if (colors.isDark) 0.55f else 0.75f)
    1 -> colors.brand.copy(alpha = if (colors.isDark) 0.24f else 0.20f)
    2 -> colors.brand.copy(alpha = if (colors.isDark) 0.42f else 0.38f)
    3 -> colors.brand.copy(alpha = if (colors.isDark) 0.62f else 0.58f)
    4 -> colors.brand.copy(alpha = if (colors.isDark) 0.82f else 0.78f)
    else -> colors.brand
}

private fun formatCompactTokens(value: Long): String {
    val absVal = abs(value)
    return when {
        absVal >= 1_000_000_000L -> String.format(Locale.US, "%.1fB", value / 1_000_000_000.0)
        absVal >= 1_000_000L -> String.format(Locale.US, "%.1fM", value / 1_000_000.0)
        absVal >= 10_000L -> String.format(Locale.US, "%.1fK", value / 1_000.0)
        absVal >= 1_000L -> String.format(Locale.US, "%.2fK", value / 1_000.0)
        else -> NumberFormat.getIntegerInstance().format(value)
    }
}

private fun formatPercent(ratio: Double): String {
    val pct = (ratio * 100.0).coerceIn(0.0, 100.0)
    return if (pct >= 10.0 || pct == 0.0) String.format(Locale.US, "%.0f%%", pct)
    else String.format(Locale.US, "%.1f%%", pct)
}

private fun formatShortDate(iso: String, locale: Locale): String {
    val ld = parseIsoDateOrNull(iso) ?: return iso
    return ld.format(DateTimeFormatter.ofPattern("MMM d", locale))
}

@Composable
private fun TokenUsageActivityCard(
    usage: UsageSnapshotWire?,
    timezone: String?,
    isOverview: Boolean,
    onOpenDetails: (() -> Unit)? = null,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val locale = remember(strings.localeCode) { Locale.forLanguageTag(strings.localeCode) }
    val today = remember(timezone) { todayIsoInTimezone(timezone) }
    val days30 = remember(usage, today) { buildDailyWindow(usage, today, 30) }
    val metrics = remember(usage, days30) { summarizeWindowMetrics(usage, days30) }
    val heatmap = remember(usage, today, strings.localeCode) { buildHeatmapGrid(usage, today, 28, locale) }
    val weekly = remember(usage, today) { buildWeeklyBuckets(usage, today, 20) }
    val sources = remember(days30) { buildSourceShares(days30) }

    var chartMode by remember { mutableStateOf("daily") } // daily | weekly
    var inspectedCell by remember(usage) { mutableStateOf<HeatmapCell?>(null) }
    var inspectedWeek by remember(usage) { mutableStateOf<WeeklyBucket?>(null) }

    SurfaceGroup(cornerRadius = 22.dp) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 18.dp, vertical = 16.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Top title + optional View details link
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = strings.tokens30d,
                        color = colors.ink,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    if (isOverview) {
                        Text(
                            text = strings.last30Days,
                            color = colors.muted,
                            fontSize = 12.sp,
                        )
                    }
                }
                if (onOpenDetails != null) {
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(onClick = onOpenDetails)
                            .padding(horizontal = 6.dp, vertical = 3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = strings.viewDetails,
                            color = colors.muted,
                            fontSize = 12.5.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        Icon(
                            imageVector = Icons.Rounded.ChevronRight,
                            contentDescription = null,
                            tint = colors.muted,
                            modifier = Modifier.size(15.dp),
                        )
                    }
                }
            }

            // Hero total + Daily/Weekly switcher
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(
                        text = formatCompactTokens(metrics.total30d),
                        color = colors.ink,
                        fontSize = if (isOverview) 28.sp else 24.sp,
                        fontWeight = FontWeight.SemiBold,
                        fontFamily = FontFamily.SansSerif,
                    )
                    if (metrics.total30d == 0L) {
                        Text(
                            text = strings.noUsageActivity,
                            color = colors.muted,
                            fontSize = 12.sp,
                        )
                    }
                }

                SegmentedTrack(
                    options = listOf(
                        "daily" to strings.usageModeDaily,
                        "weekly" to strings.usageModeWeekly,
                    ),
                    selected = chartMode,
                    onSelect = {
                        chartMode = it
                        inspectedCell = null
                        inspectedWeek = null
                    },
                    compact = true,
                )
            }

            if (chartMode == "daily") {
                // 28-week horizontal scrollable heatmap grid with month labels
                val scrollState = rememberScrollState()
                LaunchedEffect(heatmap.weeks) {
                    scrollState.scrollTo(scrollState.maxValue)
                }
                val cellSize = 11.dp
                val cellGap = 3.dp
                val colWidth = cellSize + cellGap

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(scrollState),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        // Month labels row
                        Box(
                            modifier = Modifier
                                .width(colWidth * heatmap.weeks)
                                .height(15.dp),
                        ) {
                            heatmap.months.forEach { (colIdx, label) ->
                                Text(
                                    text = label,
                                    color = colors.muted,
                                    fontSize = 10.sp,
                                    maxLines = 1,
                                    modifier = Modifier.offset(x = colWidth * colIdx),
                                )
                            }
                        }

                        // 7-row x N-week grid
                        Row(horizontalArrangement = Arrangement.spacedBy(cellGap)) {
                            heatmap.columns.forEach { col ->
                                Column(verticalArrangement = Arrangement.spacedBy(cellGap)) {
                                    col.forEach { cell ->
                                        val isSelected = inspectedCell?.date == cell.date
                                        val cellBg = if (cell.future) Color.Transparent else heatmapLevelColor(cell.level, colors)
                                        Box(
                                            modifier = Modifier
                                                .size(cellSize)
                                                .clip(RoundedCornerShape(2.5.dp))
                                                .background(cellBg)
                                                .then(
                                                    when {
                                                        isSelected -> Modifier.border(1.2.dp, colors.ink, RoundedCornerShape(2.5.dp))
                                                        cell.isToday -> Modifier.border(0.8.dp, colors.brand, RoundedCornerShape(2.5.dp))
                                                        else -> Modifier
                                                    },
                                                )
                                                .clickable(enabled = !cell.future) {
                                                    inspectedCell = if (isSelected) null else cell
                                                },
                                        )
                                    }
                                }
                            }
                        }
                    }

                    // Inspected day pill or Less/More legend
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        val active = inspectedCell
                        if (active != null) {
                            Text(
                                text = strings.rawText(
                                    "settings.usage.cellTitle",
                                    "date" to formatShortDate(active.date, locale),
                                    "tokens" to formatCompactTokens(active.tokens),
                                    "requests" to "${active.usage?.requests ?: 0L}",
                                ),
                                color = colors.ink,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                        } else {
                            Spacer(modifier = Modifier.weight(1f))
                        }
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Text(
                                text = strings.rawText("settings.usage.intensityLess"),
                                color = colors.muted,
                                fontSize = 10.5.sp,
                            )
                            (0..5).forEach { lvl ->
                                Box(
                                    modifier = Modifier
                                        .size(9.dp)
                                        .clip(RoundedCornerShape(2.dp))
                                        .background(heatmapLevelColor(lvl, colors)),
                                )
                            }
                            Text(
                                text = strings.rawText("settings.usage.intensityMore"),
                                color = colors.muted,
                                fontSize = 10.5.sp,
                            )
                        }
                    }
                }
            } else {
                // 20-week vertical bar chart with average reference line + tap-to-inspect
                val maxWeek = weekly.maxOfOrNull { it.totalTokens }?.coerceAtLeast(1L) ?: 1L
                val avgWeek = if (weekly.isNotEmpty()) weekly.map { it.totalTokens }.average() else 0.0
                val barHeights = remember(weekly, maxWeek) {
                    weekly.map { (it.totalTokens.toFloat() / maxWeek.toFloat()).coerceIn(0f, 1f) }
                }

                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(104.dp),
                    ) {
                        // Dashed average line
                        if (avgWeek > 0.0) {
                            val avgFrac = (avgWeek / maxWeek.toDouble()).toFloat().coerceIn(0.05f, 0.95f)
                            Canvas(modifier = Modifier.fillMaxSize()) {
                                val y = size.height * (1f - avgFrac)
                                drawLine(
                                    color = colors.muted.copy(alpha = 0.45f),
                                    start = Offset(0f, y),
                                    end = Offset(size.width, y),
                                    strokeWidth = 1.dp.toPx(),
                                    pathEffect = PathEffect.dashPathEffect(floatArrayOf(6f, 6f)),
                                )
                            }
                            Text(
                                text = strings.rawText("settings.usage.avgShort", "value" to formatCompactTokens(avgWeek.toLong())),
                                color = colors.muted,
                                fontSize = 10.sp,
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .clip(RoundedCornerShape(6.dp))
                                    .background(colors.surface.copy(alpha = 0.85f))
                                    .padding(horizontal = 4.dp, vertical = 1.dp),
                            )
                        }

                        Row(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(top = 14.dp),
                            horizontalArrangement = Arrangement.spacedBy(3.dp),
                            verticalAlignment = Alignment.Bottom,
                        ) {
                            weekly.forEachIndexed { idx, bucket ->
                                val frac = barHeights[idx]
                                val selected = inspectedWeek?.startDate == bucket.startDate
                                Box(
                                    modifier = Modifier
                                        .weight(1f)
                                        .fillMaxHeight()
                                        .clickable {
                                            inspectedWeek = if (selected) null else bucket
                                        },
                                    contentAlignment = Alignment.BottomCenter,
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .fillMaxHeight(if (bucket.totalTokens > 0L) max(0.06f, frac) else 0.03f)
                                            .clip(RoundedCornerShape(topStart = 3.dp, topEnd = 3.dp))
                                            .background(
                                                when {
                                                    selected -> colors.ink
                                                    bucket.totalTokens > 0L -> colors.brand.copy(alpha = 0.85f)
                                                    else -> colors.secondary
                                                },
                                            ),
                                    )
                                }
                            }
                        }
                    }

                    val activeWeek = inspectedWeek ?: weekly.lastOrNull()
                    if (activeWeek != null) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = strings.rawText(
                                    "settings.usage.weeklyBarLabel",
                                    "start" to formatShortDate(activeWeek.startDate, locale),
                                    "end" to formatShortDate(activeWeek.endDate, locale),
                                    "tokens" to formatCompactTokens(activeWeek.totalTokens),
                                ),
                                color = colors.ink,
                                fontSize = 11.5.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            val delta = activeWeek.deltaRatio
                            if (delta != null) {
                                val pct = (delta * 100.0).roundToInt()
                                val sign = if (pct > 0) "+" else ""
                                Text(
                                    text = "$sign$pct% ${strings.rawText("settings.usage.weekOverWeek")}",
                                    color = if (pct >= 0) colors.brand else colors.teal,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.Medium,
                                )
                            }
                        }
                    }
                }
            }

            // 3-column summary strip (Daily avg · Cache hit rate · Peak day)
            HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.5f))
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                UsageMiniStat(
                    label = strings.dailyAverageLabel,
                    value = formatCompactTokens(metrics.dailyAverage30d.toLong()),
                    modifier = Modifier.weight(1f),
                )
                UsageMiniStat(
                    label = strings.cacheHitRate,
                    value = metrics.cacheHitRate?.let { formatPercent(it) } ?: "—",
                    modifier = Modifier.weight(1f),
                )
                UsageMiniStat(
                    label = strings.peakDayLabel,
                    value = formatCompactTokens(metrics.peakDay),
                    modifier = Modifier.weight(1f),
                )
            }

            // Compact source bar on overview when source telemetry is present
            if (isOverview && sources.isNotEmpty()) {
                UsageSourceProportionalBar(sources = sources, compact = true)
            }
        }
    }
}

@Composable
private fun UsageMiniStat(
    label: String,
    value: String,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    Column(modifier = modifier, verticalArrangement = Arrangement.spacedBy(2.dp)) {
        Text(
            text = label,
            color = colors.muted,
            fontSize = 11.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        Text(
            text = value,
            color = colors.ink,
            fontSize = 14.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun UsageSourceProportionalBar(
    sources: List<SourceShare>,
    compact: Boolean,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        // Segmented horizontal bar
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .height(if (compact) 6.dp else 8.dp)
                .clip(CircleShape)
                .background(colors.secondary),
            horizontalArrangement = Arrangement.spacedBy(1.5.dp),
        ) {
            sources.forEach { share ->
                val weight = share.share.toFloat().coerceAtLeast(0.02f)
                Box(
                    modifier = Modifier
                        .weight(weight)
                        .fillMaxHeight()
                        .background(usageSourceColor(share.source, colors)),
                )
            }
        }

        if (compact) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                sources.forEach { s ->
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(7.dp)
                                .clip(CircleShape)
                                .background(usageSourceColor(s.source, colors)),
                        )
                        Text(
                            text = "${usageSourceLabel(s.source, strings)} ${formatPercent(s.share)}",
                            color = colors.muted,
                            fontSize = 11.5.sp,
                        )
                    }
                }
            }
        } else {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                sources.forEach { s ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(8.dp)
                                .clip(CircleShape)
                                .background(usageSourceColor(s.source, colors)),
                        )
                        Text(
                            text = usageSourceLabel(s.source, strings),
                            color = colors.ink,
                            fontSize = 13.5.sp,
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            text = formatCompactTokens(s.tokens),
                            color = colors.ink,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        Text(
                            text = formatPercent(s.share),
                            color = colors.muted,
                            fontSize = 12.sp,
                            modifier = Modifier.widthIn(min = 38.dp),
                        )
                    }
                }
            }
        }
    }
}

// ==================== Overview (`SettingsOverviewContent`) ====================

@Composable
private fun SettingsOverviewContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val strings = LocalStrings.current
    val settings = uiState.admin.settings
    val prefs = uiState.preferences
    val showLogos = prefs.brandLogos
    val agent = settings?.parsedAgent()
    val img = settings?.parsedImageGeneration()
    val voice = settings?.parsedTranscription()
    val webSearch = settings?.parsedWebSearch()
    val runtime = settings?.parsedRuntime()
    val mobileCount = uiState.admin.mobileDevices?.devices?.count { it.revokedAt == null } ?: 0

    // Accurate model configuration status matching WebUI OverviewSettings.tsx
    val activePreset = settings?.modelPresets?.firstOrNull { it.active || it.isDefault }
        ?: settings?.modelCallOrder?.firstOrNull()?.let { name -> settings.modelPresets.firstOrNull { it.name == name } }
    val modelProvider = agent?.resolvedProvider?.takeIf { it.isNotBlank() && !it.equals("auto", ignoreCase = true) }
        ?: agent?.provider?.takeIf { it.isNotBlank() && !it.equals("auto", ignoreCase = true) }
        ?: activePreset?.effectiveProvider?.takeIf { it.isNotBlank() && !it.equals("auto", ignoreCase = true) }
        ?: inferProviderFromModelName(agent?.model ?: activePreset?.model)
    val modelConfigured = (agent?.hasApiKey == true) || (!agent?.model.isNullOrBlank() && activePreset != null)
    val modelSubtitle = when {
        !modelConfigured && agent?.model.isNullOrBlank() -> strings.notConfigured
        !activePreset?.name.isNullOrBlank() && !agent?.model.isNullOrBlank() -> "${activePreset!!.name} · ${agent!!.model}"
        !agent?.model.isNullOrBlank() -> agent!!.model
        else -> strings.notConfigured
    }

    val webEnabled = settings?.web?.enable == true
    val webProviderLabel = webSearch?.providers?.firstOrNull { it.name == webSearch.provider }?.label
        ?: webSearch?.provider?.ifBlank { null }
    val webSubtitle = if (webEnabled) webProviderLabel ?: strings.enabled else strings.disabled

    val imgEnabled = img?.enabled == true
    val imgSubtitle = if (imgEnabled) {
        listOfNotNull(img?.provider?.ifBlank { null }, img?.model?.ifBlank { null }).joinToString(" · ").ifBlank { strings.enabled }
    } else strings.disabled

    val voiceEnabled = voice?.enabled == true
    val voiceSubtitle = if (voiceEnabled) {
        listOfNotNull(voice?.provider?.ifBlank { null }, voice?.model?.ifBlank { null }).joinToString(" · ").ifBlank { strings.enabled }
    } else strings.disabled

    val themeSummary = buildString {
        append(
            when (prefs.themeMode) {
                "light" -> strings.themeLight
                "dark" -> strings.themeDark
                else -> strings.themeSystem
            },
        )
        append(" · ")
        append(
            when (prefs.themeStyle) {
                "paper" -> strings.stylePaper
                "sunset" -> strings.styleSunset
                "custom" -> strings.styleCustom
                else -> strings.stylePlain
            },
        )
    }

    Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
        TokenUsageActivityCard(
            usage = uiState.admin.usage,
            timezone = agent?.timezone,
            isOverview = true,
            onOpenDetails = { vm.setSettingsSubpage(SettingsSubpage.USAGE) },
        )

        // AI section
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            SettingsSectionTitle(title = strings.aiAndCapabilities)
            SurfaceGroup {
                SettingsNavRow(
                    icon = Icons.Outlined.Layers,
                    leadingSlot = if (showLogos && !modelProvider.isNullOrBlank()) {
                        { ProviderLogo(providerName = modelProvider, size = 34.dp) }
                    } else null,
                    title = strings.overviewModel,
                    subtitle = modelSubtitle,
                    onClick = { vm.setSettingsSubpage(SettingsSubpage.MODELS) },
                )
            }
        }

        // Capabilities section (direct dialog deep-links matching WebUI OverviewSettings)
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            SettingsSectionTitle(title = strings.capabilities)
            SurfaceGroup {
                SettingsNavRow(
                    icon = Icons.Outlined.TravelExplore,
                    title = strings.overviewWebSearch,
                    subtitle = webSubtitle,
                    onClick = { vm.openSettings(SettingsSubpage.CAPABILITIES, openCapabilityDialog = "browser") },
                )
                GroupHairline()
                SettingsNavRow(
                    icon = Icons.Outlined.Image,
                    leadingSlot = if (showLogos && imgEnabled && !img?.provider.isNullOrBlank()) {
                        { ProviderLogo(providerName = img!!.provider, size = 34.dp) }
                    } else null,
                    title = strings.overviewImageGen,
                    subtitle = imgSubtitle,
                    onClick = { vm.openSettings(SettingsSubpage.CAPABILITIES, openCapabilityDialog = "image") },
                )
                GroupHairline()
                SettingsNavRow(
                    icon = Icons.Outlined.GraphicEq,
                    leadingSlot = if (showLogos && voiceEnabled && !voice?.provider.isNullOrBlank()) {
                        { ProviderLogo(providerName = voice!!.provider, size = 34.dp) }
                    } else null,
                    title = strings.overviewVoiceInput,
                    subtitle = voiceSubtitle,
                    onClick = { vm.openSettings(SettingsSubpage.CAPABILITIES, openCapabilityDialog = "voice") },
                )
            }
        }

        // Interface section
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            SettingsSectionTitle(title = strings.personalization)
            SurfaceGroup {
                SettingsNavRow(
                    icon = Icons.Outlined.Palette,
                    title = strings.appearance,
                    subtitle = themeSummary,
                    onClick = { vm.setSettingsSubpage(SettingsSubpage.APPEARANCE) },
                )
                GroupHairline()
                SettingsNavRow(
                    icon = Icons.Outlined.Notifications,
                    title = strings.notifications,
                    subtitle = if (prefs.notificationsEnabled) strings.enabled else strings.rawText("settings.values.off"),
                    onClick = { vm.setSettingsSubpage(SettingsSubpage.NOTIFICATIONS) },
                )
            }
        }

        // System section
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            SettingsSectionTitle(title = strings.systemAndDevices)
            SurfaceGroup {
                SettingsNavRow(
                    icon = Icons.Outlined.Dns,
                    title = strings.systemSettings,
                    subtitle = runtime?.let {
                        if (it.gatewayHost.isNotBlank() && it.gatewayPort > 0) "${it.gatewayHost}:${it.gatewayPort}" else null
                    } ?: uiState.activeProfile?.name,
                    onClick = { vm.setSettingsSubpage(SettingsSubpage.SYSTEM) },
                )
                GroupHairline()
                SettingsNavRow(
                    icon = Icons.Outlined.Tune,
                    title = strings.advancedSettings,
                    subtitle = settings?.advanced?.execSandbox?.takeIf { it.isNotBlank() },
                    onClick = { vm.setSettingsSubpage(SettingsSubpage.ADVANCED) },
                )
                GroupHairline()
                SettingsNavRow(
                    icon = Icons.Outlined.Smartphone,
                    title = strings.mobileDevices,
                    subtitle = strings.activeDevices(mobileCount),
                    onClick = { vm.openSettings(SettingsSubpage.SYSTEM, highlightKey = "runtime:mobile-devices") },
                )
                GroupHairline()
                SettingsNavRow(
                    icon = Icons.Outlined.Info,
                    title = strings.about,
                    subtitle = settings?.version,
                    onClick = { vm.setSettingsSubpage(SettingsSubpage.ABOUT) },
                )
            }
        }
    }
}

// ==================== Token Usage Studio (`UsageContent`) ====================

@Composable
private fun UsageContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val locale = remember(strings.localeCode) { Locale.forLanguageTag(strings.localeCode) }
    val usage = uiState.admin.usage
    val settings = uiState.admin.settings
    val timezone = settings?.parsedAgent()?.timezone
    val today = remember(timezone) { todayIsoInTimezone(timezone) }
    val days30 = remember(usage, today) { buildDailyWindow(usage, today, 30) }
    val metrics = remember(usage, days30) { summarizeWindowMetrics(usage, days30) }
    val sources = remember(days30) { buildSourceShares(days30) }
    val seriesColors = usageModelSeriesColors(colors)

    var breakdownMode by remember { mutableStateOf("models") } // models | cache
    var selectedModelFilter by remember { mutableStateOf<String?>(null) }
    var selectedCacheFilter by remember { mutableStateOf<Int?>(null) }
    var inspectedDayDate by remember { mutableStateOf<String?>(null) }
    var showAllModels by remember { mutableStateOf(false) }

    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        if (uiState.admin.usageError != null && usage == null) {
            SurfaceGroup(cornerRadius = 20.dp, bordered = true) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    SettingsIconBox(icon = Icons.Outlined.ShowChart, tint = colors.warning)
                    Text(
                        text = strings.rawText("settings.usage.detailsUnavailable"),
                        color = colors.ink,
                        fontSize = 13.5.sp,
                        modifier = Modifier.weight(1f),
                    )
                    SettingsCompactButton(
                        label = strings.retry,
                        primary = true,
                        onClick = { vm.refreshUsage(useEtag = false) },
                    )
                }
            }
        }

        // 3 KPI Cards (30d volume, Cache hit rate, Requests)
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                // KPI 1: 30-day volume
                SurfaceGroup(cornerRadius = 18.dp, modifier = Modifier.weight(1f)) {
                    Column(
                        modifier = Modifier.padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = strings.volume30d,
                            color = colors.muted,
                            fontSize = 12.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = formatCompactTokens(metrics.total30d),
                            color = colors.ink,
                            fontSize = 22.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = strings.rawText(
                                "settings.usage.kpiDailyAndYear",
                                "daily" to formatCompactTokens(metrics.dailyAverage30d.toLong()),
                                "year" to formatCompactTokens(metrics.total365d),
                            ),
                            color = colors.muted,
                            fontSize = 11.sp,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }

                // KPI 2: Requests & success rate
                SurfaceGroup(cornerRadius = 18.dp, modifier = Modifier.weight(1f)) {
                    Column(
                        modifier = Modifier.padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = strings.requests30d,
                            color = colors.muted,
                            fontSize = 12.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                        Text(
                            text = NumberFormat.getIntegerInstance().format(metrics.requests30d),
                            color = colors.ink,
                            fontSize = 22.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        val meta = if (metrics.successRate != null) {
                            strings.rawText(
                                "settings.usage.requestsMeta",
                                "rate" to formatPercent(metrics.successRate),
                                "peak" to formatCompactTokens(metrics.peakDay),
                            )
                        } else {
                            strings.rawText("settings.usage.peakDayValue", "peak" to formatCompactTokens(metrics.peakDay))
                        }
                        Text(
                            text = meta,
                            color = colors.muted,
                            fontSize = 11.sp,
                            maxLines = 2,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }

            // KPI 3: Cache hit rate with progress bar
            SurfaceGroup(cornerRadius = 18.dp) {
                Column(
                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = strings.cacheHitRate,
                            color = colors.muted,
                            fontSize = 12.5.sp,
                        )
                        Text(
                            text = metrics.cacheHitRate?.let { formatPercent(it) } ?: "—",
                            color = colors.ink,
                            fontSize = 18.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                    }
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(5.dp)
                            .clip(CircleShape)
                            .background(colors.secondary),
                    ) {
                        val frac = (metrics.cacheHitRate ?: 0.0).toFloat().coerceIn(0f, 1f)
                        if (frac > 0f) {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth(frac)
                                    .fillMaxHeight()
                                    .clip(CircleShape)
                                    .background(colors.teal),
                            )
                        }
                    }
                    Text(
                        text = if (metrics.cacheHitRate != null) {
                            strings.rawText("settings.usage.cacheSavedSummary", "tokens" to formatCompactTokens(metrics.cacheRead30d))
                        } else {
                            strings.rawText("settings.usage.cacheNotObserved")
                        },
                        color = colors.muted,
                        fontSize = 11.5.sp,
                    )
                }
            }
        }

        // Models & trends Arena Card (By model | Cache & output + Favorite models leaderboard)
        val rankedModels = remember(usage) {
            usage?.providers30d.orEmpty().sortedByDescending { it.totalTokens }
        }
        val grandModelTokens = remember(rankedModels) { rankedModels.sumOf { it.totalTokens }.coerceAtLeast(1L) }

        SurfaceGroup(cornerRadius = 22.dp) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp, vertical = 16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = strings.usageModelsArena,
                        color = colors.ink,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    SegmentedTrack(
                        options = listOf(
                            "models" to strings.usageBreakdownModels,
                            "cache" to strings.usageBreakdownCache,
                        ),
                        selected = breakdownMode,
                        onSelect = {
                            breakdownMode = it
                            inspectedDayDate = null
                        },
                        compact = true,
                    )
                }

                if (breakdownMode == "models") {
                    val modelDays = usage?.modelDays30d.orEmpty()
                    val topModelKeys = remember(modelDays) {
                        modelDays.groupBy { it.model.ifBlank { it.provider } }
                            .mapValues { (_, list) -> list.sumOf { it.totalTokens } }
                            .entries.sortedByDescending { it.value }
                            .take(5)
                            .map { it.key }
                    }
                    val otherKey = "__other__"
                    val byDateModel = remember(modelDays, topModelKeys) {
                        val map = HashMap<String, MutableMap<String, Long>>()
                        for (row in modelDays) {
                            val rawKey = row.model.ifBlank { row.provider }
                            val bucketKey = if (rawKey in topModelKeys) rawKey else otherKey
                            val dayMap = map.getOrPut(row.date) { LinkedHashMap() }
                            dayMap[bucketKey] = (dayMap[bucketKey] ?: 0L) + row.totalTokens
                        }
                        map
                    }
                    val hasOther = remember(byDateModel) { byDateModel.values.any { (it[otherKey] ?: 0L) > 0L } }
                    val legendKeys = remember(topModelKeys, hasOther) {
                        if (hasOther) topModelKeys + otherKey else topModelKeys
                    }

                    if (modelDays.isEmpty()) {
                        Text(
                            text = strings.rawText("settings.usage.modelsUnavailable"),
                            color = colors.muted,
                            fontSize = 13.sp,
                            modifier = Modifier.padding(vertical = 8.dp),
                        )
                    } else {
                        val maxDayTotal = remember(days30, byDateModel, selectedModelFilter) {
                            days30.maxOfOrNull { slot ->
                                val map = byDateModel[slot.date].orEmpty()
                                if (selectedModelFilter != null) map[selectedModelFilter] ?: 0L
                                else map.values.sum()
                            }?.coerceAtLeast(1L) ?: 1L
                        }

                        // 30-day stacked model trend chart
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(106.dp),
                            horizontalArrangement = Arrangement.spacedBy(2.dp),
                            verticalAlignment = Alignment.Bottom,
                        ) {
                            days30.forEach { slot ->
                                val dayMap = byDateModel[slot.date].orEmpty()
                                val dayTotal = if (selectedModelFilter != null) dayMap[selectedModelFilter] ?: 0L
                                else dayMap.values.sum()
                                val totalFrac = (dayTotal.toFloat() / maxDayTotal.toFloat()).coerceIn(0f, 1f)
                                val selected = inspectedDayDate == slot.date
                                Box(
                                    modifier = Modifier
                                        .weight(1f)
                                        .fillMaxHeight()
                                        .clickable { inspectedDayDate = if (selected) null else slot.date },
                                    contentAlignment = Alignment.BottomCenter,
                                ) {
                                    if (dayTotal > 0L) {
                                        Column(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .fillMaxHeight(max(0.05f, totalFrac))
                                                .clip(RoundedCornerShape(topStart = 2.dp, topEnd = 2.dp))
                                                .then(if (selected) Modifier.border(1.dp, colors.ink, RoundedCornerShape(2.dp)) else Modifier),
                                            verticalArrangement = Arrangement.Bottom,
                                        ) {
                                            legendKeys.reversed().forEach { k ->
                                                if (selectedModelFilter != null && selectedModelFilter != k) return@forEach
                                                val v = dayMap[k] ?: 0L
                                                if (v > 0L) {
                                                    val colorIdx = legendKeys.indexOf(k).coerceIn(0, seriesColors.lastIndex)
                                                    Box(
                                                        modifier = Modifier
                                                            .fillMaxWidth()
                                                            .weight(v.toFloat().coerceAtLeast(1f))
                                                            .background(seriesColors[colorIdx]),
                                                    )
                                                }
                                            }
                                        }
                                    } else {
                                        Box(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .height(2.dp)
                                                .background(colors.secondary),
                                        )
                                    }
                                }
                            }
                        }

                        // Interactive model filter pills
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            legendKeys.forEachIndexed { idx, key ->
                                val isSel = selectedModelFilter == key
                                val label = if (key == otherKey) strings.rawText("settings.usage.otherModels") else key
                                Row(
                                    modifier = Modifier
                                        .clip(CircleShape)
                                        .background(if (isSel) colors.secondary else Color.Transparent)
                                        .border(0.5.dp, colors.hairline.copy(alpha = 0.6f), CircleShape)
                                        .clickable { selectedModelFilter = if (isSel) null else key }
                                        .padding(horizontal = 8.dp, vertical = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(7.dp)
                                            .clip(CircleShape)
                                            .background(seriesColors[idx.coerceIn(0, seriesColors.lastIndex)]),
                                    )
                                    Text(
                                        text = label,
                                        color = if (isSel) colors.ink else colors.muted,
                                        fontSize = 11.sp,
                                        maxLines = 1,
                                    )
                                }
                            }
                        }

                        inspectedDayDate?.let { d ->
                            val dayMap = byDateModel[d].orEmpty()
                            val total = if (selectedModelFilter != null) dayMap[selectedModelFilter] ?: 0L else dayMap.values.sum()
                            Text(
                                text = strings.rawText(
                                    "settings.usage.modelDayLabel",
                                    "date" to formatShortDate(d, locale),
                                    "tokens" to formatCompactTokens(total),
                                ),
                                color = colors.ink,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                    }
                } else {
                    // 30-day 6-segment Cache & output stacked bar chart
                    val segmentLabels = listOf(
                        strings.rawText("settings.usage.cachedInput"),
                        strings.rawText("settings.usage.cacheWrite"),
                        strings.rawText("settings.usage.cacheMiss"),
                        strings.rawText("settings.usage.cacheUnknown"),
                        strings.rawText("settings.usage.outputTokens"),
                        strings.rawText("settings.usage.otherTokens"),
                    )
                    val segmentColors = listOf(
                        colors.teal,
                        colors.indigo,
                        colors.brand,
                        colors.muted.copy(alpha = 0.55f),
                        if (colors.isDark) Color(0xFF6EE7B7) else Color(0xFF059669),
                        colors.secondary,
                    )
                    val daySegs = remember(days30) { days30.map { it.date to tokenSegments(it.usage) } }
                    val maxSegDay = remember(daySegs, selectedCacheFilter) {
                        daySegs.maxOfOrNull { (_, segs) ->
                            if (selectedCacheFilter != null) segs.getOrElse(selectedCacheFilter!!) { 0L }
                            else segs.sum()
                        }?.coerceAtLeast(1L) ?: 1L
                    }

                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(106.dp),
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                        verticalAlignment = Alignment.Bottom,
                    ) {
                        daySegs.forEach { (date, segs) ->
                            val total = if (selectedCacheFilter != null) segs.getOrElse(selectedCacheFilter!!) { 0L } else segs.sum()
                            val frac = (total.toFloat() / maxSegDay.toFloat()).coerceIn(0f, 1f)
                            val selected = inspectedDayDate == date
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .fillMaxHeight()
                                    .clickable { inspectedDayDate = if (selected) null else date },
                                contentAlignment = Alignment.BottomCenter,
                            ) {
                                if (total > 0L) {
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .fillMaxHeight(max(0.05f, frac))
                                            .clip(RoundedCornerShape(topStart = 2.dp, topEnd = 2.dp))
                                            .then(if (selected) Modifier.border(1.dp, colors.ink, RoundedCornerShape(2.dp)) else Modifier),
                                        verticalArrangement = Arrangement.Bottom,
                                    ) {
                                        for (i in segs.lastIndex downTo 0) {
                                            if (selectedCacheFilter != null && selectedCacheFilter != i) continue
                                            val v = segs[i]
                                            if (v > 0L) {
                                                Box(
                                                    modifier = Modifier
                                                        .fillMaxWidth()
                                                        .weight(v.toFloat().coerceAtLeast(1f))
                                                        .background(segmentColors[i]),
                                                )
                                            }
                                        }
                                    }
                                } else {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .height(2.dp)
                                            .background(colors.secondary),
                                    )
                                }
                            }
                        }
                    }

                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        segmentLabels.forEachIndexed { idx, label ->
                            val isSel = selectedCacheFilter == idx
                            Row(
                                modifier = Modifier
                                    .clip(CircleShape)
                                    .background(if (isSel) colors.secondary else Color.Transparent)
                                    .border(0.5.dp, colors.hairline.copy(alpha = 0.6f), CircleShape)
                                    .clickable { selectedCacheFilter = if (isSel) null else idx }
                                    .padding(horizontal = 8.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(7.dp)
                                        .clip(CircleShape)
                                        .background(segmentColors[idx]),
                                )
                                Text(
                                    text = label,
                                    color = if (isSel) colors.ink else colors.muted,
                                    fontSize = 11.sp,
                                    maxLines = 1,
                                )
                            }
                        }
                    }

                    inspectedDayDate?.let { d ->
                        val segs = daySegs.firstOrNull { it.first == d }?.second.orEmpty()
                        val total = if (selectedCacheFilter != null) segs.getOrElse(selectedCacheFilter!!) { 0L } else segs.sum()
                        Text(
                            text = strings.rawText(
                                "settings.usage.modelDayLabel",
                                "date" to formatShortDate(d, locale),
                                "tokens" to formatCompactTokens(total),
                            ),
                            color = colors.ink,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.Medium,
                        )
                    }
                }

                // Estimated token share caption
                val estTokens = usage?.estimatedTokens30d ?: 0L
                if (estTokens > 0L && metrics.total30d > 0L) {
                    Text(
                        text = strings.rawText(
                            "settings.usage.estimatedShare",
                            "percent" to formatPercent(estTokens.toDouble() / metrics.total30d.toDouble()),
                        ),
                        color = colors.muted,
                        fontSize = 11.5.sp,
                    )
                }

                // Favorite Models Leaderboard
                if (rankedModels.isNotEmpty()) {
                    HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.55f))
                    Text(
                        text = strings.usageModelRanking,
                        color = colors.ink,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    val visibleModels = if (showAllModels) rankedModels else rankedModels.take(5)
                    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                        visibleModels.forEachIndexed { idx, row ->
                            val share = row.totalTokens.toDouble() / grandModelTokens.toDouble()
                            val dotColor = seriesColors[idx.coerceIn(0, seriesColors.lastIndex)]
                            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(8.dp)
                                            .clip(CircleShape)
                                            .background(dotColor),
                                    )
                                    Text(
                                        text = row.model?.ifBlank { null } ?: row.provider,
                                        color = colors.ink,
                                        fontSize = 13.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    if (idx == 0) {
                                        ToneBadge(label = strings.usageMostUsed, tone = BadgeTone.BRAND)
                                    }
                                    Spacer(modifier = Modifier.weight(1f))
                                    Text(
                                        text = "${formatCompactTokens(row.totalTokens)} (${formatPercent(share)})",
                                        color = colors.ink,
                                        fontSize = 12.5.sp,
                                        fontWeight = FontWeight.Medium,
                                    )
                                }

                                // Relative progress bar
                                Box(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .height(4.dp)
                                        .clip(CircleShape)
                                        .background(colors.secondary),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxWidth(share.toFloat().coerceIn(0.02f, 1f))
                                            .fillMaxHeight()
                                            .clip(CircleShape)
                                            .background(dotColor),
                                    )
                                }

                                // Telemetry meta line: provider · req · failed · cache · tok/s · TTFT
                                val metaParts = buildList {
                                    if (row.provider.isNotBlank()) add(row.provider)
                                    add(strings.rawText("settings.usage.requestsShort", "count" to "${row.requests}"))
                                    if (row.failedRequests > 0L) {
                                        add(strings.rawText("settings.usage.failedRequests", "count" to "${row.failedRequests}"))
                                    }
                                    row.cacheHitRate?.let {
                                        add(strings.rawText("settings.usage.cacheHitSpoken", "percent" to formatPercent(it)))
                                    }
                                    row.tokensPerSecond?.let {
                                        add(strings.rawText("settings.usage.throughputValue", "value" to String.format(Locale.US, "%.1f", it)))
                                    }
                                    row.avgTtftSeconds?.let {
                                        add(strings.rawText("settings.usage.ttftValue", "seconds" to String.format(Locale.US, "%.2f", it)))
                                    }
                                }
                                Text(
                                    text = metaParts.joinToString(" · "),
                                    color = colors.muted,
                                    fontSize = 11.5.sp,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                        }

                        if (rankedModels.size > 5) {
                            Text(
                                text = if (showAllModels) {
                                    strings.rawText("settings.usage.showFewerModels")
                                } else {
                                    strings.rawText("settings.usage.showMoreModels", "count" to "${rankedModels.size - 5}")
                                },
                                color = colors.brand,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable { showAllModels = !showAllModels }
                                    .padding(vertical = 4.dp),
                            )
                        }
                    }
                }
            }
        }

        // Studio Activity Heatmap / Weekly Bar Chart
        TokenUsageActivityCard(
            usage = usage,
            timezone = timezone,
            isOverview = false,
            onOpenDetails = null,
        )

        // Usage by Source Card
        if (sources.isNotEmpty()) {
            SurfaceGroup(cornerRadius = 22.dp) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 18.dp, vertical = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Text(
                        text = strings.usageBySource,
                        color = colors.ink,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    UsageSourceProportionalBar(sources = sources, compact = false)
                    Text(
                        text = strings.rawText("settings.usage.systemHelp"),
                        color = colors.muted,
                        fontSize = 11.5.sp,
                    )
                }
            }
        }
    }
}

// ==================== Appearance (`AppearanceContent`) ====================

@Composable
private fun AppearanceContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val prefs = uiState.preferences
    val highlightedKey = uiState.admin.highlightedSettingKey
    var showCustomBgSheet by remember { mutableStateOf(false) }

    Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
        // 1. Theme mode (3 preview cards with mode icon)
        SettingsHighlightBox(highlighted = highlightedKey == "appearance:theme") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.themeMode)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    ThemeModePreviewCard(
                        label = strings.themeSystem,
                        mode = "system",
                        icon = Icons.Outlined.SettingsBrightness,
                        selected = prefs.themeMode == "system",
                        onClick = { vm.updatePreferences { it.copy(themeMode = "system") } },
                        modifier = Modifier.weight(1f),
                    )
                    ThemeModePreviewCard(
                        label = strings.themeLight,
                        mode = "light",
                        icon = Icons.Outlined.LightMode,
                        selected = prefs.themeMode == "light",
                        onClick = { vm.updatePreferences { it.copy(themeMode = "light") } },
                        modifier = Modifier.weight(1f),
                    )
                    ThemeModePreviewCard(
                        label = strings.themeDark,
                        mode = "dark",
                        icon = Icons.Outlined.DarkMode,
                        selected = prefs.themeMode == "dark",
                        onClick = { vm.updatePreferences { it.copy(themeMode = "dark") } },
                        modifier = Modifier.weight(1f),
                    )
                }
            }
        }

        // 2. Theme style (2x2 preview cards: Default, Paper, Sunset, Custom)
        val hasCustomImage = !prefs.customWallpaperPath.isNullOrBlank() ||
            !prefs.customTextureLightPath.isNullOrBlank() ||
            !prefs.customTextureDarkPath.isNullOrBlank()

        SettingsHighlightBox(highlighted = highlightedKey == "appearance:style") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(
                    title = strings.themeStyle,
                    trailing = if (prefs.themeStyle == "custom" || hasCustomImage) {
                        {
                            Text(
                                text = strings.edit,
                                color = colors.brand,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable { showCustomBgSheet = true }
                                    .padding(horizontal = 6.dp, vertical = 2.dp),
                            )
                        }
                    } else null,
                )
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        ThemeStylePreviewCard(
                            label = strings.stylePlain,
                            styleKey = "plain",
                            selected = prefs.themeStyle == "plain",
                            customBgPath = null,
                            customBgVersion = 0L,
                            onClick = { vm.updatePreferences { it.copy(themeStyle = "plain") } },
                            modifier = Modifier.weight(1f),
                        )
                        ThemeStylePreviewCard(
                            label = strings.stylePaper,
                            styleKey = "paper",
                            selected = prefs.themeStyle == "paper",
                            customBgPath = null,
                            customBgVersion = 0L,
                            onClick = { vm.updatePreferences { it.copy(themeStyle = "paper") } },
                            modifier = Modifier.weight(1f),
                        )
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        ThemeStylePreviewCard(
                            label = strings.styleSunset,
                            styleKey = "sunset",
                            selected = prefs.themeStyle == "sunset",
                            customBgPath = null,
                            customBgVersion = 0L,
                            onClick = { vm.updatePreferences { it.copy(themeStyle = "sunset") } },
                            modifier = Modifier.weight(1f),
                        )
                        val customPreviewPath = if (prefs.customBackgroundMode == "texture") {
                            if (colors.isDark) prefs.customTextureDarkPath ?: prefs.customTextureLightPath
                            else prefs.customTextureLightPath ?: prefs.customTextureDarkPath
                        } else {
                            prefs.customWallpaperPath
                        }
                        ThemeStylePreviewCard(
                            label = strings.styleCustom,
                            styleKey = "custom",
                            selected = prefs.themeStyle == "custom",
                            customBgPath = customPreviewPath,
                            customBgVersion = prefs.customBackgroundVersion,
                            onClick = {
                                if (hasCustomImage && prefs.themeStyle != "custom") {
                                    vm.updatePreferences { it.copy(themeStyle = "custom") }
                                } else {
                                    showCustomBgSheet = true
                                }
                            },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }

        // 3. Reading (A/A/A + Custom px + Streaming text + Code wrap + Live Thread & Composer Preview)
        SettingsHighlightBox(
            highlighted = highlightedKey in setOf("appearance:reading-size", "appearance:streaming-text", "appearance:code-wrap"),
        ) {
            ReadingSettingsCard(uiState = uiState, vm = vm)
        }

        // 4. Interface (12-Language Picker + Brand logos toggle)
        SettingsHighlightBox(
            highlighted = highlightedKey in setOf("appearance:language", "appearance:brand-logos"),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.interfaceSection)
                SurfaceGroup {
                    var langExpanded by remember { mutableStateOf(false) }
                    val currentLocaleLabel = if (prefs.locale == "system") {
                        "${strings.themeSystem} (${strings.localeNativeLabel})"
                    } else {
                        SupportedWebUiLocales.firstOrNull { it.code == prefs.locale }?.nativeLabel
                            ?: strings.localeNativeLabel
                    }
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { langExpanded = !langExpanded }
                            .padding(horizontal = 16.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        SettingsIconBox(icon = Icons.Outlined.Language)
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = strings.language,
                                color = colors.ink,
                                fontSize = 14.5.sp,
                                fontWeight = FontWeight.Medium,
                            )
                            Text(
                                text = currentLocaleLabel,
                                color = colors.muted,
                                fontSize = 12.5.sp,
                            )
                        }
                        Icon(
                            imageVector = if (langExpanded) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                            contentDescription = null,
                            tint = colors.muted,
                            modifier = Modifier.size(20.dp),
                        )
                    }

                    AnimatedVisibility(visible = langExpanded) {
                        Column(modifier = Modifier.padding(bottom = 8.dp)) {
                            GroupHairline()
                            LanguageOptionRow(
                                label = strings.themeSystem,
                                selected = prefs.locale == "system",
                                onClick = {
                                    vm.setLocale("system")
                                    langExpanded = false
                                },
                            )
                            SupportedWebUiLocales.forEach { loc ->
                                LanguageOptionRow(
                                    label = loc.nativeLabel,
                                    selected = prefs.locale == loc.code,
                                    onClick = {
                                        vm.setLocale(loc.code)
                                        langExpanded = false
                                    },
                                )
                            }
                        }
                    }

                    GroupHairline()

                    // Brand logos toggle
                    SettingsToggleRow(
                        icon = Icons.Outlined.Verified,
                        title = strings.brandLogosLabel,
                        subtitle = strings.brandLogosHelp,
                        checked = prefs.brandLogos,
                        onCheckedChange = { vm.setBrandLogos(it) },
                    )
                }
            }
        }

        // 5. Activity display (Activity details + Edit preview with dynamic mode help)
        SettingsHighlightBox(
            highlighted = highlightedKey in setOf("appearance:activity-mode", "appearance:file-edit-display"),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.processSection)
                Text(
                    text = strings.rawText("settings.appearance.processHelp"),
                    color = colors.muted,
                    fontSize = 12.5.sp,
                    modifier = Modifier.padding(horizontal = 4.dp),
                )
                SurfaceGroup {
                    Column(
                        modifier = Modifier.padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = strings.activityDetail,
                            color = colors.ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        SegmentedTrack(
                            options = listOf(
                                "auto" to strings.activityAuto,
                                "expanded" to strings.activityExpanded,
                            ),
                            selected = prefs.activityMode,
                            onSelect = { m -> vm.updatePreferences { it.copy(activityMode = m) } },
                        )
                        Text(
                            text = if (prefs.activityMode == "expanded") {
                                strings.rawText("settings.appearance.expandedHelp")
                            } else {
                                strings.rawText("settings.appearance.autoHelp")
                            },
                            color = colors.muted,
                            fontSize = 12.sp,
                            lineHeight = 17.sp,
                        )
                    }

                    GroupHairline()

                    Column(
                        modifier = Modifier.padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = strings.diffDisplay,
                            color = colors.ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        SegmentedTrack(
                            options = listOf(
                                "summary" to strings.diffSummary,
                                "diff" to strings.diffInline,
                                "collapsed_diff" to strings.diffCollapsed,
                            ),
                            selected = prefs.fileEditMode,
                            onSelect = { m -> vm.updatePreferences { it.copy(fileEditMode = m) } },
                        )
                        Text(
                            text = when (prefs.fileEditMode) {
                                "diff" -> strings.rawText("settings.appearance.diffHelp")
                                "collapsed_diff" -> strings.rawText("settings.appearance.collapsedHelp")
                                else -> strings.rawText("settings.appearance.summaryHelp")
                            },
                            color = colors.muted,
                            fontSize = 12.sp,
                            lineHeight = 17.sp,
                        )
                    }
                }
            }
        }
    }

    if (showCustomBgSheet) {
        CustomBackgroundSheet(
            uiState = uiState,
            vm = vm,
            onDismiss = { showCustomBgSheet = false },
        )
    }
}

@Composable
private fun LanguageOptionRow(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 20.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = label,
            color = if (selected) colors.ink else colors.muted,
            fontSize = 13.5.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
        )
        if (selected) {
            Icon(
                imageVector = Icons.Rounded.Check,
                contentDescription = null,
                tint = colors.brand,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

@Composable
private fun ThemeModePreviewCard(
    label: String,
    mode: String,
    icon: ImageVector,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val shape = RoundedCornerShape(16.dp)
    val borderColor = if (selected) colors.ink else colors.hairline.copy(alpha = 0.5f)
    Column(
        modifier = modifier
            .clip(shape)
            .background(colors.surface)
            .border(if (selected) 1.5.dp else 0.75.dp, borderColor, shape)
            .clickable(onClick = onClick)
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(48.dp)
                .clip(RoundedCornerShape(10.dp)),
        ) {
            when (mode) {
                "light" -> MiniThemeSwatch(dark = false, modifier = Modifier.fillMaxSize())
                "dark" -> MiniThemeSwatch(dark = true, modifier = Modifier.fillMaxSize())
                else -> Row(modifier = Modifier.fillMaxSize()) {
                    MiniThemeSwatch(dark = false, modifier = Modifier.weight(1f).fillMaxHeight())
                    MiniThemeSwatch(dark = true, modifier = Modifier.weight(1f).fillMaxHeight())
                }
            }
            if (selected) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(5.dp)
                        .size(16.dp)
                        .clip(CircleShape)
                        .background(colors.ink),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Check,
                        contentDescription = null,
                        tint = colors.canvas,
                        modifier = Modifier.size(11.dp),
                    )
                }
            }
        }
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = if (selected) colors.ink else colors.muted,
                modifier = Modifier.size(14.dp),
            )
            Text(
                text = label,
                color = if (selected) colors.ink else colors.muted,
                fontSize = 12.5.sp,
                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
    }
}

@Composable
private fun MiniThemeSwatch(dark: Boolean, modifier: Modifier = Modifier) {
    val bg = if (dark) Color(0xFF28282A) else Color(0xFFF6F6F4)
    val bar = if (dark) Color(0xFF3E3E42) else Color(0xFFE3E3DF)
    val accent = if (dark) Color(0xFFEF8E30) else Color(0xFFD97724)
    Column(
        modifier = modifier
            .background(bg)
            .padding(6.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Box(modifier = Modifier.fillMaxWidth(0.55f).height(5.dp).clip(CircleShape).background(accent))
        Box(modifier = Modifier.fillMaxWidth(0.85f).height(4.dp).clip(CircleShape).background(bar))
        Box(modifier = Modifier.fillMaxWidth(0.65f).height(4.dp).clip(CircleShape).background(bar))
    }
}

@Composable
private fun ThemeStylePreviewCard(
    label: String,
    styleKey: String,
    selected: Boolean,
    customBgPath: String?,
    customBgVersion: Long,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val shape = RoundedCornerShape(16.dp)
    val borderColor = if (selected) colors.ink else colors.hairline.copy(alpha = 0.5f)
    val customBitmap = rememberLocalImageBitmap(customBgPath, customBgVersion)

    Column(
        modifier = modifier
            .clip(shape)
            .background(colors.surface)
            .border(if (selected) 1.5.dp else 0.75.dp, borderColor, shape)
            .clickable(onClick = onClick)
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(64.dp)
                .clip(RoundedCornerShape(11.dp))
                .background(colors.canvas),
            contentAlignment = Alignment.Center,
        ) {
            when (styleKey) {
                "paper" -> {
                    Canvas(modifier = Modifier.fillMaxSize()) {
                        drawRect(if (colors.isDark) Color(0xFF242220) else Color(0xFFFAF8F3))
                        val step = 10.dp.toPx()
                        val dotCol = if (colors.isDark) Color(0x22FFFFFF) else Color(0x2250320A)
                        var y = step / 2f
                        while (y < size.height) {
                            var x = step / 2f
                            while (x < size.width) {
                                drawCircle(dotCol, 1.dp.toPx(), Offset(x, y))
                                x += step
                            }
                            y += step
                        }
                    }
                }
                "sunset" -> {
                    Image(
                        painter = painterResource(
                            id = if (colors.isDark) DesignR.drawable.bg_sunset_dark else DesignR.drawable.bg_sunset_light,
                        ),
                        contentDescription = null,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.fillMaxSize(),
                    )
                }
                "custom" -> {
                    if (customBitmap != null) {
                        Image(
                            bitmap = customBitmap,
                            contentDescription = null,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier.fillMaxSize(),
                        )
                    } else {
                        Icon(
                            imageVector = Icons.Outlined.AddPhotoAlternate,
                            contentDescription = null,
                            tint = colors.muted,
                            modifier = Modifier.size(22.dp),
                        )
                    }
                }
                else -> {
                    Box(modifier = Modifier.fillMaxSize().background(colors.inset))
                }
            }
            if (selected) {
                Box(
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .padding(6.dp)
                        .size(18.dp)
                        .clip(CircleShape)
                        .background(colors.ink),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Check,
                        contentDescription = null,
                        tint = colors.canvas,
                        modifier = Modifier.size(12.dp),
                    )
                }
            }
        }
        Text(
            text = label,
            color = if (selected) colors.ink else colors.muted,
            fontSize = 13.sp,
            fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun ReadingSettingsCard(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val prefs = uiState.preferences

    var customSizeDraft by remember(prefs.customReadingTextSize, prefs.readingSize) {
        mutableStateOf(prefs.effectiveReadingSp.toString())
    }
    var customSizeError by remember { mutableStateOf<String?>(null) }

    val streamMode = remember(prefs.streamingTextMode) { StreamRevealMode.fromPref(prefs.streamingTextMode) }
    var isPlaying by remember { mutableStateOf(false) }
    var playTick by remember { mutableIntStateOf(0) }
    var streamedPreview by remember { mutableStateOf(strings.readingPreview) }

    val previewText = strings.readingPreview
    LaunchedEffect(isPlaying, playTick, previewText) {
        if (!isPlaying) {
            streamedPreview = previewText
            return@LaunchedEffect
        }
        streamedPreview = ""
        val chunkSize = when (streamMode) {
            StreamRevealMode.LETTER -> 3
            StreamRevealMode.WORD -> 6
            StreamRevealMode.PHRASE -> 12
        }
        var cursor = 0
        while (cursor < previewText.length && isPlaying) {
            cursor = (cursor + chunkSize).coerceAtMost(previewText.length)
            streamedPreview = previewText.substring(0, cursor)
            delay(65L)
        }
        delay(650L)
        isPlaying = false
    }

    val effectiveSp = prefs.effectiveReadingSp
    val composerSp = max(16, effectiveSp)

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SettingsSectionTitle(title = strings.readingSection)
        Text(
            text = strings.rawText("settings.appearance.readingHelp"),
            color = colors.muted,
            fontSize = 12.5.sp,
            modifier = Modifier.padding(horizontal = 4.dp),
        )
        SurfaceGroup {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                // Reading size presets A | A | A
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = strings.readingSize,
                        color = colors.ink,
                        fontSize = 14.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.inset)
                            .padding(3.dp),
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        val sizeOptions = listOf(
                            Triple("small", 13.sp, strings.rawText("settings.readingTextSize.small")),
                            Triple("standard", 15.5.sp, strings.rawText("settings.readingTextSize.standard")),
                            Triple("large", 18.sp, strings.rawText("settings.readingTextSize.large")),
                        )
                        sizeOptions.forEach { (key, sp, desc) ->
                            val isSel = prefs.readingSize == key
                            Box(
                                modifier = Modifier
                                    .size(width = 40.dp, height = 30.dp)
                                    .clip(RoundedCornerShape(8.dp))
                                    .background(if (isSel) colors.glassActivePill else Color.Transparent)
                                    .semantics { contentDescription = desc }
                                    .clickable {
                                        customSizeError = null
                                        vm.updatePreferences { it.copy(readingSize = key) }
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                Text(
                                    text = "A",
                                    color = if (isSel) colors.ink else colors.muted,
                                    fontSize = sp,
                                    fontWeight = if (isSel) FontWeight.SemiBold else FontWeight.Normal,
                                )
                            }
                        }
                    }
                }

                // Custom text size numeric px input (14..28px) matching WebUI ReadingSettings.tsx
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = strings.readingCustomSize,
                            color = colors.ink,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        Text(
                            text = customSizeError ?: strings.rawText(
                                "settings.appearance.customRange",
                                "min" to "14",
                                "max" to "28",
                            ),
                            color = if (customSizeError != null) colors.danger else colors.muted,
                            fontSize = 11.5.sp,
                            lineHeight = 16.sp,
                        )
                    }
                    Row(
                        modifier = Modifier
                            .width(86.dp)
                            .height(36.dp)
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.inset)
                            .border(
                                0.75.dp,
                                if (customSizeError != null) colors.danger else colors.hairline.copy(alpha = 0.6f),
                                RoundedCornerShape(10.dp),
                            )
                            .padding(horizontal = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        BasicTextField(
                            value = customSizeDraft,
                            onValueChange = { raw ->
                                val cleaned = raw.filter { it.isDigit() }.take(2)
                                customSizeDraft = cleaned
                                val parsed = cleaned.toIntOrNull()
                                if (parsed != null && parsed in 14..28) {
                                    customSizeError = null
                                    vm.setCustomReadingTextSize(parsed)
                                } else if (cleaned.isNotEmpty()) {
                                    customSizeError = strings.rawText(
                                        "settings.appearance.customInvalid",
                                        "min" to "14",
                                        "max" to "28",
                                        "size" to "$effectiveSp",
                                    )
                                }
                            },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            textStyle = TextStyle(color = colors.ink, fontSize = 13.5.sp, fontWeight = FontWeight.Medium),
                            cursorBrush = SolidColor(colors.ink),
                            modifier = Modifier.weight(1f),
                        )
                        Text(
                            text = "px",
                            color = colors.muted,
                            fontSize = 12.sp,
                        )
                    }
                }

                HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))

                // Streaming text mode + Play/Pause toggle
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(
                            text = strings.streamingTextLabel,
                            color = colors.ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        Row(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(colors.secondary)
                                .clickable {
                                    if (isPlaying) {
                                        isPlaying = false
                                    } else {
                                        playTick += 1
                                        isPlaying = true
                                    }
                                }
                                .padding(horizontal = 10.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(
                                imageVector = if (isPlaying) Icons.Rounded.Pause else Icons.Rounded.PlayArrow,
                                contentDescription = if (isPlaying) strings.streamPause else strings.streamPlay,
                                tint = colors.ink,
                                modifier = Modifier.size(15.dp),
                            )
                            Text(
                                text = if (isPlaying) strings.streamPause else strings.streamPlay,
                                color = colors.ink,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                    }

                    SegmentedTrack(
                        options = listOf(
                            "letter" to strings.streamLetter,
                            "word" to strings.streamWord,
                            "phrase" to strings.streamPhrase,
                        ),
                        selected = prefs.streamingTextMode,
                        onSelect = { mode ->
                            vm.updatePreferences { it.copy(streamingTextMode = mode) }
                            playTick += 1
                            isPlaying = true
                        },
                    )

                    Text(
                        text = when (prefs.streamingTextMode) {
                            "letter" -> strings.streamLetterHelp
                            "phrase" -> strings.streamPhraseHelp
                            else -> strings.streamWordHelp
                        },
                        color = colors.muted,
                        fontSize = 12.sp,
                        lineHeight = 17.sp,
                    )
                }

                HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))

                // Code wrapping toggle
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = strings.codeWrap,
                            color = colors.ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        Text(
                            text = strings.codeWrapHelp,
                            color = colors.muted,
                            fontSize = 12.sp,
                        )
                    }
                    WebSwitch(
                        checked = prefs.codeWrap,
                        onCheckedChange = { checked -> vm.updatePreferences { it.copy(codeWrap = checked) } },
                    )
                }

                // Live Thread & Floating Composer Preview
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(16.dp))
                        .background(colors.canvas.copy(alpha = if (colors.isDark) 0.65f else 0.92f))
                        .border(0.5.dp, colors.hairline.copy(alpha = 0.55f), RoundedCornerShape(16.dp))
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    // User prompt bubble
                    Box(
                        modifier = Modifier
                            .align(Alignment.End)
                            .clip(RoundedCornerShape(14.dp))
                            .background(colors.userBubble)
                            .padding(horizontal = 12.dp, vertical = 8.dp),
                    ) {
                        Text(
                            text = strings.streamPreviewPrompt,
                            color = colors.ink,
                            fontSize = effectiveSp.sp,
                            lineHeight = (effectiveSp * 1.42f).sp,
                        )
                    }

                    // Assistant live streaming text preview
                    StreamingBlurText(
                        text = streamedPreview,
                        streaming = isPlaying,
                        mode = streamMode,
                        color = colors.ink,
                        fontSize = effectiveSp.sp,
                        lineHeight = (effectiveSp * 1.50f).sp,
                        resetKey = "$playTick:${prefs.streamingTextMode}",
                    )

                    // Code block wrap preview
                    NanobotCodeBlock(
                        lang = "python",
                        code = "def watch_horizon(lamp_on: bool, visibility_km: float = 18.5) -> str:\n    return \"beacon-active\" if lamp_on and visibility_km > 10 else \"standby\"",
                        softWrap = prefs.codeWrap,
                        showCopyButton = false,
                    )

                    // Floating composer preview bar matching WebUI ReadingSettings.tsx
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(CircleShape)
                            .background(colors.surface)
                            .border(0.5.dp, colors.hairline.copy(alpha = 0.65f), CircleShape)
                            .padding(start = 14.dp, end = 6.dp, top = 6.dp, bottom = 6.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = strings.rawText("settings.appearance.previewPlaceholder"),
                            color = colors.muted.copy(alpha = 0.78f),
                            fontSize = composerSp.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Box(
                            modifier = Modifier
                                .size(30.dp)
                                .clip(CircleShape)
                                .background(colors.primaryButton)
                                .clickable {
                                    if (isPlaying) {
                                        isPlaying = false
                                    } else {
                                        playTick += 1
                                        isPlaying = true
                                    }
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = if (isPlaying) Icons.Rounded.Stop else Icons.Rounded.ArrowUpward,
                                contentDescription = if (isPlaying) strings.streamPause else strings.streamPlay,
                                tint = colors.onPrimaryButton,
                                modifier = Modifier.size(16.dp),
                            )
                        }
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CustomBackgroundSheet(
    uiState: AppUiState,
    vm: AppViewModel,
    onDismiss: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val prefs = uiState.preferences
    val scope = rememberCoroutineScope()

    var mode by remember { mutableStateOf(prefs.customBackgroundMode) }
    var wallpaperPath by remember { mutableStateOf(prefs.customWallpaperPath) }
    var textureLightPath by remember { mutableStateOf(prefs.customTextureLightPath) }
    var textureDarkPath by remember { mutableStateOf(prefs.customTextureDarkPath) }
    var blurDp by remember { mutableIntStateOf(prefs.customWallpaperBlur) }
    var fadePercent by remember { mutableIntStateOf(prefs.customWallpaperFade) }
    var activeSlot by remember { mutableStateOf("wallpaper") }
    var importing by remember { mutableStateOf(false) }

    val isDirty = mode != prefs.customBackgroundMode ||
        wallpaperPath != prefs.customWallpaperPath ||
        textureLightPath != prefs.customTextureLightPath ||
        textureDarkPath != prefs.customTextureDarkPath ||
        blurDp != prefs.customWallpaperBlur ||
        fadePercent != prefs.customWallpaperFade ||
        prefs.themeStyle != "custom"

    val picker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
        if (uri != null) {
            scope.launch {
                importing = true
                val saved = vm.importCustomBackgroundImage(uri, activeSlot)
                importing = false
                if (!saved.isNullOrBlank()) {
                    when (activeSlot) {
                        "texture_light" -> textureLightPath = saved
                        "texture_dark" -> textureDarkPath = saved
                        else -> wallpaperPath = saved
                    }
                }
            }
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(14.dp),
        ) {
            Text(
                text = strings.customStyleTitle,
                color = colors.ink,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
            )

            SegmentedTrack(
                options = listOf(
                    "wallpaper" to strings.styleWallpaper,
                    "texture" to strings.styleTexture,
                ),
                selected = mode,
                onSelect = { mode = it },
            )

            Text(
                text = if (mode == "texture") strings.customStyleHelp else strings.wallpaperHelp,
                color = colors.muted,
                fontSize = 12.5.sp,
                lineHeight = 18.sp,
            )

            if (mode == "wallpaper") {
                val bmp = rememberLocalImageBitmap(wallpaperPath, prefs.customBackgroundVersion)
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .height(148.dp)
                        .clip(RoundedCornerShape(16.dp))
                        .background(colors.canvas)
                        .border(0.5.dp, colors.hairline.copy(alpha = 0.6f), RoundedCornerShape(16.dp)),
                    contentAlignment = Alignment.Center,
                ) {
                    if (bmp != null) {
                        val veilAlpha = (fadePercent.coerceIn(0, 100) / 100f) * 0.85f
                        Image(
                            bitmap = bmp,
                            contentDescription = null,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier
                                .fillMaxSize()
                                .then(if (blurDp > 0) Modifier.blur(blurDp.dp) else Modifier),
                        )
                        Box(modifier = Modifier.fillMaxSize().background(colors.canvas.copy(alpha = veilAlpha)))
                    }
                    Column(
                        modifier = Modifier.padding(14.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Text(
                            text = strings.backgroundSampleTitle,
                            color = colors.ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = strings.backgroundSampleBody,
                            color = colors.muted,
                            fontSize = 12.sp,
                        )
                    }
                }

                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    SettingsCompactButton(
                        label = if (wallpaperPath.isNullOrBlank()) strings.backgroundChoose else strings.backgroundReplace,
                        primary = true,
                        enabled = !importing,
                        onClick = {
                            activeSlot = "wallpaper"
                            picker.launch("image/*")
                        },
                        modifier = Modifier.weight(1f),
                    )
                    if (!wallpaperPath.isNullOrBlank()) {
                        SettingsCompactButton(
                            label = strings.backgroundRemove,
                            primary = false,
                            onClick = { wallpaperPath = null },
                        )
                    }
                }

                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(text = strings.backgroundBlur, color = colors.ink, fontSize = 13.5.sp)
                        Text(text = "${blurDp}px", color = colors.muted, fontSize = 12.5.sp)
                    }
                    Slider(
                        value = blurDp.toFloat(),
                        onValueChange = { blurDp = it.roundToInt().coerceIn(0, 20) },
                        valueRange = 0f..20f,
                    )
                }

                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(text = strings.backgroundFade, color = colors.ink, fontSize = 13.5.sp)
                        Text(text = "$fadePercent%", color = colors.muted, fontSize = 12.5.sp)
                    }
                    Slider(
                        value = fadePercent.toFloat(),
                        onValueChange = { fadePercent = it.roundToInt().coerceIn(0, 100) },
                        valueRange = 0f..100f,
                    )
                    if (fadePercent < 55 && !wallpaperPath.isNullOrBlank()) {
                        Text(
                            text = strings.backgroundLowFadeWarning,
                            color = colors.warning,
                            fontSize = 12.sp,
                        )
                    }
                }
            } else {
                // Texture mode: Light & Dark slots
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    TextureSlotPickerCard(
                        title = strings.themeLight,
                        path = textureLightPath,
                        version = prefs.customBackgroundVersion,
                        onPick = {
                            activeSlot = "texture_light"
                            picker.launch("image/*")
                        },
                        onRemove = { textureLightPath = null },
                        modifier = Modifier.weight(1f),
                    )
                    TextureSlotPickerCard(
                        title = strings.themeDark,
                        path = textureDarkPath,
                        version = prefs.customBackgroundVersion,
                        onPick = {
                            activeSlot = "texture_dark"
                            picker.launch("image/*")
                        },
                        onRemove = { textureDarkPath = null },
                        modifier = Modifier.weight(1f),
                    )
                }
            }

            Text(
                text = strings.rawText("settings.appearance.backgroundTooLarge"),
                color = colors.muted,
                fontSize = 11.5.sp,
            )

            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 4.dp, bottom = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SettingsCompactButton(
                    label = strings.cancel,
                    primary = false,
                    onClick = onDismiss,
                    modifier = Modifier.weight(1f),
                )
                SettingsCompactButton(
                    label = strings.save,
                    primary = true,
                    enabled = isDirty && !importing,
                    onClick = {
                        vm.applyCustomBackground(
                            mode = mode,
                            wallpaperPath = wallpaperPath,
                            textureLightPath = textureLightPath,
                            textureDarkPath = textureDarkPath,
                            blurDp = blurDp,
                            fadePercent = fadePercent,
                        )
                        onDismiss()
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@Composable
private fun TextureSlotPickerCard(
    title: String,
    path: String?,
    version: Long,
    onPick: () -> Unit,
    onRemove: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val bmp = rememberLocalImageBitmap(path, version)
    Column(
        modifier = modifier
            .clip(RoundedCornerShape(14.dp))
            .background(colors.inset)
            .border(0.5.dp, colors.hairline.copy(alpha = 0.55f), RoundedCornerShape(14.dp))
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text(text = title, color = colors.ink, fontSize = 13.sp, fontWeight = FontWeight.Medium)
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(82.dp)
                .clip(RoundedCornerShape(10.dp))
                .background(colors.canvas)
                .clickable(onClick = onPick),
            contentAlignment = Alignment.Center,
        ) {
            if (bmp != null) {
                Image(bitmap = bmp, contentDescription = null, contentScale = ContentScale.Crop, modifier = Modifier.fillMaxSize())
            } else {
                Icon(Icons.Outlined.AddPhotoAlternate, contentDescription = null, tint = colors.muted, modifier = Modifier.size(22.dp))
            }
        }
        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
            SettingsCompactButton(
                label = if (path.isNullOrBlank()) strings.backgroundChoose else strings.backgroundReplace,
                primary = false,
                onClick = onPick,
                modifier = Modifier.weight(1f),
            )
            if (!path.isNullOrBlank()) {
                IconButton(onClick = onRemove, modifier = Modifier.size(32.dp)) {
                    Icon(Icons.Outlined.DeleteOutline, contentDescription = strings.backgroundRemove, tint = colors.danger, modifier = Modifier.size(17.dp))
                }
            }
        }
    }
}

// ==================== Notifications (`NotificationsContent`) ====================

@Composable
private fun NotificationsContent(
    uiState: AppUiState,
    vm: AppViewModel,
    onSendTestNotification: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val context = LocalContext.current
    val prefs = uiState.preferences
    val highlightedKey = uiState.admin.highlightedSettingKey

    fun checkOsNotificationsAllowed(): Boolean {
        val enabled = NotificationManagerCompat.from(context).areNotificationsEnabled()
        val granted = if (Build.VERSION.SDK_INT >= 33) {
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
        } else true
        return enabled && granted
    }

    var osAllowed by remember { mutableStateOf(checkOsNotificationsAllowed()) }
    var permissionDeniedNotice by remember { mutableStateOf(false) }

    val permLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        osAllowed = granted && NotificationManagerCompat.from(context).areNotificationsEnabled()
        if (osAllowed) {
            permissionDeniedNotice = false
            vm.updatePreferences { it.copy(notificationsEnabled = true) }
        } else {
            permissionDeniedNotice = true
            vm.updatePreferences { it.copy(notificationsEnabled = false) }
        }
    }

    fun openAppNotificationSettings() {
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).apply {
            putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName)
            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        }
        runCatching { context.startActivity(intent) }
    }

    Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
        SettingsSectionTitle(title = strings.notifications)

        SettingsHighlightBox(
            highlighted = highlightedKey in setOf("notifications:browser", "notifications:reply-preview", "notifications:sound"),
        ) {
            SurfaceGroup {
                SettingsToggleRow(
                    icon = Icons.Outlined.NotificationsActive,
                    title = strings.notifyEnable,
                    subtitle = strings.rawText("settings.help.browserNotifications"),
                    checked = prefs.notificationsEnabled && osAllowed,
                    onCheckedChange = { wantEnable ->
                        if (wantEnable) {
                            osAllowed = checkOsNotificationsAllowed()
                            if (osAllowed) {
                                permissionDeniedNotice = false
                                vm.updatePreferences { it.copy(notificationsEnabled = true) }
                            } else if (Build.VERSION.SDK_INT >= 33) {
                                permLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
                            } else {
                                permissionDeniedNotice = true
                            }
                        } else {
                            vm.updatePreferences { it.copy(notificationsEnabled = false) }
                        }
                    },
                )

                if (permissionDeniedNotice || (prefs.notificationsEnabled && !osAllowed)) {
                    GroupHairline()
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = strings.rawText("settings.notifications.denied"),
                            color = colors.warning,
                            fontSize = 12.5.sp,
                            lineHeight = 17.sp,
                            modifier = Modifier.weight(1f),
                        )
                        SettingsCompactButton(
                            label = strings.notifyOpenSettings,
                            primary = false,
                            onClick = { openAppNotificationSettings() },
                        )
                    }
                }

                if (prefs.notificationsEnabled && osAllowed) {
                    GroupHairline()
                    SettingsToggleRow(
                        icon = Icons.Outlined.MarkChatRead,
                        title = strings.notifyPreview,
                        subtitle = strings.notifyPreviewHelp,
                        checked = prefs.notificationPreview,
                        onCheckedChange = { checked -> vm.updatePreferences { it.copy(notificationPreview = checked) } },
                    )
                    GroupHairline()
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable(onClick = onSendTestNotification)
                            .padding(horizontal = 16.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        SettingsIconBox(icon = Icons.AutoMirrored.Outlined.Send)
                        Text(
                            text = strings.notifyTest,
                            color = colors.ink,
                            fontSize = 14.5.sp,
                            fontWeight = FontWeight.Medium,
                            modifier = Modifier.weight(1f),
                        )
                        Icon(
                            imageVector = Icons.Rounded.ChevronRight,
                            contentDescription = null,
                            tint = colors.muted,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }

                GroupHairline()
                SettingsToggleRow(
                    icon = Icons.Outlined.VolumeUp,
                    title = strings.notifySound,
                    subtitle = strings.notifySoundHelp,
                    checked = prefs.notificationSound,
                    onCheckedChange = { checked -> vm.updatePreferences { it.copy(notificationSound = checked) } },
                )
            }
        }
    }
}

// ==================== Models & Providers (`ModelsContent`) ====================

private data class EndpointChoiceItem(
    val region: String,
    val plan: String,
    val apiBase: String,
)

private fun parseEndpointChoices(presets: JsonObject?): List<EndpointChoiceItem> {
    val arr = presets?.get("choices") as? JsonArray ?: return emptyList()
    return arr.mapNotNull { el ->
        val obj = el as? JsonObject ?: return@mapNotNull null
        val apiBase = (obj["api_base"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
        if (apiBase.isEmpty()) return@mapNotNull null
        val region = (obj["region"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
        val plan = (obj["plan"] as? JsonPrimitive)?.contentOrNull?.trim().orEmpty()
        EndpointChoiceItem(region = region, plan = plan, apiBase = apiBase)
    }
}

private fun endpointChoiceLabel(choice: EndpointChoiceItem, hasPlans: Boolean, strings: AppStrings): String {
    val regionText = when (choice.region) {
        "" -> ""
        "cn" -> strings.rawText("settings.providers.mainlandChina")
        else -> {
            val k = "settings.providers.${choice.region}"
            if (strings.hasKey(k)) strings.rawText(k) else choice.region
        }
    }
    val planText = choice.plan.ifBlank {
        if (hasPlans) strings.rawText("settings.providers.standardApi") else ""
    }
    return listOf(regionText, planText).filter { it.isNotBlank() }.joinToString(" – ").ifBlank { choice.apiBase }
}

private fun classifyProviderGroup(p: ProviderSummaryWire): String {
    val lower = p.name.lowercase(Locale.ROOT)
    return when {
        p.isOAuth -> "oauth"
        lower in setOf("ollama", "vllm", "lmstudio", "lm_studio", "local") || !p.apiKeyRequired -> "local"
        p.isInferencePlatform -> "platform"
        else -> "vendor"
    }
}

private fun parseShorthandTokens(raw: String): Int? {
    val trimmed = raw.trim().lowercase(Locale.ROOT).replace(",", "").replace("_", "")
    if (trimmed.isEmpty()) return null
    return when {
        trimmed.endsWith("m") -> trimmed.dropLast(1).toDoubleOrNull()?.let { (it * 1_000_000.0).roundToInt() }
        trimmed.endsWith("k") -> trimmed.dropLast(1).toDoubleOrNull()?.let { (it * 1_000.0).roundToInt() }
        else -> trimmed.toIntOrNull()
    }
}

@Composable
private fun ModelsContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val settings = uiState.admin.settings
    val showLogos = uiState.preferences.brandLogos
    val highlightedKey = uiState.admin.highlightedSettingKey
    val busy = uiState.admin.busyKey != null

    val presets = settings?.modelPresets.orEmpty()
    val presetsByName = remember(presets) { presets.associateBy { it.name } }
    val callOrder = remember(settings) {
        val raw = settings?.modelCallOrder.orEmpty().filter { presetsByName.containsKey(it) }
        if (raw.isNotEmpty()) raw else presets.filter { it.active || it.isDefault }.map { it.name }
    }
    val orderedPresets = remember(callOrder, presetsByName) {
        callOrder.mapNotNull { presetsByName[it] }
    }
    val disabledPresets = remember(presets, callOrder) {
        val set = callOrder.toSet()
        presets.filter { it.name !in set }
    }
    val providers = remember(settings) { settings?.parsedProviders().orEmpty() }
    val configuredProviders = remember(providers) { providers.filter { it.configured || it.isCustomProvider } }

    var editingPreset by remember { mutableStateOf<ModelPresetWire?>(null) }
    var creatingPreset by remember { mutableStateOf(false) }
    var deletingPreset by remember { mutableStateOf<ModelPresetWire?>(null) }
    var editingProviderName by remember { mutableStateOf<String?>(null) }
    var addProviderOpen by remember { mutableStateOf(false) }
    var customProviderOpen by remember { mutableStateOf(false) }

    Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
        // Legacy configuration migration banner
        if (settings != null && !settings.modelCallOrderEditable && settings.modelConfigurationMigratable) {
            SurfaceGroup(cornerRadius = 20.dp, bordered = true) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    SettingsIconBox(icon = Icons.Outlined.AutoFixHigh, tint = colors.brand)
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(
                            text = strings.rawText("settings.models.convertTitle"),
                            color = colors.ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = strings.rawText("settings.models.convertHelp"),
                            color = colors.muted,
                            fontSize = 12.sp,
                        )
                    }
                    SettingsCompactButton(
                        label = strings.rawText("settings.models.convertAction"),
                        primary = true,
                        enabled = !busy,
                        onClick = { vm.migrateModelConfigurations() },
                    )
                }
            }
        }

        // Model Presets & Call Order
        SettingsHighlightBox(highlighted = highlightedKey in setOf("models:presets", "models:new-preset")) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(
                    title = strings.modelPresets,
                    trailing = {
                        Row(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(colors.secondary)
                                .clickable { creatingPreset = true }
                                .padding(horizontal = 10.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(Icons.Rounded.Add, contentDescription = null, tint = colors.ink, modifier = Modifier.size(15.dp))
                            Text(
                                text = strings.addPreset,
                                color = colors.ink,
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                    },
                )

                SurfaceGroup {
                    if (presets.isEmpty()) {
                        QuietEmptyState(
                            title = strings.notConfigured,
                            subtitle = strings.newPresetHelp,
                            icon = Icons.Outlined.Layers,
                        )
                    } else {
                        val canReorder = settings?.modelCallOrderEditable == true
                        orderedPresets.forEachIndexed { idx, preset ->
                            if (idx == 1) {
                                GroupHairline()
                                Text(
                                    text = strings.modelOtherPresets,
                                    color = colors.muted,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                                )
                            } else if (idx > 1) {
                                GroupHairline()
                            }

                            val isPrimary = idx == 0
                            ModelPresetRow(
                                preset = preset,
                                showLogos = showLogos,
                                isPrimary = isPrimary,
                                isDisabled = false,
                                canMoveUp = canReorder && idx > 0,
                                canMoveDown = canReorder && idx < orderedPresets.lastIndex,
                                canToggleOrder = canReorder && !isPrimary,
                                busy = busy,
                                onClick = { editingPreset = preset },
                                onMoveUp = {
                                    val next = callOrder.toMutableList()
                                    val moved = next.removeAt(idx)
                                    next.add(idx - 1, moved)
                                    vm.updateModelCallOrder(next)
                                },
                                onMoveDown = {
                                    val next = callOrder.toMutableList()
                                    val moved = next.removeAt(idx)
                                    next.add(idx + 1, moved)
                                    vm.updateModelCallOrder(next)
                                },
                                onToggleOrder = {
                                    val next = callOrder.filterNot { it == preset.name }
                                    if (next.isNotEmpty()) vm.updateModelCallOrder(next)
                                },
                                onDelete = {
                                    if (isPrimary) {
                                        vm.showToast(strings.rawText("settings.models.removeBeforeDelete"), ToastTone.INFO)
                                    } else {
                                        deletingPreset = preset
                                    }
                                },
                            )
                        }

                        if (disabledPresets.isNotEmpty()) {
                            if (orderedPresets.isNotEmpty()) GroupHairline()
                            Text(
                                text = strings.rawText("settings.models.disabled"),
                                color = colors.muted,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.padding(horizontal = 16.dp, vertical = 6.dp),
                            )
                            disabledPresets.forEachIndexed { idx, preset ->
                                if (idx > 0) GroupHairline()
                                ModelPresetRow(
                                    preset = preset,
                                    showLogos = showLogos,
                                    isPrimary = false,
                                    isDisabled = true,
                                    canMoveUp = false,
                                    canMoveDown = false,
                                    canToggleOrder = settings?.modelCallOrderEditable == true,
                                    busy = busy,
                                    onClick = { editingPreset = preset },
                                    onMoveUp = {},
                                    onMoveDown = {},
                                    onToggleOrder = { vm.updateModelCallOrder(callOrder + preset.name) },
                                    onDelete = { deletingPreset = preset },
                                )
                            }
                        }
                    }
                }
            }
        }

        // Providers Section
        SettingsHighlightBox(highlighted = highlightedKey == "models:providers") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(
                    title = strings.providers,
                    trailing = {
                        Row(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(colors.secondary)
                                .clickable { addProviderOpen = true }
                                .padding(horizontal = 10.dp, vertical = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(Icons.Rounded.Add, contentDescription = null, tint = colors.ink, modifier = Modifier.size(15.dp))
                            Text(
                                text = strings.rawText("settings.providers.addProvider"),
                                color = colors.ink,
                                fontSize = 12.5.sp,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                    },
                )

                SurfaceGroup {
                    if (configuredProviders.isEmpty()) {
                        QuietEmptyState(
                            title = strings.rawText("settings.byok.noConfiguredProviders"),
                            icon = Icons.Outlined.Key,
                            action = {
                                SettingsCompactButton(
                                    label = strings.rawText("settings.providers.addProvider"),
                                    primary = true,
                                    onClick = { addProviderOpen = true },
                                )
                            },
                        )
                    } else {
                        configuredProviders.forEachIndexed { idx, prov ->
                            if (idx > 0) GroupHairline()
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable { editingProviderName = prov.name }
                                    .padding(horizontal = 16.dp, vertical = 13.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                if (showLogos) {
                                    ProviderLogo(providerName = prov.name, displayName = prov.resolvedLabel, size = 34.dp)
                                } else {
                                    SettingsIconBox(icon = if (prov.isOAuth) Icons.Outlined.AccountCircle else Icons.Outlined.Key)
                                }
                                Column(
                                    modifier = Modifier.weight(1f),
                                    verticalArrangement = Arrangement.spacedBy(2.dp),
                                ) {
                                    Text(
                                        text = prov.resolvedLabel,
                                        color = colors.ink,
                                        fontSize = 14.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    val detail = when {
                                        prov.isOAuth && !prov.oauthAccount.isNullOrBlank() -> prov.oauthAccount
                                        !prov.apiKeyHint.isNullOrBlank() -> prov.apiKeyHint
                                        !prov.apiBase.isNullOrBlank() -> prov.apiBase
                                        else -> null
                                    }
                                    if (!detail.isNullOrBlank()) {
                                        Text(
                                            text = detail,
                                            color = colors.muted,
                                            fontSize = 12.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                                val (statusText, statusTone) = when {
                                    prov.isOAuth && prov.isOAuthSignedIn -> strings.rawText("settings.oauth.signedIn") to BadgeTone.SUCCESS
                                    prov.isOAuth -> strings.rawText("settings.oauth.signInRequired") to BadgeTone.WARNING
                                    prov.configured -> strings.rawText("settings.values.configured") to BadgeTone.SUCCESS
                                    else -> strings.needsSetup to BadgeTone.NEUTRAL
                                }
                                ToneBadge(label = statusText, tone = statusTone)
                                Icon(
                                    imageVector = Icons.Rounded.ChevronRight,
                                    contentDescription = null,
                                    tint = colors.muted,
                                    modifier = Modifier.size(18.dp),
                                )
                            }
                        }
                    }
                }
            }
        }
    }

    // Delete preset confirmation dialog
    deletingPreset?.let { target ->
        AlertDialog(
            onDismissRequest = { deletingPreset = null },
            containerColor = colors.surface,
            titleContentColor = colors.ink,
            textContentColor = colors.muted,
            title = { Text(strings.rawText("settings.models.deletePresetTitle")) },
            text = { Text(strings.rawText("settings.models.deletePresetHelp", "name" to target.name)) },
            confirmButton = {
                TextButton(
                    onClick = {
                        vm.deleteModelPreset(target.name)
                        deletingPreset = null
                    },
                ) {
                    Text(strings.delete, color = colors.danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { deletingPreset = null }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }

    if (creatingPreset || editingPreset != null) {
        PresetEditorSheet(
            preset = editingPreset,
            existingNames = presets.map { it.name },
            providers = providers,
            uiState = uiState,
            vm = vm,
            onDismiss = {
                creatingPreset = false
                editingPreset = null
            },
        )
    }

    if (addProviderOpen) {
        AddProviderPickerSheet(
            providers = providers,
            showLogos = showLogos,
            onSelect = { name ->
                addProviderOpen = false
                editingProviderName = name
            },
            onCustom = {
                addProviderOpen = false
                customProviderOpen = true
            },
            onDismiss = { addProviderOpen = false },
        )
    }

    if (customProviderOpen) {
        CustomProviderSheet(
            vm = vm,
            onDismiss = { customProviderOpen = false },
        )
    }

    editingProviderName?.let { pName ->
        val prov = providers.firstOrNull { it.name == pName }
        if (prov != null) {
            ProviderEditorSheet(
                provider = prov,
                uiState = uiState,
                vm = vm,
                onDismiss = { editingProviderName = null },
            )
        } else {
            editingProviderName = null
        }
    }
}

@Composable
private fun ModelPresetRow(
    preset: ModelPresetWire,
    showLogos: Boolean,
    isPrimary: Boolean,
    isDisabled: Boolean,
    canMoveUp: Boolean,
    canMoveDown: Boolean,
    canToggleOrder: Boolean,
    busy: Boolean,
    onClick: () -> Unit,
    onMoveUp: () -> Unit,
    onMoveDown: () -> Unit,
    onToggleOrder: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 14.dp, vertical = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        if (showLogos && preset.effectiveProvider.isNotBlank()) {
            ProviderLogo(providerName = preset.effectiveProvider, size = 34.dp)
        } else {
            SettingsIconBox(icon = Icons.Outlined.SmartToy)
        }

        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = preset.name,
                    color = if (isDisabled) colors.muted else colors.ink,
                    fontSize = 14.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (isPrimary) {
                    ToneBadge(label = strings.modelPrimaryBadge, tone = BadgeTone.BRAND)
                }
            }
            Text(
                text = listOf(preset.effectiveProvider, preset.model).filter { it.isNotBlank() }.joinToString(" · "),
                color = colors.muted,
                fontSize = 12.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            val meta = buildList {
                preset.contextWindowTokens?.takeIf { it > 0 }?.let {
                    add(strings.rawText("settings.models.contextSummary", "context" to formatCompactTokens(it.toLong())))
                }
                if (preset.maxTokensDisplay.isNotBlank()) {
                    add(strings.rawText("settings.models.outputSummary", "max" to preset.maxTokensDisplay))
                }
                preset.reasoningEffort?.takeIf { it.isNotBlank() }?.let { add(it) }
                if (preset.supportsImages) add(strings.modelImageInput)
            }
            if (meta.isNotEmpty()) {
                Text(
                    text = meta.joinToString(" · "),
                    color = colors.muted.copy(alpha = 0.8f),
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        Row(verticalAlignment = Alignment.CenterVertically) {
            if (canMoveUp || canMoveDown) {
                IconButton(
                    onClick = onMoveUp,
                    enabled = canMoveUp && !busy,
                    modifier = Modifier.size(30.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.KeyboardArrowUp,
                        contentDescription = strings.rawText("settings.models.reorderPreset", "name" to preset.name),
                        tint = if (canMoveUp) colors.ink else colors.muted.copy(alpha = 0.3f),
                        modifier = Modifier.size(18.dp),
                    )
                }
                IconButton(
                    onClick = onMoveDown,
                    enabled = canMoveDown && !busy,
                    modifier = Modifier.size(30.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.KeyboardArrowDown,
                        contentDescription = strings.rawText("settings.models.reorderPreset", "name" to preset.name),
                        tint = if (canMoveDown) colors.ink else colors.muted.copy(alpha = 0.3f),
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
            if (canToggleOrder) {
                IconButton(
                    onClick = onToggleOrder,
                    enabled = !busy,
                    modifier = Modifier.size(30.dp),
                ) {
                    Icon(
                        imageVector = if (isDisabled) Icons.Outlined.AddCircleOutline else Icons.Outlined.RemoveCircleOutline,
                        contentDescription = if (isDisabled) strings.rawText("settings.models.addToOrder") else strings.rawText("settings.models.removeFromOrder"),
                        tint = if (isDisabled) colors.brand else colors.muted,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
            IconButton(
                onClick = onDelete,
                enabled = !busy,
                modifier = Modifier.size(30.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.DeleteOutline,
                    contentDescription = strings.delete,
                    tint = if (isPrimary) colors.muted.copy(alpha = 0.35f) else colors.danger.copy(alpha = 0.85f),
                    modifier = Modifier.size(17.dp),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PresetEditorSheet(
    preset: ModelPresetWire?,
    existingNames: List<String>,
    providers: List<ProviderSummaryWire>,
    uiState: AppUiState,
    vm: AppViewModel,
    onDismiss: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val isEdit = preset != null

    var name by remember { mutableStateOf(preset?.name.orEmpty()) }
    var providerName by remember { mutableStateOf(preset?.effectiveProvider ?: providers.firstOrNull { it.configured }?.name.orEmpty()) }
    var model by remember { mutableStateOf(preset?.model.orEmpty()) }
    var supportsImages by remember { mutableStateOf(preset?.supportsImages ?: false) }
    var reasoningEffort by remember { mutableStateOf(preset?.reasoningEffort.orEmpty()) }
    var codexFastMode by remember { mutableStateOf(preset?.codexFastMode.orEmpty()) }
    var maxTokensAuto by remember { mutableStateOf(preset?.isMaxTokensAuto ?: false) }
    var maxTokensText by remember { mutableStateOf(preset?.maxTokens?.toString().orEmpty()) }
    var contextWindowText by remember { mutableStateOf(preset?.contextWindowTokens?.toString().orEmpty()) }
    var temperatureText by remember { mutableStateOf(preset?.temperature?.toString().orEmpty()) }
    var requestApi by remember {
        mutableStateOf(
            when (val raw = preset?.apiRaw) {
                is JsonPrimitive -> raw.contentOrNull.orEmpty()
                else -> ""
            },
        )
    }

    var providerPickerOpen by remember { mutableStateOf(false) }
    var modelCatalogOpen by remember { mutableStateOf(false) }
    var modelSearch by remember { mutableStateOf("") }
    var advancedOpen by remember { mutableStateOf(false) }
    var validationError by remember { mutableStateOf<String?>(null) }

    val selectedProvider = remember(providers, providerName) { providers.firstOrNull { it.name == providerName } }
    val catalog = uiState.admin.providerModels[providerName]

    LaunchedEffect(providerName, selectedProvider?.configured) {
        if (providerName.isNotBlank() && selectedProvider?.configured == true && selectedProvider.modelSelectable) {
            if (uiState.admin.providerModels[providerName] == null) {
                vm.loadProviderModels(providerName, refresh = false)
            }
        }
    }

    val matchedCatalogModel = remember(catalog, model) {
        catalog?.models?.firstOrNull { it.id == model }
    }
    val effortChoices = remember(preset, matchedCatalogModel) {
        val fromCatalog = matchedCatalogModel?.reasoningEffortValues.orEmpty()
        val fromPreset = preset?.reasoningEffortValues.orEmpty()
        when {
            fromCatalog.isNotEmpty() -> fromCatalog
            fromPreset.isNotEmpty() -> fromPreset
            else -> listOf("none", "minimal", "low", "medium", "high", "xhigh", "max")
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = if (isEdit) preset!!.name else strings.addPreset,
                color = colors.ink,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
            )

            // Preset Name
            SettingsTextFieldRow(
                label = strings.presetNameLabel,
                value = name,
                onValueChange = {
                    name = it
                    validationError = null
                },
                placeholder = strings.rawText("settings.models.presetNamePlaceholder"),
                helper = strings.rawText("settings.models.presetNameHelp"),
            )

            // Provider selector
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                Text(text = strings.providerLabel, color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.inset)
                        .border(0.5.dp, colors.hairline.copy(alpha = 0.6f), RoundedCornerShape(12.dp))
                        .clickable { providerPickerOpen = !providerPickerOpen }
                        .padding(horizontal = 12.dp, vertical = 11.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = selectedProvider?.resolvedLabel ?: providerName.ifBlank { strings.rawText("settings.voice.selectProvider") },
                        color = colors.ink,
                        fontSize = 14.sp,
                    )
                    Icon(
                        imageVector = if (providerPickerOpen) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                        contentDescription = null,
                        tint = colors.muted,
                        modifier = Modifier.size(18.dp),
                    )
                }
                AnimatedVisibility(visible = providerPickerOpen) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 200.dp)
                            .clip(RoundedCornerShape(12.dp))
                            .background(colors.canvas)
                            .border(0.5.dp, colors.hairline.copy(alpha = 0.6f), RoundedCornerShape(12.dp))
                            .verticalScroll(rememberScrollState()),
                    ) {
                        providers.forEach { p ->
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        providerName = p.name
                                        providerPickerOpen = false
                                    }
                                    .padding(horizontal = 12.dp, vertical = 9.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(text = p.resolvedLabel, color = colors.ink, fontSize = 13.5.sp)
                                if (p.configured) {
                                    ToneBadge(label = strings.rawText("settings.values.configured"), tone = BadgeTone.SUCCESS)
                                }
                            }
                        }
                    }
                }
                if (selectedProvider != null && !selectedProvider.configured) {
                    Text(
                        text = strings.rawText("settings.models.providerNotConfigured"),
                        color = colors.warning,
                        fontSize = 11.5.sp,
                    )
                }
            }

            // Model ID + searchable catalog picker
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(text = strings.modelLabel, color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                    if (selectedProvider?.configured == true && selectedProvider.modelSelectable) {
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            Text(
                                text = strings.rawText("settings.models.searchModels"),
                                color = colors.brand,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.clickable { modelCatalogOpen = !modelCatalogOpen },
                            )
                            Icon(
                                imageVector = Icons.Rounded.Refresh,
                                contentDescription = strings.refresh,
                                tint = colors.muted,
                                modifier = Modifier
                                    .size(16.dp)
                                    .clickable { vm.loadProviderModels(providerName, refresh = true) },
                            )
                        }
                    }
                }
                SettingsRawTextField(
                    value = model,
                    onValueChange = {
                        model = it
                        validationError = null
                    },
                    placeholder = strings.rawText("settings.models.selectModel"),
                )
                AnimatedVisibility(visible = modelCatalogOpen) {
                    val catalogModels = catalog?.models.orEmpty()
                    val filtered = remember(catalogModels, modelSearch) {
                        val q = modelSearch.trim().lowercase(Locale.ROOT)
                        if (q.isEmpty()) catalogModels
                        else catalogModels.filter {
                            it.id.lowercase(Locale.ROOT).contains(q) || (it.name?.lowercase(Locale.ROOT)?.contains(q) == true)
                        }
                    }
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(colors.canvas)
                            .border(0.5.dp, colors.hairline.copy(alpha = 0.6f), RoundedCornerShape(12.dp))
                            .padding(8.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        WebSearchField(
                            value = modelSearch,
                            onValueChange = { modelSearch = it },
                            placeholder = strings.rawText("settings.models.searchCatalog"),
                        )
                        if (catalog == null) {
                            Text(text = strings.rawText("settings.models.loadingModels"), color = colors.muted, fontSize = 12.sp, modifier = Modifier.padding(8.dp))
                        } else if (filtered.isEmpty()) {
                            Text(text = strings.rawText("settings.models.noModelResults"), color = colors.muted, fontSize = 12.sp, modifier = Modifier.padding(8.dp))
                        } else {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(max = 180.dp)
                                    .verticalScroll(rememberScrollState()),
                            ) {
                                filtered.take(60).forEach { entry ->
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clickable {
                                                model = entry.id
                                                entry.contextWindowTokens?.takeIf { it > 0 }?.let { contextWindowText = it.toString() }
                                                entry.supportsImages?.let { supportsImages = it }
                                                modelCatalogOpen = false
                                            }
                                            .padding(horizontal = 8.dp, vertical = 7.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                    ) {
                                        Text(
                                            text = entry.id,
                                            color = colors.ink,
                                            fontSize = 12.5.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f),
                                        )
                                        entry.contextWindowTokens?.takeIf { it > 0 }?.let {
                                            Text(text = formatCompactTokens(it.toLong()), color = colors.muted, fontSize = 11.sp)
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Image input toggle
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(text = strings.modelImageInput, color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                    Text(text = strings.rawText("settings.models.imageInputHelp"), color = colors.muted, fontSize = 11.5.sp)
                }
                WebSwitch(checked = supportsImages, onCheckedChange = { supportsImages = it })
            }

            // Reasoning effort chips
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(text = strings.modelReasoningEffort, color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    FilterPill(
                        label = strings.rawText("settings.values.auto"),
                        selected = reasoningEffort.isBlank(),
                        onClick = { reasoningEffort = "" },
                    )
                    effortChoices.forEach { lvl ->
                        FilterPill(
                            label = lvl,
                            selected = reasoningEffort == lvl,
                            onClick = { reasoningEffort = lvl },
                        )
                    }
                }
            }

            // Codex fast mode (when supported)
            if (selectedProvider?.codexFastModeSupported == true) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(text = strings.rawText("settings.providers.capabilityFastMode"), color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                        Text(text = strings.rawText("settings.providers.capabilityFastModeHelp"), color = colors.muted, fontSize = 11.5.sp)
                    }
                    WebSwitch(
                        checked = codexFastMode.equals("on", ignoreCase = true) || codexFastMode.equals("true", ignoreCase = true) || codexFastMode.equals("fast", ignoreCase = true),
                        onCheckedChange = { on -> codexFastMode = if (on) "on" else "" },
                    )
                }
            }

            // Advanced options disclosure
            SettingsCollapsibleSection(
                title = strings.rawText("settings.models.advancedOptions"),
                expanded = advancedOpen,
                onToggle = { advancedOpen = !advancedOpen },
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    // API connection selector
                    val apiChoices = selectedProvider?.supportedApis.orEmpty()
                    if (apiChoices.isNotEmpty()) {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(text = strings.rawText("settings.models.requestAPI"), color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                            Row(
                                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                FilterPill(
                                    label = strings.rawText("settings.models.apiAuto"),
                                    selected = requestApi.isBlank(),
                                    onClick = { requestApi = "" },
                                )
                                apiChoices.forEach { api ->
                                    FilterPill(
                                        label = api,
                                        selected = requestApi == api,
                                        onClick = { requestApi = api },
                                    )
                                }
                            }
                            Text(text = strings.rawText("settings.models.requestAPIDescription"), color = colors.muted, fontSize = 11.5.sp)
                        }
                    }

                    // Max output tokens (Auto toggle + numeric field)
                    if (selectedProvider?.supportsOutputLimit != false) {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                Text(text = strings.maxTokensLabel, color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(text = strings.rawText("settings.values.auto"), color = colors.muted, fontSize = 12.sp)
                                    WebSwitch(checked = maxTokensAuto, onCheckedChange = { maxTokensAuto = it })
                                }
                            }
                            if (!maxTokensAuto) {
                                SettingsRawTextField(
                                    value = maxTokensText,
                                    onValueChange = { maxTokensText = it.filter { ch -> ch.isDigit() } },
                                    placeholder = "8192",
                                    keyboardType = KeyboardType.Number,
                                )
                            }
                        }
                    }

                    // Context window tokens (accepts 200k / 1m / 131072)
                    SettingsTextFieldRow(
                        label = strings.contextWindowLabel,
                        value = contextWindowText,
                        onValueChange = { contextWindowText = it },
                        placeholder = "200k",
                        helper = strings.rawText("settings.models.contextWindowError"),
                    )

                    // Temperature (0..2)
                    SettingsTextFieldRow(
                        label = strings.temperatureLabel,
                        value = temperatureText,
                        onValueChange = { temperatureText = it },
                        placeholder = "0.7",
                        helper = strings.rawText("settings.models.temperatureHint", "min" to "0", "max" to "2"),
                        keyboardType = KeyboardType.Decimal,
                    )
                }
            }

            if (!validationError.isNullOrBlank()) {
                Text(text = validationError!!, color = colors.danger, fontSize = 12.5.sp)
            }

            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SettingsCompactButton(label = strings.cancel, primary = false, onClick = onDismiss, modifier = Modifier.weight(1f))
                SettingsCompactButton(
                    label = strings.save,
                    primary = true,
                    onClick = {
                        val trimmedName = name.trim()
                        val trimmedModel = model.trim()
                        val tempVal = temperatureText.trim().takeIf { it.isNotEmpty() }?.toDoubleOrNull()
                        val ctxVal = parseShorthandTokens(contextWindowText)
                        val maxTokVal = maxTokensText.trim().takeIf { it.isNotEmpty() }?.toIntOrNull()
                        val err = when {
                            trimmedName.isEmpty() -> strings.rawText("settings.models.presetNameRequired")
                            trimmedName.equals("default", ignoreCase = true) -> strings.rawText("settings.models.presetNameReserved")
                            trimmedName.length > 48 -> strings.rawText("settings.models.presetNameTooLong")
                            trimmedName != preset?.name && trimmedName in existingNames -> strings.rawText("settings.models.presetNameDuplicate")
                            trimmedModel.isEmpty() -> strings.rawText("settings.models.modelRequired")
                            temperatureText.isNotBlank() && (tempVal == null || tempVal < 0.0 || tempVal > 2.0) ->
                                strings.rawText("settings.models.temperatureError", "min" to "0", "max" to "2")
                            contextWindowText.isNotBlank() && (ctxVal == null || ctxVal <= 0) ->
                                strings.rawText("settings.models.contextWindowError")
                            else -> null
                        }
                        if (err != null) {
                            validationError = err
                            return@SettingsCompactButton
                        }
                        vm.saveModelPreset(
                            originalName = preset?.name,
                            name = trimmedName,
                            provider = providerName,
                            model = trimmedModel,
                            maxTokens = if (maxTokensAuto) null else maxTokVal,
                            temperature = tempVal,
                            maxTokensAuto = maxTokensAuto,
                            contextWindowTokens = ctxVal,
                            supportsImages = supportsImages,
                            reasoningEffort = reasoningEffort.ifBlank { null },
                            codexFastMode = codexFastMode.ifBlank { null },
                            api = requestApi.ifBlank { null },
                        )
                        onDismiss()
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AddProviderPickerSheet(
    providers: List<ProviderSummaryWire>,
    showLogos: Boolean,
    onSelect: (String) -> Unit,
    onCustom: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var query by remember { mutableStateOf("") }

    val filtered = remember(providers, query) {
        val q = query.trim().lowercase(Locale.ROOT)
        if (q.isEmpty()) providers
        else providers.filter {
            it.name.lowercase(Locale.ROOT).contains(q) || it.resolvedLabel.lowercase(Locale.ROOT).contains(q)
        }
    }
    val groups = listOf(
        "oauth" to strings.rawText("settings.providers.providerGroupOAuth"),
        "vendor" to strings.rawText("settings.providers.providerGroupVendor"),
        "platform" to strings.rawText("settings.providers.providerGroupPlatform"),
        "local" to strings.rawText("settings.providers.providerGroupLocal"),
    )

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 8.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = strings.rawText("settings.providers.addProvider"),
                color = colors.ink,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
            )

            WebSearchField(
                value = query,
                onValueChange = { query = it },
                placeholder = strings.rawText("settings.providers.searchPlaceholder"),
            )

            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 380.dp)
                    .verticalScroll(rememberScrollState()),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                var anyShown = false
                groups.forEach { (groupId, groupLabel) ->
                    val items = filtered.filter { classifyProviderGroup(it) == groupId }
                    if (items.isNotEmpty()) {
                        anyShown = true
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(
                                text = groupLabel,
                                color = colors.muted,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.SemiBold,
                            )
                            items.forEach { p ->
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(colors.inset.copy(alpha = 0.65f))
                                        .clickable { onSelect(p.name) }
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    if (showLogos) {
                                        ProviderLogo(providerName = p.name, displayName = p.resolvedLabel, size = 28.dp)
                                    }
                                    Text(
                                        text = p.resolvedLabel,
                                        color = colors.ink,
                                        fontSize = 14.sp,
                                        modifier = Modifier.weight(1f),
                                    )
                                    if (p.configured) {
                                        ToneBadge(label = strings.rawText("settings.values.configured"), tone = BadgeTone.SUCCESS)
                                    }
                                }
                            }
                        }
                    }
                }
                if (!anyShown) {
                    QuietEmptyState(title = strings.rawText("settings.providers.noMatches"))
                }
            }

            HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.55f))
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .clickable(onClick = onCustom)
                    .padding(horizontal = 10.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Icon(Icons.Rounded.Add, contentDescription = null, tint = colors.brand, modifier = Modifier.size(20.dp))
                Text(
                    text = strings.rawText("settings.providers.customProvider"),
                    color = colors.ink,
                    fontSize = 14.5.sp,
                    fontWeight = FontWeight.Medium,
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CustomProviderSheet(
    vm: AppViewModel,
    onDismiss: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var displayName by remember { mutableStateOf("") }
    var apiBase by remember { mutableStateOf("") }
    var apiKey by remember { mutableStateOf("") }
    var showKey by remember { mutableStateOf(false) }
    var useProxy by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = strings.rawText("settings.providers.customProvider"),
                color = colors.ink,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
            )
            SettingsTextFieldRow(
                label = strings.rawText("settings.providers.customProviderName"),
                value = displayName,
                onValueChange = { displayName = it; error = null },
                placeholder = strings.rawText("settings.providers.customProviderNamePlaceholder"),
            )
            SettingsTextFieldRow(
                label = strings.apiBaseLabel,
                value = apiBase,
                onValueChange = { apiBase = it; error = null },
                placeholder = "https://api.example.com/v1",
            )
            SettingsSecretFieldRow(
                label = strings.apiKeyLabel,
                value = apiKey,
                onValueChange = { apiKey = it },
                placeholder = strings.rawText("settings.byok.apiKeyPlaceholder"),
                revealed = showKey,
                onToggleReveal = { showKey = !showKey },
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(text = strings.useProxyLabel, color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                    Text(text = strings.rawText("settings.network.useProxyHelp"), color = colors.muted, fontSize = 11.5.sp)
                }
                WebSwitch(checked = useProxy, onCheckedChange = { useProxy = it })
            }
            if (!error.isNullOrBlank()) {
                Text(text = error!!, color = colors.danger, fontSize = 12.5.sp)
            }
            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SettingsCompactButton(label = strings.cancel, primary = false, onClick = onDismiss, modifier = Modifier.weight(1f))
                SettingsCompactButton(
                    label = strings.rawText("settings.providers.saveProvider"),
                    primary = true,
                    onClick = {
                        val n = displayName.trim()
                        val b = apiBase.trim()
                        if (n.isEmpty()) {
                            error = strings.rawText("common.nameRequired")
                            return@SettingsCompactButton
                        }
                        if (b.isEmpty()) {
                            error = strings.rawText("settings.providers.enterApiUrl")
                            return@SettingsCompactButton
                        }
                        val payload = mutableMapOf<String, JsonElement>(
                            "display_name" to JsonPrimitive(n),
                            "api_base" to JsonPrimitive(b),
                            "use_proxy" to JsonPrimitive(useProxy),
                        )
                        if (apiKey.isNotBlank()) payload["api_key"] = JsonPrimitive(apiKey.trim())
                        vm.createProvider(payload)
                        onDismiss()
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ProviderEditorSheet(
    provider: ProviderSummaryWire,
    uiState: AppUiState,
    vm: AppViewModel,
    onDismiss: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val uriHandler = LocalUriHandler.current
    val clipboard = LocalClipboardManager.current
    val busy = uiState.admin.busyKey != null
    val oauthFlow = uiState.admin.providerOAuthFlow

    var editingKey by remember(provider.name) { mutableStateOf(!provider.hasApiKey) }
    var apiKey by remember(provider.name) { mutableStateOf("") }
    var showKey by remember(provider.name) { mutableStateOf(false) }
    var apiBase by remember(provider.name) { mutableStateOf(provider.apiBase.orEmpty()) }
    var useProxy by remember(provider.name) { mutableStateOf(provider.useProxy) }
    var selectedApi by remember(provider.name) { mutableStateOf(provider.api.orEmpty()) }
    var thinkingStyle by remember(provider.name) { mutableStateOf(provider.thinkingStyle.orEmpty()) }
    var region by remember(provider.name) { mutableStateOf(provider.region.orEmpty()) }
    var profile by remember(provider.name) { mutableStateOf(provider.profile.orEmpty()) }
    var extraHeadersText by remember(provider.name) { mutableStateOf(formatJsonStringMap(provider.extraHeaders)) }
    var extraQueryText by remember(provider.name) { mutableStateOf(formatJsonStringMap(provider.extraQuery)) }
    var extraBodyText by remember(provider.name) { mutableStateOf(provider.extraBody?.toString().orEmpty()) }

    var advancedOpen by remember(provider.name) { mutableStateOf(false) }
    var oauthCallbackInput by remember(oauthFlow?.flowId) { mutableStateOf("") }
    var confirmLogout by remember { mutableStateOf(false) }
    var testResult by remember(provider.name) { mutableStateOf<ProviderTestResultWire?>(null) }
    var testing by remember(provider.name) { mutableStateOf(false) }
    var formError by remember(provider.name) { mutableStateOf<String?>(null) }

    val endpointChoices = remember(provider.endpointPresets) { parseEndpointChoices(provider.endpointPresets) }
    val hasPlans = remember(endpointChoices) { endpointChoices.any { it.plan.isNotBlank() } }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = strings.rawText("settings.providers.configureProvider", "provider" to provider.resolvedLabel),
                color = colors.ink,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
            )

            // OAuth Flow Section
            if (provider.isOAuth) {
                SurfaceGroup(cornerRadius = 16.dp, bordered = true) {
                    Column(
                        modifier = Modifier.padding(14.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = strings.rawText("settings.oauth.authentication"),
                                color = colors.ink,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.Medium,
                            )
                            ToneBadge(
                                label = if (provider.isOAuthSignedIn) strings.rawText("settings.oauth.signedIn")
                                else strings.rawText("settings.oauth.signInRequired"),
                                tone = if (provider.isOAuthSignedIn) BadgeTone.SUCCESS else BadgeTone.WARNING,
                            )
                        }
                        val oauthAcct = provider.oauthAccount
                        if (!oauthAcct.isNullOrBlank()) {
                            Text(text = oauthAcct, color = colors.muted, fontSize = 12.5.sp)
                        } else {
                            Text(text = strings.rawText("settings.oauth.signInHelp"), color = colors.muted, fontSize = 12.sp)
                        }

                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            SettingsCompactButton(
                                label = if (provider.isOAuthSignedIn) strings.rawText("settings.oauth.signInAgain")
                                else strings.rawText("settings.oauth.signIn"),
                                primary = true,
                                enabled = !busy,
                                onClick = { vm.loginProviderOAuth(provider.name) },
                                modifier = Modifier.weight(1f),
                            )
                            if (provider.isOAuthSignedIn) {
                                SettingsCompactButton(
                                    label = strings.rawText("settings.oauth.signOut"),
                                    primary = false,
                                    enabled = !busy,
                                    onClick = { confirmLogout = true },
                                )
                            }
                        }

                        if (oauthFlow != null) {
                            HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.55f))
                            val authUrl = oauthFlow.authorizationUrl?.ifBlank { null } ?: oauthFlow.verificationUri?.ifBlank { null }
                            if (!authUrl.isNullOrBlank()) {
                                SettingsCompactButton(
                                    label = strings.rawText("settings.actions.open"),
                                    primary = true,
                                    onClick = { runCatching { uriHandler.openUri(authUrl) } },
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                            val oauthUserCode = oauthFlow.userCode
                            if (!oauthUserCode.isNullOrBlank()) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(10.dp))
                                        .background(colors.canvas)
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Column {
                                        Text(text = strings.rawText("settings.oauth.deviceCode"), color = colors.muted, fontSize = 11.sp)
                                        Text(text = oauthUserCode, color = colors.ink, fontSize = 15.sp, fontFamily = FontFamily.Monospace, fontWeight = FontWeight.SemiBold)
                                    }
                                    SettingsCompactButton(
                                        label = strings.copy,
                                        primary = false,
                                        onClick = {
                                            clipboard.setText(AnnotatedString(oauthUserCode))
                                            vm.showToast(strings.copied, ToastTone.SUCCESS)
                                        },
                                    )
                                }
                            }
                            val flowId = oauthFlow.flowId
                            if (!flowId.isNullOrBlank()) {
                                SettingsTextFieldRow(
                                    label = strings.rawText("settings.oauth.callbackUrl"),
                                    value = oauthCallbackInput,
                                    onValueChange = { oauthCallbackInput = it },
                                    placeholder = strings.rawText("settings.oauth.callbackUrlPlaceholder"),
                                    helper = strings.rawText("settings.oauth.localCallbackHelp"),
                                )
                                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                    SettingsCompactButton(
                                        label = strings.cancel,
                                        primary = false,
                                        onClick = { vm.completeProviderOAuth(provider.name, flowId, cancel = true) },
                                        modifier = Modifier.weight(1f),
                                    )
                                    SettingsCompactButton(
                                        label = strings.rawText("settings.oauth.finishSignIn"),
                                        primary = true,
                                        enabled = oauthCallbackInput.isNotBlank() && !busy,
                                        onClick = { vm.completeProviderOAuth(provider.name, flowId, authorizationResponse = oauthCallbackInput.trim()) },
                                        modifier = Modifier.weight(1f),
                                    )
                                }
                            }
                        }
                    }
                }
            } else {
                // API Key section with masked hint & Edit / Keep existing toggle
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(text = strings.apiKeyLabel, color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                        if (provider.hasApiKey) {
                            Text(
                                text = if (editingKey) strings.rawText("settings.byok.keepExistingKey") else strings.rawText("settings.byok.editApiKey"),
                                color = colors.brand,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.clickable {
                                    editingKey = !editingKey
                                    if (!editingKey) apiKey = ""
                                },
                            )
                        }
                    }
                    if (!editingKey && provider.hasApiKey) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(colors.inset)
                                .padding(horizontal = 12.dp, vertical = 11.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = provider.apiKeyHint?.ifBlank { null } ?: strings.rawText("settings.byok.configuredKeyHint"),
                                color = colors.ink,
                                fontSize = 13.5.sp,
                                fontFamily = FontFamily.Monospace,
                            )
                            ToneBadge(label = strings.rawText("settings.values.configured"), tone = BadgeTone.SUCCESS)
                        }
                    } else {
                        SettingsSecretFieldRow(
                            label = null,
                            value = apiKey,
                            onValueChange = { apiKey = it; formError = null },
                            placeholder = if (provider.hasApiKey) strings.rawText("settings.byok.apiKeyConfiguredPlaceholder")
                            else strings.rawText("settings.byok.apiKeyPlaceholder"),
                            revealed = showKey,
                            onToggleReveal = { showKey = !showKey },
                        )
                    }
                }
            }

            // Endpoint presets picker (when provider exposes regional / plan endpoints)
            if (endpointChoices.isNotEmpty()) {
                val activeBase = apiBase.ifBlank { provider.defaultApiBase.orEmpty() }
                val matchedChoice = endpointChoices.firstOrNull { it.apiBase == activeBase }
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = strings.rawText("settings.providers.apiEndpoint"),
                        color = colors.muted,
                        fontSize = 12.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        endpointChoices.forEach { choice ->
                            FilterPill(
                                label = endpointChoiceLabel(choice, hasPlans, strings),
                                selected = activeBase == choice.apiBase,
                                onClick = { apiBase = choice.apiBase },
                            )
                        }
                    }
                    if (matchedChoice != null && matchedChoice.plan.isNotBlank()) {
                        Text(
                            text = strings.rawText("settings.providers.planKeyHint"),
                            color = colors.muted,
                            fontSize = 11.5.sp,
                        )
                    }
                }
            }

            // API URL
            SettingsTextFieldRow(
                label = strings.apiBaseLabel,
                value = apiBase,
                onValueChange = { apiBase = it },
                placeholder = provider.defaultApiBase?.ifBlank { null } ?: strings.rawText("settings.byok.apiBasePlaceholder"),
            )

            // Test Connection action + inline result
            if (provider.connectionTestSupported || provider.isCustomProvider || !provider.isOAuth) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    SettingsCompactButton(
                        label = if (testing) strings.rawText("settings.providers.testingConnection")
                        else strings.rawText("settings.providers.testConnection"),
                        primary = false,
                        enabled = !testing && !busy,
                        onClick = {
                            testing = true
                            testResult = null
                            val payload = mutableMapOf<String, JsonElement>(
                                "provider" to JsonPrimitive(provider.name),
                                "use_proxy" to JsonPrimitive(useProxy),
                            )
                            if (apiKey.isNotBlank()) payload["api_key"] = JsonPrimitive(apiKey.trim())
                            if (apiBase.isNotBlank()) payload["api_base"] = JsonPrimitive(apiBase.trim())
                            vm.testProviderConnection(payload) { res ->
                                testing = false
                                testResult = res
                            }
                        },
                    )
                    testResult?.let { res ->
                        val label = buildString {
                            append(if (res.ok) strings.rawText("settings.providers.connectionSucceeded") else strings.rawText("settings.providers.connectionFailed"))
                            res.latencyMs?.let { append(" · ${it}ms") }
                        }
                        ToneBadge(label = label, tone = if (res.ok) BadgeTone.SUCCESS else BadgeTone.DANGER)
                    }
                }
                testResult?.message?.takeIf { it.isNotBlank() }?.let { msg ->
                    Text(
                        text = msg,
                        color = if (testResult?.ok == true) colors.success else colors.danger,
                        fontSize = 12.sp,
                    )
                }
            }

            // Advanced options disclosure
            SettingsCollapsibleSection(
                title = strings.rawText("settings.providers.advancedOptions"),
                expanded = advancedOpen,
                onToggle = { advancedOpen = !advancedOpen },
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(text = strings.useProxyLabel, color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                            Text(text = strings.rawText("settings.network.useProxyHelp"), color = colors.muted, fontSize = 11.5.sp)
                        }
                        WebSwitch(checked = useProxy, onCheckedChange = { useProxy = it })
                    }

                    if (provider.providerApiConfigurable && provider.supportedApis.isNotEmpty()) {
                        Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                            Text(text = strings.rawText("settings.providers.defaultAPI"), color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                            Row(
                                modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                FilterPill(
                                    label = strings.rawText("settings.models.apiAuto"),
                                    selected = selectedApi.isBlank(),
                                    onClick = { selectedApi = "" },
                                )
                                provider.supportedApis.forEach { api ->
                                    FilterPill(
                                        label = api,
                                        selected = selectedApi == api,
                                        onClick = { selectedApi = api },
                                    )
                                }
                            }
                        }
                    }

                    val adv = provider.advancedFields
                    if ("thinking_style" in adv || thinkingStyle.isNotBlank()) {
                        SettingsTextFieldRow(
                            label = strings.rawText("settings.providers.thinkingStyle"),
                            value = thinkingStyle,
                            onValueChange = { thinkingStyle = it },
                            placeholder = strings.rawText("settings.providers.optional"),
                        )
                    }
                    if ("region" in adv || region.isNotBlank()) {
                        SettingsTextFieldRow(
                            label = strings.rawText("settings.providers.region"),
                            value = region,
                            onValueChange = { region = it },
                            placeholder = strings.rawText("settings.providers.optional"),
                        )
                    }
                    if ("profile" in adv || profile.isNotBlank()) {
                        SettingsTextFieldRow(
                            label = strings.rawText("settings.providers.profile"),
                            value = profile,
                            onValueChange = { profile = it },
                            placeholder = strings.rawText("settings.providers.optional"),
                        )
                    }
                    if ("extra_headers" in adv || extraHeadersText.isNotBlank() || provider.isCustomProvider) {
                        SettingsTextFieldRow(
                            label = strings.rawText("settings.providers.extraHeaders"),
                            value = extraHeadersText,
                            onValueChange = { extraHeadersText = it; formError = null },
                            placeholder = "{}",
                            singleLine = false,
                        )
                    }
                    if ("extra_query" in adv || extraQueryText.isNotBlank() || provider.isCustomProvider) {
                        SettingsTextFieldRow(
                            label = strings.rawText("settings.providers.extraQuery"),
                            value = extraQueryText,
                            onValueChange = { extraQueryText = it; formError = null },
                            placeholder = "{}",
                            singleLine = false,
                        )
                    }
                    if ("extra_body" in adv || extraBodyText.isNotBlank() || provider.isCustomProvider) {
                        SettingsTextFieldRow(
                            label = strings.rawText("settings.providers.extraBody"),
                            value = extraBodyText,
                            onValueChange = { extraBodyText = it; formError = null },
                            placeholder = "{}",
                            singleLine = false,
                        )
                    }
                }
            }

            if (!formError.isNullOrBlank()) {
                Text(text = formError!!, color = colors.danger, fontSize = 12.5.sp)
            }

            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SettingsCompactButton(label = strings.cancel, primary = false, onClick = onDismiss, modifier = Modifier.weight(1f))
                SettingsCompactButton(
                    label = strings.rawText("settings.providers.saveProvider"),
                    primary = true,
                    enabled = !busy,
                    onClick = {
                        val extra = mutableMapOf<String, JsonElement>()
                        if (selectedApi.isNotBlank()) extra["api"] = JsonPrimitive(selectedApi)
                        if (thinkingStyle.isNotBlank()) extra["thinking_style"] = JsonPrimitive(thinkingStyle.trim())
                        if (region.isNotBlank()) extra["region"] = JsonPrimitive(region.trim())
                        if (profile.isNotBlank()) extra["profile"] = JsonPrimitive(profile.trim())

                        val hdr = parseJsonObjectField(extraHeadersText)
                        val qry = parseJsonObjectField(extraQueryText)
                        val bdy = parseJsonObjectField(extraBodyText)
                        if (hdr.second != null || qry.second != null || bdy.second != null) {
                            formError = strings.rawText("settings.providers.invalidObject")
                            return@SettingsCompactButton
                        }
                        hdr.first?.let { extra["extra_headers"] = it }
                        qry.first?.let { extra["extra_query"] = it }
                        bdy.first?.let { extra["extra_body"] = it }

                        vm.updateProvider(
                            name = provider.name,
                            apiKey = if (editingKey) apiKey.trim() else "",
                            apiBase = apiBase.trim(),
                            useProxy = useProxy,
                            extra = extra,
                        )
                        onDismiss()
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }

    if (confirmLogout) {
        AlertDialog(
            onDismissRequest = { confirmLogout = false },
            containerColor = colors.surface,
            titleContentColor = colors.ink,
            textContentColor = colors.muted,
            title = { Text(strings.rawText("settings.oauth.signOutConfirmTitle", "provider" to provider.resolvedLabel)) },
            text = { Text(strings.rawText("settings.oauth.signOutConfirmDescription", "provider" to provider.resolvedLabel)) },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmLogout = false
                        vm.logoutProviderOAuth(provider.name)
                    },
                ) {
                    Text(strings.rawText("settings.oauth.signOut"), color = colors.danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmLogout = false }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }
}

// ==================== Capabilities (`CapabilitiesContent`) ====================

private val IMAGE_ASPECT_RATIOS = listOf("1:1", "3:4", "9:16", "4:3", "16:9", "3:2", "2:3", "21:9")
private val IMAGE_SIZES = listOf("1K", "2K", "4K", "1024x1024", "1536x1024", "1024x1536")

@Composable
private fun CapabilitiesContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val settings = uiState.admin.settings
    val showLogos = uiState.preferences.brandLogos
    val highlightedKey = uiState.admin.highlightedSettingKey

    val img = settings?.parsedImageGeneration()
    val voice = settings?.parsedTranscription()
    val webSearch = settings?.parsedWebSearch()
    val web = settings?.web
    val dreamEnabled = settings?.runtimeBoolean("agents.defaults.dream.enabled", false) ?: false
    val dreamSchedule = settings?.parsedRuntime()?.dream?.schedule.orEmpty()

    var openDialog by remember { mutableStateOf<String?>(null) }

    val deepLinkDialog = uiState.admin.openCapabilityDialog
    LaunchedEffect(deepLinkDialog) {
        if (!deepLinkDialog.isNullOrBlank()) {
            openDialog = deepLinkDialog
            vm.clearSettingsHighlight()
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        SettingsSectionTitle(title = strings.capabilities)

        SurfaceGroup {
            // 1. Image Generation
            val imgEnabled = img?.enabled == true
            val imgSummary = if (imgEnabled) {
                listOfNotNull(img?.provider?.ifBlank { null }, img?.model?.ifBlank { null }).joinToString(" · ")
                    .ifBlank { strings.enabled }
            } else strings.disabled

            SettingsHighlightBox(highlighted = highlightedKey == "capabilities:image") {
                CapabilityRow(
                    icon = Icons.Outlined.Image,
                    leadingSlot = if (showLogos && imgEnabled && !img?.provider.isNullOrBlank()) {
                        { ProviderLogo(providerName = img!!.provider, size = 34.dp) }
                    } else null,
                    title = strings.overviewImageGen,
                    subtitle = imgSummary,
                    checked = imgEnabled,
                    onCheckedChange = { checked ->
                        if (checked && img != null && !img.providerConfigured) {
                            openDialog = "image"
                        } else {
                            vm.updateCapability(
                                "settings.image_generation.update",
                                mapOf("enabled" to JsonPrimitive(checked)),
                            )
                        }
                    },
                    onConfigure = { openDialog = "image" },
                )
            }

            GroupHairline()

            // 2. Voice Input / Transcription
            val voiceEnabled = voice?.enabled == true
            val voiceSummary = if (voiceEnabled) {
                listOfNotNull(voice?.provider?.ifBlank { null }, voice?.model?.ifBlank { null }).joinToString(" · ")
                    .ifBlank { strings.enabled }
            } else shortHelp(strings.rawText("settings.help.transcription"))

            SettingsHighlightBox(highlighted = highlightedKey == "capabilities:voice") {
                CapabilityRow(
                    icon = Icons.Outlined.GraphicEq,
                    leadingSlot = if (showLogos && voiceEnabled && !voice?.provider.isNullOrBlank()) {
                        { ProviderLogo(providerName = voice!!.provider, size = 34.dp) }
                    } else null,
                    title = strings.overviewVoiceInput,
                    subtitle = voiceSummary,
                    checked = voiceEnabled,
                    onCheckedChange = { checked ->
                        if (checked && voice != null && !voice.providerConfigured) {
                            openDialog = "voice"
                        } else {
                            vm.updateCapability(
                                "settings.transcription.update",
                                mapOf("enabled" to JsonPrimitive(checked)),
                            )
                        }
                    },
                    onConfigure = { openDialog = "voice" },
                )
            }

            GroupHairline()

            // 3. Web Access & Search
            val webEnabled = web?.enable == true
            val webProvLabel = webSearch?.providers?.firstOrNull { it.name == webSearch.provider }?.label
                ?: webSearch?.provider?.ifBlank { null }
            val webSummary = if (webEnabled) {
                webProvLabel ?: strings.enabled
            } else shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_web_enable.help"))

            SettingsHighlightBox(highlighted = highlightedKey in setOf("runtime-tools.web.enable", "web:provider")) {
                CapabilityRow(
                    icon = Icons.Outlined.TravelExplore,
                    title = strings.rawText("settings.runtimeConfig.groups.web.title"),
                    subtitle = webSummary,
                    checked = webEnabled,
                    onCheckedChange = { checked ->
                        vm.updateRuntimeConfig(mapOf("tools.web.enable" to JsonPrimitive(checked)))
                    },
                    onConfigure = { openDialog = "browser" },
                )
            }

            GroupHairline()

            // 4. Memory Consolidation (Dream)
            SettingsHighlightBox(highlighted = highlightedKey == "runtime-agents.defaults.dream.enabled") {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 16.dp, vertical = 14.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    SettingsIconBox(icon = Icons.Outlined.AutoAwesome)
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = strings.rawText("settings.runtimeConfig.fields.agents_defaults_dream_enabled.label"),
                                color = colors.ink,
                                fontSize = 14.5.sp,
                                fontWeight = FontWeight.Medium,
                            )
                            if (dreamSchedule.isNotBlank()) {
                                ToneBadge(label = dreamSchedule, tone = BadgeTone.NEUTRAL)
                            }
                        }
                        Text(
                            text = shortHelp(strings.rawText("settings.runtimeConfig.fields.agents_defaults_dream_enabled.help")),
                            color = colors.muted,
                            fontSize = 12.sp,
                            lineHeight = 16.sp,
                        )
                    }
                    WebSwitch(
                        checked = dreamEnabled,
                        onCheckedChange = { checked ->
                            vm.updateRuntimeConfig(mapOf("agents.defaults.dream.enabled" to JsonPrimitive(checked)))
                        },
                    )
                }
            }
        }
    }

    when (openDialog) {
        "image" -> if (settings != null) {
            ImageGenerationConfigSheet(
                settings = settings,
                vm = vm,
                onOpenProviders = {
                    openDialog = null
                    vm.setSettingsSubpage(SettingsSubpage.MODELS)
                },
                onDismiss = { openDialog = null },
            )
        }
        "voice" -> if (settings != null) {
            TranscriptionConfigSheet(
                settings = settings,
                vm = vm,
                onOpenProviders = {
                    openDialog = null
                    vm.setSettingsSubpage(SettingsSubpage.MODELS)
                },
                onDismiss = { openDialog = null },
            )
        }
        "browser" -> if (settings != null) {
            WebSearchConfigSheet(
                settings = settings,
                vm = vm,
                onDismiss = { openDialog = null },
            )
        }
    }
}

@Composable
private fun CapabilityRow(
    icon: ImageVector,
    leadingSlot: (@Composable () -> Unit)? = null,
    title: String,
    subtitle: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    onConfigure: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onConfigure)
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (leadingSlot != null) leadingSlot() else SettingsIconBox(icon = icon)
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = title,
                color = colors.ink,
                fontSize = 14.5.sp,
                fontWeight = FontWeight.Medium,
            )
            Text(
                text = subtitle,
                color = colors.muted,
                fontSize = 12.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Text(
            text = strings.rawText("settings.configure"),
            color = colors.brand,
            fontSize = 12.5.sp,
            fontWeight = FontWeight.Medium,
            modifier = Modifier
                .clip(RoundedCornerShape(8.dp))
                .clickable(onClick = onConfigure)
                .padding(horizontal = 6.dp, vertical = 4.dp),
        )
        WebSwitch(checked = checked, onCheckedChange = onCheckedChange)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ImageGenerationConfigSheet(
    settings: SettingsPayloadWire,
    vm: AppViewModel,
    onOpenProviders: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val img = settings.parsedImageGeneration() ?: ImageGenerationSettingsWire()

    var enabled by remember(img) { mutableStateOf(img.enabled) }
    var provider by remember(img) { mutableStateOf(img.provider.ifBlank { img.providers.firstOrNull()?.name.orEmpty() }) }
    var model by remember(img) { mutableStateOf(img.model) }
    var aspectRatio by remember(img) { mutableStateOf(img.defaultAspectRatio.ifBlank { "1:1" }) }
    var imageSize by remember(img) { mutableStateOf(img.defaultImageSize.ifBlank { "1K" }) }
    var maxImagesText by remember(img) { mutableStateOf(img.maxImagesPerTurn.coerceIn(1, 8).toString()) }
    var saveDir by remember(settings) { mutableStateOf(settings.runtimeString("tools.image_generation.save_dir").ifBlank { img.saveDir }) }
    var extraHeadersText by remember(img) { mutableStateOf(formatJsonStringMap(img.extraHeaders)) }
    var extraBodyText by remember(img) { mutableStateOf(img.extraBody?.toString().orEmpty()) }
    var advancedOpen by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val selectedProvider = remember(img.providers, provider) { img.providers.firstOrNull { it.name == provider } }
    val providerConfigured = selectedProvider?.configured ?: img.providerConfigured

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(text = strings.overviewImageGen, color = colors.ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                WebSwitch(checked = enabled, onCheckedChange = { enabled = it })
            }

            // Provider picker pills
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(text = strings.rawText("settings.rows.imageProvider"), color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    img.providers.forEach { p ->
                        FilterPill(
                            label = p.label.ifBlank { p.name },
                            selected = provider == p.name,
                            onClick = {
                                if (provider != p.name) {
                                    provider = p.name
                                    p.defaultModel?.takeIf { it.isNotBlank() }?.let { model = it }
                                    extraHeadersText = ""
                                    extraBodyText = ""
                                }
                            },
                        )
                    }
                }
            }

            // Provider setup status row + Configure provider button
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.inset)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(text = strings.rawText("settings.rows.imageProviderStatus"), color = colors.ink, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                        ToneBadge(
                            label = if (providerConfigured) strings.rawText("settings.values.configured") else strings.needsSetup,
                            tone = if (providerConfigured) BadgeTone.SUCCESS else BadgeTone.WARNING,
                        )
                    }
                    Text(text = strings.rawText("settings.help.imageProviderStatus"), color = colors.muted, fontSize = 11.5.sp)
                }
                SettingsCompactButton(
                    label = strings.rawText("settings.image.configureProvider"),
                    primary = false,
                    onClick = onOpenProviders,
                )
            }

            val serviceUrl = selectedProvider?.apiBase?.ifBlank { null } ?: selectedProvider?.defaultApiBase?.ifBlank { null }
            if (!serviceUrl.isNullOrBlank()) {
                Column(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(text = strings.rawText("settings.rows.imageProviderBase"), color = colors.muted, fontSize = 12.sp)
                    Text(text = serviceUrl, color = colors.ink, fontSize = 12.5.sp, fontFamily = FontFamily.Monospace)
                    if (selectedProvider?.usesImagesApi == true) {
                        Text(text = strings.rawText("settings.image.imagesApiHint"), color = colors.muted, fontSize = 11.5.sp)
                    }
                }
            }

            // Image Model picker + custom ID input
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(text = strings.rawText("settings.rows.imageModel"), color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                val modelOptions = selectedProvider?.models.orEmpty()
                if (modelOptions.isNotEmpty()) {
                    Row(
                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        modelOptions.forEach { m ->
                            FilterPill(label = m, selected = model == m, onClick = { model = m })
                        }
                    }
                }
                SettingsRawTextField(
                    value = model,
                    onValueChange = { model = it },
                    placeholder = strings.rawText("settings.image.searchOrTypeModel"),
                )
            }

            // Default Aspect Ratio
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(text = strings.rawText("settings.rows.defaultAspectRatio"), color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    IMAGE_ASPECT_RATIOS.forEach { ratio ->
                        FilterPill(label = ratio, selected = aspectRatio == ratio, onClick = { aspectRatio = ratio })
                    }
                }
            }

            // Default Size
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(text = strings.rawText("settings.rows.defaultImageSize"), color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    IMAGE_SIZES.forEach { sz ->
                        FilterPill(label = sz, selected = imageSize == sz, onClick = { imageSize = sz })
                    }
                }
            }

            // Advanced options
            SettingsCollapsibleSection(
                title = strings.rawText("settings.runtimeConfig.advancedOptions"),
                expanded = advancedOpen,
                onToggle = { advancedOpen = !advancedOpen },
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SettingsTextFieldRow(
                        label = strings.rawText("settings.rows.maxImagesPerTurn"),
                        value = maxImagesText,
                        onValueChange = { maxImagesText = it.filter { ch -> ch.isDigit() }; error = null },
                        placeholder = "4",
                        helper = strings.rawText("settings.validation.numberRange", "min" to "1", "max" to "8"),
                        keyboardType = KeyboardType.Number,
                    )
                    SettingsTextFieldRow(
                        label = strings.rawText("settings.runtimeConfig.fields.tools_image_generation_save_dir.label"),
                        value = saveDir,
                        onValueChange = { saveDir = it },
                        helper = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_image_generation_save_dir.help")),
                    )
                    if (img.requestOverridesSupported) {
                        Text(text = strings.rawText("settings.image.requestOverridesHint"), color = colors.muted, fontSize = 11.5.sp)
                        SettingsTextFieldRow(
                            label = strings.rawText("settings.providers.extraHeaders"),
                            value = extraHeadersText,
                            onValueChange = { extraHeadersText = it; error = null },
                            placeholder = "{}",
                            singleLine = false,
                        )
                        SettingsTextFieldRow(
                            label = strings.rawText("settings.providers.extraBody"),
                            value = extraBodyText,
                            onValueChange = { extraBodyText = it; error = null },
                            placeholder = "{}",
                            singleLine = false,
                        )
                    }
                }
            }

            if (enabled && !providerConfigured) {
                Text(text = strings.rawText("settings.image.missingCredential"), color = colors.warning, fontSize = 12.sp)
            }
            if (!error.isNullOrBlank()) {
                Text(text = error!!, color = colors.danger, fontSize = 12.5.sp)
            }

            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SettingsCompactButton(label = strings.cancel, primary = false, onClick = onDismiss, modifier = Modifier.weight(1f))
                SettingsCompactButton(
                    label = strings.save,
                    primary = true,
                    enabled = !(enabled && !providerConfigured),
                    onClick = {
                        val maxImgs = maxImagesText.toIntOrNull()
                        if (maxImgs == null || maxImgs !in 1..8) {
                            error = strings.rawText("settings.validation.numberRange", "min" to "1", "max" to "8")
                            return@SettingsCompactButton
                        }
                        val fields = mutableMapOf<String, JsonElement>(
                            "enabled" to JsonPrimitive(enabled),
                            "provider" to JsonPrimitive(provider),
                            "model" to JsonPrimitive(model.trim()),
                            "default_aspect_ratio" to JsonPrimitive(aspectRatio),
                            "default_image_size" to JsonPrimitive(imageSize),
                            "max_images_per_turn" to JsonPrimitive(maxImgs),
                        )
                        if (img.requestOverridesSupported) {
                            val hdr = parseJsonObjectField(extraHeadersText)
                            val bdy = parseJsonObjectField(extraBodyText)
                            if (hdr.second != null || bdy.second != null) {
                                error = strings.rawText("settings.providers.invalidObject")
                                return@SettingsCompactButton
                            }
                            hdr.first?.let { fields["extra_headers"] = it }
                            bdy.first?.let { fields["extra_body"] = it }
                        }
                        vm.updateCapability("settings.image_generation.update", fields)
                        val oldSaveDir = settings.runtimeString("tools.image_generation.save_dir")
                        if (saveDir.trim() != oldSaveDir) {
                            vm.updateRuntimeConfig(mapOf("tools.image_generation.save_dir" to JsonPrimitive(saveDir.trim())))
                        }
                        onDismiss()
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TranscriptionConfigSheet(
    settings: SettingsPayloadWire,
    vm: AppViewModel,
    onOpenProviders: () -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val tr = settings.parsedTranscription() ?: TranscriptionSettingsWire()

    var enabled by remember(tr) { mutableStateOf(tr.enabled) }
    var provider by remember(tr) { mutableStateOf(tr.provider.ifBlank { tr.providers.firstOrNull()?.name.orEmpty() }) }
    var model by remember(tr) { mutableStateOf(tr.model) }
    var language by remember(tr) { mutableStateOf(tr.language.orEmpty()) }
    var maxDurationText by remember(tr) { mutableStateOf(tr.maxDurationSec.coerceIn(1, 600).toString()) }
    var maxUploadText by remember(tr) { mutableStateOf(tr.maxUploadMb.coerceIn(1, 100).toString()) }
    var advancedOpen by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val selectedProvider = remember(tr.providers, provider) { tr.providers.firstOrNull { it.name == provider } }
    val providerConfigured = selectedProvider?.configured ?: tr.providerConfigured

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(text = strings.overviewVoiceInput, color = colors.ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                WebSwitch(checked = enabled, onCheckedChange = { enabled = it })
            }

            // Provider picker pills
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(text = strings.rawText("settings.rows.transcriptionProvider"), color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    tr.providers.forEach { p ->
                        FilterPill(
                            label = p.label.ifBlank { p.name },
                            selected = provider == p.name,
                            onClick = { provider = p.name },
                        )
                    }
                }
            }

            // Provider status + Configure provider jump
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.inset)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        Text(text = strings.rawText("settings.rows.transcriptionProviderStatus"), color = colors.ink, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                        ToneBadge(
                            label = if (providerConfigured) strings.rawText("settings.values.configured") else strings.needsSetup,
                            tone = if (providerConfigured) BadgeTone.SUCCESS else BadgeTone.WARNING,
                        )
                    }
                    Text(text = shortHelp(strings.rawText("settings.help.transcriptionProviderStatus")), color = colors.muted, fontSize = 11.5.sp)
                }
                SettingsCompactButton(
                    label = strings.rawText("settings.voice.configureProvider"),
                    primary = false,
                    onClick = onOpenProviders,
                )
            }

            SettingsTextFieldRow(
                label = strings.rawText("settings.rows.transcriptionModel"),
                value = model,
                onValueChange = { model = it },
                helper = shortHelp(strings.rawText("settings.help.transcriptionModel")),
            )

            SettingsTextFieldRow(
                label = strings.rawText("settings.rows.transcriptionLanguage"),
                value = language,
                onValueChange = { language = it; error = null },
                placeholder = strings.rawText("settings.voice.languageAuto"),
                helper = shortHelp(strings.rawText("settings.help.transcriptionLanguage")),
            )

            SettingsCollapsibleSection(
                title = strings.rawText("settings.runtimeConfig.advancedOptions"),
                expanded = advancedOpen,
                onToggle = { advancedOpen = !advancedOpen },
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SettingsTextFieldRow(
                        label = strings.rawText("settings.rows.voiceDuration"),
                        value = maxDurationText,
                        onValueChange = { maxDurationText = it.filter { ch -> ch.isDigit() }; error = null },
                        placeholder = "120",
                        helper = strings.rawText("settings.validation.numberRange", "min" to "1", "max" to "600"),
                        keyboardType = KeyboardType.Number,
                    )
                    SettingsTextFieldRow(
                        label = strings.rawText("settings.rows.voiceUpload"),
                        value = maxUploadText,
                        onValueChange = { maxUploadText = it.filter { ch -> ch.isDigit() }; error = null },
                        placeholder = "25",
                        helper = strings.rawText("settings.validation.numberRange", "min" to "1", "max" to "100"),
                        keyboardType = KeyboardType.Number,
                    )
                }
            }

            if (!error.isNullOrBlank()) {
                Text(text = error!!, color = colors.danger, fontSize = 12.5.sp)
            }

            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SettingsCompactButton(label = strings.cancel, primary = false, onClick = onDismiss, modifier = Modifier.weight(1f))
                SettingsCompactButton(
                    label = strings.save,
                    primary = true,
                    onClick = {
                        val langClean = language.trim().lowercase(Locale.ROOT)
                        if (langClean.isNotEmpty() && !Regex("^[a-z]{2,3}$").matches(langClean)) {
                            error = strings.rawText("settings.voice.invalidLanguage")
                            return@SettingsCompactButton
                        }
                        val dur = maxDurationText.toIntOrNull()
                        if (dur == null || dur !in 1..600) {
                            error = strings.rawText("settings.validation.numberRange", "min" to "1", "max" to "600")
                            return@SettingsCompactButton
                        }
                        val up = maxUploadText.toIntOrNull()
                        if (up == null || up !in 1..100) {
                            error = strings.rawText("settings.validation.numberRange", "min" to "1", "max" to "100")
                            return@SettingsCompactButton
                        }
                        val fields = mutableMapOf<String, JsonElement>(
                            "enabled" to JsonPrimitive(enabled),
                            "provider" to JsonPrimitive(provider),
                            "model" to JsonPrimitive(model.trim()),
                            "language" to if (langClean.isEmpty()) JsonNull else JsonPrimitive(langClean),
                            "max_duration_sec" to JsonPrimitive(dur),
                            "max_upload_mb" to JsonPrimitive(up),
                        )
                        vm.updateCapability("settings.transcription.update", fields)
                        onDismiss()
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun WebSearchConfigSheet(
    settings: SettingsPayloadWire,
    vm: AppViewModel,
    onDismiss: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val ws = settings.parsedWebSearch() ?: WebSearchSettingsWire()
    val web = settings.web ?: WebSettingsWire()

    var enabled by remember(web) { mutableStateOf(web.enable) }
    var provider by remember(ws) { mutableStateOf(ws.provider.ifBlank { ws.providers.firstOrNull()?.name.orEmpty() }) }
    var apiKey by remember(ws) { mutableStateOf("") }
    var showKey by remember { mutableStateOf(false) }
    var baseUrl by remember(ws) { mutableStateOf(ws.baseUrl.orEmpty()) }
    var maxResultsText by remember(ws, web) { mutableStateOf((if (ws.maxResults > 0) ws.maxResults else web.search.maxResults).coerceIn(1, 10).toString()) }
    var timeoutText by remember(ws, web) { mutableStateOf((if (ws.timeout > 0) ws.timeout else web.search.timeout).coerceIn(1, 120).toString()) }
    var useJinaReader by remember(web) { mutableStateOf(web.fetch.useJinaReader) }
    var useProxy by remember(settings, web) { mutableStateOf(settings.runtimeBoolean("tools.web.use_proxy", web.useProxy)) }
    var userAgent by remember(settings, web) { mutableStateOf(settings.runtimeString("tools.web.user_agent").ifBlank { web.userAgent.orEmpty() }) }
    var advancedOpen by remember { mutableStateOf(false) }
    var error by remember { mutableStateOf<String?>(null) }

    val selectedProvider = remember(ws.providers, provider) { ws.providers.firstOrNull { it.name == provider } }
    val credType = selectedProvider?.credential ?: "none"

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 20.dp, vertical = 8.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(text = strings.rawText("settings.runtimeConfig.groups.web.title"), color = colors.ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                WebSwitch(checked = enabled, onCheckedChange = { enabled = it })
            }

            // Provider picker pills
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(text = strings.rawText("settings.byok.webSearch.provider"), color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                Row(
                    modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    ws.providers.forEach { p ->
                        FilterPill(
                            label = p.label.ifBlank { p.name },
                            selected = provider == p.name,
                            onClick = { provider = p.name; error = null },
                        )
                    }
                }
            }

            // Dynamic credentials input matching WebUI WebSettings.tsx
            when (credType) {
                "api_key" -> {
                    SettingsSecretFieldRow(
                        label = strings.apiKeyLabel,
                        value = apiKey,
                        onValueChange = { apiKey = it; error = null },
                        placeholder = ws.apiKeyHint?.ifBlank { null } ?: strings.rawText("settings.byok.apiKeyPlaceholder"),
                        helper = strings.rawText("settings.byok.webSearch.apiKeyHelp"),
                        revealed = showKey,
                        onToggleReveal = { showKey = !showKey },
                    )
                }
                "base_url" -> {
                    SettingsTextFieldRow(
                        label = strings.rawText("settings.byok.webSearch.baseUrl"),
                        value = baseUrl,
                        onValueChange = { baseUrl = it; error = null },
                        placeholder = strings.rawText("settings.byok.webSearch.baseUrlPlaceholder"),
                        helper = strings.rawText("settings.byok.webSearch.baseUrlHelp"),
                    )
                }
                else -> {
                    Text(
                        text = strings.rawText("settings.byok.webSearch.noCredentialRequired"),
                        color = colors.muted,
                        fontSize = 12.5.sp,
                    )
                }
            }

            // Advanced options
            SettingsCollapsibleSection(
                title = strings.rawText("settings.runtimeConfig.advancedOptions"),
                expanded = advancedOpen,
                onToggle = { advancedOpen = !advancedOpen },
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                    SettingsTextFieldRow(
                        label = strings.rawText("settings.rows.maxResults"),
                        value = maxResultsText,
                        onValueChange = { maxResultsText = it.filter { ch -> ch.isDigit() }; error = null },
                        placeholder = "5",
                        helper = strings.rawText("settings.validation.numberRange", "min" to "1", "max" to "10"),
                        keyboardType = KeyboardType.Number,
                    )
                    SettingsTextFieldRow(
                        label = strings.rawText("settings.rows.timeout"),
                        value = timeoutText,
                        onValueChange = { timeoutText = it.filter { ch -> ch.isDigit() }; error = null },
                        placeholder = "15",
                        helper = strings.rawText("settings.validation.numberRange", "min" to "1", "max" to "120"),
                        keyboardType = KeyboardType.Number,
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(text = strings.rawText("settings.rows.jinaReader"), color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                            Text(text = shortHelp(strings.rawText("settings.help.jinaReader")), color = colors.muted, fontSize = 11.5.sp)
                        }
                        WebSwitch(checked = useJinaReader, onCheckedChange = { useJinaReader = it })
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Column(modifier = Modifier.weight(1f)) {
                            Text(text = strings.rawText("settings.runtimeConfig.fields.tools_web_use_proxy.label"), color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                            Text(text = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_web_use_proxy.help")), color = colors.muted, fontSize = 11.5.sp)
                        }
                        WebSwitch(checked = useProxy, onCheckedChange = { useProxy = it })
                    }
                    SettingsTextFieldRow(
                        label = strings.rawText("settings.runtimeConfig.fields.tools_web_user_agent.label"),
                        value = userAgent,
                        onValueChange = { userAgent = it },
                        helper = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_web_user_agent.help")),
                    )
                }
            }

            if (!error.isNullOrBlank()) {
                Text(text = error!!, color = colors.danger, fontSize = 12.5.sp)
            }

            Row(
                modifier = Modifier.fillMaxWidth().padding(top = 6.dp, bottom = 10.dp),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                SettingsCompactButton(label = strings.cancel, primary = false, onClick = onDismiss, modifier = Modifier.weight(1f))
                SettingsCompactButton(
                    label = strings.save,
                    primary = true,
                    onClick = {
                        val maxR = maxResultsText.toIntOrNull()
                        val tout = timeoutText.toIntOrNull()
                        if (maxR == null || maxR !in 1..10) {
                            error = strings.rawText("settings.validation.numberRange", "min" to "1", "max" to "10")
                            return@SettingsCompactButton
                        }
                        if (tout == null || tout !in 1..120) {
                            error = strings.rawText("settings.validation.numberRange", "min" to "1", "max" to "120")
                            return@SettingsCompactButton
                        }
                        val searchFields = mutableMapOf<String, JsonElement>(
                            "provider" to JsonPrimitive(provider),
                            "max_results" to JsonPrimitive(maxR),
                            "timeout" to JsonPrimitive(tout),
                            "use_jina_reader" to JsonPrimitive(useJinaReader),
                        )
                        if (credType == "api_key" && apiKey.isNotBlank()) {
                            searchFields["api_key"] = JsonPrimitive(apiKey.trim())
                        } else if (credType == "base_url") {
                            searchFields["base_url"] = JsonPrimitive(baseUrl.trim())
                        }
                        vm.updateCapability("settings.web_search.update", searchFields)

                        val runtimeUpdates = mutableMapOf<String, JsonElement>(
                            "tools.web.enable" to JsonPrimitive(enabled),
                            "tools.web.use_proxy" to JsonPrimitive(useProxy),
                            "tools.web.user_agent" to if (userAgent.isBlank()) JsonNull else JsonPrimitive(userAgent.trim()),
                        )
                        vm.updateRuntimeConfig(runtimeUpdates)
                        onDismiss()
                    },
                    modifier = Modifier.weight(1f),
                )
            }
        }
    }
}

// ==================== System (`SystemContent`) & Mobile Devices (`MobileDevicesSection`) ====================

@Composable
private fun SystemContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val clipboard = LocalClipboardManager.current
    val settings = uiState.admin.settings
    val highlightedKey = uiState.admin.highlightedSettingKey
    val runtime = settings?.parsedRuntime()
    val observability = settings?.observability

    val timezoneMode = settings?.runtimeString("agents.defaults.timezone_mode")?.ifBlank { "auto" } ?: "auto"
    val currentTimezone = settings?.runtimeString("agents.defaults.timezone")
        ?.ifBlank { settings.parsedAgent()?.timezone.orEmpty() }
        ?: TimeZone.getDefault().id
    val sessionTtl = settings?.runtimeInt("agents.defaults.session_ttl_minutes") ?: 0
    val execEnabled = settings?.runtimeBoolean("tools.exec.enable", true) ?: true
    val fileEnabled = settings?.runtimeBoolean("tools.file.enable", true) ?: true
    val langfuseEnabled = settings?.runtimeBoolean("agents.defaults.langfuse_enabled", false) ?: false

    var timezonePickerOpen by remember { mutableStateOf(false) }
    var idleMinutesText by remember(sessionTtl) { mutableStateOf(if (sessionTtl > 0) sessionTtl.toString() else "60") }
    var idleError by remember { mutableStateOf<String?>(null) }
    var confirmShutdown by remember { mutableStateOf(false) }

    Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
        // 1. Mobile Devices (embedded in System matching WebUI RuntimeSettings.tsx)
        SettingsHighlightBox(highlighted = highlightedKey == "runtime:mobile-devices") {
            MobileDevicesSection(uiState = uiState, vm = vm)
        }

        // 2. Timezone
        SettingsHighlightBox(
            highlighted = highlightedKey in setOf("runtime-agents.defaults.timezone_mode", "runtime-agents.defaults.timezone"),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.rawText("settings.runtimeConfig.groups.identity.title"))
                SurfaceGroup {
                    SettingsToggleRow(
                        icon = Icons.Outlined.Schedule,
                        title = strings.rawText("settings.runtimeConfig.fields.agents_defaults_timezone_mode.label"),
                        subtitle = shortHelp(strings.rawText("settings.runtimeConfig.fields.agents_defaults_timezone_mode.help")),
                        checked = timezoneMode == "auto",
                        onCheckedChange = { isAuto ->
                            vm.updateRuntimeConfig(
                                mapOf("agents.defaults.timezone_mode" to JsonPrimitive(if (isAuto) "auto" else "manual")),
                            )
                        },
                    )
                    if (timezoneMode != "auto") {
                        GroupHairline()
                        SettingsNavRow(
                            icon = Icons.Outlined.Public,
                            title = strings.rawText("settings.runtimeConfig.fields.agents_defaults_timezone.label"),
                            subtitle = currentTimezone,
                            onClick = { timezonePickerOpen = true },
                        )
                    }
                }
            }
        }

        // 3. Sessions / Idle Compaction
        SettingsHighlightBox(highlighted = highlightedKey == "runtime-agents.defaults.session_ttl_minutes") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.rawText("settings.runtimeConfig.groups.sessions.title"))
                SurfaceGroup {
                    SettingsToggleRow(
                        icon = Icons.Outlined.Compress,
                        title = strings.rawText("settings.runtimeConfig.idleCompaction.label"),
                        subtitle = strings.rawText("settings.runtimeConfig.idleCompaction.help"),
                        checked = sessionTtl > 0,
                        onCheckedChange = { enabled ->
                            val mins = if (enabled) (idleMinutesText.toIntOrNull()?.takeIf { it > 0 } ?: 60) else 0
                            vm.updateRuntimeConfig(mapOf("agents.defaults.session_ttl_minutes" to JsonPrimitive(mins)))
                        },
                    )
                    if (sessionTtl > 0) {
                        GroupHairline()
                        Column(
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Text(
                                    text = "${strings.rawText("settings.runtimeConfig.idleCompaction.wait")} (${strings.rawText("settings.runtimeConfig.idleCompaction.minutes")})",
                                    color = colors.ink,
                                    fontSize = 13.5.sp,
                                    modifier = Modifier.weight(1f),
                                )
                                SettingsRawTextField(
                                    value = idleMinutesText,
                                    onValueChange = { idleMinutesText = it.filter { ch -> ch.isDigit() }; idleError = null },
                                    placeholder = "60",
                                    keyboardType = KeyboardType.Number,
                                    modifier = Modifier.width(86.dp),
                                )
                                SettingsCompactButton(
                                    label = strings.save,
                                    primary = true,
                                    onClick = {
                                        val mins = idleMinutesText.toIntOrNull()
                                        if (mins == null || mins < 0) {
                                            idleError = strings.rawText("settings.runtimeConfig.idleCompaction.numberError")
                                            return@SettingsCompactButton
                                        }
                                        vm.updateRuntimeConfig(mapOf("agents.defaults.session_ttl_minutes" to JsonPrimitive(mins)))
                                    },
                                )
                            }
                            if (!idleError.isNullOrBlank()) {
                                Text(text = idleError!!, color = colors.danger, fontSize = 12.sp)
                            }
                        }
                    }
                }
            }
        }

        // 4. Built-in Tools
        SettingsHighlightBox(
            highlighted = highlightedKey in setOf("runtime-tools.exec.enable", "runtime-tools.file.enable"),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.rawText("settings.runtimeConfig.groups.tools.title"))
                SurfaceGroup {
                    SettingsToggleRow(
                        icon = Icons.Outlined.Terminal,
                        title = strings.rawText("settings.runtimeConfig.fields.tools_exec_enable.label"),
                        subtitle = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_exec_enable.help")),
                        checked = execEnabled,
                        onCheckedChange = { v -> vm.updateRuntimeConfig(mapOf("tools.exec.enable" to JsonPrimitive(v))) },
                    )
                    GroupHairline()
                    SettingsToggleRow(
                        icon = Icons.Outlined.FolderOpen,
                        title = strings.rawText("settings.runtimeConfig.fields.tools_file_enable.label"),
                        subtitle = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_file_enable.help")),
                        checked = fileEnabled,
                        onCheckedChange = { v -> vm.updateRuntimeConfig(mapOf("tools.file.enable" to JsonPrimitive(v))) },
                    )
                }
            }
        }

        // 5. Observability / Langfuse
        SettingsHighlightBox(highlighted = highlightedKey == "runtime-agents.defaults.langfuse_enabled") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.rawText("settings.observability.title"))
                SurfaceGroup {
                    val configured = observability?.configured == true
                    SettingsToggleRow(
                        icon = Icons.Outlined.Insights,
                        title = strings.rawText("settings.observability.allow"),
                        subtitle = if (configured) strings.rawText("settings.observability.configured")
                        else strings.rawText("settings.observability.environment"),
                        checked = langfuseEnabled,
                        onCheckedChange = { v ->
                            vm.updateRuntimeConfig(mapOf("agents.defaults.langfuse_enabled" to JsonPrimitive(v)))
                        },
                    )
                }
            }
        }

        // 6. System Paths & Gateway Controls
        SettingsHighlightBox(highlighted = highlightedKey == "runtime:config-path") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.systemSettings)
                SurfaceGroup {
                    val gwAddr = runtime?.let {
                        if (it.gatewayHost.isNotBlank() && it.gatewayPort > 0) "${it.gatewayHost}:${it.gatewayPort}" else null
                    } ?: uiState.activeProfile?.baseUrl.orEmpty()
                    SettingsNavRow(
                        icon = Icons.Outlined.Hub,
                        title = strings.gateways,
                        subtitle = gwAddr.ifBlank { null },
                        onClick = { vm.openGatewayManager(true) },
                    )

                    if (!runtime?.configPath.isNullOrBlank()) {
                        GroupHairline()
                        CopyableInfoRow(
                            icon = Icons.Outlined.Description,
                            title = strings.rawText("settings.rows.configPath"),
                            value = runtime!!.configPath,
                            onCopy = {
                                clipboard.setText(AnnotatedString(runtime.configPath))
                                vm.showToast(strings.copied, ToastTone.SUCCESS)
                            },
                        )
                    }

                    if (!runtime?.workspacePath.isNullOrBlank()) {
                        GroupHairline()
                        CopyableInfoRow(
                            icon = Icons.Outlined.WorkOutline,
                            title = strings.rawText("settings.rows.workspacePath"),
                            value = runtime!!.workspacePath,
                            onCopy = {
                                clipboard.setText(AnnotatedString(runtime.workspacePath))
                                vm.showToast(strings.copied, ToastTone.SUCCESS)
                            },
                        )
                    }

                    GroupHairline()
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 14.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        SettingsCompactButton(
                            label = strings.restartNanobot,
                            primary = false,
                            onClick = { vm.restartGateway() },
                            modifier = Modifier.weight(1f),
                        )
                        SettingsCompactButton(
                            label = strings.rawText("app.system.stopInstance"),
                            primary = false,
                            danger = true,
                            onClick = { confirmShutdown = true },
                            modifier = Modifier.weight(1f),
                        )
                    }
                }
            }
        }
    }

    if (timezonePickerOpen) {
        TimezonePickerSheet(
            currentTimezone = currentTimezone,
            onSelect = { tz ->
                timezonePickerOpen = false
                vm.updateRuntimeConfig(mapOf("agents.defaults.timezone" to JsonPrimitive(tz)))
            },
            onDismiss = { timezonePickerOpen = false },
        )
    }

    if (confirmShutdown) {
        AlertDialog(
            onDismissRequest = { confirmShutdown = false },
            containerColor = colors.surface,
            titleContentColor = colors.ink,
            textContentColor = colors.muted,
            title = { Text(strings.rawText("app.system.stopConfirmTitle")) },
            text = { Text(strings.rawText("app.system.stopConfirmDescription")) },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmShutdown = false
                        vm.stopGatewayInstance()
                    },
                ) {
                    Text(strings.rawText("app.system.stopInstance"), color = colors.danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmShutdown = false }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }
}

@Composable
private fun MobileDevicesSection(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val clipboard = LocalClipboardManager.current
    val locale = remember(strings.localeCode) { Locale.forLanguageTag(strings.localeCode) }
    val snap = uiState.admin.mobileDevices
    val invite = uiState.admin.pairInvite
    val devices = snap?.devices.orEmpty()
    val activeCount = devices.count { it.revokedAt == null }
    val busy = uiState.admin.busyKey != null

    var renamingDevice by remember { mutableStateOf<MobileDeviceWire?>(null) }
    var renameInput by remember { mutableStateOf("") }

    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        SettingsSectionTitle(
            title = strings.mobileDevices,
            trailing = {
                IconButton(
                    onClick = { vm.refreshMobileDevices() },
                    modifier = Modifier.size(30.dp),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Refresh,
                        contentDescription = strings.rawText("mobileDevices.refresh"),
                        tint = colors.muted,
                        modifier = Modifier.size(18.dp),
                    )
                }
            },
        )

        SurfaceGroup {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    SettingsIconBox(icon = Icons.Outlined.QrCode2)
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Text(
                                text = strings.rawText("mobileDevices.pairTitle"),
                                color = colors.ink,
                                fontSize = 14.5.sp,
                                fontWeight = FontWeight.Medium,
                            )
                            if (snap != null) {
                                ToneBadge(
                                    label = if (snap.lanReachable) strings.lanBadge else strings.localBadge,
                                    tone = if (snap.lanReachable) BadgeTone.SUCCESS else BadgeTone.WARNING,
                                )
                            }
                        }
                        Text(
                            text = strings.activeDevices(activeCount),
                            color = colors.muted,
                            fontSize = 12.sp,
                        )
                    }
                }

                // Loopback warning + Enable LAN CTA
                if (snap != null && !snap.lanReachable) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(colors.warningContainer)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = strings.rawText(
                                "mobileDevices.loopbackWarning",
                                "host" to snap.listeningHost.ifBlank { "127.0.0.1" },
                            ),
                            color = colors.ink,
                            fontSize = 12.5.sp,
                            lineHeight = 17.sp,
                        )
                        SettingsCompactButton(
                            label = strings.enableLan,
                            primary = true,
                            enabled = !busy,
                            onClick = { vm.enableMobileLan() },
                        )
                    }
                }

                // Primary Show QR button (or active invite card with live countdown)
                if (invite == null) {
                    SettingsCompactButton(
                        label = strings.pairAnotherDevice,
                        primary = true,
                        enabled = !busy,
                        onClick = { vm.startMobilePairingInvite() },
                        modifier = Modifier.fillMaxWidth(),
                    )
                } else {
                    var nowSec by remember(invite.pairId) { mutableLongStateOf(System.currentTimeMillis() / 1000L) }
                    LaunchedEffect(invite.pairId, invite.expiresAt) {
                        while (true) {
                            nowSec = System.currentTimeMillis() / 1000L
                            delay(1000L)
                        }
                    }
                    val remainingSec = (invite.expiresAt - nowSec).coerceAtLeast(0L)
                    val countdownText = String.format(Locale.US, "%d:%02d", remainingSec / 60L, remainingSec % 60L)

                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(16.dp))
                            .background(colors.inset)
                            .padding(14.dp),
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Text(
                            text = strings.rawText("mobileDevices.dialogTitle"),
                            color = colors.ink,
                            fontSize = 15.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Text(
                            text = strings.rawText("mobileDevices.dialogDescription"),
                            color = colors.muted,
                            fontSize = 12.sp,
                            lineHeight = 17.sp,
                        )
                        if (invite.pairingUri.isNotBlank()) {
                            QrCodeCard(content = invite.pairingUri, size = 188.dp, contentDescription = strings.qrCodeAlt)
                        }
                        if (invite.expiresAt > 0L) {
                            ToneBadge(
                                label = "${strings.rawText("mobileDevices.expiresAt")} · $countdownText",
                                tone = if (remainingSec <= 30L) BadgeTone.DANGER else BadgeTone.NEUTRAL,
                            )
                        }
                        if (invite.urls.isNotEmpty()) {
                            Column(
                                modifier = Modifier.fillMaxWidth(),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = strings.rawText("mobileDevices.lanUrls"),
                                    color = colors.muted,
                                    fontSize = 11.5.sp,
                                )
                                invite.urls.forEach { url ->
                                    Text(
                                        text = url,
                                        color = colors.ink,
                                        fontSize = 12.sp,
                                        fontFamily = FontFamily.Monospace,
                                    )
                                }
                            }
                        }
                        if (invite.pairingCode.isNotBlank()) {
                            Text(
                                text = invite.pairingCode,
                                color = colors.ink,
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            SettingsCompactButton(
                                label = strings.copyPairingCode,
                                primary = true,
                                onClick = {
                                    clipboard.setText(AnnotatedString(invite.pairingCode.ifBlank { invite.pairingUri }))
                                    vm.showToast(strings.rawText("mobileDevices.copied"), ToastTone.SUCCESS)
                                },
                                modifier = Modifier.weight(1f),
                            )
                            SettingsCompactButton(
                                label = strings.regenerateCode,
                                primary = false,
                                enabled = !busy,
                                onClick = { vm.startMobilePairingInvite() },
                                modifier = Modifier.weight(1f),
                            )
                        }
                        SettingsCompactButton(
                            label = strings.rawText("mobileDevices.done"),
                            primary = false,
                            onClick = { vm.clearPairInvite() },
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                }
            }

            // Paired devices list
            if (devices.isNotEmpty()) {
                devices.forEach { dev ->
                    GroupHairline()
                    val isRevoked = dev.revokedAt != null
                    val statusLabel = if (isRevoked) strings.revoked else strings.deviceActive
                    val lastSeenText = formatDeviceLastSeen(dev.lastSeenAt, locale)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 16.dp, vertical = 12.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        SettingsIconBox(
                            icon = if (isRevoked) Icons.Outlined.GppBad else Icons.Outlined.VerifiedUser,
                            tint = if (isRevoked) colors.danger else colors.success,
                        )
                        Column(
                            modifier = Modifier.weight(1f),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Text(
                                text = dev.name.ifBlank { dev.model.ifBlank { dev.deviceId } },
                                color = colors.ink,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                            Text(
                                text = strings.rawText(
                                    "mobileDevices.deviceMeta",
                                    "platform" to dev.platform.ifBlank { "—" },
                                    "status" to statusLabel,
                                    "lastSeen" to lastSeenText,
                                ),
                                color = colors.muted,
                                fontSize = 11.5.sp,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                        IconButton(
                            onClick = {
                                renamingDevice = dev
                                renameInput = dev.name
                            },
                            modifier = Modifier.size(32.dp),
                        ) {
                            Icon(Icons.Outlined.Edit, contentDescription = strings.rename, tint = colors.muted, modifier = Modifier.size(17.dp))
                        }
                        if (!isRevoked) {
                            IconButton(
                                onClick = { vm.revokeMobileDevice(dev.deviceId) },
                                enabled = !busy,
                                modifier = Modifier.size(32.dp),
                            ) {
                                Icon(Icons.Outlined.Block, contentDescription = strings.revoke, tint = colors.warning, modifier = Modifier.size(17.dp))
                            }
                        }
                        IconButton(
                            onClick = { vm.deleteMobileDevice(dev.deviceId) },
                            enabled = !busy,
                            modifier = Modifier.size(32.dp),
                        ) {
                            Icon(Icons.Outlined.DeleteOutline, contentDescription = strings.removeDevice, tint = colors.danger, modifier = Modifier.size(17.dp))
                        }
                    }
                }
            }
        }
    }

    renamingDevice?.let { dev ->
        AlertDialog(
            onDismissRequest = { renamingDevice = null },
            containerColor = colors.surface,
            titleContentColor = colors.ink,
            textContentColor = colors.ink,
            title = { Text(strings.rename) },
            text = {
                SettingsRawTextField(
                    value = renameInput,
                    onValueChange = { renameInput = it },
                    placeholder = dev.name,
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        val next = renameInput.trim()
                        if (next.isNotEmpty()) {
                            vm.renameMobileDevice(dev.deviceId, next)
                        }
                        renamingDevice = null
                    },
                ) {
                    Text(strings.save, color = colors.brand, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { renamingDevice = null }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TimezonePickerSheet(
    currentTimezone: String,
    onSelect: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var query by remember { mutableStateOf("") }
    val allZones = remember {
        val nowMs = System.currentTimeMillis()
        TimeZone.getAvailableIDs()
            .filter { it.contains('/') && !it.startsWith("Etc/") }
            .distinct()
            .sorted()
            .map { id ->
                val offsetMin = TimeZone.getTimeZone(id).getOffset(nowMs) / 60_000
                val sign = if (offsetMin >= 0) "+" else "-"
                val absMin = abs(offsetMin)
                val offsetStr = String.format(Locale.US, "UTC%s%02d:%02d", sign, absMin / 60, absMin % 60)
                id to offsetStr
            }
    }
    val filtered = remember(allZones, query) {
        val q = query.trim().lowercase(Locale.ROOT)
        if (q.isEmpty()) allZones
        else allZones.filter { (id, off) -> id.lowercase(Locale.ROOT).contains(q) || off.lowercase(Locale.ROOT).contains(q) }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.surface,
        contentColor = colors.ink,
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 20.dp, vertical = 8.dp)
                .navigationBarsPadding(),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = strings.rawText("settings.timezone.select"),
                color = colors.ink,
                fontSize = 17.sp,
                fontWeight = FontWeight.SemiBold,
            )
            WebSearchField(
                value = query,
                onValueChange = { query = it },
                placeholder = strings.searchSettingsPlaceholder,
            )
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 380.dp)
                    .verticalScroll(rememberScrollState()),
            ) {
                if (filtered.isEmpty()) {
                    QuietEmptyState(title = strings.rawText("settings.timezoneNoMatches"))
                } else {
                    filtered.take(120).forEach { (tzId, offset) ->
                        val selected = tzId == currentTimezone
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { onSelect(tzId) }
                                .padding(horizontal = 8.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = tzId,
                                color = if (selected) colors.brand else colors.ink,
                                fontSize = 13.5.sp,
                                fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                modifier = Modifier.weight(1f),
                            )
                            Text(
                                text = offset,
                                color = colors.muted,
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                            )
                        }
                    }
                }
            }
        }
    }
}

// ==================== Advanced (`AdvancedContent`) ====================

private val EXEC_TIMEOUT_PRESETS = listOf(900, 1800, 3600, 21600, 43200, 86400)

@Composable
private fun AdvancedContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val locale = remember(strings.localeCode) { Locale.forLanguageTag(strings.localeCode) }
    val settings = uiState.admin.settings
    val advanced = settings?.advanced
    val sandboxCheck = uiState.admin.sandboxCheck ?: advanced?.execSandboxStatus
    val highlightedKey = uiState.admin.highlightedSettingKey
    val busy = uiState.admin.busyKey != null

    val allowLocal = advanced?.webuiAllowLocalServiceAccess ?: false
    val defaultAccessMode = advanced?.webuiDefaultAccessMode?.ifBlank { "default" } ?: "default"
    val retryMode = settings?.runtimeString("agents.defaults.provider_retry_mode")?.ifBlank { "standard" } ?: "standard"
    val sandboxMode = settings?.runtimeString("tools.exec.sandbox") ?: advanced?.execSandbox.orEmpty()
    val execTimeout = settings?.runtimeInt("tools.exec.timeout") ?: 0
    val proxyRaw = settings?.runtimeString("network.proxy").orEmpty()
    val restrictWorkspace = settings?.runtimeBoolean("tools.restrict_to_workspace", advanced?.restrictToWorkspace ?: false) ?: false
    val remotePackageInstall = settings?.runtimeBoolean("tools.webui_allow_remote_package_install", false) ?: false
    val cliEnabled = settings?.runtimeBoolean("tools.cli_apps.enable", true) ?: true
    val gatewayHost = settings?.runtimeString("gateway.host").orEmpty()
    val gatewayPort = settings?.runtimeInt("gateway.port") ?: 18790
    val restartMode = settings?.runtimeString("gateway.restart_mode")?.ifBlank { "auto" } ?: "auto"

    var shellAdvancedOpen by remember { mutableStateOf(false) }
    var confirmDisableSandbox by remember { mutableStateOf(false) }

    // Proxy address + optional username/password state
    val parsedProxy = remember(proxyRaw) { splitProxyUrl(proxyRaw) }
    var proxyAddress by remember(proxyRaw) { mutableStateOf(parsedProxy.first) }
    var proxyUser by remember(proxyRaw) { mutableStateOf(parsedProxy.second) }
    var proxyPass by remember(proxyRaw) { mutableStateOf(parsedProxy.third) }
    var proxyAuthOpen by remember(proxyRaw) { mutableStateOf(parsedProxy.second.isNotBlank() || parsedProxy.third.isNotBlank()) }
    var showProxyPass by remember { mutableStateOf(false) }

    // Shell timeout custom input
    var customTimeoutSelected by remember(execTimeout) { mutableStateOf(execTimeout > 0 && execTimeout !in EXEC_TIMEOUT_PRESETS) }
    var customTimeoutText by remember(execTimeout) { mutableStateOf(if (execTimeout > 0) execTimeout.toString() else "") }
    var gatewayHostDraft by remember(gatewayHost) { mutableStateOf(gatewayHost) }
    var sandboxLauncherDraft by remember(settings) { mutableStateOf(settings?.runtimeString("tools.exec.sandbox_launcher").orEmpty()) }
    var pathPrependDraft by remember(settings) { mutableStateOf(settings?.runtimeString("tools.exec.path_prepend").orEmpty()) }
    var pathAppendDraft by remember(settings) { mutableStateOf(settings?.runtimeString("tools.exec.path_append").orEmpty()) }

    Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
        // 1. Web Safety
        SettingsHighlightBox(
            highlighted = highlightedKey in setOf("advanced:local-service-access", "advanced:default-access"),
        ) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.rawText("settings.sections.webuiSafety"))
                SurfaceGroup {
                    SettingsToggleRow(
                        icon = Icons.Outlined.Security,
                        title = strings.rawText("settings.rows.localServiceAccess"),
                        subtitle = shortHelp(strings.rawText("settings.help.localServiceAccess")),
                        checked = allowLocal,
                        onCheckedChange = { next -> vm.updateNetworkSafety(next, defaultAccessMode) },
                    )
                    GroupHairline()
                    Column(
                        modifier = Modifier.padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = strings.rawText("settings.rows.webuiDefaultAccess"),
                            color = colors.ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        SegmentedTrack(
                            options = listOf(
                                "default" to strings.rawText("settings.values.defaultPermission"),
                                "full" to strings.rawText("settings.values.fullAccess"),
                            ),
                            selected = defaultAccessMode,
                            onSelect = { mode -> vm.updateNetworkSafety(allowLocal, mode) },
                        )
                        Text(
                            text = shortHelp(strings.rawText("settings.help.webuiDefaultAccess")),
                            color = colors.muted,
                            fontSize = 12.sp,
                        )
                    }
                }
            }
        }

        // 2. Run Limits
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            SettingsSectionTitle(title = strings.rawText("settings.runtimeConfig.groups.execution.title"))
            SurfaceGroup {
                SettingsToggleRow(
                    icon = Icons.Outlined.Autorenew,
                    title = strings.rawText("settings.runtimeConfig.fields.agents_defaults_provider_retry_mode.label"),
                    subtitle = shortHelp(strings.rawText("settings.runtimeConfig.fields.agents_defaults_provider_retry_mode.help")),
                    checked = retryMode == "persistent",
                    onCheckedChange = { persistent ->
                        vm.updateRuntimeConfig(
                            mapOf("agents.defaults.provider_retry_mode" to JsonPrimitive(if (persistent) "persistent" else "standard")),
                        )
                    },
                )
                GroupHairline()
                SettingsNumericActionRow(
                    label = strings.rawText("settings.runtimeConfig.fields.agents_defaults_max_tool_iterations.label"),
                    help = shortHelp(strings.rawText("settings.runtimeConfig.fields.agents_defaults_max_tool_iterations.help")),
                    currentValue = settings?.runtimeInt("agents.defaults.max_tool_iterations") ?: 40,
                    min = 1,
                    max = null,
                    onSave = { v -> vm.updateRuntimeConfig(mapOf("agents.defaults.max_tool_iterations" to JsonPrimitive(v))) },
                )
                GroupHairline()
                SettingsNumericActionRow(
                    label = strings.rawText("settings.runtimeConfig.fields.agents_defaults_max_concurrent_subagents.label"),
                    help = shortHelp(strings.rawText("settings.runtimeConfig.fields.agents_defaults_max_concurrent_subagents.help")),
                    currentValue = settings?.runtimeInt("agents.defaults.max_concurrent_subagents") ?: 4,
                    min = 1,
                    max = null,
                    onSave = { v -> vm.updateRuntimeConfig(mapOf("agents.defaults.max_concurrent_subagents" to JsonPrimitive(v))) },
                )
                GroupHairline()
                SettingsNumericActionRow(
                    label = strings.rawText("settings.runtimeConfig.fields.agents_defaults_max_tool_result_chars.label"),
                    help = shortHelp(strings.rawText("settings.runtimeConfig.fields.agents_defaults_max_tool_result_chars.help")),
                    currentValue = settings?.runtimeInt("agents.defaults.max_tool_result_chars") ?: 16000,
                    min = 1,
                    max = null,
                    onSave = { v -> vm.updateRuntimeConfig(mapOf("agents.defaults.max_tool_result_chars" to JsonPrimitive(v))) },
                )
                GroupHairline()
                SettingsNumericActionRow(
                    label = strings.rawText("settings.runtimeConfig.fields.agents_defaults_tool_hint_max_length.label"),
                    help = shortHelp(strings.rawText("settings.runtimeConfig.fields.agents_defaults_tool_hint_max_length.help")),
                    currentValue = settings?.runtimeInt("agents.defaults.tool_hint_max_length") ?: 120,
                    min = 20,
                    max = 500,
                    onSave = { v -> vm.updateRuntimeConfig(mapOf("agents.defaults.tool_hint_max_length" to JsonPrimitive(v))) },
                )
                GroupHairline()
                SettingsNumericActionRow(
                    label = strings.rawText("settings.runtimeConfig.fields.tools_max_session_messages_per_minute.label"),
                    help = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_max_session_messages_per_minute.help")),
                    currentValue = settings?.runtimeInt("tools.max_session_messages_per_minute") ?: 20,
                    min = 1,
                    max = null,
                    onSave = { v -> vm.updateRuntimeConfig(mapOf("tools.max_session_messages_per_minute" to JsonPrimitive(v))) },
                )
            }
        }

        // 3. Shell & Sandbox
        SettingsHighlightBox(highlighted = highlightedKey?.startsWith("runtime-tools.exec.") == true) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.rawText("settings.runtimeConfig.groups.shell.title"))
                SurfaceGroup {
                    Column(
                        modifier = Modifier.padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Text(
                            text = strings.rawText("settings.sandbox.method"),
                            color = colors.ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        SegmentedTrack(
                            options = listOf(
                                "" to strings.rawText("settings.sandbox.off"),
                                "bwrap" to "bwrap",
                                "seatbelt" to "seatbelt",
                            ),
                            selected = sandboxMode,
                            onSelect = { next ->
                                if (next.isEmpty() && sandboxMode.isNotBlank()) {
                                    confirmDisableSandbox = true
                                } else {
                                    vm.updateRuntimeConfig(mapOf("tools.exec.sandbox" to JsonPrimitive(next)))
                                }
                            },
                        )
                        Text(
                            text = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_exec_sandbox.help")),
                            color = colors.muted,
                            fontSize = 12.sp,
                        )

                        // Live Sandbox Status & Check button
                        if (sandboxCheck != null) {
                            val stateKey = "settings.sandbox.states.${sandboxCheck.state}"
                            val helpKey = "settings.sandbox.help.${sandboxCheck.state}"
                            val reasonKey = "settings.sandbox.reasons.${sandboxCheck.reason}"
                            val launcherName = sandboxCheck.launcher?.ifBlank { null } ?: strings.rawText("settings.sandbox.launcher")
                            val badgeTone = when (sandboxCheck.state) {
                                "passed" -> BadgeTone.SUCCESS
                                "unavailable" -> BadgeTone.DANGER
                                "off", "disabled", "unsupported" -> BadgeTone.WARNING
                                else -> BadgeTone.NEUTRAL
                            }
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(12.dp))
                                    .background(colors.inset)
                                    .padding(12.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    ToneBadge(
                                        label = if (strings.hasKey(stateKey)) strings.rawText(stateKey) else sandboxCheck.state,
                                        tone = badgeTone,
                                    )
                                    SettingsCompactButton(
                                        label = if (uiState.admin.busyKey == "sandbox-check") strings.rawText("settings.sandbox.checking")
                                        else strings.sandboxCheck,
                                        primary = false,
                                        enabled = !busy,
                                        onClick = { vm.checkSandbox() },
                                    )
                                }
                                if (strings.hasKey(helpKey)) {
                                    Text(text = strings.rawText(helpKey), color = colors.muted, fontSize = 12.sp, lineHeight = 16.sp)
                                }
                                if (sandboxCheck.reason.isNotBlank() && strings.hasKey(reasonKey)) {
                                    Text(
                                        text = strings.rawText(reasonKey, "launcher" to launcherName),
                                        color = colors.danger,
                                        fontSize = 12.sp,
                                        lineHeight = 16.sp,
                                    )
                                }
                            }
                        } else {
                            SettingsCompactButton(
                                label = strings.sandboxCheck,
                                primary = false,
                                enabled = !busy,
                                onClick = { vm.checkSandbox() },
                            )
                        }

                        // Shell Advanced Options
                        SettingsCollapsibleSection(
                            title = strings.rawText("settings.runtimeConfig.advancedOptions"),
                            expanded = shellAdvancedOpen,
                            onToggle = { shellAdvancedOpen = !shellAdvancedOpen },
                        ) {
                            Column(verticalArrangement = Arrangement.spacedBy(12.dp)) {
                                val supportedBackend = sandboxCheck?.supportedBackend?.takeIf { it.isNotBlank() }
                                if (supportedBackend != null) {
                                    SettingsTextSaveRow(
                                        label = strings.rawText("settings.sandbox.path"),
                                        help = strings.rawText(
                                            "settings.sandbox.pathHelp",
                                            "launcher" to (sandboxCheck?.launcher?.ifBlank { null } ?: supportedBackend),
                                        ),
                                        value = sandboxLauncherDraft,
                                        onValueChange = { sandboxLauncherDraft = it },
                                        placeholder = strings.rawText("settings.sandbox.automatic"),
                                        onSave = {
                                            vm.updateRuntimeConfig(mapOf("tools.exec.sandbox_launcher" to JsonPrimitive(sandboxLauncherDraft.trim())))
                                        },
                                    )
                                }

                                // Command runtime duration presets
                                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                                    Text(
                                        text = strings.rawText("settings.runtimeConfig.fields.tools_exec_timeout.label"),
                                        color = colors.ink,
                                        fontSize = 13.5.sp,
                                        fontWeight = FontWeight.Medium,
                                    )
                                    Text(
                                        text = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_exec_timeout.help")),
                                        color = colors.muted,
                                        fontSize = 11.5.sp,
                                    )
                                    val maxLimit = advanced?.execMaxRuntimeLimit
                                    val presets = EXEC_TIMEOUT_PRESETS.filter { maxLimit == null || it <= maxLimit }
                                    Row(
                                        modifier = Modifier.fillMaxWidth().horizontalScroll(rememberScrollState()),
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        presets.forEach { sec ->
                                            FilterPill(
                                                label = formatLocalizedDuration(sec, locale),
                                                selected = !customTimeoutSelected && execTimeout == sec,
                                                onClick = {
                                                    customTimeoutSelected = false
                                                    vm.updateRuntimeConfig(mapOf("tools.exec.timeout" to JsonPrimitive(sec)))
                                                },
                                            )
                                        }
                                        FilterPill(
                                            label = strings.rawText("settings.runtimeConfig.commandRuntime.noLimit"),
                                            selected = !customTimeoutSelected && execTimeout == 0,
                                            onClick = {
                                                customTimeoutSelected = false
                                                vm.updateRuntimeConfig(mapOf("tools.exec.timeout" to JsonPrimitive(0)))
                                            },
                                        )
                                        FilterPill(
                                            label = strings.rawText("settings.runtimeConfig.commandRuntime.custom"),
                                            selected = customTimeoutSelected,
                                            onClick = { customTimeoutSelected = true },
                                        )
                                    }
                                    if (customTimeoutSelected) {
                                        Row(
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            SettingsRawTextField(
                                                value = customTimeoutText,
                                                onValueChange = { customTimeoutText = it.filter { ch -> ch.isDigit() } },
                                                placeholder = "3600",
                                                keyboardType = KeyboardType.Number,
                                                modifier = Modifier.weight(1f),
                                            )
                                            SettingsCompactButton(
                                                label = strings.save,
                                                primary = true,
                                                onClick = {
                                                    val v = customTimeoutText.toIntOrNull()
                                                    if (v != null && v >= 1 && (maxLimit == null || v <= maxLimit)) {
                                                        vm.updateRuntimeConfig(mapOf("tools.exec.timeout" to JsonPrimitive(v)))
                                                    } else {
                                                        vm.showToast(strings.rawText("settings.runtimeConfig.numberError"), ToastTone.ERROR)
                                                    }
                                                },
                                            )
                                        }
                                    }
                                    if (maxLimit != null) {
                                        Text(
                                            text = strings.rawText(
                                                "settings.runtimeConfig.commandRuntime.limit",
                                                "duration" to formatLocalizedDuration(maxLimit, locale),
                                            ),
                                            color = colors.muted,
                                            fontSize = 11.5.sp,
                                        )
                                    }
                                }

                                SettingsTextSaveRow(
                                    label = strings.rawText("settings.runtimeConfig.fields.tools_exec_path_prepend.label"),
                                    help = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_exec_path_prepend.help")),
                                    value = pathPrependDraft,
                                    onValueChange = { pathPrependDraft = it },
                                    placeholder = "",
                                    onSave = { vm.updateRuntimeConfig(mapOf("tools.exec.path_prepend" to JsonPrimitive(pathPrependDraft.trim()))) },
                                )

                                SettingsTextSaveRow(
                                    label = strings.rawText("settings.runtimeConfig.fields.tools_exec_path_append.label"),
                                    help = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_exec_path_append.help")),
                                    value = pathAppendDraft,
                                    onValueChange = { pathAppendDraft = it },
                                    placeholder = "",
                                    onSave = { vm.updateRuntimeConfig(mapOf("tools.exec.path_append" to JsonPrimitive(pathAppendDraft.trim()))) },
                                )

                                if (sandboxMode.isNotBlank()) {
                                    SettingsListEditorRow(
                                        label = strings.rawText("settings.runtimeConfig.fields.tools_exec_sandbox_ro_binds.label"),
                                        help = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_exec_sandbox_ro_binds.help")),
                                        values = settings?.runtimeStringList("tools.exec.sandbox_ro_binds").orEmpty(),
                                        onSave = { list -> vm.updateRuntimeConfig(mapOf("tools.exec.sandbox_ro_binds" to JsonArray(list.map(::JsonPrimitive)))) },
                                    )
                                    SettingsListEditorRow(
                                        label = strings.rawText("settings.runtimeConfig.fields.tools_exec_sandbox_rw_binds.label"),
                                        help = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_exec_sandbox_rw_binds.help")),
                                        values = settings?.runtimeStringList("tools.exec.sandbox_rw_binds").orEmpty(),
                                        onSave = { list -> vm.updateRuntimeConfig(mapOf("tools.exec.sandbox_rw_binds" to JsonArray(list.map(::JsonPrimitive)))) },
                                    )
                                }

                                SettingsListEditorRow(
                                    label = strings.rawText("settings.runtimeConfig.fields.tools_exec_allowed_env_keys.label"),
                                    help = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_exec_allowed_env_keys.help")),
                                    values = settings?.runtimeStringList("tools.exec.allowed_env_keys").orEmpty(),
                                    onSave = { list -> vm.updateRuntimeConfig(mapOf("tools.exec.allowed_env_keys" to JsonArray(list.map(::JsonPrimitive)))) },
                                )
                                SettingsListEditorRow(
                                    label = strings.rawText("settings.runtimeConfig.fields.tools_exec_allow_patterns.label"),
                                    help = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_exec_allow_patterns.help")),
                                    values = settings?.runtimeStringList("tools.exec.allow_patterns").orEmpty(),
                                    onSave = { list -> vm.updateRuntimeConfig(mapOf("tools.exec.allow_patterns" to JsonArray(list.map(::JsonPrimitive)))) },
                                )
                                SettingsListEditorRow(
                                    label = strings.rawText("settings.runtimeConfig.fields.tools_exec_deny_patterns.label"),
                                    help = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_exec_deny_patterns.help")),
                                    values = settings?.runtimeStringList("tools.exec.deny_patterns").orEmpty(),
                                    onSave = { list -> vm.updateRuntimeConfig(mapOf("tools.exec.deny_patterns" to JsonArray(list.map(::JsonPrimitive)))) },
                                )
                            }
                        }
                    }
                }
            }
        }

        // 4. Shared Proxy (Address + expandable Username/Password builder)
        SettingsHighlightBox(highlighted = highlightedKey == "runtime-network.proxy") {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.sharedProxyTitle)
                SurfaceGroup {
                    Column(
                        modifier = Modifier.padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        SettingsTextFieldRow(
                            label = strings.rawText("settings.runtimeConfig.fields.network_proxy.label"),
                            value = proxyAddress,
                            onValueChange = { proxyAddress = it },
                            placeholder = "http://127.0.0.1:7890",
                            helper = strings.rawText("settings.runtimeConfig.fields.network_proxy.help"),
                        )
                        SettingsCollapsibleSection(
                            title = strings.rawText("settings.network.authentication"),
                            expanded = proxyAuthOpen,
                            onToggle = { proxyAuthOpen = !proxyAuthOpen },
                        ) {
                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                SettingsTextFieldRow(
                                    label = strings.rawText("settings.network.username"),
                                    value = proxyUser,
                                    onValueChange = { proxyUser = it },
                                    placeholder = "",
                                )
                                SettingsSecretFieldRow(
                                    label = strings.rawText("settings.network.password"),
                                    value = proxyPass,
                                    onValueChange = { proxyPass = it },
                                    placeholder = "",
                                    revealed = showProxyPass,
                                    onToggleReveal = { showProxyPass = !showProxyPass },
                                )
                            }
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            SettingsCompactButton(
                                label = strings.save,
                                primary = true,
                                enabled = !busy,
                                onClick = {
                                    val composed = composeProxyUrl(proxyAddress, proxyUser, proxyPass)
                                    vm.updateRuntimeConfig(
                                        mapOf("network.proxy" to if (composed.isBlank()) JsonNull else JsonPrimitive(composed)),
                                    )
                                },
                                modifier = Modifier.weight(1f),
                            )
                            if (proxyRaw.isNotBlank() || proxyAddress.isNotBlank()) {
                                SettingsCompactButton(
                                    label = strings.clear,
                                    primary = false,
                                    enabled = !busy,
                                    onClick = {
                                        proxyAddress = ""
                                        proxyUser = ""
                                        proxyPass = ""
                                        vm.updateRuntimeConfig(mapOf("network.proxy" to JsonNull))
                                    },
                                )
                            }
                        }
                    }
                }
            }
        }

        // 5. Global Permissions
        Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
            SettingsSectionTitle(title = strings.rawText("settings.runtimeConfig.groups.safety.title"))
            SurfaceGroup {
                SettingsToggleRow(
                    icon = Icons.Outlined.FolderSpecial,
                    title = strings.rawText("settings.runtimeConfig.fields.tools_restrict_to_workspace.label"),
                    subtitle = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_restrict_to_workspace.help")),
                    checked = restrictWorkspace,
                    onCheckedChange = { v -> vm.updateRuntimeConfig(mapOf("tools.restrict_to_workspace" to JsonPrimitive(v))) },
                )
                GroupHairline()
                SettingsToggleRow(
                    icon = Icons.Outlined.InstallDesktop,
                    title = strings.rawText("settings.runtimeConfig.fields.tools_webui_allow_remote_package_install.label"),
                    subtitle = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_webui_allow_remote_package_install.help")),
                    checked = remotePackageInstall,
                    enabled = false, // Host-only policy matching WebUI RuntimeConfigSettings
                    onCheckedChange = {},
                )
                GroupHairline()
                Box(modifier = Modifier.padding(16.dp)) {
                    SettingsListEditorRow(
                        label = strings.rawText("settings.runtimeConfig.fields.tools_ssrf_whitelist.label"),
                        help = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_ssrf_whitelist.help")),
                        values = settings?.runtimeStringList("tools.ssrf_whitelist").orEmpty(),
                        onSave = { list -> vm.updateRuntimeConfig(mapOf("tools.ssrf_whitelist" to JsonArray(list.map(::JsonPrimitive)))) },
                    )
                }
            }
        }

        // 6. CLI Limits
        if (cliEnabled) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.rawText("settings.runtimeConfig.groups.cli.title"))
                SurfaceGroup {
                    SettingsNumericActionRow(
                        label = strings.rawText("settings.runtimeConfig.fields.tools_cli_apps_install_timeout.label"),
                        help = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_cli_apps_install_timeout.help")),
                        currentValue = settings?.runtimeInt("tools.cli_apps.install_timeout") ?: 300,
                        min = 1,
                        max = 3600,
                        onSave = { v -> vm.updateRuntimeConfig(mapOf("tools.cli_apps.install_timeout" to JsonPrimitive(v))) },
                    )
                    GroupHairline()
                    SettingsNumericActionRow(
                        label = strings.rawText("settings.runtimeConfig.fields.tools_cli_apps_run_timeout.label"),
                        help = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_cli_apps_run_timeout.help")),
                        currentValue = settings?.runtimeInt("tools.cli_apps.run_timeout") ?: 120,
                        min = 1,
                        max = 600,
                        onSave = { v -> vm.updateRuntimeConfig(mapOf("tools.cli_apps.run_timeout" to JsonPrimitive(v))) },
                    )
                    GroupHairline()
                    SettingsNumericActionRow(
                        label = strings.rawText("settings.runtimeConfig.fields.tools_cli_apps_catalog_ttl_seconds.label"),
                        help = shortHelp(strings.rawText("settings.runtimeConfig.fields.tools_cli_apps_catalog_ttl_seconds.help")),
                        currentValue = settings?.runtimeInt("tools.cli_apps.catalog_ttl_seconds") ?: 3600,
                        min = 60,
                        max = 86400,
                        onSave = { v -> vm.updateRuntimeConfig(mapOf("tools.cli_apps.catalog_ttl_seconds" to JsonPrimitive(v))) },
                    )
                }
            }
        }

        // 7. Gateway Config
        SettingsHighlightBox(highlighted = highlightedKey?.startsWith("runtime-gateway.") == true) {
            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                SettingsSectionTitle(title = strings.rawText("settings.runtimeConfig.groups.gateway.title"))
                SurfaceGroup {
                    Box(modifier = Modifier.padding(16.dp)) {
                        SettingsTextSaveRow(
                            label = strings.rawText("settings.runtimeConfig.fields.gateway_host.label"),
                            help = shortHelp(strings.rawText("settings.runtimeConfig.fields.gateway_host.help")),
                            value = gatewayHostDraft,
                            onValueChange = { gatewayHostDraft = it },
                            placeholder = "127.0.0.1",
                            onSave = { vm.updateRuntimeConfig(mapOf("gateway.host" to JsonPrimitive(gatewayHostDraft.trim()))) },
                        )
                    }
                    GroupHairline()
                    SettingsNumericActionRow(
                        label = strings.rawText("settings.runtimeConfig.fields.gateway_port.label"),
                        help = shortHelp(strings.rawText("settings.runtimeConfig.fields.gateway_port.help")),
                        currentValue = gatewayPort,
                        min = 1,
                        max = 65535,
                        onSave = { v -> vm.updateRuntimeConfig(mapOf("gateway.port" to JsonPrimitive(v))) },
                    )
                    GroupHairline()
                    Column(
                        modifier = Modifier.padding(16.dp),
                        verticalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text(
                            text = strings.rawText("settings.runtimeConfig.fields.gateway_restart_mode.label"),
                            color = colors.ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        SegmentedTrack(
                            options = listOf(
                                "auto" to strings.rawText("settings.runtimeConfig.auto"),
                                "exec" to "exec",
                                "spawn" to "spawn",
                                "exit" to "exit",
                            ),
                            selected = restartMode,
                            onSelect = { m -> vm.updateRuntimeConfig(mapOf("gateway.restart_mode" to JsonPrimitive(m))) },
                        )
                        Text(
                            text = shortHelp(strings.rawText("settings.runtimeConfig.fields.gateway_restart_mode.help")),
                            color = colors.muted,
                            fontSize = 12.sp,
                        )
                    }
                }
            }
        }
    }

    if (confirmDisableSandbox) {
        AlertDialog(
            onDismissRequest = { confirmDisableSandbox = false },
            containerColor = colors.surface,
            titleContentColor = colors.ink,
            textContentColor = colors.muted,
            title = { Text(strings.rawText("settings.sandbox.disableTitle")) },
            text = { Text(strings.rawText("settings.sandbox.disableHelp")) },
            confirmButton = {
                TextButton(
                    onClick = {
                        confirmDisableSandbox = false
                        vm.updateRuntimeConfig(mapOf("tools.exec.sandbox" to JsonPrimitive("")))
                    },
                ) {
                    Text(strings.rawText("settings.sandbox.disable"), color = colors.danger, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmDisableSandbox = false }) {
                    Text(strings.rawText("settings.sandbox.keep"), color = colors.ink)
                }
            },
        )
    }
}

// ==================== About (`AboutContent`) ====================

@Composable
private fun AboutContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val uriHandler = LocalUriHandler.current
    val settings = uiState.admin.settings
    val versionInfo = settings?.versionInfo
    val versionCheck = uiState.admin.versionCheck
    val checking = uiState.admin.checkingVersion
    val releaseStatus = versionCheck?.releaseStatus
    val updateAvailable = versionCheck?.updateAvailable
    val docsUrl = settings?.docs?.baseUrl?.ifBlank { null } ?: "https://nanobot.wiki/"
    val reportUrl = remember(settings) { buildReportIssueUrl(settings) }

    LaunchedEffect(Unit) {
        if (uiState.admin.versionCheck == null && !uiState.admin.checkingVersion) {
            vm.checkForUpdates()
        }
    }

    Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
        // Brand hero header
        Column(
            modifier = Modifier.fillMaxWidth().padding(vertical = 8.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            NanobotBrandMark(size = 54.dp)
            Text(
                text = strings.appName,
                color = colors.ink,
                fontSize = 20.sp,
                fontWeight = FontWeight.SemiBold,
            )
        }

        // Version & Updates Card
        SurfaceGroup {
            Column(
                modifier = Modifier.padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(
                        modifier = Modifier.weight(1f),
                        verticalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        Text(
                            text = strings.aboutVersionTitle,
                            color = colors.ink,
                            fontSize = 14.5.sp,
                            fontWeight = FontWeight.Medium,
                        )
                        val formattedVer = versionInfo?.formatted?.ifBlank { null }
                            ?: releaseStatus?.currentVersion?.takeIf { it.isNotBlank() }?.let { "v$it" }
                            ?: "—"
                        val fullCommit = versionInfo?.commit?.trim()?.takeIf { it.isNotEmpty() }
                        Text(
                            text = formattedVer,
                            color = if (fullCommit != null) colors.brand else colors.muted,
                            fontSize = 13.sp,
                            fontFamily = FontFamily.Monospace,
                            modifier = if (fullCommit != null) {
                                Modifier.clickable {
                                    runCatching { uriHandler.openUri("https://github.com/HKUDS/nanobot/commit/$fullCommit") }
                                }
                            } else Modifier,
                        )
                    }
                    SettingsCompactButton(
                        label = if (checking) strings.rawText("settings.about.checking") else strings.checkForUpdates,
                        primary = false,
                        enabled = !checking,
                        onClick = { vm.checkForUpdates() },
                    )
                }

                if (updateAvailable != null) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(colors.brand.copy(alpha = 0.12f))
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            ToneBadge(
                                label = strings.updateAvailableLabel(updateAvailable.latestVersion),
                                tone = BadgeTone.BRAND,
                            )
                            val notesUrl = updateAvailable.releaseUrl?.ifBlank { null } ?: updateAvailable.pypiUrl?.ifBlank { null }
                            if (!notesUrl.isNullOrBlank()) {
                                Text(
                                    text = strings.rawText("updates.channel.releaseNotes"),
                                    color = colors.brand,
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    modifier = Modifier.clickable { runCatching { uriHandler.openUri(notesUrl) } },
                                )
                            }
                        }
                        Text(
                            text = strings.rawText("settings.about.updateInstructions"),
                            color = colors.muted,
                            fontSize = 12.sp,
                            lineHeight = 17.sp,
                        )
                    }
                } else if (versionCheck != null) {
                    val stateKey = releaseStatus?.state?.takeIf { it != "current" }?.let { "updates.channel.$it" }
                    if (stateKey != null && strings.hasKey(stateKey)) {
                        Text(
                            text = strings.rawText(stateKey),
                            color = colors.muted,
                            fontSize = 12.5.sp,
                            lineHeight = 17.sp,
                        )
                    } else {
                        ToneBadge(label = strings.upToDate, tone = BadgeTone.SUCCESS)
                    }
                }

                if (releaseStatus != null) {
                    HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.5f))
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(
                                text = strings.rawText("updates.channel.receivePreview"),
                                color = colors.ink,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.Medium,
                            )
                            Text(
                                text = strings.rawText("updates.channel.hint"),
                                color = colors.muted,
                                fontSize = 12.sp,
                            )
                        }
                        WebSwitch(
                            checked = releaseStatus.channel == "preview",
                            enabled = versionCheck.canChangeChannel && uiState.admin.busyKey == null,
                            onCheckedChange = { wantPreview ->
                                vm.setUpdateChannel(
                                    channel = if (wantPreview) "preview" else "stable",
                                    revision = releaseStatus.revision,
                                )
                            },
                        )
                    }
                }
            }
        }

        // Links Card
        SurfaceGroup {
            SettingsNavRow(
                icon = Icons.Outlined.Code,
                title = strings.sourceCode,
                trailingIcon = Icons.AutoMirrored.Rounded.OpenInNew,
                onClick = { runCatching { uriHandler.openUri("https://github.com/HKUDS/nanobot") } },
            )
            GroupHairline()
            SettingsNavRow(
                icon = Icons.Outlined.MenuBook,
                title = strings.documentation,
                trailingIcon = Icons.AutoMirrored.Rounded.OpenInNew,
                onClick = { runCatching { uriHandler.openUri(docsUrl) } },
            )
            GroupHairline()
            SettingsNavRow(
                icon = Icons.Outlined.BugReport,
                title = strings.reportIssue,
                trailingIcon = Icons.AutoMirrored.Rounded.OpenInNew,
                onClick = { runCatching { uriHandler.openUri(reportUrl) } },
            )
        }

        // Active Gateway Switch Card
        SurfaceGroup {
            SettingsNavRow(
                icon = Icons.Outlined.Hub,
                title = strings.switchHost,
                subtitle = uiState.activeProfile?.let { "${it.name} · ${it.baseUrl}" },
                onClick = { vm.openGatewayManager(true) },
            )
        }
    }
}

// ==================== Shared Settings UI Primitives & Helpers ====================

@Composable
private fun SettingsHighlightBox(
    highlighted: Boolean,
    content: @Composable () -> Unit,
) {
    val colors = NanobotTheme.colors
    Box(
        modifier = if (highlighted) {
            Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(22.dp))
                .border(1.5.dp, colors.brand, RoundedCornerShape(22.dp))
        } else Modifier.fillMaxWidth(),
    ) {
        content()
    }
}

@Composable
private fun SettingsNavRow(
    icon: ImageVector,
    leadingSlot: (@Composable () -> Unit)? = null,
    title: String,
    subtitle: String? = null,
    trailingIcon: ImageVector = Icons.Rounded.ChevronRight,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        if (leadingSlot != null) leadingSlot() else SettingsIconBox(icon = icon)
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = title,
                color = colors.ink,
                fontSize = 14.5.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    color = colors.muted,
                    fontSize = 12.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        Icon(
            imageVector = trailingIcon,
            contentDescription = null,
            tint = colors.muted.copy(alpha = 0.78f),
            modifier = Modifier.size(18.dp),
        )
    }
}

@Composable
private fun SettingsToggleRow(
    icon: ImageVector,
    title: String,
    subtitle: String? = null,
    checked: Boolean,
    enabled: Boolean = true,
    onCheckedChange: (Boolean) -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .alpha(if (enabled) 1f else 0.55f)
            .clickable(enabled = enabled) { onCheckedChange(!checked) }
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SettingsIconBox(icon = icon)
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(
                text = title,
                color = colors.ink,
                fontSize = 14.5.sp,
                fontWeight = FontWeight.Medium,
            )
            if (!subtitle.isNullOrBlank()) {
                Text(
                    text = subtitle,
                    color = colors.muted,
                    fontSize = 12.sp,
                    lineHeight = 16.sp,
                )
            }
        }
        WebSwitch(checked = checked, enabled = enabled, onCheckedChange = onCheckedChange)
    }
}

@Composable
private fun CopyableInfoRow(
    icon: ImageVector,
    title: String,
    value: String,
    onCopy: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onCopy)
            .padding(horizontal = 16.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SettingsIconBox(icon = icon)
        Column(
            modifier = Modifier.weight(1f),
            verticalArrangement = Arrangement.spacedBy(2.dp),
        ) {
            Text(text = title, color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
            Text(
                text = value,
                color = colors.muted,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }
        Icon(
            imageVector = Icons.Rounded.ContentCopy,
            contentDescription = strings.rawText("settings.actions.copyPath"),
            tint = colors.muted,
            modifier = Modifier.size(16.dp),
        )
    }
}

@Composable
private fun SettingsCompactButton(
    label: String,
    primary: Boolean,
    modifier: Modifier = Modifier,
    danger: Boolean = false,
    enabled: Boolean = true,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val bg = when {
        danger -> colors.dangerContainer
        primary -> colors.primaryButton
        else -> colors.secondary
    }
    val fg = when {
        danger -> colors.danger
        primary -> colors.onPrimaryButton
        else -> colors.ink
    }
    Box(
        modifier = modifier
            .height(36.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(bg.copy(alpha = if (enabled) 1f else 0.45f))
            .clickable(enabled = enabled, onClick = onClick)
            .padding(horizontal = 14.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(
            text = label,
            color = fg.copy(alpha = if (enabled) 1f else 0.65f),
            fontSize = 13.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
    }
}

@Composable
private fun SettingsRawTextField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
    singleLine: Boolean = true,
    keyboardType: KeyboardType = KeyboardType.Text,
    visualTransformation: VisualTransformation = VisualTransformation.None,
    trailing: (@Composable () -> Unit)? = null,
) {
    val colors = NanobotTheme.colors
    val shape = RoundedCornerShape(11.dp)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .then(if (singleLine) Modifier.height(40.dp) else Modifier.heightIn(min = 72.dp))
            .clip(shape)
            .background(colors.inset)
            .border(0.5.dp, colors.hairline.copy(alpha = 0.6f), shape)
            .padding(horizontal = 12.dp, vertical = if (singleLine) 0.dp else 10.dp),
        verticalAlignment = if (singleLine) Alignment.CenterVertically else Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(modifier = Modifier.weight(1f), contentAlignment = if (singleLine) Alignment.CenterStart else Alignment.TopStart) {
            if (value.isEmpty() && placeholder.isNotBlank()) {
                Text(
                    text = placeholder,
                    color = colors.muted.copy(alpha = 0.72f),
                    fontSize = 13.5.sp,
                    maxLines = if (singleLine) 1 else 3,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                singleLine = singleLine,
                keyboardOptions = KeyboardOptions(keyboardType = keyboardType),
                visualTransformation = visualTransformation,
                textStyle = TextStyle(color = colors.ink, fontSize = 13.5.sp),
                cursorBrush = SolidColor(colors.ink),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (trailing != null) trailing()
    }
}

@Composable
private fun SettingsTextFieldRow(
    label: String,
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String = "",
    helper: String? = null,
    singleLine: Boolean = true,
    keyboardType: KeyboardType = KeyboardType.Text,
) {
    val colors = NanobotTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        Text(text = label, color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
        SettingsRawTextField(
            value = value,
            onValueChange = onValueChange,
            placeholder = placeholder,
            singleLine = singleLine,
            keyboardType = keyboardType,
        )
        if (!helper.isNullOrBlank()) {
            Text(text = helper, color = colors.muted, fontSize = 11.5.sp, lineHeight = 16.sp)
        }
    }
}

@Composable
private fun SettingsSecretFieldRow(
    label: String?,
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    helper: String? = null,
    revealed: Boolean,
    onToggleReveal: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    Column(verticalArrangement = Arrangement.spacedBy(5.dp)) {
        if (!label.isNullOrBlank()) {
            Text(text = label, color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
        }
        SettingsRawTextField(
            value = value,
            onValueChange = onValueChange,
            placeholder = placeholder,
            visualTransformation = if (revealed) VisualTransformation.None else PasswordVisualTransformation(),
            trailing = {
                Icon(
                    imageVector = if (revealed) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                    contentDescription = if (revealed) strings.rawText("settings.byok.hideApiKey") else strings.rawText("settings.byok.showApiKey"),
                    tint = colors.muted,
                    modifier = Modifier
                        .size(18.dp)
                        .clickable(onClick = onToggleReveal),
                )
            },
        )
        if (!helper.isNullOrBlank()) {
            Text(text = helper, color = colors.muted, fontSize = 11.5.sp, lineHeight = 16.sp)
        }
    }
}

@Composable
private fun SettingsNumericActionRow(
    label: String,
    help: String,
    currentValue: Int,
    min: Int,
    max: Int?,
    onSave: (Int) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var draft by remember(currentValue) { mutableStateOf(currentValue.toString()) }
    var err by remember { mutableStateOf<String?>(null) }
    val dirty = draft.trim() != currentValue.toString()

    Column(
        modifier = Modifier.padding(horizontal = 16.dp, vertical = 12.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(text = label, color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                Text(text = help, color = colors.muted, fontSize = 11.5.sp, lineHeight = 16.sp)
            }
            SettingsRawTextField(
                value = draft,
                onValueChange = { draft = it.filter { ch -> ch.isDigit() }; err = null },
                placeholder = "$currentValue",
                keyboardType = KeyboardType.Number,
                modifier = Modifier.width(86.dp),
            )
            if (dirty) {
                SettingsCompactButton(
                    label = strings.save,
                    primary = true,
                    onClick = {
                        val parsed = draft.toIntOrNull()
                        val valid = parsed != null && parsed >= min && (max == null || parsed <= max)
                        if (!valid) {
                            err = if (max != null) {
                                strings.rawText("settings.runtimeConfig.numberRangeError", "min" to "$min", "max" to "$max")
                            } else {
                                strings.rawText("settings.runtimeConfig.numberMinError", "min" to "$min")
                            }
                        } else {
                            err = null
                            onSave(parsed!!)
                        }
                    },
                )
            }
        }
        if (!err.isNullOrBlank()) {
            Text(text = err!!, color = colors.danger, fontSize = 11.5.sp)
        }
    }
}

@Composable
private fun SettingsTextSaveRow(
    label: String,
    help: String,
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    onSave: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Text(text = label, color = colors.ink, fontSize = 13.5.sp, fontWeight = FontWeight.Medium)
        Text(text = help, color = colors.muted, fontSize = 11.5.sp, lineHeight = 16.sp)
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            SettingsRawTextField(
                value = value,
                onValueChange = onValueChange,
                placeholder = placeholder,
                modifier = Modifier.weight(1f),
            )
            SettingsCompactButton(label = strings.save, primary = true, onClick = onSave)
        }
    }
}

@Composable
private fun SettingsListEditorRow(
    label: String,
    help: String,
    values: List<String>,
    onSave: (List<String>) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val initialText = remember(values) { values.joinToString("\n") }
    var draft by remember(initialText) { mutableStateOf(initialText) }
    val dirty = draft != initialText

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(text = label, color = colors.ink, fontSize = 13.5.sp, fontWeight = FontWeight.Medium)
            if (dirty) {
                SettingsCompactButton(
                    label = strings.save,
                    primary = true,
                    onClick = {
                        val cleaned = draft.lines().map { it.trim() }.filter { it.isNotEmpty() }
                        onSave(cleaned)
                    },
                )
            }
        }
        Text(text = help, color = colors.muted, fontSize = 11.5.sp, lineHeight = 16.sp)
        SettingsRawTextField(
            value = draft,
            onValueChange = { draft = it },
            placeholder = strings.rawText("settings.runtimeConfig.none"),
            singleLine = false,
        )
    }
}

@Composable
private fun SettingsCollapsibleSection(
    title: String,
    expanded: Boolean,
    onToggle: () -> Unit,
    content: @Composable () -> Unit,
) {
    val colors = NanobotTheme.colors
    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .clickable(onClick = onToggle)
                .padding(vertical = 6.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = title,
                color = colors.muted,
                fontSize = 13.sp,
                fontWeight = FontWeight.Medium,
            )
            Icon(
                imageVector = if (expanded) Icons.Rounded.KeyboardArrowUp else Icons.Rounded.KeyboardArrowDown,
                contentDescription = null,
                tint = colors.muted,
                modifier = Modifier.size(18.dp),
            )
        }
        AnimatedVisibility(visible = expanded) {
            content()
        }
    }
}

private fun shortHelp(raw: String): String = raw.substringBefore("\n\n").trim()

private fun formatJsonStringMap(map: Map<String, String>?): String {
    if (map.isNullOrEmpty()) return ""
    val obj = JsonObject(map.mapValues { JsonPrimitive(it.value) })
    return obj.toString()
}

private fun parseJsonObjectField(raw: String): Pair<JsonObject?, String?> {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null to null
    return runCatching {
        val parsed = ProtocolJson.parseToJsonElement(trimmed)
        if (parsed is JsonObject) parsed to null else null to "invalid"
    }.getOrElse { null to "invalid" }
}

private fun splitProxyUrl(raw: String): Triple<String, String, String> {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return Triple("", "", "")
    return runCatching {
        val uri = URI(trimmed)
        val userInfo = uri.rawUserInfo ?: return@runCatching Triple(trimmed, "", "")
        val parts = userInfo.split(":", limit = 2)
        val user = URLDecoder.decode(parts[0], "UTF-8")
        val pass = if (parts.size > 1) URLDecoder.decode(parts[1], "UTF-8") else ""
        val clean = URI(uri.scheme, null, uri.host, uri.port, uri.path, uri.query, uri.fragment).toString()
        Triple(clean, user, pass)
    }.getOrDefault(Triple(trimmed, "", ""))
}

private fun composeProxyUrl(address: String, user: String, pass: String): String {
    val addr = address.trim()
    if (addr.isEmpty()) return ""
    val u = user.trim()
    val p = pass.trim()
    if (u.isEmpty() && p.isEmpty()) return addr
    return runCatching {
        val uri = URI(addr)
        val encUser = URLEncoder.encode(u, "UTF-8")
        val encPass = URLEncoder.encode(p, "UTF-8")
        val auth = if (p.isNotEmpty()) "$encUser:$encPass" else encUser
        val scheme = uri.scheme ?: "http"
        val host = uri.host ?: return@runCatching addr
        val portPart = if (uri.port > 0) ":${uri.port}" else ""
        val pathPart = uri.rawPath.orEmpty()
        "$scheme://$auth@$host$portPart$pathPart"
    }.getOrDefault(addr)
}

private fun formatLocalizedDuration(seconds: Int, locale: Locale): String {
    val fmt = MeasureFormat.getInstance(locale, MeasureFormat.FormatWidth.SHORT)
    return when {
        seconds % 3600 == 0 && seconds > 0 -> fmt.format(Measure(seconds / 3600, MeasureUnit.HOUR))
        seconds % 60 == 0 && seconds > 0 -> fmt.format(Measure(seconds / 60, MeasureUnit.MINUTE))
        else -> fmt.format(Measure(seconds, MeasureUnit.SECOND))
    }
}

private fun formatDeviceLastSeen(epochSec: Long, locale: Locale): String {
    if (epochSec <= 0L) return "—"
    return runCatching {
        val zdt = Instant.ofEpochSecond(epochSec).atZone(ZoneId.systemDefault())
        zdt.format(DateTimeFormatter.ofLocalizedDateTime(FormatStyle.SHORT).withLocale(locale))
    }.getOrDefault("—")
}

private fun buildReportIssueUrl(settings: SettingsPayloadWire?): String {
    val ver = settings?.versionInfo
    val env = settings?.environment
    val agent = settings?.parsedAgent()
    val params = listOfNotNull(
        "template=bug_report.yml",
        ver?.current?.takeIf { it.isNotBlank() }?.let { "version=${URLEncoder.encode(it, "UTF-8")}" },
        ver?.shortCommit?.let { "commit=${URLEncoder.encode(it, "UTF-8")}" },
        env?.os?.takeIf { it.isNotBlank() }?.let {
            val osStr = listOf(it, env.osVersion, env.architecture).filter { s -> s.isNotBlank() }.joinToString(" ")
            "os=${URLEncoder.encode(osStr, "UTF-8")}"
        },
        env?.pythonVersion?.takeIf { it.isNotBlank() }?.let { "python_version=${URLEncoder.encode(it, "UTF-8")}" },
        agent?.model?.takeIf { it.isNotBlank() }?.let { "model=${URLEncoder.encode(it, "UTF-8")}" },
        agent?.resolvedProvider?.takeIf { it.isNotBlank() }?.let { "provider=${URLEncoder.encode(it, "UTF-8")}" },
    )
    return "https://github.com/HKUDS/nanobot/issues/new?${params.joinToString("&")}"
}
