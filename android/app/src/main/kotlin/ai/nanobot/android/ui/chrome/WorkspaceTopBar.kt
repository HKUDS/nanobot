package ai.nanobot.android.ui.chrome

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.i18n.SupportedWebUiLocales
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.state.ExtensionsSection
import ai.nanobot.android.state.OverlaySurface
import ai.nanobot.android.state.RootTab
import ai.nanobot.core.design.*
import ai.nanobot.core.model.ConnectionStatus
import ai.nanobot.core.model.ParsedSearchQuery
import ai.nanobot.core.model.TopicAttention
import ai.nanobot.core.model.TopicCatalog
import ai.nanobot.core.model.TopicItem
import ai.nanobot.core.model.TranscriptRow
import ai.nanobot.core.protocol.ActiveDialogueWire
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.keyframes
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.itemsIndexed
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.draw.scale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.StrokeJoin
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.DpOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Pixel-faithful Compose port of `webui/src/components/session/WorkspaceTopBar.tsx` (mobile):
 * - Left floating capsule (`36dp` tall): `[ 🐱 ]` on Home, or `[ 🐱 > (@handle) Surface/Topic (×) ]`
 *   elsewhere, plus detached `36×36dp` circular `[ ← ]` Back-to-Chat orb on management views.
 * - Optional Active Dialogues live-pulse capsule `[ ● N ]` when live/updated dialogues exist.
 * - Right floating capsule (`36dp` tall): `[ DashedTempChat | ··· ]` on Home/Blank Chat, or
 *   `[ SquarePen | ··· ]` on Active Chat & management views, opening WebUI's exact frosted `···`
 *   Liquid Glass menu with active-chat actions, surface indicators, Quick Host Switcher, and
 *   12-language submenu.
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
    var activeSubmenu by remember { mutableStateOf<String?>(null) } // null | "language" | "hosts"
    var surfaceMenuOpen by remember { mutableStateOf(false) }
    var showPromptNav by remember { mutableStateOf(false) }
    var showRenameDialog by remember { mutableStateOf(false) }

    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val chevronRotation by animateFloatAsState(
        targetValue = if (surfaceMenuOpen) 90f else 0f,
        animationSpec = tween(180, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)),
        label = "breadcrumb_chevron",
    )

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
    val hasActiveSubSurface = currentSurface != "overview" && currentSurface != "chat"
    val isActiveChat = uiState.overlay == OverlaySurface.CHAT && !uiState.chat.chatId.isNullOrBlank()
    val activeChatId = uiState.chat.chatId
    val activeSessionKey = uiState.chat.sessionKey
    val activeChatArchived = remember(activeSessionKey, uiState.archivedSessions) {
        activeSessionKey != null && uiState.archivedSessions.any { it.key == activeSessionKey }
    }

    Box(modifier = modifier.fillMaxSize()) {
        // Gentle status-bar legibility veil ONLY on Plain scrolling surfaces (never clips artwork
        // on Paper, Sunset, Custom Wallpaper/Texture, or Hero views).
        if (!isHeroSurface && colors.style == ThemeStyle.PLAIN) {
            Box(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .fillMaxWidth()
                    .height(statusTop + 8.dp)
                    .background(
                        Brush.verticalGradient(
                            0f to colors.canvas.copy(alpha = 0.78f),
                            0.70f to colors.canvas.copy(alpha = 0.35f),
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
            // Left: Brand cat capsule (+ breadcrumb + optional inline temp-chat close) + Back orb
            Row(
                modifier = Modifier.weight(1f, fill = false),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                GlassSurface(
                    shape = CircleShape,
                    cornerRadiusDp = 18.dp,
                    style = LiquidGlassStyle.CAPSULE,
                    elevation = 8.dp,
                    modifier = Modifier.height(36.dp),
                ) {
                    Row(
                        modifier = Modifier
                            .then(
                                if (breadcrumbLabel == null) Modifier.width(36.dp)
                                else Modifier.padding(
                                    start = 4.dp,
                                    end = if (isActiveChat && uiState.chat.isTemporary) 6.dp else 11.dp,
                                ),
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
                            NanobotBrandMark(size = 20.dp)
                        }

                        if (!breadcrumbLabel.isNullOrBlank()) {
                            Icon(
                                imageVector = Icons.Rounded.ChevronRight,
                                contentDescription = null,
                                tint = colors.muted.copy(alpha = 0.72f),
                                modifier = Modifier
                                    .size(15.dp)
                                    .rotate(chevronRotation)
                                    .clip(CircleShape)
                                    .clickable {
                                        if (onBreadcrumbClick != null) onBreadcrumbClick()
                                        else {
                                            moreOpen = false
                                            surfaceMenuOpen = !surfaceMenuOpen
                                        }
                                    },
                            )
                            Row(
                                modifier = Modifier
                                    .widthIn(max = 172.dp)
                                    .clip(CircleShape)
                                    .clickable {
                                        if (onBreadcrumbClick != null) onBreadcrumbClick()
                                        else {
                                            moreOpen = false
                                            surfaceMenuOpen = !surfaceMenuOpen
                                        }
                                    }
                                    .padding(horizontal = 3.dp, vertical = 4.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                val handle = uiState.chat.handle?.takeIf { isActiveChat && it.isNotBlank() }
                                if (handle != null) {
                                    Text(
                                        text = "@$handle",
                                        color = colors.muted,
                                        fontSize = 11.5.sp,
                                        fontFamily = FontFamily.Monospace,
                                        maxLines = 1,
                                    )
                                }
                                Text(
                                    text = breadcrumbLabel,
                                    color = colors.ink,
                                    fontSize = 13.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }

                            if (isActiveChat && uiState.chat.isTemporary && !activeChatId.isNullOrBlank()) {
                                Box(
                                    modifier = Modifier
                                        .size(24.dp)
                                        .clip(CircleShape)
                                        .clickable { vm.closeTemporaryChat(activeChatId) },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(
                                        imageVector = Icons.Rounded.Close,
                                        contentDescription = strings.close,
                                        tint = colors.muted,
                                        modifier = Modifier.size(14.dp),
                                    )
                                }
                            }
                        }
                    }
                }

                if (showBackCapsule) {
                    GlassSurface(
                        shape = CircleShape,
                        cornerRadiusDp = 18.dp,
                        style = LiquidGlassStyle.CAPSULE,
                        elevation = 8.dp,
                        onClick = { onBackCapsuleClick?.invoke() ?: vm.returnToHomeOrChat() },
                        modifier = Modifier.size(36.dp),
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                            contentDescription = strings.back,
                            tint = colors.ink.copy(alpha = 0.88f),
                            modifier = Modifier.size(17.dp),
                        )
                    }
                }
            }

            Spacer(modifier = Modifier.width(8.dp))

            // Right cluster: optional Active Dialogues live-pulse orb + Dual action glass capsule
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                AnimatedVisibility(
                    visible = uiState.activeDialogues.isNotEmpty(),
                    enter = fadeIn(tween(180, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f))) +
                        scaleIn(initialScale = 0.88f, animationSpec = spring(dampingRatio = 0.76f, stiffness = 480f)) +
                        expandHorizontally(animationSpec = tween(200, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f))),
                    exit = fadeOut(tween(140)) +
                        scaleOut(targetScale = 0.88f, animationSpec = tween(140)) +
                        shrinkHorizontally(animationSpec = tween(160)),
                ) {
                    ActiveDialoguesTriggerPill(
                        dialogues = uiState.activeDialogues,
                        onClick = {
                            moreOpen = false
                            surfaceMenuOpen = false
                            vm.openActiveDialoguesSheet(true)
                        },
                    )
                }

                GlassSurface(
                    shape = CircleShape,
                    cornerRadiusDp = 18.dp,
                    style = LiquidGlassStyle.CAPSULE,
                    elevation = 8.dp,
                    modifier = Modifier.height(36.dp),
                ) {
                    Row(
                        modifier = Modifier.padding(horizontal = 3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(1.dp),
                    ) {
                        AnimatedContent(
                            targetState = isHeroSurface,
                            transitionSpec = {
                                (fadeIn(tween(140)) + scaleIn(initialScale = 0.76f, animationSpec = tween(180, easing = CubicBezierEasing(0.2f, 0.8f, 0.2f, 1f))))
                                    .togetherWith(
                                        fadeOut(tween(120)) + scaleOut(targetScale = 0.76f, animationSpec = tween(140)),
                                    )
                            },
                            label = "topbar_primary_action",
                        ) { hero ->
                            if (hero) {
                                val isTemp = uiState.chat.isTemporary
                                val tempBg by animateColorAsState(
                                    targetValue = if (isTemp) colors.brand.copy(alpha = 0.12f) else Color.Transparent,
                                    animationSpec = tween(180, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)),
                                    label = "temp_chat_bg",
                                )
                                val tempTint by animateColorAsState(
                                    targetValue = if (isTemp) colors.brand else colors.ink.copy(alpha = 0.80f),
                                    animationSpec = tween(180, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)),
                                    label = "temp_chat_tint",
                                )
                                Box(
                                    modifier = Modifier
                                        .size(30.dp)
                                        .clip(CircleShape)
                                        .background(tempBg)
                                        .clickable { vm.toggleTemporaryChat() },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    TemporaryChatDashedIcon(
                                        tint = tempTint,
                                        size = 17.dp,
                                    )
                                }
                            } else {
                                Box(
                                    modifier = Modifier
                                        .size(30.dp)
                                        .clip(CircleShape)
                                        .clickable { vm.startBlankChat() },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    ComposeSquarePenIcon(
                                        tint = colors.ink.copy(alpha = 0.88f),
                                        size = 16.dp,
                                    )
                                }
                            }
                        }

                        Box(
                            modifier = Modifier
                                .size(30.dp)
                                .clip(CircleShape)
                                .background(if (moreOpen) colors.ink.copy(alpha = 0.12f) else Color.Transparent)
                                .clickable {
                                    surfaceMenuOpen = false
                                    activeSubmenu = null
                                    moreOpen = !moreOpen
                                },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.MoreHoriz,
                                contentDescription = strings.more,
                                tint = colors.ink.copy(alpha = 0.90f),
                                modifier = Modifier.size(18.dp),
                            )
                            val showDot = uiState.admin.channelPairing.isNotEmpty() || hasActiveSubSurface
                            if (showDot) {
                                Box(
                                    modifier = Modifier
                                        .align(Alignment.TopEnd)
                                        .offset(x = (-3).dp, y = 4.dp)
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(
                                            if (uiState.admin.channelPairing.isNotEmpty()) colors.brand
                                            else colors.ink.copy(alpha = 0.72f),
                                        ),
                                )
                            }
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
            topPadding = statusTop + 52.dp,
            horizontalPadding = 12.dp,
            width = 196.dp,
        ) {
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

        // In-window GPU Liquid Glass `···` Menu Popover (with Active Chat actions, Host Switcher & 12-Language submenu)
        LiquidGlassPopoverOverlay(
            expanded = moreOpen,
            onDismiss = {
                moreOpen = false
                activeSubmenu = null
            },
            alignment = Alignment.TopEnd,
            topPadding = statusTop + 52.dp,
            horizontalPadding = 12.dp,
            width = 244.dp,
        ) {
            val menuEase = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)
            AnimatedContent(
                targetState = activeSubmenu,
                transitionSpec = {
                    val enteringSub = targetState != null
                    val enterSlide = if (enteringSub) {
                        slideInHorizontally(tween(200, easing = menuEase)) { it / 4 }
                    } else {
                        slideInHorizontally(tween(200, easing = menuEase)) { -it / 4 }
                    }
                    val exitSlide = if (enteringSub) {
                        slideOutHorizontally(tween(160, easing = menuEase)) { -it / 5 }
                    } else {
                        slideOutHorizontally(tween(160, easing = menuEase)) { it / 5 }
                    }
                    (enterSlide + fadeIn(tween(180, easing = menuEase)))
                        .togetherWith(exitSlide + fadeOut(tween(120)))
                },
                label = "topbar_more_submenu",
            ) { submenu ->
                Column(modifier = Modifier.fillMaxWidth()) {
                    when (submenu) {
                "language" -> {
                    SubmenuBackHeader(label = strings.back, onClick = { activeSubmenu = null })
                    PopoverDivider()
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 360.dp)
                            .verticalScroll(rememberScrollState()),
                    ) {
                        SupportedWebUiLocales.forEach { loc ->
                            val isSelected = loc.code == strings.localeCode
                            SurfaceMenuEntry(label = loc.nativeLabel, selected = isSelected) {
                                vm.setLocale(loc.code)
                                activeSubmenu = null
                                moreOpen = false
                            }
                        }
                    }
                }

                "hosts" -> {
                    SubmenuBackHeader(label = strings.back, onClick = { activeSubmenu = null })
                    PopoverDivider()
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 280.dp)
                            .verticalScroll(rememberScrollState()),
                    ) {
                        uiState.profiles.forEach { profile ->
                            val isCurrent = profile.id == uiState.activeProfileId
                            PopoverActionRow(
                                icon = Icons.Outlined.Dns,
                                label = profile.name,
                                trailingText = if (isCurrent) strings.currentBadge else null,
                                statusDot = if (isCurrent) {
                                    when (uiState.connectionStatus) {
                                        ConnectionStatus.OPEN -> colors.success
                                        ConnectionStatus.CONNECTING, ConnectionStatus.RECONNECTING -> colors.warning
                                        else -> colors.danger
                                    }
                                } else null,
                                selected = isCurrent,
                                onClick = {
                                    activeSubmenu = null
                                    moreOpen = false
                                    if (!isCurrent) vm.connectToProfile(profile)
                                },
                            )
                        }
                    }
                    PopoverDivider()
                    PopoverActionRow(
                        icon = Icons.Outlined.QrCodeScanner,
                        label = strings.switchHost,
                        onClick = {
                            activeSubmenu = null
                            moreOpen = false
                            vm.openGatewayManager(true)
                        },
                    )
                }

                else -> {
                    // Mobile active-chat actions above navigation divider
                    if (isActiveChat) {
                        PopoverActionRow(
                            icon = Icons.Outlined.FormatListBulleted,
                            label = strings.promptNavigatorOpen,
                            onClick = {
                                moreOpen = false
                                vm.refreshPromptIndex()
                                showPromptNav = true
                            },
                        )
                        if (!uiState.chat.isTemporary && !activeSessionKey.isNullOrBlank()) {
                            PopoverActionRow(
                                icon = Icons.Outlined.Edit,
                                label = strings.rename,
                                onClick = {
                                    moreOpen = false
                                    showRenameDialog = true
                                },
                            )
                        }
                        if (uiState.chat.isTemporary && !activeChatId.isNullOrBlank()) {
                            PopoverActionRow(
                                icon = Icons.Rounded.Close,
                                label = strings.close,
                                onClick = {
                                    moreOpen = false
                                    vm.closeTemporaryChat(activeChatId)
                                },
                            )
                        } else if (!uiState.chat.isChannel && !activeSessionKey.isNullOrBlank()) {
                            PopoverActionRow(
                                icon = Icons.Outlined.Archive,
                                label = if (activeChatArchived) strings.unarchive else strings.archive,
                                onClick = {
                                    moreOpen = false
                                    vm.archiveTopics(listOf(activeSessionKey), archived = !activeChatArchived)
                                },
                            )
                        }
                        PopoverDivider()
                    }

                    PopoverActionRow(
                        icon = Icons.Outlined.Search,
                        label = strings.searchLabel,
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
                        selected = currentSurface == "channels",
                        onClick = {
                            moreOpen = false
                            vm.openExtensions(ExtensionsSection.CHANNELS)
                        },
                    )
                    PopoverActionRow(
                        icon = Icons.Outlined.GridView,
                        label = strings.appsTitle,
                        selected = currentSurface == "apps",
                        onClick = {
                            moreOpen = false
                            vm.openExtensions(ExtensionsSection.TOOLS)
                        },
                    )
                    PopoverActionRow(
                        icon = Icons.Outlined.Extension,
                        label = strings.skillsTab,
                        selected = currentSurface == "skills",
                        onClick = {
                            moreOpen = false
                            vm.openExtensions(ExtensionsSection.SKILLS)
                        },
                    )
                    PopoverActionRow(
                        icon = Icons.Outlined.Schedule,
                        label = strings.automationsTitle,
                        selected = currentSurface == "automations",
                        onClick = {
                            moreOpen = false
                            vm.selectRootTab(RootTab.AUTOMATIONS)
                        },
                    )
                    PopoverDivider()
                    PopoverActionRow(
                        icon = Icons.Outlined.Settings,
                        label = strings.settingsTitle,
                        selected = currentSurface == "settings",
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
                        showChevron = uiState.profiles.size > 1,
                        onClick = {
                            if (uiState.profiles.size > 1) {
                                activeSubmenu = "hosts"
                            } else {
                                moreOpen = false
                                vm.openGatewayManager(true)
                            }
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
                        label = strings.language,
                        trailingText = strings.localeNativeLabel,
                        showChevron = true,
                        onClick = { activeSubmenu = "language" },
                    )
                }
            }
                }
            }
        }
    }

    if (showPromptNav) {
        PromptNavigatorSheet(
            uiState = uiState,
            vm = vm,
            onDismiss = { showPromptNav = false },
        )
    }

    if (showRenameDialog && !activeSessionKey.isNullOrBlank()) {
        var titleInput by remember(activeSessionKey, uiState.chat.title) { mutableStateOf(uiState.chat.title) }
        AlertDialog(
            onDismissRequest = { showRenameDialog = false },
            containerColor = colors.card,
            title = { Text(strings.rename, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold) },
            text = {
                OutlinedTextField(
                    value = titleInput,
                    onValueChange = { titleInput = it },
                    singleLine = true,
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        vm.renameTopic(activeSessionKey, titleInput)
                        showRenameDialog = false
                    },
                ) {
                    Text(strings.save, color = colors.ink, fontWeight = FontWeight.SemiBold)
                }
            },
            dismissButton = {
                TextButton(onClick = { showRenameDialog = false }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }
}

@Composable
private fun SubmenuBackHeader(
    label: String,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 6.dp, vertical = 2.dp)
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 9.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
            contentDescription = null,
            tint = colors.muted,
            modifier = Modifier.size(16.dp),
        )
        Text(
            text = label,
            color = colors.ink,
            fontSize = 14.sp,
            fontWeight = FontWeight.SemiBold,
        )
    }
}

/**
 * Exact WebUI dashed speech-bubble glyph (`MessageCircleDashed`) for Temporary Chat.
 */
@Composable
private fun TemporaryChatDashedIcon(
    tint: Color,
    size: Dp,
) {
    Canvas(modifier = Modifier.size(size)) {
        val strokeW = 1.65.dp.toPx()
        val inset = strokeW
        val diameter = this.size.minDimension - inset * 2f
        val dash = PathEffect.dashPathEffect(floatArrayOf(3.2.dp.toPx(), 2.4.dp.toPx()), 0f)
        // Dashed circular bubble arc leaving a small tail notch at bottom-left
        drawArc(
            color = tint,
            startAngle = -140f,
            sweepAngle = 310f,
            useCenter = false,
            topLeft = Offset(inset, inset),
            size = Size(diameter, diameter),
            style = Stroke(width = strokeW, cap = StrokeCap.Round, pathEffect = dash),
        )
        // Crisp speech tail at bottom-left corner
        val tailPath = Path().apply {
            moveTo(this@Canvas.size.width * 0.25f, this@Canvas.size.height * 0.72f)
            lineTo(this@Canvas.size.width * 0.14f, this@Canvas.size.height * 0.88f)
            lineTo(this@Canvas.size.width * 0.34f, this@Canvas.size.height * 0.83f)
        }
        drawPath(
            path = tailPath,
            color = tint,
            style = Stroke(width = strokeW, cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
    }
}

/**
 * Crisp Lucide `SquarePen` compose glyph matching WebUI's New Chat topbar action.
 */
@Composable
private fun ComposeSquarePenIcon(
    tint: Color,
    size: Dp,
) {
    Canvas(modifier = Modifier.size(size)) {
        val strokeW = 1.6.dp.toPx()
        val w = this.size.width
        val h = this.size.height
        val pad = strokeW * 0.75f
        val r = 2.8.dp.toPx()
        // Open-corner rounded square
        val boxPath = Path().apply {
            moveTo(w * 0.56f, pad)
            lineTo(pad + r, pad)
            quadraticTo(pad, pad, pad, pad + r)
            lineTo(pad, h - pad - r)
            quadraticTo(pad, h - pad, pad + r, h - pad)
            lineTo(w - pad - r, h - pad)
            quadraticTo(w - pad, h - pad, w - pad, h - pad - r)
            lineTo(w - pad, h * 0.44f)
        }
        drawPath(
            path = boxPath,
            color = tint,
            style = Stroke(width = strokeW, cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
        // Diagonal pen stroke
        drawLine(
            color = tint,
            start = Offset(w * 0.44f, h * 0.56f),
            end = Offset(w - pad, pad),
            strokeWidth = strokeW,
            cap = StrokeCap.Round,
        )
    }
}

/**
 * Floating live-pulse capsule matching WebUI's `ActiveDialoguesTrigger` (`[ ● N ]`):
 * - Uses WebUI's exact `2050ms` `trajectory-pulse` expanding ring keyframe
 *   (`0% -> 16% -> 80% -> 100%`, `CubicBezierEasing(0.16f, 1f, 0.3f, 1f)`) read in draw phase.
 * - Rolling odometer counter matching `RollingNumber` (`MOTION_SPRINGS.snappy`).
 */
@Composable
private fun ActiveDialoguesTriggerPill(
    dialogues: List<ActiveDialogueWire>,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val hasRunning = dialogues.any { it.running }
    val hasRecovery = dialogues.any { it.recovery }
    val hasUnread = dialogues.any { it.unread }
    val shouldPulse = hasRunning || hasRecovery

    val pulseEase = CubicBezierEasing(0.16f, 1f, 0.3f, 1f)
    val infinite = if (shouldPulse) rememberInfiniteTransition(label = "active_dialogues_pulse") else null
    val ringScaleState = infinite?.animateFloat(
        initialValue = 0.88f,
        targetValue = 1.90f,
        animationSpec = infiniteRepeatable(
            animation = keyframes {
                durationMillis = 2050
                0.88f at 0 using pulseEase
                1.02f at 328 using pulseEase
                1.90f at 1640 using pulseEase
                1.90f at 2050
            },
            repeatMode = RepeatMode.Restart,
        ),
        label = "pulse_ring_scale",
    )
    val ringAlphaState = infinite?.animateFloat(
        initialValue = 0f,
        targetValue = 0f,
        animationSpec = infiniteRepeatable(
            animation = keyframes {
                durationMillis = 2050
                0f at 0 using pulseEase
                0.56f at 328 using pulseEase
                0f at 1640 using pulseEase
                0f at 2050
            },
            repeatMode = RepeatMode.Restart,
        ),
        label = "pulse_ring_alpha",
    )

    val dotColor by animateColorAsState(
        targetValue = when {
            hasRecovery -> colors.danger
            hasRunning -> colors.brand
            hasUnread -> colors.teal
            else -> colors.muted
        },
        animationSpec = tween(220),
        label = "active_dot_color",
    )

    GlassSurface(
        shape = CircleShape,
        cornerRadiusDp = 18.dp,
        style = LiquidGlassStyle.CAPSULE,
        elevation = 8.dp,
        onClick = onClick,
        modifier = Modifier.height(36.dp),
    ) {
        Row(
            modifier = Modifier.padding(start = 7.dp, end = 10.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            Canvas(modifier = Modifier.size(16.dp)) {
                val coreR = 3.5.dp.toPx()
                if (shouldPulse && ringScaleState != null && ringAlphaState != null) {
                    val haloAlpha = ringAlphaState.value.coerceIn(0f, 1f)
                    if (haloAlpha > 0.005f) {
                        drawCircle(
                            color = dotColor.copy(alpha = haloAlpha),
                            radius = coreR * ringScaleState.value,
                            center = center,
                        )
                    }
                }
                drawCircle(
                    color = dotColor,
                    radius = coreR,
                    center = center,
                )
            }
            AnimatedContent(
                targetState = dialogues.size,
                transitionSpec = {
                    val dir = if (targetState >= initialState) 1 else -1
                    (slideInVertically(spring(dampingRatio = 0.78f, stiffness = 520f)) { dir * it } + fadeIn(tween(150)))
                        .togetherWith(slideOutVertically(spring(dampingRatio = 0.78f, stiffness = 520f)) { -dir * it } + fadeOut(tween(120)))
                },
                label = "active_dialogues_count",
            ) { count ->
                Text(
                    text = "$count",
                    color = colors.ink,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                )
            }
        }
    }
}

@Composable
fun TopBarPopoverMenu(
    expanded: Boolean,
    onDismiss: () -> Unit,
    width: Dp = 196.dp,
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
            tint = if (selected) colors.ink else colors.muted,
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

// ==================== Active Dialogues Sheet ====================

private enum class ActiveGroupMode { NONE, STATUS, PROJECT }

private data class ResolvedDialogueEntry(
    val wire: ActiveDialogueWire,
    val topic: TopicItem?,
    val title: String,
    val projectName: String,
    val handle: String?,
    val statusKey: String, // running | recovery | updated | queued | pinned | recent | viewed
    val isViewing: Boolean,
)

/**
 * Full Active Dialogues panel matching `webui/src/components/session/ActiveDialoguesPanel.tsx`:
 * 7 status reasons, Group-By (None / Status / Project), Status & Project filters, inline pin toggle,
 * and instant jump to any active dialogue.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ActiveDialoguesSheet(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current

    var groupMode by remember { mutableStateOf(ActiveGroupMode.NONE) }
    var statusFilter by remember { mutableStateOf<String?>(null) }
    var projectFilter by remember { mutableStateOf<String?>(null) }

    val catalog = remember(
        uiState.openSessions,
        uiState.archivedSessions,
        uiState.sidebarState,
        uiState.activeDialogues,
        uiState.workspaces,
    ) {
        uiState.buildTopicCatalog(strings.generalScope)
    }

    val entries = remember(uiState.activeDialogues, catalog, uiState.chat.sessionKey, uiState.overlay) {
        val byKey = (catalog.open + catalog.archived).associateBy { it.key }
        val viewingKey = if (uiState.overlay == OverlaySurface.CHAT) uiState.chat.sessionKey else null
        uiState.activeDialogues.map { wire ->
            val topic = byKey[wire.key]
            val statusKey = when {
                wire.recovery -> "recovery"
                wire.running -> "running"
                wire.queued -> "queued"
                wire.unread -> "updated"
                wire.pinned -> "pinned"
                wire.activeUntilMs != null -> "recent"
                else -> "viewed"
            }
            ResolvedDialogueEntry(
                wire = wire,
                topic = topic,
                title = topic?.title ?: wire.key.substringAfter(':'),
                projectName = topic?.project?.name ?: strings.generalScope,
                handle = topic?.handle,
                statusKey = statusKey,
                isViewing = viewingKey == wire.key,
            )
        }
    }

    val distinctStatuses = remember(entries) { entries.map { it.statusKey }.distinct() }
    val distinctProjects = remember(entries) { entries.map { it.projectName }.distinct() }
    val filtered = remember(entries, statusFilter, projectFilter) {
        entries.filter { e ->
            (statusFilter == null || e.statusKey == statusFilter) &&
                (projectFilter == null || e.projectName == projectFilter)
        }
    }

    fun statusLabel(key: String): String = when (key) {
        "running" -> strings.running
        "recovery" -> strings.waiting
        "updated" -> strings.updatedReply
        "queued" -> strings.queuedStatus
        "pinned" -> strings.rawText("chat.activePanel.pinned")
        "recent" -> strings.rawText("chat.activePanel.recent")
        else -> strings.rawText("chat.activePanel.viewed")
    }

    fun statusTone(key: String): BadgeTone = when (key) {
        "running" -> BadgeTone.BRAND
        "recovery" -> BadgeTone.DANGER
        "updated" -> BadgeTone.SUCCESS
        "queued" -> BadgeTone.WARNING
        else -> BadgeTone.NEUTRAL
    }

    ModalBottomSheet(
        onDismissRequest = { vm.openActiveDialoguesSheet(false) },
        containerColor = colors.card,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 280.dp, max = 560.dp)
                .padding(horizontal = 16.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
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
                        text = strings.activePanelTitle,
                        color = colors.ink,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    ToneBadge(label = "${entries.size}", tone = BadgeTone.NEUTRAL)
                }
                if (statusFilter != null || projectFilter != null) {
                    TextButton(
                        onClick = {
                            statusFilter = null
                            projectFilter = null
                        },
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                    ) {
                        Text(strings.activePanelClearFilters, color = colors.brand, fontSize = 12.5.sp)
                    }
                }
            }

            SegmentedTrack(
                options = listOf(
                    ActiveGroupMode.NONE to strings.activePanelGroupNone,
                    ActiveGroupMode.STATUS to strings.activePanelGroupStatus,
                    ActiveGroupMode.PROJECT to strings.activePanelGroupProject,
                ),
                selected = groupMode,
                onSelect = { groupMode = it },
            )

            if (distinctStatuses.size > 1 || distinctProjects.size > 1) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    distinctStatuses.forEach { st ->
                        FilterPill(
                            label = statusLabel(st),
                            selected = statusFilter == st,
                            onClick = { statusFilter = if (statusFilter == st) null else st },
                        )
                    }
                    if (distinctProjects.size > 1) {
                        distinctProjects.forEach { proj ->
                            FilterPill(
                                label = proj,
                                selected = projectFilter == proj,
                                onClick = { projectFilter = if (projectFilter == proj) null else proj },
                            )
                        }
                    }
                }
            }

            if (filtered.isEmpty()) {
                QuietEmptyState(
                    title = if (entries.isEmpty()) strings.activePanelEmpty else strings.rawText("chat.activePanel.filteredEmpty"),
                )
            } else {
                LazyColumn(
                    modifier = Modifier.weight(1f, fill = false),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    when (groupMode) {
                        ActiveGroupMode.NONE -> {
                            items(filtered, key = { it.wire.key }) { entry ->
                                ActiveDialogueRowItem(
                                    entry = entry,
                                    statusText = statusLabel(entry.statusKey),
                                    statusTone = statusTone(entry.statusKey),
                                    onOpen = {
                                        vm.openActiveDialoguesSheet(false)
                                        if (entry.topic != null) vm.openTopic(entry.topic.session, entry.topic.title)
                                        else vm.openTopicById(entry.wire.key)
                                    },
                                    onTogglePin = { vm.togglePin(entry.wire.key) },
                                )
                            }
                        }

                        ActiveGroupMode.STATUS -> {
                            val grouped = filtered.groupBy { it.statusKey }
                            grouped.forEach { (stKey, groupItems) ->
                                item(key = "hdr_st_$stKey") {
                                    SectionHeading(title = statusLabel(stKey), trailingText = "${groupItems.size}")
                                }
                                items(groupItems, key = { it.wire.key }) { entry ->
                                    ActiveDialogueRowItem(
                                        entry = entry,
                                        statusText = statusLabel(entry.statusKey),
                                        statusTone = statusTone(entry.statusKey),
                                        onOpen = {
                                            vm.openActiveDialoguesSheet(false)
                                            if (entry.topic != null) vm.openTopic(entry.topic.session, entry.topic.title)
                                            else vm.openTopicById(entry.wire.key)
                                        },
                                        onTogglePin = { vm.togglePin(entry.wire.key) },
                                    )
                                }
                            }
                        }

                        ActiveGroupMode.PROJECT -> {
                            val grouped = filtered.groupBy { it.projectName }
                            grouped.forEach { (projName, groupItems) ->
                                item(key = "hdr_proj_$projName") {
                                    SectionHeading(title = projName, trailingText = "${groupItems.size}")
                                }
                                items(groupItems, key = { it.wire.key }) { entry ->
                                    ActiveDialogueRowItem(
                                        entry = entry,
                                        statusText = statusLabel(entry.statusKey),
                                        statusTone = statusTone(entry.statusKey),
                                        onOpen = {
                                            vm.openActiveDialoguesSheet(false)
                                            if (entry.topic != null) vm.openTopic(entry.topic.session, entry.topic.title)
                                            else vm.openTopicById(entry.wire.key)
                                        },
                                        onTogglePin = { vm.togglePin(entry.wire.key) },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ActiveDialogueRowItem(
    entry: ResolvedDialogueEntry,
    statusText: String,
    statusTone: BadgeTone,
    onOpen: () -> Unit,
    onTogglePin: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val isPinned = entry.wire.pinned || entry.topic?.pinned == true
    val dotColor = when (entry.statusKey) {
        "running" -> colors.brand
        "recovery" -> colors.danger
        "updated" -> colors.teal
        "queued" -> colors.warning
        else -> colors.muted
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(if (entry.isViewing) colors.secondary.copy(alpha = 0.72f) else colors.surface.copy(alpha = 0.72f))
            .clickable(onClick = onOpen)
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Box(
            modifier = Modifier
                .size(8.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = entry.title,
                    color = colors.ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (!entry.handle.isNullOrBlank()) {
                    Text(
                        text = "@${entry.handle}",
                        color = colors.muted,
                        fontSize = 11.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                    )
                }
            }
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                ToneBadge(label = statusText, tone = statusTone)
                if (entry.isViewing) {
                    ToneBadge(label = strings.viewingBadge, tone = BadgeTone.NEUTRAL)
                }
                Text(
                    text = entry.projectName,
                    color = colors.muted,
                    fontSize = 11.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        val pinScale by animateFloatAsState(
            targetValue = if (isPinned) 1.08f else 1f,
            animationSpec = spring(dampingRatio = 0.55f, stiffness = 500f),
            label = "dialogue_pin_scale",
        )
        val pinTint by animateColorAsState(
            targetValue = if (isPinned) colors.brand else colors.muted.copy(alpha = 0.72f),
            animationSpec = tween(180),
            label = "dialogue_pin_tint",
        )
        Box(
            modifier = Modifier
                .size(30.dp)
                .clip(CircleShape)
                .clickable(onClick = onTogglePin),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = if (isPinned) Icons.Rounded.PushPin else Icons.Outlined.PushPin,
                contentDescription = if (isPinned) strings.unpin else strings.pin,
                tint = pinTint,
                modifier = Modifier.size(16.dp).scale(pinScale),
            )
        }
    }
}

// ==================== Prompt Navigator & In-Thread Search Sheet ====================

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun PromptNavigatorSheet(
    uiState: AppUiState,
    vm: AppViewModel,
    onDismiss: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var query by remember { mutableStateOf("") }

    LaunchedEffect(query) {
        if (query.trim().length >= 2) {
            kotlinx.coroutines.delay(220)
            vm.searchInActiveThread(query)
        } else {
            vm.searchInActiveThread("")
        }
    }

    val promptRows = remember(uiState.chat.prompts, uiState.chat.transcript.rows, query) {
        val base = if (uiState.chat.prompts.isNotEmpty()) {
            uiState.chat.prompts.mapIndexed { idx, p ->
                Triple(
                    idx + 1,
                    p.preview.ifBlank { strings.rawText("thread.promptNavigator.promptFallback", "index" to "${idx + 1}") },
                    p.answerPreview,
                )
            }
        } else {
            uiState.chat.transcript.rows.filterIsInstance<TranscriptRow.User>().mapIndexed { idx, row ->
                Triple(idx + 1, row.text.trim(), "")
            }
        }
        val q = query.trim().lowercase()
        if (q.isEmpty()) base
        else base.filter { (_, qText, aText) ->
            qText.lowercase().contains(q) || aText.lowercase().contains(q)
        }
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.card,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 300.dp, max = 560.dp)
                .padding(horizontal = 16.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = strings.promptNavigatorTitle,
                color = colors.ink,
                fontSize = 16.sp,
                fontWeight = FontWeight.SemiBold,
            )
            WebSearchField(
                value = query,
                onValueChange = { query = it },
                placeholder = strings.searchMessages,
            )
            LazyColumn(
                modifier = Modifier.weight(1f, fill = false),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                if (promptRows.isNotEmpty()) {
                    itemsIndexed(promptRows) { _, (index, preview, answer) ->
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(colors.surface.copy(alpha = 0.72f))
                                .clickable { onDismiss() }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            Text(
                                text = "$index",
                                color = colors.muted,
                                fontSize = 12.sp,
                                fontFamily = FontFamily.Monospace,
                                fontWeight = FontWeight.SemiBold,
                                modifier = Modifier.widthIn(min = 20.dp),
                            )
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    text = highlightTerms(preview, query.split(" ").filter { it.isNotBlank() }, colors.brand),
                                    color = colors.ink,
                                    fontSize = 13.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (answer.isNotBlank()) {
                                    Text(
                                        text = answer,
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
                if (uiState.chat.inThreadSearchMatches.isNotEmpty()) {
                    item {
                        SectionHeading(
                            title = strings.searchMessages,
                            trailingText = "${uiState.chat.inThreadSearchMatches.size}",
                            modifier = Modifier.padding(top = 6.dp),
                        )
                    }
                    items(uiState.chat.inThreadSearchMatches.take(20)) { hit ->
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .clickable { onDismiss() }
                                .padding(horizontal = 12.dp, vertical = 9.dp),
                        ) {
                            Text(
                                text = highlightTerms(hit.preview, query.split(" ").filter { it.isNotBlank() }, colors.brand),
                                color = colors.ink,
                                fontSize = 13.sp,
                                maxLines = 2,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
                if (promptRows.isEmpty() && uiState.chat.inThreadSearchMatches.isEmpty()) {
                    item {
                        QuietEmptyState(title = strings.rawText("thread.promptNavigator.noResults"))
                    }
                }
            }
        }
    }
}

// ==================== Global Search Sheet ====================

/**
 * Full global topic & message search modal matching `webui/src/components/session/SessionSearchDialog.tsx`:
 * - Filter syntax (`is:archived`, `is:active`, `is:running`, `is:live`, `is:all`, `in:<project>`, `@handle`)
 * - Active-only by default with `"Include archived"` toggle
 * - Highlighted query terms, status dot, `@handle`, project subtitle, `"Viewing"` & `"Archived"` tags,
 *   and relative timestamps.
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
    var includeArchived by remember { mutableStateOf(false) }

    val parsed = remember(query, includeArchived) {
        ParsedSearchQuery.parse(query, includeArchivedDefault = includeArchived)
    }

    LaunchedEffect(parsed.freeText, parsed.includeArchived) {
        if (parsed.freeText.trim().length >= 2) {
            kotlinx.coroutines.delay(240)
            vm.searchMessages(query, includeArchived = parsed.includeArchived)
        } else {
            vm.searchMessages("", includeArchived = parsed.includeArchived)
        }
    }

    val catalog = remember(
        uiState.openSessions,
        uiState.archivedSessions,
        uiState.sidebarState,
        uiState.activeDialogues,
        uiState.workspaces,
    ) {
        uiState.buildTopicCatalog(strings.generalScope)
    }
    val sessionTitlesById = remember(catalog) {
        (catalog.open + catalog.archived).associate { it.id to it.title }
    }
    val viewingKey = if (uiState.overlay == OverlaySurface.CHAT) uiState.chat.sessionKey else null

    val matchingTopics = remember(parsed, query, catalog) {
        if (query.isBlank() && !includeArchived) catalog.open.take(15)
        else catalog.searchTopics(parsed).take(30)
    }

    ModalBottomSheet(
        onDismissRequest = { vm.openSearchSheet(false) },
        containerColor = colors.card,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 360.dp, max = 600.dp)
                .padding(horizontal = 16.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            WebSearchField(
                value = query,
                onValueChange = { query = it },
                placeholder = strings.searchTopics,
            )

            // Quick filter chips & Include Archived toggle
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                FilterPill(
                    label = strings.includeArchived,
                    selected = includeArchived || parsed.includeArchived,
                    onClick = { includeArchived = !includeArchived },
                )
                FilterPill(
                    label = "is:running",
                    selected = query.contains("is:running", ignoreCase = true),
                    onClick = {
                        query = if (query.contains("is:running", ignoreCase = true)) {
                            query.replace(Regex("(?i)\\bis:running\\b"), "").trim()
                        } else {
                            "is:running ${query.trim()}".trim()
                        }
                    },
                )
                FilterPill(
                    label = "is:archived",
                    selected = query.contains("is:archived", ignoreCase = true),
                    onClick = {
                        query = if (query.contains("is:archived", ignoreCase = true)) {
                            query.replace(Regex("(?i)\\bis:archived\\b"), "").trim()
                        } else {
                            "is:archived ${query.trim()}".trim()
                        }
                    },
                )
            }

            LazyColumn(
                verticalArrangement = Arrangement.spacedBy(2.dp),
                modifier = Modifier.weight(1f, fill = false),
            ) {
                if (matchingTopics.isNotEmpty()) {
                    item {
                        SectionHeading(title = strings.topicsTitle, trailingText = "${matchingTopics.size}")
                    }
                    items(matchingTopics, key = { it.key }) { topic ->
                        val isViewing = viewingKey == topic.key
                        val relTime = remember(topic.lastActivityMs, strings.localeCode) {
                            strings.formatRelativeTime(TopicCatalog.relativeTimeParts(topic.lastActivityMs))
                        }
                        val attentionDot: Color? = when (topic.attention) {
                            TopicAttention.RUNNING -> colors.brand
                            TopicAttention.RECOVERY -> colors.danger
                            TopicAttention.UPDATED -> colors.teal
                            TopicAttention.IDLE -> null
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(if (isViewing) colors.secondary.copy(alpha = 0.65f) else Color.Transparent)
                                .clickable {
                                    vm.openSearchSheet(false)
                                    vm.openTopic(topic.session, topic.title)
                                }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Box(modifier = Modifier.size(18.dp), contentAlignment = Alignment.Center) {
                                if (attentionDot != null) {
                                    Box(
                                        modifier = Modifier
                                            .size(8.dp)
                                            .clip(CircleShape)
                                            .background(attentionDot),
                                    )
                                } else {
                                    Icon(
                                        imageVector = if (topic.session.archived) Icons.Outlined.Archive else Icons.Outlined.ChatBubbleOutline,
                                        contentDescription = null,
                                        tint = colors.muted,
                                        modifier = Modifier.size(16.dp),
                                    )
                                }
                            }
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = highlightTerms(topic.title, parsed.textTerms, colors.brand),
                                        color = colors.ink,
                                        fontSize = 14.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f, fill = false),
                                    )
                                    if (!topic.handle.isNullOrBlank()) {
                                        Text(
                                            text = "@${topic.handle}",
                                            color = colors.muted,
                                            fontSize = 11.sp,
                                            fontFamily = FontFamily.Monospace,
                                            maxLines = 1,
                                        )
                                    }
                                    if (isViewing) {
                                        ToneBadge(label = strings.viewingBadge, tone = BadgeTone.NEUTRAL)
                                    } else if (topic.session.archived) {
                                        ToneBadge(label = strings.archivedTab, tone = BadgeTone.NEUTRAL)
                                    }
                                }
                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = topic.project.name,
                                        color = colors.muted,
                                        fontSize = 11.5.sp,
                                        maxLines = 1,
                                    )
                                    val previewText = topic.session.preview.orEmpty()
                                    if (previewText.isNotBlank()) {
                                        Text("·", color = colors.muted.copy(alpha = 0.6f), fontSize = 11.5.sp)
                                        Text(
                                            text = highlightTerms(previewText, parsed.textTerms, colors.brand),
                                            color = colors.muted,
                                            fontSize = 12.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f),
                                        )
                                    }
                                }
                            }
                            if (relTime.isNotBlank()) {
                                Text(
                                    text = relTime,
                                    color = colors.muted.copy(alpha = 0.78f),
                                    fontSize = 11.5.sp,
                                    maxLines = 1,
                                )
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
                    items(uiState.searchResults.take(25)) { hit ->
                        val resolvedTitle = sessionTitlesById[hit.chatId] ?: hit.chatId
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
                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                Text(
                                    text = highlightTerms(hit.preview, parsed.textTerms, colors.brand),
                                    color = colors.ink,
                                    fontSize = 13.5.sp,
                                    maxLines = 2,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                Text(
                                    text = resolvedTitle,
                                    color = colors.muted,
                                    fontSize = 11.5.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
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

private fun highlightTerms(text: String, terms: List<String>, accent: Color): AnnotatedString {
    if (terms.isEmpty() || text.isEmpty()) return AnnotatedString(text)
    val cleanTerms = terms.map { it.trim() }.filter { it.isNotEmpty() }
    if (cleanTerms.isEmpty()) return AnnotatedString(text)
    return buildAnnotatedString {
        append(text)
        val lower = text.lowercase()
        cleanTerms.forEach { term ->
            val needle = term.lowercase()
            var start = lower.indexOf(needle)
            while (start >= 0) {
                addStyle(
                    style = SpanStyle(
                        fontWeight = FontWeight.SemiBold,
                        background = accent.copy(alpha = 0.22f),
                    ),
                    start = start,
                    end = (start + needle.length).coerceAtMost(text.length),
                )
                start = lower.indexOf(needle, start + needle.length)
            }
        }
    }
}
