package ai.nanobot.android.ui.settings

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.state.SettingsSubpage
import ai.nanobot.android.ui.chrome.PopoverActionRow
import ai.nanobot.android.ui.chrome.TopBarPopoverMenu
import ai.nanobot.android.ui.chrome.WorkspaceTopBar
import ai.nanobot.core.design.*
import ai.nanobot.core.design.R as DesignR
import ai.nanobot.core.protocol.*
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.booleanOrNull
import kotlinx.serialization.json.contentOrNull
import kotlinx.serialization.json.jsonPrimitive
import java.text.NumberFormat

/**
 * Pixel-faithful Compose port of nanobot WebUI mobile Settings
 * (`webui-dark-settings-default.png`, `webui-dark-settings-dropdown.png`,
 *  `webui-dark-settings-appearance.png`, `webui-dark-03-settings.png`):
 * - Floating topbar: `[ 🐱 > 设置 ]` + circular `[ ← ]` + `[ ✎ | ··· ]`.
 * - Centered section dropdown (`总览 ⌄` / `外观 ⌄` / `模型 ⌄` / …) + clean right `🔍` search icon.
 * - Calm `22dp` `SurfaceGroup` cards, bold external `SettingsSectionTitle`s, `SettingsIconBox`es,
 *   and sleek `WebSwitch` toggles.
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
    var sectionMenuOpen by remember { mutableStateOf(false) }
    var searchOpen by remember { mutableStateOf(false) }
    var searchQuery by remember { mutableStateOf("") }

    LaunchedEffect(Unit) {
        vm.refreshSettingsAll()
    }

    val sections: List<Triple<SettingsSubpage, ImageVector, String>> = listOf(
        Triple(SettingsSubpage.HOME, Icons.Outlined.Dashboard, strings.overviewLabel),
        Triple(SettingsSubpage.USAGE, Icons.Outlined.ShowChart, strings.tokenUsage),
        Triple(SettingsSubpage.APPEARANCE, Icons.Outlined.Palette, strings.appearance),
        Triple(SettingsSubpage.NOTIFICATIONS, Icons.Outlined.Notifications, strings.notifications),
        Triple(SettingsSubpage.MODELS, Icons.Outlined.Layers, strings.modelsAndProviders),
        Triple(SettingsSubpage.CAPABILITIES, Icons.Outlined.AutoAwesome, strings.capabilities),
        Triple(SettingsSubpage.MOBILE_DEVICES, Icons.Outlined.Smartphone, strings.mobileDevices),
        Triple(SettingsSubpage.SYSTEM, Icons.Outlined.Dns, strings.systemSettings),
        Triple(SettingsSubpage.ABOUT, Icons.Outlined.Info, strings.about),
    )
    val currentTitle = sections.firstOrNull { it.first == subpage }?.third ?: strings.overviewLabel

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
                // Exact WebUI Settings sub-header: centered `总览 ⌄` picker + right `🔍` icon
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
                                    .clickable { searchOpen = !searchOpen },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = if (searchOpen) Icons.Rounded.Close else Icons.Outlined.Search,
                                    contentDescription = null,
                                    tint = colors.ink.copy(alpha = 0.85f),
                                    modifier = Modifier.size(19.dp),
                                )
                            }
                        }

                        if (searchOpen) {
                            WebSearchField(
                                value = searchQuery,
                                onValueChange = { searchQuery = it },
                                placeholder = if (strings.isZh) "搜索设置…" else "Search settings…",
                            )
                            if (searchQuery.isNotBlank()) {
                                val needle = searchQuery.trim().lowercase()
                                val hits = sections.filter { it.third.lowercase().contains(needle) }
                                SurfaceGroup(cornerRadius = 18.dp) {
                                    if (hits.isEmpty()) {
                                        QuietEmptyState(title = strings.noMatches)
                                    } else {
                                        hits.forEachIndexed { idx, (dest, icon, label) ->
                                            if (idx > 0) GroupHairline()
                                            SettingsNavRow(icon = icon, title = label) {
                                                searchOpen = false
                                                searchQuery = ""
                                                vm.setSettingsSubpage(dest)
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                when (subpage) {
                    SettingsSubpage.HOME -> item(key = "home") { SettingsOverviewContent(uiState, vm) }
                    SettingsSubpage.APPEARANCE -> item(key = "appearance") { AppearanceContent(uiState, vm) }
                    SettingsSubpage.USAGE -> item(key = "usage") { UsageContent(uiState) }
                    SettingsSubpage.NOTIFICATIONS -> item(key = "notifications") { NotificationsContent(uiState, vm, onSendTestNotification) }
                    SettingsSubpage.MODELS -> item(key = "models") { ModelsContent(uiState, vm) }
                    SettingsSubpage.CAPABILITIES -> item(key = "capabilities") { CapabilitiesContent(uiState, vm) }
                    SettingsSubpage.MOBILE_DEVICES -> item(key = "mobile") { MobileDevicesContent(uiState, vm) }
                    SettingsSubpage.SYSTEM -> item(key = "system") { SystemContent(uiState, vm) }
                    SettingsSubpage.ABOUT -> item(key = "about") { AboutContent(uiState, vm) }
                }
            }
        },
        overlay = {
            // In-window GPU Liquid Glass Settings section dropdown (`总览 ⌄`)
            LiquidGlassPopoverOverlay(
                expanded = sectionMenuOpen,
                onDismiss = { sectionMenuOpen = false },
                alignment = Alignment.TopCenter,
                topPadding = statusTop + 98.dp,
                width = 220.dp,
            ) {
                sections.forEach { (dest, icon, label) ->
                    PopoverActionRow(
                        icon = icon,
                        label = label,
                        selected = dest == subpage,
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

// ==================== Overview (Exact `webui-dark-settings-default.png`) ====================

@Composable
private fun SettingsOverviewContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val usage = uiState.admin.usage
    val settings = uiState.admin.settings
    val tokens30d = usage?.tokens30d ?: 0L

    Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
        // Hero Token Activity card (exact WebUI bordered 22dp card)
        SurfaceGroup(cornerRadius = 22.dp, bordered = true) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { vm.setSettingsSubpage(SettingsSubpage.USAGE) }
                    .padding(horizontal = 20.dp, vertical = 18.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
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
                            fontWeight = FontWeight.Medium,
                        )
                        Text(
                            text = if (strings.isZh) "近 30 天" else "Last 30d",
                            color = colors.muted,
                            fontSize = 12.5.sp,
                        )
                    }
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(2.dp),
                    ) {
                        Text(strings.viewDetails, color = colors.muted, fontSize = 13.sp)
                        Icon(Icons.Rounded.ChevronRight, null, tint = colors.muted, modifier = Modifier.size(16.dp))
                    }
                }

                Text(
                    text = formatCompactTokens(tokens30d),
                    color = colors.ink,
                    fontSize = 30.sp,
                    fontWeight = FontWeight.Bold,
                )

                Text(
                    text = if (tokens30d == 0L) {
                        if (strings.isZh) "近 30 天暂无 Token 用量。" else "No token usage in the last 30 days."
                    } else {
                        "${NumberFormat.getIntegerInstance().format(usage?.requests30d ?: 0L)} ${strings.requests30d}"
                    },
                    color = colors.muted,
                    fontSize = 13.5.sp,
                )
            }
        }

        // AI section
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            SettingsSectionTitle(title = strings.aiAndCapabilities)
            SurfaceGroup(cornerRadius = 22.dp) {
                val activeModel = uiState.defaultModelName?.substringAfterLast("/")
                    ?: settings?.modelPresets?.firstOrNull()?.name
                SettingsNavRow(
                    icon = Icons.Outlined.Layers,
                    title = if (strings.isZh) "当前模型" else "Current model",
                    trailingText = activeModel ?: if (strings.isZh) "未配置" else "Not configured",
                    onClick = { vm.setSettingsSubpage(SettingsSubpage.MODELS) },
                )
            }
        }

        // Capabilities section
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            SettingsSectionTitle(title = strings.capabilities)
            SurfaceGroup(cornerRadius = 22.dp) {
                val searchEnabled = settings?.webSearch?.get("enabled")?.jsonPrimitive?.booleanOrNull == true
                val imgEnabled = settings?.imageGeneration?.get("enabled")?.jsonPrimitive?.booleanOrNull == true
                val audioEnabled = settings?.transcription?.get("enabled")?.jsonPrimitive?.booleanOrNull == true
                SettingsNavRow(
                    icon = Icons.Outlined.TravelExplore,
                    title = if (strings.isZh) "网络搜索" else "Web search",
                    trailingText = if (searchEnabled) strings.enabled else strings.disabled,
                    onClick = { vm.setSettingsSubpage(SettingsSubpage.CAPABILITIES) },
                )
                SettingsNavRow(
                    icon = Icons.Outlined.Image,
                    title = if (strings.isZh) "图片生成" else "Image generation",
                    trailingText = if (imgEnabled) strings.enabled else strings.disabled,
                    onClick = { vm.setSettingsSubpage(SettingsSubpage.CAPABILITIES) },
                )
                SettingsNavRow(
                    icon = Icons.Outlined.MicNone,
                    title = if (strings.isZh) "语音转写" else "Transcription",
                    trailingText = if (audioEnabled) strings.enabled else strings.disabled,
                    onClick = { vm.setSettingsSubpage(SettingsSubpage.CAPABILITIES) },
                )
            }
        }

        // Appearance & Devices quick shortcuts
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            SettingsSectionTitle(title = strings.personalization)
            SurfaceGroup(cornerRadius = 22.dp) {
                SettingsNavRow(
                    icon = Icons.Outlined.Palette,
                    title = strings.appearance,
                    trailingText = when (uiState.preferences.themeStyle) {
                        "paper" -> strings.stylePaper
                        "sunset" -> strings.styleSunset
                        else -> strings.stylePlain
                    },
                    onClick = { vm.setSettingsSubpage(SettingsSubpage.APPEARANCE) },
                )
                SettingsNavRow(
                    icon = Icons.Outlined.Smartphone,
                    title = strings.mobileDevices,
                    trailingText = strings.activeDevices(uiState.admin.mobileDevices?.devices?.count { it.revokedAt == null } ?: 0),
                    onClick = { vm.setSettingsSubpage(SettingsSubpage.MOBILE_DEVICES) },
                )
                SettingsNavRow(
                    icon = Icons.Outlined.Dns,
                    title = strings.gateways,
                    trailingText = uiState.activeProfile?.name,
                    onClick = { vm.openGatewayManager(true) },
                )
            }
        }
    }
}

// ==================== Appearance (Exact `webui-dark-settings-appearance.png`) ====================

@Composable
private fun AppearanceContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val prefs = uiState.preferences

    Column(verticalArrangement = Arrangement.spacedBy(20.dp)) {
        // 1. Theme mode: 3 visual mini-UI window cards side-by-side!
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            SettingsSectionTitle(title = strings.themeMode)
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                ThemePreviewCard(
                    mode = "system",
                    label = strings.themeSystem,
                    selected = prefs.themeMode == "system",
                    onClick = { vm.updatePreferences { it.copy(themeMode = "system") } },
                    modifier = Modifier.weight(1f),
                )
                ThemePreviewCard(
                    mode = "light",
                    label = strings.themeLight,
                    selected = prefs.themeMode == "light",
                    onClick = { vm.updatePreferences { it.copy(themeMode = "light") } },
                    modifier = Modifier.weight(1f),
                )
                ThemePreviewCard(
                    mode = "dark",
                    label = strings.themeDark,
                    selected = prefs.themeMode == "dark",
                    onClick = { vm.updatePreferences { it.copy(themeMode = "dark") } },
                    modifier = Modifier.weight(1f),
                )
            }
        }

        // 2. Theme style: 2x2 visual artwork cards (Default / Paper / Sunset / Language)
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            SettingsSectionTitle(title = strings.themeStyle)
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                StylePreviewCard(
                    styleKey = "plain",
                    label = strings.stylePlain,
                    selected = prefs.themeStyle == "plain",
                    onClick = { vm.updatePreferences { it.copy(themeStyle = "plain") } },
                    modifier = Modifier.weight(1f),
                )
                StylePreviewCard(
                    styleKey = "paper",
                    label = strings.stylePaper,
                    selected = prefs.themeStyle == "paper",
                    onClick = { vm.updatePreferences { it.copy(themeStyle = "paper") } },
                    modifier = Modifier.weight(1f),
                )
            }
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                StylePreviewCard(
                    styleKey = "sunset",
                    label = strings.styleSunset,
                    selected = prefs.themeStyle == "sunset",
                    onClick = { vm.updatePreferences { it.copy(themeStyle = "sunset") } },
                    modifier = Modifier.weight(1f),
                )
                // Language quick tile matching WebUI 2x2 balance
                SurfaceGroup(
                    cornerRadius = 18.dp,
                    modifier = Modifier
                        .weight(1f)
                        .clickable { vm.toggleQuickLocale(strings.isZh) },
                ) {
                    Column(
                        modifier = Modifier.padding(10.dp),
                        verticalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(64.dp)
                                .clip(RoundedCornerShape(12.dp))
                                .background(colors.secondary.copy(alpha = 0.7f)),
                            contentAlignment = Alignment.Center,
                        ) {
                            Text(
                                text = if (strings.isZh) "中文 / EN" else "EN / 中文",
                                color = colors.ink,
                                fontSize = 14.sp,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 4.dp, vertical = 2.dp),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(strings.language, color = colors.ink, fontSize = 13.5.sp)
                            Text(if (strings.isZh) "简体中文" else "EN", color = colors.muted, fontSize = 12.sp)
                        }
                    }
                }
            }
        }

        // 3. Reading card (exact `webui-dark-settings-appearance.png` circular A | A | A + WebSwitch)
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            SettingsSectionTitle(title = if (strings.isZh) "阅读" else "Reading")
            SurfaceGroup(cornerRadius = 22.dp) {
                Column(
                    modifier = Modifier.padding(horizontal = 18.dp, vertical = 16.dp),
                    verticalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(strings.readingSize, color = colors.ink, fontSize = 14.5.sp)
                        Row(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(colors.secondary.copy(alpha = 0.75f))
                                .padding(4.dp),
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            listOf("small" to 13.sp, "standard" to 16.sp, "large" to 19.sp).forEach { (key, fontSize) ->
                                val selected = prefs.readingSize == key
                                Box(
                                    modifier = Modifier
                                        .size(38.dp)
                                        .clip(CircleShape)
                                        .background(if (selected) colors.glassActivePill else Color.Transparent)
                                        .clickable { vm.updatePreferences { it.copy(readingSize = key) } },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Text(
                                        text = "A",
                                        color = if (selected) colors.ink else colors.muted,
                                        fontSize = fontSize,
                                        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
                                    )
                                }
                            }
                        }
                    }

                    HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(strings.activityDetail, color = colors.ink, fontSize = 14.5.sp)
                        SegmentedTrack(
                            options = listOf("auto" to strings.activityAuto, "expanded" to strings.activityExpanded),
                            selected = prefs.activityMode,
                            onSelect = { m -> vm.updatePreferences { it.copy(activityMode = m) } },
                            compact = true,
                        )
                    }

                    HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))

                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(strings.codeWrap, color = colors.ink, fontSize = 14.5.sp)
                        WebSwitch(
                            checked = prefs.codeWrap,
                            onCheckedChange = { c -> vm.updatePreferences { it.copy(codeWrap = c) } },
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun ThemePreviewCard(
    mode: String,
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val shape = RoundedCornerShape(18.dp)
    val borderColor = if (selected) colors.ink.copy(alpha = 0.22f) else Color.Transparent
    val bgColor = if (selected) colors.secondary else colors.surface

    Column(
        modifier = modifier
            .clip(shape)
            .background(bgColor)
            .border(1.dp, borderColor, shape)
            .clickable(onClick = onClick)
            .padding(8.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Mini UI window preview matching `webui-dark-settings-appearance.png`
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(62.dp)
                .clip(RoundedCornerShape(11.dp))
                .border(0.5.dp, colors.hairline.copy(alpha = 0.6f), RoundedCornerShape(11.dp)),
        ) {
            Canvas(modifier = Modifier.fillMaxSize()) {
                val lightBg = Color(0xFFFFFFFF)
                val darkBg = Color(0xFF28282A)
                when (mode) {
                    "light" -> drawRect(lightBg)
                    "dark" -> drawRect(darkBg)
                    else -> {
                        drawRect(lightBg)
                        val split = Path().apply {
                            moveTo(size.width * 0.62f, 0f)
                            lineTo(size.width, 0f)
                            lineTo(size.width, size.height)
                            lineTo(size.width * 0.36f, size.height)
                            close()
                        }
                        drawPath(split, color = darkBg)
                    }
                }
                // Mini placeholder text lines
                val lineColor = if (mode == "dark") Color(0xFF525256) else Color(0xFFDCDCD9)
                drawRoundRect(
                    color = lineColor,
                    topLeft = Offset(size.width * 0.12f, size.height * 0.40f),
                    size = androidx.compose.ui.geometry.Size(size.width * 0.44f, 4.dp.toPx()),
                    cornerRadius = androidx.compose.ui.geometry.CornerRadius(4f, 4f),
                )
                drawRoundRect(
                    color = lineColor.copy(alpha = 0.65f),
                    topLeft = Offset(size.width * 0.12f, size.height * 0.56f),
                    size = androidx.compose.ui.geometry.Size(size.width * 0.62f, 3.dp.toPx()),
                    cornerRadius = androidx.compose.ui.geometry.CornerRadius(4f, 4f),
                )
                // Mini bottom composer bar
                drawRoundRect(
                    color = if (mode == "dark") Color(0xFF3E3E42) else Color(0xFFE9E7E4),
                    topLeft = Offset(size.width * 0.10f, size.height * 0.75f),
                    size = androidx.compose.ui.geometry.Size(size.width * 0.80f, 8.dp.toPx()),
                    cornerRadius = androidx.compose.ui.geometry.CornerRadius(10f, 10f),
                )
            }
            NanobotBrandMark(
                size = 12.dp,
                modifier = Modifier
                    .align(Alignment.TopStart)
                    .padding(start = 7.dp, top = 6.dp),
            )
            Icon(
                imageVector = if (mode == "light") Icons.Outlined.LightMode else Icons.Outlined.DarkMode,
                contentDescription = null,
                tint = if (mode == "light") colors.brand else Color(0xFFE4E4E7),
                modifier = Modifier
                    .align(Alignment.TopEnd)
                    .padding(end = 6.dp, top = 6.dp)
                    .size(11.dp),
            )
        }
        Text(
            text = label,
            color = colors.ink,
            fontSize = 12.5.sp,
            fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
            maxLines = 1,
            modifier = Modifier.padding(horizontal = 3.dp, vertical = 2.dp),
        )
    }
}

@Composable
private fun StylePreviewCard(
    styleKey: String,
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val shape = RoundedCornerShape(18.dp)
    val bgColor = if (selected) colors.secondary else colors.surface
    val borderColor = if (selected) colors.ink.copy(alpha = 0.22f) else Color.Transparent

    Column(
        modifier = modifier
            .clip(shape)
            .background(bgColor)
            .border(1.dp, borderColor, shape)
            .clickable(onClick = onClick)
            .padding(10.dp),
        verticalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(64.dp)
                .clip(RoundedCornerShape(12.dp)),
        ) {
            when (styleKey) {
                "plain" -> {
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .background(if (colors.isDark) Color(0xFF2E2E32) else Color(0xFFFFFFFF))
                            .border(0.5.dp, colors.hairline, RoundedCornerShape(12.dp)),
                    )
                }
                "paper" -> {
                    Canvas(modifier = Modifier.fillMaxSize()) {
                        drawRect(if (colors.isDark) Color(0xFF222328) else Color(0xFFF6F4EF))
                        drawRect(
                            brush = Brush.linearGradient(
                                colors = if (colors.isDark) {
                                    listOf(Color.Transparent, Color(0x28FFBE72), Color.Transparent)
                                } else {
                                    listOf(Color.Transparent, Color(0x88F7D19D), Color.Transparent)
                                },
                                start = Offset(0f, 0f),
                                end = Offset(size.width, size.height),
                            ),
                        )
                        val step = 10.dp.toPx()
                        val dotCol = if (colors.isDark) Color(0x22FFFFFF) else Color(0x2250320A)
                        var y = step / 2f
                        while (y < size.height) {
                            var x = step / 2f
                            while (x < size.width) {
                                drawCircle(dotCol, radius = 0.8.dp.toPx(), center = Offset(x, y))
                                x += step
                            }
                            y += step
                        }
                    }
                }
                "sunset" -> {
                    val resId = if (colors.isDark) DesignR.drawable.bg_sunset_dark else DesignR.drawable.bg_sunset_light
                    Image(
                        painter = painterResource(id = resId),
                        contentDescription = label,
                        contentScale = ContentScale.Crop,
                        modifier = Modifier.fillMaxSize(),
                    )
                }
            }
        }
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 4.dp, vertical = 2.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Text(label, color = colors.ink, fontSize = 13.5.sp, fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal)
            if (selected) {
                Icon(Icons.Rounded.Check, contentDescription = null, tint = colors.ink, modifier = Modifier.size(16.dp))
            }
        }
    }
}

// ==================== Usage ====================

@Composable
private fun UsageContent(uiState: AppUiState) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val usage = uiState.admin.usage

    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        SurfaceGroup(cornerRadius = 22.dp, bordered = true) {
            Column(
                modifier = Modifier.padding(20.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Text(strings.tokens30d, color = colors.muted, fontSize = 13.sp)
                Text(
                    text = formatCompactTokens(usage?.tokens30d ?: 0L),
                    color = colors.ink,
                    fontSize = 32.sp,
                    fontWeight = FontWeight.Bold,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(16.dp),
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(strings.requests30d, color = colors.muted, fontSize = 12.sp)
                        Text("${usage?.requests30d ?: 0L}", color = colors.ink, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                    }
                    Column(modifier = Modifier.weight(1f)) {
                        Text(strings.streak, color = colors.muted, fontSize = 12.sp)
                        Text("${usage?.activeStreakDays ?: 0}d", color = colors.ink, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                    }
                    Column(modifier = Modifier.weight(1f)) {
                        Text("Cache", color = colors.muted, fontSize = 12.sp)
                        Text("${((usage?.cacheReadRate ?: 0.0) * 100).toInt()}%", color = colors.ink, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                    }
                }
            }
        }

        val providers = usage?.providers30d.orEmpty()
        if (providers.isNotEmpty()) {
            SettingsSectionTitle(title = strings.providers)
            SurfaceGroup(cornerRadius = 22.dp) {
                providers.forEachIndexed { idx, p ->
                    if (idx > 0) GroupHairline()
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 18.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        ProviderLogo(providerName = p.provider, size = 30.dp)
                        Column(modifier = Modifier.weight(1f)) {
                            Text(p.model?.ifBlank { null } ?: p.provider, color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                            Text("${p.requests} ${strings.requests30d}", color = colors.muted, fontSize = 12.sp)
                        }
                        Text(formatCompactTokens(p.totalTokens), color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                    }
                }
            }
        }
    }
}

// ==================== Notifications ====================

@Composable
private fun NotificationsContent(
    uiState: AppUiState,
    vm: AppViewModel,
    onSendTestNotification: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val prefs = uiState.preferences

    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        SurfaceGroup(cornerRadius = 22.dp) {
            SettingsToggleRow(strings.notifyEnable, prefs.notificationsEnabled) { v ->
                vm.updatePreferences { it.copy(notificationsEnabled = v) }
            }
            GroupHairline()
            SettingsToggleRow(strings.notifySound, prefs.notificationSound) { v ->
                vm.updatePreferences { it.copy(notificationSound = v) }
            }
            GroupHairline()
            SettingsToggleRow(strings.notifyPreview, prefs.notificationPreview) { v ->
                vm.updatePreferences { it.copy(notificationPreview = v) }
            }
        }
        Button(
            onClick = onSendTestNotification,
            shape = CircleShape,
            colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
            modifier = Modifier.fillMaxWidth().height(44.dp),
        ) {
            Text(strings.notifyTest, fontSize = 14.sp, fontWeight = FontWeight.Medium)
        }
    }
}

// ==================== Models & Providers (Exact `webui-dark-03-settings.png`) ====================

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ModelsContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val settings = uiState.admin.settings
    val presets = settings?.modelPresets.orEmpty()
    val providers = remember(settings) { settings?.parsedProviders().orEmpty() }

    var editingPreset by remember { mutableStateOf<ModelPresetWire?>(null) }
    var showAddPreset by remember { mutableStateOf(false) }
    var editingProvider by remember { mutableStateOf<ProviderSummaryWire?>(null) }

    Column(verticalArrangement = Arrangement.spacedBy(18.dp)) {
        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
            SettingsSectionTitle(title = strings.modelPresets)
            SurfaceGroup(cornerRadius = 22.dp) {
                // Exact WebUI "+ 新建预设" row (`webui-dark-03-settings.png`)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clickable { showAddPreset = true }
                        .padding(horizontal = 18.dp, vertical = 16.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(14.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(40.dp)
                            .clip(RoundedCornerShape(12.dp))
                            .border(1.dp, colors.hairline, RoundedCornerShape(12.dp)),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(Icons.Rounded.Add, null, tint = colors.muted, modifier = Modifier.size(20.dp))
                    }
                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                        Text(strings.addPreset, color = colors.ink, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                        Text(
                            if (strings.isZh) "保存模型和参数，方便下次选用" else "Save model and parameters for quick reuse",
                            color = colors.muted,
                            fontSize = 12.5.sp,
                        )
                    }
                    Icon(Icons.Rounded.ChevronRight, null, tint = colors.muted, modifier = Modifier.size(18.dp))
                }

                presets.forEach { preset ->
                    GroupHairline()
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { editingPreset = preset }
                            .padding(horizontal = 18.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        ProviderLogo(providerName = preset.provider, size = 34.dp)
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(preset.name, color = colors.ink, fontSize = 15.sp, fontWeight = FontWeight.Medium)
                            Text("${preset.provider} · ${preset.model}", color = colors.muted, fontSize = 12.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                        IconButton(onClick = { vm.deleteModelPreset(preset.name) }, modifier = Modifier.size(32.dp)) {
                            Icon(Icons.Outlined.Delete, null, tint = colors.muted, modifier = Modifier.size(17.dp))
                        }
                    }
                }
            }
        }

        if (providers.isNotEmpty()) {
            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                SettingsSectionTitle(title = strings.providers)
                SurfaceGroup(cornerRadius = 22.dp) {
                    providers.forEachIndexed { idx, prov ->
                        if (idx > 0) GroupHairline()
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clickable { editingProvider = prov }
                                .padding(horizontal = 18.dp, vertical = 14.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
                            ProviderLogo(providerName = prov.name, displayName = prov.resolvedLabel, size = 32.dp)
                            Text(prov.resolvedLabel, color = colors.ink, fontSize = 14.5.sp, fontWeight = FontWeight.Medium, modifier = Modifier.weight(1f))
                            Text(
                                text = if (prov.configured || prov.hasApiKey) strings.enabled else if (strings.isZh) "未配置" else "Not set",
                                color = if (prov.configured || prov.hasApiKey) colors.success else colors.muted,
                                fontSize = 12.5.sp,
                            )
                            Icon(Icons.Rounded.ChevronRight, null, tint = colors.muted, modifier = Modifier.size(17.dp))
                        }
                    }
                }
            }
        }
    }

    if (showAddPreset || editingPreset != null) {
        val init = editingPreset
        var name by remember(init) { mutableStateOf(init?.name.orEmpty()) }
        var provider by remember(init) { mutableStateOf(init?.provider.orEmpty().ifBlank { providers.firstOrNull()?.name.orEmpty() }) }
        var model by remember(init) { mutableStateOf(init?.model.orEmpty()) }
        var maxTokens by remember(init) { mutableStateOf(init?.maxTokens?.toString().orEmpty()) }
        var temp by remember(init) { mutableStateOf(init?.temperature?.toString().orEmpty()) }

        ModalBottomSheet(
            onDismissRequest = {
                showAddPreset = false
                editingPreset = null
            },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp)
                    .padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(strings.addPreset, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                OutlinedTextField(value = name, onValueChange = { name = it }, label = { Text("Name") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
                OutlinedTextField(value = provider, onValueChange = { provider = it }, label = { Text("Provider") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
                OutlinedTextField(value = model, onValueChange = { model = it }, label = { Text("Model ID") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
                Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                    OutlinedTextField(value = maxTokens, onValueChange = { maxTokens = it }, label = { Text("Max tokens") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.weight(1f))
                    OutlinedTextField(value = temp, onValueChange = { temp = it }, label = { Text("Temp") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.weight(1f))
                }
                Button(
                    onClick = {
                        vm.saveModelPreset(
                            originalName = init?.name,
                            name = name.trim(),
                            provider = provider.trim(),
                            model = model.trim(),
                            maxTokens = maxTokens.toIntOrNull(),
                            temperature = temp.toDoubleOrNull(),
                        )
                        showAddPreset = false
                        editingPreset = null
                    },
                    enabled = name.isNotBlank() && model.isNotBlank(),
                    shape = CircleShape,
                    colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                    modifier = Modifier.fillMaxWidth().height(44.dp),
                ) { Text(strings.save) }
            }
        }
    }

    editingProvider?.let { prov ->
        var apiKey by remember(prov.name) { mutableStateOf("") }
        var apiBase by remember(prov.name) { mutableStateOf(prov.apiBase.orEmpty()) }
        var useProxy by remember(prov.name) { mutableStateOf(prov.useProxy) }

        ModalBottomSheet(
            onDismissRequest = { editingProvider = null },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp)
                    .padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(prov.resolvedLabel, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                OutlinedTextField(value = apiKey, onValueChange = { apiKey = it }, label = { Text("API Key") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
                OutlinedTextField(value = apiBase, onValueChange = { apiBase = it }, label = { Text("API Base URL") }, singleLine = true, shape = RoundedCornerShape(12.dp), modifier = Modifier.fillMaxWidth())
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text("Use Proxy", color = colors.ink, fontSize = 14.sp)
                    WebSwitch(checked = useProxy, onCheckedChange = { useProxy = it })
                }
                Button(
                    onClick = {
                        vm.updateProvider(prov.name, apiKey.trim(), apiBase.trim(), useProxy)
                        editingProvider = null
                    },
                    shape = CircleShape,
                    colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                    modifier = Modifier.fillMaxWidth().height(44.dp),
                ) { Text(strings.save) }
            }
        }
    }
}

// ==================== Capabilities ====================

@Composable
private fun CapabilitiesContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val strings = LocalStrings.current
    val settings = uiState.admin.settings
    val searchOn = settings?.webSearch?.get("enabled")?.jsonPrimitive?.booleanOrNull == true
    val imgOn = settings?.imageGeneration?.get("enabled")?.jsonPrimitive?.booleanOrNull == true
    val audioOn = settings?.transcription?.get("enabled")?.jsonPrimitive?.booleanOrNull == true

    SurfaceGroup(cornerRadius = 22.dp) {
        SettingsToggleRow(if (strings.isZh) "网络搜索" else "Web Search", searchOn) { v ->
            vm.updateCapability("update_web_search", mapOf("enabled" to JsonPrimitive(v)))
        }
        GroupHairline()
        SettingsToggleRow(if (strings.isZh) "图片生成" else "Image Generation", imgOn) { v ->
            vm.updateCapability("update_image_generation", mapOf("enabled" to JsonPrimitive(v)))
        }
        GroupHairline()
        SettingsToggleRow(if (strings.isZh) "语音转写" else "Voice Transcription", audioOn) { v ->
            vm.updateCapability("update_transcription", mapOf("enabled" to JsonPrimitive(v)))
        }
    }
}

// ==================== Mobile Devices & LAN QR Pairing ====================

@Composable
private fun MobileDevicesContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val clipboard = LocalClipboardManager.current
    val snap = uiState.admin.mobileDevices
    val invite = uiState.admin.pairInvite

    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        SurfaceGroup(cornerRadius = 22.dp, bordered = true) {
            Column(
                modifier = Modifier.padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Column(modifier = Modifier.weight(1f)) {
                        Text(snap?.gatewayName?.ifBlank { null } ?: uiState.activeProfile?.name.orEmpty(), color = colors.ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                        Text(
                            snap?.lanUrls?.firstOrNull() ?: "${snap?.listeningHost.orEmpty()}:${snap?.listeningPort ?: 0}",
                            color = colors.muted,
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                    ToneBadge(
                        label = if (snap?.lanReachable == true) "LAN" else "Local",
                        tone = if (snap?.lanReachable == true) BadgeTone.SUCCESS else BadgeTone.WARNING,
                        dot = true,
                    )
                }

                if (invite != null) {
                    val qrText = invite.pairingUri.ifBlank { invite.pairingCode }
                    QrCodeCard(content = qrText, size = 196.dp)
                    Row(horizontalArrangement = Arrangement.spacedBy(10.dp)) {
                        OutlinedButton(
                            onClick = {
                                clipboard.setText(AnnotatedString(invite.pairingCode.ifBlank { qrText }))
                                vm.showToast(strings.copied, ToastTone.INFO)
                            },
                            shape = CircleShape,
                        ) {
                            Text(strings.copy, color = colors.ink, fontSize = 13.sp)
                        }
                        TextButton(onClick = { vm.clearPairInvite() }) {
                            Text(strings.dismiss, color = colors.muted, fontSize = 13.sp)
                        }
                    }
                } else {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Button(
                            onClick = { vm.startMobilePairingInvite() },
                            shape = CircleShape,
                            colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                            modifier = Modifier.weight(1f).height(42.dp),
                        ) {
                            Icon(Icons.Rounded.QrCode2, null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text(strings.pairAnotherDevice, fontSize = 13.5.sp)
                        }
                        if (snap?.lanReachable == false) {
                            OutlinedButton(
                                onClick = { vm.enableMobileLan() },
                                shape = CircleShape,
                                modifier = Modifier.height(42.dp),
                            ) {
                                Text(strings.enableLan, color = colors.ink, fontSize = 12.5.sp)
                            }
                        }
                    }
                }
            }
        }

        val devices = snap?.devices.orEmpty()
        SettingsSectionTitle(title = strings.mobileDevices)
        SurfaceGroup(cornerRadius = 22.dp) {
            if (devices.isEmpty()) {
                QuietEmptyState(title = strings.empty)
            } else {
                devices.forEachIndexed { idx, dev ->
                    if (idx > 0) GroupHairline()
                    val isRevoked = dev.revokedAt != null
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 18.dp, vertical = 14.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        SettingsIconBox(icon = Icons.Outlined.Smartphone)
                        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                            Text(dev.name.ifBlank { dev.model.ifBlank { dev.deviceId } }, color = colors.ink, fontSize = 14.5.sp, fontWeight = FontWeight.Medium)
                            Text("${dev.platform} · ${dev.deviceId.take(12)}", color = colors.muted, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
                        }
                        if (isRevoked) {
                            ToneBadge(strings.revoked, BadgeTone.NEUTRAL)
                        } else {
                            TextButton(onClick = { vm.revokeMobileDevice(dev.deviceId) }) {
                                Text(strings.revoke, color = colors.danger, fontSize = 12.5.sp)
                            }
                        }
                    }
                }
            }
        }
    }
}

// ==================== System & About ====================

@Composable
private fun SystemContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val runtime = uiState.admin.settings?.runtimeConfig ?: uiState.admin.settings?.runtime
    var proxyUrl by remember(runtime) {
        mutableStateOf(runtime?.get("proxy")?.jsonPrimitive?.contentOrNull.orEmpty())
    }

    Column(verticalArrangement = Arrangement.spacedBy(16.dp)) {
        SurfaceGroup(cornerRadius = 22.dp) {
            Column(
                modifier = Modifier.padding(18.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text(if (strings.isZh) "网络代理" else "HTTP Proxy", color = colors.ink, fontSize = 14.5.sp, fontWeight = FontWeight.Medium)
                OutlinedTextField(
                    value = proxyUrl,
                    onValueChange = { proxyUrl = it },
                    placeholder = { Text("http://127.0.0.1:7890", fontSize = 13.sp) },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                Button(
                    onClick = {
                        val map: Map<String, JsonElement> = mapOf("proxy" to JsonPrimitive(proxyUrl.trim()))
                        vm.updateRuntimeConfig(map)
                    },
                    shape = CircleShape,
                    colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                    modifier = Modifier.fillMaxWidth().height(42.dp),
                ) { Text(strings.save) }
            }
        }

        SurfaceGroup(cornerRadius = 22.dp) {
            SettingsNavRow(
                icon = Icons.Outlined.Dns,
                title = strings.gateways,
                trailingText = uiState.activeProfile?.name,
                onClick = { vm.openGatewayManager(true) },
            )
        }
    }
}

@Composable
private fun AboutContent(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    SurfaceGroup(cornerRadius = 22.dp) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(24.dp),
            horizontalAlignment = Alignment.CenterHorizontally,
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            NanobotBrandMark(size = 44.dp)
            Text("nanobot", color = colors.ink, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
            Text(
                text = uiState.admin.settings?.version ?: uiState.bootstrap?.terminal?.webui?.version ?: "Android Native Client",
                color = colors.muted,
                fontSize = 13.sp,
                fontFamily = FontFamily.Monospace,
            )
            Text(
                text = uiState.activeProfile?.baseUrl.orEmpty(),
                color = colors.muted.copy(alpha = 0.78f),
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
            )
            Spacer(Modifier.height(4.dp))
            OutlinedButton(
                onClick = { vm.openGatewayManager(true) },
                shape = CircleShape,
            ) {
                Text(strings.switchHost, color = colors.ink, fontSize = 13.sp)
            }
        }
    }
}

// ==================== Shared Settings Rows ====================

@Composable
private fun SettingsNavRow(
    icon: ImageVector,
    title: String,
    trailingText: String? = null,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        SettingsIconBox(icon = icon)
        Text(
            text = title,
            color = colors.ink,
            fontSize = 15.sp,
            fontWeight = FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (!trailingText.isNullOrBlank()) {
            Text(
                text = trailingText,
                color = colors.muted,
                fontSize = 13.5.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 120.dp),
            )
        }
        Icon(
            imageVector = Icons.Rounded.ChevronRight,
            contentDescription = null,
            tint = colors.muted.copy(alpha = 0.72f),
            modifier = Modifier.size(18.dp),
        )
    }
}

@Composable
private fun SettingsToggleRow(
    title: String,
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable { onCheckedChange(!checked) }
            .padding(horizontal = 18.dp, vertical = 15.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(title, color = colors.ink, fontSize = 15.sp)
        WebSwitch(checked = checked, onCheckedChange = onCheckedChange)
    }
}

private fun formatCompactTokens(n: Long): String = when {
    n >= 1_000_000L -> String.format("%.1fM", n / 1_000_000.0)
    n >= 1_000L -> String.format("%.1fK", n / 1_000.0)
    else -> n.toString()
}
