package ai.nanobot.android.ui.chrome

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.state.ExtensionsSection
import ai.nanobot.android.state.OverlaySurface
import ai.nanobot.android.state.RootTab
import ai.nanobot.core.design.*
import ai.nanobot.core.model.ConnectionStatus
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Pixel-faithful Compose port of `webui/src/components/session/WorkspaceTopBar.tsx` (mobile):
 * - Left floating capsule (`36dp` tall): `[ 🐱 ]` on Home, or `[ 🐱 > Surface/Topic ]` elsewhere,
 *   plus detached `36×36dp` circular `[ ← ]` Back-to-Chat button on management views.
 * - Right floating capsule (`36dp` tall): `[ TempChat | ··· ]` on Home/Blank Chat, or `[ ✎ | ··· ]`
 *   on Active Chat & management views, opening WebUI's exact frosted `···` dropdown popover.
 * - ZERO bottom tab bar clutter!
 */
@Composable
fun WorkspaceTopBar(
    uiState: AppUiState,
    vm: AppViewModel,
    breadcrumbLabel: String? = null,
    isHeroSurface: Boolean = false,
    showBackCapsule: Boolean = false,
    onBackCapsuleClick: (() -> Unit)? = null,
    onBreadcrumbClick: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var moreOpen by remember { mutableStateOf(false) }
    var surfaceMenuOpen by remember { mutableStateOf(false) }

    val statusDotColor: Color? = when (uiState.connectionStatus) {
        ConnectionStatus.OPEN -> null // Quiet when healthy — matches WebUI calm topbar
        ConnectionStatus.CONNECTING, ConnectionStatus.RECONNECTING -> colors.warning
        ConnectionStatus.OFFLINE, ConnectionStatus.REVOKED, ConnectionStatus.IDLE -> colors.danger
    }

    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()

    Box(modifier = modifier.fillMaxSize()) {
        // Subtle status-bar protective scrim on scrolling pages so system clock & icons stay crisp
        // while list content continues right under the floating Liquid Glass capsules below.
        if (!isHeroSurface) {
            Box(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .fillMaxWidth()
                    .height(statusTop + 14.dp)
                    .background(
                        Brush.verticalGradient(
                            0f to colors.canvas.copy(alpha = 0.94f),
                            0.65f to colors.canvas.copy(alpha = 0.72f),
                            1f to Color.Transparent,
                        ),
                    ),
            )
        }

        Row(
            modifier = Modifier
                .align(Alignment.TopCenter)
                .fillMaxWidth()
                .statusBarsPadding()
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            // Left: Brand cat capsule (+ breadcrumb label when on sub-surfaces or active chat) + Back orb
            Row(
                modifier = Modifier.weight(1f, fill = false),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                GlassSurface(
                    shape = CircleShape,
                    cornerRadiusDp = 19.dp,
                    style = LiquidGlassStyle.CAPSULE,
                    elevation = 8.dp,
                    modifier = Modifier.height(38.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .then(
                                if (breadcrumbLabel == null) Modifier.width(38.dp)
                                else Modifier.padding(start = 5.dp, end = 12.dp),
                            ),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = if (breadcrumbLabel == null) Arrangement.Center else Arrangement.spacedBy(2.dp),
                    ) {
                        Box(
                            modifier = Modifier
                                .size(30.dp)
                                .clip(CircleShape)
                                .clickable { vm.openHome() },
                            contentAlignment = Alignment.Center,
                        ) {
                            NanobotBrandMark(size = 21.dp)
                            if (statusDotColor != null) {
                                Box(
                                    modifier = Modifier
                                        .align(Alignment.BottomEnd)
                                        .offset(x = (-1).dp, y = (-1).dp)
                                        .size(7.dp)
                                        .clip(CircleShape)
                                        .background(statusDotColor),
                                )
                            }
                        }

                        if (!breadcrumbLabel.isNullOrBlank()) {
                            Icon(
                                imageVector = Icons.Rounded.ChevronRight,
                                contentDescription = null,
                                tint = colors.muted.copy(alpha = 0.72f),
                                modifier = Modifier
                                    .size(16.dp)
                                    .clip(CircleShape)
                                    .clickable {
                                        if (onBreadcrumbClick != null) onBreadcrumbClick()
                                        else {
                                            moreOpen = false
                                            surfaceMenuOpen = !surfaceMenuOpen
                                        }
                                    },
                            )
                            Text(
                                text = breadcrumbLabel,
                                color = colors.ink,
                                fontSize = 13.5.sp,
                                fontWeight = FontWeight.Medium,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier
                                    .widthIn(max = 156.dp)
                                    .clickable {
                                        if (onBreadcrumbClick != null) onBreadcrumbClick()
                                        else {
                                            moreOpen = false
                                            surfaceMenuOpen = !surfaceMenuOpen
                                        }
                                    }
                                    .padding(horizontal = 3.dp, vertical = 4.dp),
                            )
                        }
                    }
                }

                if (showBackCapsule) {
                    GlassSurface(
                        shape = CircleShape,
                        cornerRadiusDp = 19.dp,
                        style = LiquidGlassStyle.CAPSULE,
                        elevation = 8.dp,
                        onClick = { onBackCapsuleClick?.invoke() ?: vm.returnToHomeOrChat() },
                        modifier = Modifier.size(38.dp),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = null,
                            tint = colors.ink.copy(alpha = 0.88f),
                            modifier = Modifier.size(17.dp),
                        )
                    }
                }
            }

            Spacer(modifier = Modifier.width(8.dp))

            // Right: Dual action glass capsule ([TempChat / NewChat | More])
            GlassSurface(
                shape = CircleShape,
                cornerRadiusDp = 19.dp,
                style = LiquidGlassStyle.CAPSULE,
                elevation = 8.dp,
                modifier = Modifier.height(38.dp),
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 4.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    if (isHeroSurface) {
                        val isTemp = uiState.chat.isTemporary
                        Box(
                            modifier = Modifier
                                .size(30.dp)
                                .clip(CircleShape)
                                .background(if (isTemp) colors.brand.copy(alpha = 0.18f) else Color.Transparent)
                                .clickable { vm.toggleTemporaryChat() },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.ChatBubbleOutline,
                                contentDescription = strings.temporaryTopic,
                                tint = if (isTemp) colors.brand else colors.ink.copy(alpha = 0.78f),
                                modifier = Modifier.size(17.dp),
                            )
                            if (isTemp) {
                                Box(
                                    modifier = Modifier
                                        .align(Alignment.BottomCenter)
                                        .padding(bottom = 3.dp)
                                        .width(9.dp)
                                        .height(2.dp)
                                        .clip(CircleShape)
                                        .background(colors.ink),
                                )
                            }
                        }
                    } else {
                        Box(
                            modifier = Modifier
                                .size(30.dp)
                                .clip(CircleShape)
                                .clickable { vm.startBlankChat() },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.EditNote,
                                contentDescription = strings.newTopic,
                                tint = colors.ink.copy(alpha = 0.88f),
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }

                    Box(
                        modifier = Modifier
                            .size(30.dp)
                            .clip(CircleShape)
                            .background(if (moreOpen) colors.ink.copy(alpha = 0.12f) else Color.Transparent)
                            .clickable {
                                surfaceMenuOpen = false
                                moreOpen = !moreOpen
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.MoreHoriz,
                            contentDescription = "More",
                            tint = colors.ink.copy(alpha = 0.90f),
                            modifier = Modifier.size(18.dp),
                        )
                        if (uiState.admin.channelPairing.isNotEmpty()) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .offset(x = (-3).dp, y = 4.dp)
                                    .size(6.dp)
                                    .clip(CircleShape)
                                    .background(colors.brand),
                            )
                        }
                    }
                }
            }
        }

        // In-window GPU Liquid Glass Surface Switcher Popover
        LiquidGlassPopoverOverlay(
            expanded = surfaceMenuOpen,
            onDismiss = { surfaceMenuOpen = false },
            alignment = Alignment.TopStart,
            topPadding = statusTop + 54.dp,
            horizontalPadding = 12.dp,
            width = 196.dp,
        ) {
            val currentSurface = when {
                uiState.overlay == OverlaySurface.SETTINGS -> "settings"
                uiState.overlay == OverlaySurface.CHAT -> "chat"
                uiState.rootTab == RootTab.AUTOMATIONS -> "automations"
                uiState.rootTab == RootTab.APPS -> when (uiState.extensionsSection) {
                    ExtensionsSection.TOOLS -> "apps"
                    ExtensionsSection.SKILLS -> "skills"
                    ExtensionsSection.CHANNELS -> "channels"
                }
                else -> "overview"
            }
            SurfaceMenuEntry(strings.homeLabel, currentSurface == "overview") {
                surfaceMenuOpen = false
                vm.openHome()
            }
            SurfaceMenuEntry(strings.appsTitle, currentSurface == "apps") {
                surfaceMenuOpen = false
                vm.openExtensions(ExtensionsSection.TOOLS)
            }
            SurfaceMenuEntry(strings.skillsTab, currentSurface == "skills") {
                surfaceMenuOpen = false
                vm.openExtensions(ExtensionsSection.SKILLS)
            }
            SurfaceMenuEntry(strings.channelsTab, currentSurface == "channels") {
                surfaceMenuOpen = false
                vm.openExtensions(ExtensionsSection.CHANNELS)
            }
            SurfaceMenuEntry(strings.automationsTitle, currentSurface == "automations") {
                surfaceMenuOpen = false
                vm.selectRootTab(RootTab.AUTOMATIONS)
            }
            SurfaceMenuEntry(strings.settingsTitle, currentSurface == "settings") {
                surfaceMenuOpen = false
                vm.openSettings()
            }
        }

        // In-window GPU Liquid Glass `···` Menu Popover (refracts live content behind it!)
        LiquidGlassPopoverOverlay(
            expanded = moreOpen,
            onDismiss = { moreOpen = false },
            alignment = Alignment.TopEnd,
            topPadding = statusTop + 54.dp,
            horizontalPadding = 12.dp,
            width = 232.dp,
        ) {
            PopoverActionRow(
                icon = Icons.Outlined.Search,
                label = if (strings.isZh) "搜索" else "Search",
                onClick = {
                    moreOpen = false
                    vm.openSearchSheet(true)
                },
            )
            PopoverDivider()
            PopoverActionRow(
                icon = Icons.Outlined.ChatBubbleOutline,
                label = strings.channelsTab,
                badgeCount = uiState.admin.channelPairing.size,
                onClick = {
                    moreOpen = false
                    vm.openExtensions(ExtensionsSection.CHANNELS)
                },
            )
            PopoverActionRow(
                icon = Icons.Outlined.GridView,
                label = strings.appsTitle,
                onClick = {
                    moreOpen = false
                    vm.openExtensions(ExtensionsSection.TOOLS)
                },
            )
            PopoverActionRow(
                icon = Icons.Outlined.Extension,
                label = strings.skillsTab,
                onClick = {
                    moreOpen = false
                    vm.openExtensions(ExtensionsSection.SKILLS)
                },
            )
            PopoverActionRow(
                icon = Icons.Outlined.Schedule,
                label = strings.automationsTitle,
                onClick = {
                    moreOpen = false
                    vm.selectRootTab(RootTab.AUTOMATIONS)
                },
            )
            PopoverDivider()
            PopoverActionRow(
                icon = Icons.Outlined.Settings,
                label = strings.settingsTitle,
                onClick = {
                    moreOpen = false
                    vm.openSettings()
                },
            )
            PopoverActionRow(
                icon = Icons.Outlined.Dns,
                label = strings.gateways,
                trailingText = uiState.activeProfile?.name,
                statusDot = when (uiState.connectionStatus) {
                    ConnectionStatus.OPEN -> colors.success
                    ConnectionStatus.CONNECTING, ConnectionStatus.RECONNECTING -> colors.warning
                    else -> colors.danger
                },
                onClick = {
                    moreOpen = false
                    vm.openGatewayManager(true)
                },
            )
            PopoverDivider()
            PopoverActionRow(
                icon = if (colors.isDark) Icons.Outlined.LightMode else Icons.Outlined.DarkMode,
                label = if (colors.isDark) strings.switchToLight else strings.switchToDark,
                onClick = {
                    moreOpen = false
                    vm.toggleQuickTheme(colors.isDark)
                },
            )
            PopoverActionRow(
                icon = Icons.Outlined.Language,
                label = if (strings.isZh) "语言" else "Language",
                trailingText = if (strings.isZh) "简体中文" else "English",
                showChevron = true,
                onClick = {
                    moreOpen = false
                    vm.toggleQuickLocale(strings.isZh)
                },
            )
        }
    }
}

@Composable
fun TopBarPopoverMenu(
    expanded: Boolean,
    onDismiss: () -> Unit,
    width: androidx.compose.ui.unit.Dp = 196.dp,
    offset: DpOffset = DpOffset(0.dp, 8.dp),
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = NanobotTheme.colors
    DropdownMenu(
        expanded = expanded,
        onDismissRequest = onDismiss,
        offset = offset,
        shape = RoundedCornerShape(18.dp),
        containerColor = colors.glassPopover,
        tonalElevation = 0.dp,
        shadowElevation = 14.dp,
        modifier = Modifier
            .width(width)
            .border(0.75.dp, colors.glassBorder, RoundedCornerShape(18.dp)),
        content = content,
    )
}

@Composable
private fun SurfaceMenuEntry(
    label: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 6.dp, vertical = 1.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(if (selected) colors.secondary.copy(alpha = 0.7f) else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = label,
            color = if (selected) colors.ink else colors.ink.copy(alpha = 0.78f),
            fontSize = 14.sp,
            fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
        )
        if (selected) {
            Icon(
                imageVector = Icons.Rounded.Check,
                contentDescription = null,
                tint = colors.ink,
                modifier = Modifier.size(16.dp),
            )
        }
    }
}

@Composable
fun PopoverActionRow(
    icon: ImageVector,
    label: String,
    trailingText: String? = null,
    badgeCount: Int = 0,
    statusDot: Color? = null,
    showChevron: Boolean = false,
    selected: Boolean = false,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 6.dp, vertical = 1.dp)
            .clip(RoundedCornerShape(10.dp))
            .background(if (selected) colors.secondary.copy(alpha = 0.75f) else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = colors.muted,
            modifier = Modifier.size(18.dp),
        )
        Text(
            text = label,
            color = colors.ink,
            fontSize = 14.sp,
            fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (statusDot != null) {
            Box(
                modifier = Modifier
                    .size(7.dp)
                    .clip(CircleShape)
                    .background(statusDot),
            )
        }
        if (badgeCount > 0) {
            ToneBadge(label = "$badgeCount", tone = BadgeTone.WARNING)
        } else if (!trailingText.isNullOrBlank()) {
            Text(
                text = trailingText,
                color = colors.muted,
                fontSize = 12.5.sp,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.widthIn(max = 84.dp),
            )
        }
        if (selected) {
            Icon(
                imageVector = Icons.Rounded.Check,
                contentDescription = null,
                tint = colors.ink,
                modifier = Modifier.size(16.dp),
            )
        } else if (showChevron) {
            Icon(
                imageVector = Icons.Rounded.ChevronRight,
                contentDescription = null,
                tint = colors.muted.copy(alpha = 0.7f),
                modifier = Modifier.size(15.dp),
            )
        }
    }
}

@Composable
fun PopoverDivider() {
    val colors = NanobotTheme.colors
    HorizontalDivider(
        modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
        thickness = 0.5.dp,
        color = colors.hairline.copy(alpha = if (colors.isDark) 0.45f else 0.55f),
    )
}

/**
 * Clean global topic & message search modal launched from WebUI's `··· -> 搜索`.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun GlobalSearchSheet(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var query by remember { mutableStateOf("") }

    LaunchedEffect(query) {
        if (query.trim().length >= 2) {
            kotlinx.coroutines.delay(250)
            vm.searchMessages(query)
        } else {
            vm.searchMessages("")
        }
    }

    val catalog = remember(uiState.openSessions, uiState.archivedSessions, uiState.sidebarState, uiState.activeDialogues) {
        uiState.buildTopicCatalog(strings.generalScope)
    }
    val matchingTopics = remember(query, catalog) {
        val q = query.trim().lowercase()
        if (q.isEmpty()) catalog.open.take(12)
        else (catalog.open + catalog.archived).filter {
            it.title.lowercase().contains(q) || (it.session.preview?.lowercase()?.contains(q) == true)
        }
    }

    ModalBottomSheet(
        onDismissRequest = { vm.openSearchSheet(false) },
        containerColor = colors.card,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 340.dp, max = 580.dp)
                .padding(horizontal = 16.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            WebSearchField(
                value = query,
                onValueChange = { query = it },
                placeholder = strings.searchTopics,
            )

            LazyColumn(
                verticalArrangement = Arrangement.spacedBy(2.dp),
                modifier = Modifier.weight(1f, fill = false),
            ) {
                if (matchingTopics.isNotEmpty()) {
                    item {
                        SectionHeading(title = strings.topicsTitle, trailingText = "${matchingTopics.size}")
                    }
                    items(matchingTopics, key = { it.key }) { topic ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .clickable {
                                    vm.openSearchSheet(false)
                                    vm.openTopic(topic.session, topic.title)
                                }
                                .padding(horizontal = 12.dp, vertical = 11.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.ChatBubbleOutline,
                                contentDescription = null,
                                tint = colors.muted,
                                modifier = Modifier.size(16.dp),
                            )
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = topic.title,
                                    color = colors.ink,
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                val previewText = topic.session.preview.orEmpty()
                                if (previewText.isNotBlank()) {
                                    Text(
                                        text = previewText,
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

                if (uiState.searchResults.isNotEmpty()) {
                    item {
                        SectionHeading(
                            title = strings.searchMessages,
                            trailingText = "${uiState.searchResults.size}",
                            modifier = Modifier.padding(top = 6.dp),
                        )
                    }
                    items(uiState.searchResults.take(20)) { hit ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .clickable {
                                    vm.openSearchSheet(false)
                                    vm.openTopicById(hit.chatId)
                                }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = hit.preview,
                                    color = colors.ink,
                                    fontSize = 13.5.sp,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = hit.chatId,
                                    color = colors.muted,
                                    fontSize = 11.5.sp,
                                )
                            }
                        }
                    }
                }

                if (matchingTopics.isEmpty() && uiState.searchResults.isEmpty()) {
                    item {
                        QuietEmptyState(
                            title = if (uiState.searching) strings.loading else strings.noMatches,
                        )
                    }
                }
            }
        }
    }
}
