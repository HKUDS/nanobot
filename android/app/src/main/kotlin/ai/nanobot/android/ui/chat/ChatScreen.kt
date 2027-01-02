package ai.nanobot.android.ui.chat

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.state.SettingsSubpage
import ai.nanobot.android.state.SubagentThreadState
import ai.nanobot.android.ui.chrome.PopoverActionRow
import ai.nanobot.android.ui.chrome.WebComposer
import ai.nanobot.android.ui.chrome.WorkspaceTopBar
import ai.nanobot.core.design.*
import ai.nanobot.core.model.*
import ai.nanobot.core.protocol.*
import android.graphics.BitmapFactory
import android.provider.Settings
import android.util.Base64
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.SizeTransform
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.gestures.animateScrollBy
import androidx.compose.foundation.gestures.detectTapGestures
import androidx.compose.foundation.gestures.detectTransformGestures
import androidx.compose.foundation.gestures.scrollBy
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.LazyListState
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.outlined.OpenInNew
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.rotate
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.PathEffect
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.input.pointer.pointerInput
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import coil3.compose.AsyncImage
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.util.Locale

private data class LightboxMedia(
    val url: String,
    val title: String = "",
    val bitmap: ImageBitmap? = null,
)

private val TrajectoryExpandEnter =
    expandVertically(
        animationSpec = tween(240, easing = TrajectoryGrowthEasing),
        expandFrom = Alignment.Top,
    ) + fadeIn(tween(180, easing = TrajectoryGrowthEasing))

private val TrajectoryExpandExit =
    shrinkVertically(
        animationSpec = tween(200, easing = TrajectoryGrowthEasing),
        shrinkTowards = Alignment.Top,
    ) + fadeOut(tween(140))

private class OpenSnapshotRef(
    var wasExpanded: Boolean,
    var snapshotIds: Set<String>,
)

/**
 * Forward-only bottom scroll helper that advances gently by the exact positive overflow below
 * the viewport bottom without ever jumping back to offset 0 or teleporting past tall items.
 */
private suspend fun scrollToListBottom(listState: LazyListState, animate: Boolean) {
    val info = listState.layoutInfo
    val total = info.totalItemsCount
    if (total <= 0) return
    val lastIdx = total - 1
    val lastVisible = info.visibleItemsInfo.lastOrNull()
    if (lastVisible == null || lastVisible.index < lastIdx) {
        if (animate) {
            listState.animateScrollToItem(lastIdx)
        } else {
            listState.scrollToItem(lastIdx)
        }
        val afterInfo = listState.layoutInfo
        val afterLast = afterInfo.visibleItemsInfo.lastOrNull()
        if (afterLast != null && afterLast.index == afterInfo.totalItemsCount - 1) {
            val overflow = (afterLast.offset + afterLast.size + afterInfo.afterContentPadding) - afterInfo.viewportEndOffset
            if (overflow > 1) {
                listState.scrollBy(overflow.toFloat())
            }
        }
        return
    }
    val overflow = (lastVisible.offset + lastVisible.size + info.afterContentPadding) - info.viewportEndOffset
    if (overflow > 1) {
        if (animate) {
            listState.animateScrollBy(
                value = overflow.toFloat(),
                animationSpec = tween(200, easing = TrajectoryGrowthEasing),
            )
        } else {
            listState.scrollBy(overflow.toFloat())
        }
    }
}

@Composable
private fun RotatingChevron(
    expanded: Boolean,
    tint: Color,
    size: Dp = 15.dp,
) {
    val rotation by animateFloatAsState(
        targetValue = if (expanded) 180f else 0f,
        animationSpec = tween(220, easing = TrajectoryGrowthEasing),
        label = "chevron_rotate",
    )
    Icon(
        imageVector = Icons.Rounded.ExpandMore,
        contentDescription = null,
        tint = tint,
        modifier = Modifier
            .size(size)
            .rotate(rotation),
    )
}

/**
 * Exact WebUI `trajectory-row-glide` (`240ms`, `cubic-bezier(0.22, 1, 0.36, 1)`):
 * pure smooth opacity dissolve (`0 -> 1`, zero vertical offset jitter) when a live step enters.
 */
private fun Modifier.trajectoryRowGlide(animate: Boolean): Modifier = composed {
    val context = LocalContext.current
    val reducedMotion = remember(context) {
        runCatching {
            Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
        }.getOrDefault(false)
    }
    val play = remember { animate && !reducedMotion }
    if (!play) return@composed this
    val progress = remember { Animatable(0f) }
    LaunchedEffect(Unit) {
        progress.animateTo(1f, tween(240, easing = TrajectoryGrowthEasing))
    }
    graphicsLayer {
        alpha = progress.value
    }
}

/**
 * Full-parity native Jetpack Compose Chat screen matching WebUI (`ThreadViewport.tsx`,
 * `AgentActivityCluster.tsx`, `TrajectoryTimeline.tsx`, `MessageBubble.tsx`, `SubagentTaskDock.tsx`,
 * `GoalIsland.tsx`, `FilePreviewPanelView.tsx`, `RecoveryNotice.tsx`, `StreamErrorNotice.tsx`).
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun ChatScreen(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()
    val chat = uiState.chat
    val transcript = chat.transcript
    val prefs = uiState.preferences

    val listState = rememberLazyListState()
    var showTopicSwitcher by remember { mutableStateOf(false) }
    var actionTarget by remember { mutableStateOf<TranscriptRow?>(null) }
    var editingUserRowId by remember(chat.chatId) { mutableStateOf<String?>(null) }
    var lightboxMedia by remember { mutableStateOf<LightboxMedia?>(null) }

    // Deduplicate consecutive compaction dividers (keep latest) matching ThreadMessages.tsx:1183
    val displayRows = remember(transcript.rows) {
        val lastCompactionIdx = transcript.rows.indexOfLast { it is TranscriptRow.Compaction }
        transcript.rows.filterIndexed { idx, row ->
            row !is TranscriptRow.Compaction || idx == lastCompactionIdx
        }
    }

    // Preserve scroll anchor when loadOlderMessages() prepends rows at index 0
    var prevFirstRowId by remember(chat.chatId) { mutableStateOf<String?>(null) }
    var prevRowCount by remember(chat.chatId) { mutableIntStateOf(0) }
    LaunchedEffect(displayRows.firstOrNull()?.id, displayRows.size) {
        val firstId = displayRows.firstOrNull()?.id
        val prevId = prevFirstRowId
        if (prevId != null && firstId != null && prevId != firstId && displayRows.size > prevRowCount) {
            val shiftedIndex = displayRows.indexOfFirst { it.id == prevId }
            if (shiftedIndex > 0) {
                val curFirst = listState.firstVisibleItemIndex
                val curOffset = listState.firstVisibleItemScrollOffset
                listState.scrollToItem((curFirst + shiftedIndex).coerceAtLeast(0), curOffset)
            }
        }
        prevFirstRowId = firstId
        prevRowCount = displayRows.size
    }

    // Smart camera follow state machine (pauses on user scroll up or disclosure interaction, follows streaming smoothly forward-only)
    val isAtBottom by remember {
        derivedStateOf {
            val info = listState.layoutInfo
            val total = info.totalItemsCount
            if (total == 0) return@derivedStateOf true
            if (!listState.canScrollForward) return@derivedStateOf true
            val lastVisible = info.visibleItemsInfo.lastOrNull() ?: return@derivedStateOf true
            lastVisible.index >= total - 1 &&
                (lastVisible.offset + lastVisible.size + info.afterContentPadding) <= info.viewportEndOffset + 72
        }
    }
    var userScrolledAway by remember(chat.chatId) { mutableStateOf(false) }
    var suppressAutoFollowUntilMs by remember(chat.chatId) { mutableLongStateOf(0L) }
    LaunchedEffect(listState.isScrollInProgress, isAtBottom) {
        if (isAtBottom) {
            userScrolledAway = false
        } else if (listState.isScrollInProgress) {
            userScrolledAway = true
        }
    }

    val trailingContentSignal = remember(displayRows) {
        when (val last = displayRows.lastOrNull()) {
            is TranscriptRow.Assistant -> last.text.length
            is TranscriptRow.ActivityCluster -> last.entries.size * 100 +
                (last.entries.lastOrNull() as? TrajectoryEntry.ReasoningStep)?.text.orEmpty().length
            is TranscriptRow.Reasoning -> last.text.length
            else -> 0
        }
    }

    // Auto-follow new rows and streaming content growth strictly forward-only when user has not scrolled away
    LaunchedEffect(displayRows.size, transcript.recovery != null) {
        if (!userScrolledAway && displayRows.isNotEmpty() && System.currentTimeMillis() >= suppressAutoFollowUntilMs) {
            scrollToListBottom(listState, animate = true)
        }
    }
    LaunchedEffect(trailingContentSignal) {
        if (!userScrolledAway && transcript.isWorking && displayRows.isNotEmpty() && System.currentTimeMillis() >= suppressAutoFollowUntilMs) {
            scrollToListBottom(listState, animate = false)
        }
    }

    val isBlankHero = chat.chatId == null && displayRows.isEmpty()
    val breadcrumbTitle = when {
        chat.isTemporary && chat.title.isBlank() -> strings.temporaryTopic
        chat.title.isNotBlank() -> chat.title
        else -> null
    }

    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()
    val hasActiveGoal = transcript.goalState?.active == true
    val hasSubagents = transcript.subagents.isNotEmpty()
    val extraDockPadding = (if (hasActiveGoal) 48.dp else 0.dp) + (if (hasSubagents) 48.dp else 0.dp)

    val streamMode = remember(prefs.streamingTextMode) { StreamRevealMode.fromPref(prefs.streamingTextMode) }
    val resolveMediaUrl: (String) -> String = remember(vm.gateway) { { url -> vm.gateway.mediaUrl(url) } }

    LiquidBackdropHost(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.canvas),
        backdrop = {
            ThemeBackdrop(hero = isBlankHero)

            Box(modifier = Modifier.fillMaxSize()) {
                when {
                    chat.loading && displayRows.isEmpty() -> {
                        CircularProgressIndicator(
                            modifier = Modifier
                                .align(Alignment.Center)
                                .size(24.dp),
                            strokeWidth = 2.dp,
                            color = colors.muted,
                        )
                    }

                    displayRows.isEmpty() -> {
                        if (chat.isTemporary) {
                            Column(
                                modifier = Modifier
                                    .align(Alignment.Center)
                                    .padding(horizontal = 36.dp)
                                    .padding(bottom = 84.dp),
                                horizontalAlignment = Alignment.CenterHorizontally,
                                verticalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Text(
                                    text = strings.temporaryTopic,
                                    color = colors.ink,
                                    fontSize = 18.sp,
                                    fontWeight = FontWeight.Medium,
                                )
                                Text(
                                    text = strings.temporaryDescription,
                                    color = colors.muted,
                                    fontSize = 13.5.sp,
                                    lineHeight = 20.sp,
                                    textAlign = TextAlign.Center,
                                )
                            }
                        }
                    }

                    else -> {
                        LazyColumn(
                            state = listState,
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(
                                start = 16.dp,
                                end = 16.dp,
                                top = statusTop + 62.dp,
                                bottom = navBottom + 186.dp + extraDockPadding,
                            ),
                            verticalArrangement = Arrangement.spacedBy(14.dp),
                        ) {
                            if (chat.hasMoreBefore) {
                                item(key = "load-older") {
                                    Box(
                                        modifier = Modifier.fillMaxWidth(),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        TextButton(onClick = { vm.loadOlderMessages() }) {
                                            Text(strings.loadOlder, color = colors.muted, fontSize = 13.sp)
                                        }
                                    }
                                }
                            }

                            items(displayRows, key = { it.id }) { row ->
                                when (row) {
                                    is TranscriptRow.User -> {
                                        val isEditing = editingUserRowId == row.id
                                        val canEdit = isUserRowEditable(row, transcript.isWorking)
                                        UserMessageBubble(
                                            row = row,
                                            isEditing = isEditing,
                                            canEdit = canEdit,
                                            resolveMediaUrl = resolveMediaUrl,
                                            onOpenImage = { url, title -> lightboxMedia = LightboxMedia(url, title) },
                                            onCopy = {
                                                clipboard.setText(AnnotatedString(row.text))
                                                vm.showToast(strings.copied, ToastTone.INFO)
                                            },
                                            onStartEdit = {
                                                if (canEdit) editingUserRowId = row.id
                                            },
                                            onCancelEdit = { editingUserRowId = null },
                                            onSubmitEdit = { newText ->
                                                val srcId = row.resolvedSourceId
                                                if (!srcId.isNullOrBlank()) {
                                                    editingUserRowId = null
                                                    vm.editUserMessage(srcId, newText)
                                                }
                                            },
                                            onMoreActions = { actionTarget = row },
                                        )
                                    }

                                    is TranscriptRow.ActivityCluster -> {
                                        val activeRetry = transcript.retry?.takeIf {
                                            row.isRunning && (it.turnId == null || it.turnId == row.turnId)
                                        }
                                        ActivityClusterBlock(
                                            row = row,
                                            retry = activeRetry,
                                            activityMode = prefs.activityMode,
                                            fileEditMode = prefs.fileEditMode,
                                            codeWrap = prefs.codeWrap,
                                            streamMode = streamMode,
                                            resolveMediaUrl = resolveMediaUrl,
                                            onHydrateTrace = { ref -> vm.hydrateTraceDetail(row.id, ref) },
                                            onOpenFile = { path -> vm.openFilePreview(path) },
                                            onOpenImage = { url, alt -> lightboxMedia = LightboxMedia(url, alt) },
                                            onOpenSubagent = { task -> vm.openSubagentThread(task) },
                                            onCopyCommand = { cmd ->
                                                clipboard.setText(AnnotatedString(cmd))
                                                vm.showToast(strings.rawText("message.agentActivity.copiedCommand"), ToastTone.INFO)
                                            },
                                            onToggleDisclosure = {
                                                suppressAutoFollowUntilMs = System.currentTimeMillis() + 700L
                                            },
                                        )
                                    }

                                    is TranscriptRow.Reasoning -> ReasoningBlock(
                                        row = row,
                                        activityMode = prefs.activityMode,
                                        codeWrap = prefs.codeWrap,
                                        streamMode = streamMode,
                                    )

                                    is TranscriptRow.Activity -> ActivityBlock(
                                        row = row,
                                        activityMode = prefs.activityMode,
                                        onOpenTrace = { vm.loadTraceDetail(it) },
                                        onOpenFile = { vm.openFilePreview(it) },
                                        onCopyCommand = { cmd ->
                                            clipboard.setText(AnnotatedString(cmd))
                                            vm.showToast(strings.rawText("message.agentActivity.copiedCommand"), ToastTone.INFO)
                                        },
                                    )

                                    is TranscriptRow.FileEdits -> FileEditsBlock(
                                        row = row,
                                        fileEditMode = prefs.fileEditMode,
                                        codeWrap = prefs.codeWrap,
                                        onOpenFile = { vm.openFilePreview(it) },
                                    )

                                    is TranscriptRow.Assistant -> AssistantMessageBlock(
                                        row = row,
                                        codeWrap = prefs.codeWrap,
                                        streamMode = streamMode,
                                        resolveMediaUrl = resolveMediaUrl,
                                        onOpenFile = { vm.openFilePreview(it) },
                                        onOpenImage = { url, alt -> lightboxMedia = LightboxMedia(url, alt) },
                                        onCopy = {
                                            clipboard.setText(AnnotatedString(row.text))
                                            vm.showToast(strings.copied, ToastTone.INFO)
                                        },
                                        onQuote = {
                                            if (row.text.isNotBlank()) vm.addQuote(row.text)
                                        },
                                        onFork = row.forkBeforeUserIndex?.let { beforeIdx ->
                                            { vm.forkFromAssistant(beforeIdx) }
                                        },
                                        onMoreActions = { actionTarget = row },
                                    )

                                    is TranscriptRow.FailureNotice -> FailureNoticeCard(
                                        row = row,
                                        onOpenSettings = { vm.openSettings(SettingsSubpage.MODELS) },
                                    )

                                    is TranscriptRow.TurnStopped -> SubtleDividerRow(label = strings.responseStopped)

                                    is TranscriptRow.ForkBoundary -> SubtleDividerRow(label = strings.forkDivider)

                                    is TranscriptRow.Compaction -> SubtleDividerRow(
                                        label = strings.compactionLabel(row.reason, row.phase),
                                    )
                                }
                            }

                            // Standalone retry status notice if no active cluster is displaying it
                            val standaloneRetry = transcript.retry?.takeIf {
                                displayRows.none { r -> r is TranscriptRow.ActivityCluster && r.isRunning }
                            }
                            if (standaloneRetry != null) {
                                item(key = "standalone-retry") {
                                    RetryStatusStrip(retry = standaloneRetry)
                                }
                            }

                            // Localized recovery notice matching WebUI RecoveryNotice.tsx
                            transcript.recovery?.let { rec ->
                                item(key = "recovery") {
                                    RecoveryNoticeCard(
                                        rec = rec,
                                        onContinue = { vm.handleRecovery("continue", rec.recoveryId) },
                                        onDismiss = { vm.handleRecovery("dismiss", rec.recoveryId) },
                                        onOpenSettings = { vm.openSettings(SettingsSubpage.MODELS) },
                                    )
                                }
                            }
                        }
                    }
                }
            }
        },
        overlay = {
            // Bottom dock stack: Scroll-to-Bottom orb -> Goal Island -> Subagent Dock -> WebComposer
            Column(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .fillMaxWidth(),
                horizontalAlignment = Alignment.CenterHorizontally,
            ) {
                // Floating Liquid Glass Scroll-to-Bottom Pill / Orb (WebUI ThreadViewport.tsx:1680)
                AnimatedVisibility(
                    visible = userScrolledAway && displayRows.isNotEmpty(),
                    enter = fadeIn(tween(180)) +
                        scaleIn(tween(220, easing = TrajectoryGrowthEasing), initialScale = 0.88f) +
                        slideInVertically(tween(220, easing = TrajectoryGrowthEasing)) { it / 2 },
                    exit = fadeOut(tween(150)) +
                        scaleOut(tween(180, easing = TrajectoryGrowthEasing), targetScale = 0.88f) +
                        slideOutVertically(tween(180)) { it / 2 },
                    modifier = Modifier.padding(bottom = 10.dp),
                ) {
                    val isLive = transcript.isWorking
                    LiquidGlassBox(
                        shape = CircleShape,
                        cornerRadiusDp = 18.dp,
                        style = LiquidGlassStyle.CAPSULE,
                        onClick = {
                            userScrolledAway = false
                            suppressAutoFollowUntilMs = 0L
                            scope.launch {
                                scrollToListBottom(listState, animate = true)
                            }
                        },
                        modifier = (if (isLive) Modifier.height(36.dp) else Modifier.size(36.dp))
                            .animateContentSize(tween(220, easing = TrajectoryGrowthEasing)),
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = if (isLive) 13.dp else 0.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(5.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.ArrowDownward,
                                contentDescription = if (isLive) strings.returnToLive else strings.scrollToBottom,
                                tint = colors.ink,
                                modifier = Modifier.size(16.dp),
                            )
                            if (isLive) {
                                Text(
                                    text = strings.returnToLive,
                                    color = colors.ink,
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.Medium,
                                )
                            }
                        }
                    }
                }

                // Active Goal Island (WebUI GoalIsland.tsx) with smooth dock enter/exit
                val activeGoal = transcript.goalState?.takeIf { it.active }
                var lastGoal by remember { mutableStateOf<GoalStateWire?>(null) }
                val displayGoal = activeGoal ?: lastGoal
                SideEffect { if (activeGoal != null) lastGoal = activeGoal }
                AnimatedVisibility(
                    visible = activeGoal != null,
                    enter = expandVertically(tween(260, easing = TrajectoryPulseEasing)) +
                        fadeIn(tween(200)) +
                        slideInVertically(tween(240, easing = TrajectoryGrowthEasing)) { it / 3 },
                    exit = shrinkVertically(tween(220, easing = TrajectoryPulseEasing)) +
                        fadeOut(tween(150)) +
                        slideOutVertically(tween(200)) { it / 3 },
                ) {
                    displayGoal?.let { goal ->
                        GoalIslandDock(
                            goal = goal,
                            onCancelGoal = { vm.cancelActiveGoal() },
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp),
                        )
                    }
                }

                // Subagent Task Dock (WebUI SubagentTaskDock.tsx) with smooth dock enter/exit
                var lastSubagents by remember { mutableStateOf<List<SubagentTaskWire>>(emptyList()) }
                val displaySubagents = if (transcript.subagents.isNotEmpty()) transcript.subagents else lastSubagents
                SideEffect { if (transcript.subagents.isNotEmpty()) lastSubagents = transcript.subagents }
                AnimatedVisibility(
                    visible = transcript.subagents.isNotEmpty(),
                    enter = expandVertically(tween(260, easing = TrajectoryPulseEasing)) +
                        fadeIn(tween(200)) +
                        slideInVertically(tween(240, easing = TrajectoryGrowthEasing)) { it / 3 },
                    exit = shrinkVertically(tween(220, easing = TrajectoryPulseEasing)) +
                        fadeOut(tween(150)) +
                        slideOutVertically(tween(200)) { it / 3 },
                ) {
                    if (displaySubagents.isNotEmpty()) {
                        SubagentTaskDock(
                            tasks = displaySubagents,
                            onOpenTask = { vm.openSubagentThread(it) },
                            onStopTask = { vm.cancelSubagentTask(it.taskId) },
                            modifier = Modifier.padding(horizontal = 14.dp, vertical = 4.dp),
                        )
                    }
                }

                WebComposer(
                    uiState = uiState,
                    vm = vm,
                    isRunning = transcript.isWorking,
                    onSend = {
                        userScrolledAway = false
                        vm.sendCurrentDraft()
                    },
                    showMetaFooter = true,
                )
            }

            WorkspaceTopBar(
                uiState = uiState,
                vm = vm,
                breadcrumbLabel = breadcrumbTitle,
                isHeroSurface = isBlankHero,
                onBreadcrumbClick = if (uiState.openSessions.isNotEmpty()) {
                    { showTopicSwitcher = true }
                } else null,
            )
        },
    )

    // Topic quick-switcher sheet
    if (showTopicSwitcher) {
        val catalog = remember(uiState.openSessions, uiState.sidebarState, uiState.activeDialogues) {
            uiState.buildTopicCatalog(strings.generalScope)
        }
        ModalBottomSheet(
            onDismissRequest = { showTopicSwitcher = false },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 480.dp)
                    .padding(horizontal = 16.dp)
                    .padding(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                PopoverActionRow(
                    icon = Icons.Outlined.EditNote,
                    label = strings.newTopic,
                    onClick = {
                        showTopicSwitcher = false
                        vm.startBlankChat()
                    },
                )
                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp), thickness = 0.5.dp, color = colors.hairline)
                LazyColumn(verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    items(catalog.open.take(20), key = { it.key }) { topic ->
                        val isCurrent = topic.key == chat.sessionKey
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(if (isCurrent) colors.secondary else Color.Transparent)
                                .clickable {
                                    showTopicSwitcher = false
                                    vm.openTopic(topic.session, topic.title)
                                }
                                .padding(horizontal = 12.dp, vertical = 11.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = topic.title,
                                color = colors.ink,
                                fontSize = 14.sp,
                                fontWeight = if (isCurrent) FontWeight.Medium else FontWeight.Normal,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f),
                            )
                            if (isCurrent) {
                                Icon(Icons.Rounded.Check, null, tint = colors.ink, modifier = Modifier.size(16.dp))
                            }
                        }
                    }
                }
            }
        }
    }

    // Message actions sheet (Copy, Quote, Edit on eligible User messages, Fork on completed Assistant messages + metadata)
    actionTarget?.let { target ->
        ModalBottomSheet(
            onDismissRequest = { actionTarget = null },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp)
                    .padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                val rawText = when (target) {
                    is TranscriptRow.User -> target.text
                    is TranscriptRow.Assistant -> target.text
                    else -> ""
                }
                val createdAtMs = when (target) {
                    is TranscriptRow.User -> target.createdAtMs
                    is TranscriptRow.Assistant -> target.createdAtMs
                    else -> 0L
                }
                val targetModel = (target as? TranscriptRow.Assistant)?.modelName?.takeIf { it.isNotBlank() }
                if (createdAtMs > 0L || targetModel != null) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 12.dp, vertical = 6.dp),
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        if (targetModel != null) {
                            Text(
                                text = targetModel,
                                color = colors.muted,
                                fontSize = 11.5.sp,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.weight(1f, fill = false),
                            )
                        }
                        if (createdAtMs > 0L) {
                            val rel = strings.formatRelativeTime(TopicCatalog.relativeTimeParts(createdAtMs))
                            if (rel.isNotBlank()) {
                                Text(
                                    text = rel,
                                    color = colors.muted.copy(alpha = 0.72f),
                                    fontSize = 11.5.sp,
                                )
                            }
                        }
                    }
                    HorizontalDivider(modifier = Modifier.padding(bottom = 4.dp), thickness = 0.5.dp, color = colors.hairline)
                }

                PopoverActionRow(Icons.Outlined.ContentCopy, strings.copy) {
                    clipboard.setText(AnnotatedString(rawText))
                    vm.showToast(strings.copied, ToastTone.INFO)
                    actionTarget = null
                }
                if (rawText.isNotBlank()) {
                    PopoverActionRow(Icons.Outlined.FormatQuote, strings.quote) {
                        vm.addQuote(rawText)
                        actionTarget = null
                    }
                }
                if (target is TranscriptRow.User && isUserRowEditable(target, transcript.isWorking)) {
                    PopoverActionRow(Icons.Outlined.Edit, strings.editMessage) {
                        editingUserRowId = target.id
                        actionTarget = null
                    }
                }
                val forkBeforeIdx = if (target is TranscriptRow.Assistant && !target.streaming) {
                    target.forkBeforeUserIndex
                } else null
                if (forkBeforeIdx != null) {
                    PopoverActionRow(Icons.Outlined.CallSplit, strings.forkFromHere) {
                        vm.forkFromAssistant(forkBeforeIdx)
                        actionTarget = null
                    }
                }
            }
        }
    }

    // Subagent Thread Bottom Sheet (WebUI SubagentTasks.tsx)
    chat.activeSubagentThread?.let { subThread ->
        SubagentThreadSheet(
            state = subThread,
            activityMode = prefs.activityMode,
            fileEditMode = prefs.fileEditMode,
            codeWrap = prefs.codeWrap,
            streamMode = streamMode,
            resolveMediaUrl = resolveMediaUrl,
            onDismiss = { vm.closeSubagentThread() },
            onPromote = { vm.promoteSubagentTask(subThread.task.taskId) },
            onStop = { vm.cancelSubagentTask(subThread.task.taskId) },
            onOpenFile = { vm.openFilePreview(it) },
            onOpenImage = { url, alt -> lightboxMedia = LightboxMedia(url, alt) },
            onCopyCommand = { cmd ->
                clipboard.setText(AnnotatedString(cmd))
                vm.showToast(strings.rawText("message.agentActivity.copiedCommand"), ToastTone.INFO)
            },
        )
    }

    // Rich File Preview Sheet (Image, Markdown Preview/Source toggle, Syntax-Highlighted Code with Line Numbers)
    chat.filePreview?.let { preview ->
        FilePreviewSheet(
            preview = preview,
            codeWrap = prefs.codeWrap,
            resolveMediaUrl = resolveMediaUrl,
            onDismiss = { vm.closeFilePreview() },
            onOpenLightbox = { media -> lightboxMedia = media },
            onCopyContent = { content ->
                clipboard.setText(AnnotatedString(content))
                vm.showToast(strings.copied, ToastTone.INFO)
            },
        )
    }

    // Fallback trace inspector sheet (for legacy non-cluster traces)
    chat.traceDetailText?.let { trace ->
        ModalBottomSheet(
            onDismissRequest = { vm.closeTraceDetail() },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 540.dp)
                    .padding(horizontal = 18.dp)
                    .padding(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(strings.inspectTrace, color = colors.ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f, fill = false)
                        .verticalScroll(rememberScrollState()),
                ) {
                    NanobotCodeBlock(
                        lang = "json",
                        code = trace,
                        softWrap = prefs.codeWrap,
                        showLineNumbers = true,
                        copyLabel = strings.codeCopy,
                        copiedLabel = strings.codeCopied,
                        copyAria = strings.codeCopyAria,
                        fallbackLanguage = strings.codeFallbackLanguage,
                    )
                }
            }
        }
    }

    // Full-screen pinch-to-zoom Image Lightbox
    lightboxMedia?.let { media ->
        ImageLightboxDialog(
            media = media,
            onDismiss = { lightboxMedia = null },
        )
    }
}

// ==================== User Message Bubble ====================

private fun isUserRowEditable(row: TranscriptRow.User, isWorking: Boolean): Boolean {
    if (isWorking) return false
    if (row.deliveryStatus != DeliveryStatus.ACCEPTED) return false
    if (row.resolvedSourceId.isNullOrBlank()) return false
    val trimmed = row.text.trim()
    if (trimmed.isEmpty() && row.mediaUrls.isEmpty() && row.mediaAttachments.isEmpty()) return false
    if (trimmed.startsWith("/") || trimmed.startsWith("!")) return false
    if (trimmed.startsWith("> [!QUOTE]") || !row.quotedText.isNullOrBlank()) return false
    if (row.cliApps.isNotEmpty() || row.mcpPresets.isNotEmpty() || row.sessionMentions.isNotEmpty()) return false
    return true
}

private fun parseQuotedUserMessage(rawText: String, explicitQuote: String?): Pair<String?, String> {
    if (!explicitQuote.isNullOrBlank()) return explicitQuote.trim() to rawText
    val normalized = rawText.replace("\r\n", "\n")
    if (!normalized.startsWith("> [!QUOTE]")) return null to rawText
    val lines = normalized.lines()
    val quoteLines = mutableListOf<String>()
    var idx = 1
    while (idx < lines.size) {
        val l = lines[idx]
        if (l.startsWith(">")) {
            quoteLines.add(l.removePrefix(">").trimStart())
            idx++
        } else {
            break
        }
    }
    while (idx < lines.size && lines[idx].isBlank()) idx++
    val body = lines.drop(idx).joinToString("\n")
    val quote = quoteLines.joinToString("\n").trim().takeIf { it.isNotEmpty() }
    return quote to body
}

@Composable
private fun UserMessageBubble(
    row: TranscriptRow.User,
    isEditing: Boolean,
    canEdit: Boolean,
    resolveMediaUrl: (String) -> String,
    onOpenImage: (url: String, title: String) -> Unit,
    onCopy: () -> Unit,
    onStartEdit: () -> Unit,
    onCancelEdit: () -> Unit,
    onSubmitEdit: (String) -> Unit,
    onMoreActions: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val uriHandler = LocalUriHandler.current

    val (quoteBlock, bodyText) = remember(row.text, row.quotedText) {
        parseQuotedUserMessage(row.text, row.quotedText)
    }
    val attachments = remember(row.mediaAttachments, row.mediaUrls) {
        resolveDisplayAttachments(row.mediaAttachments, row.mediaUrls)
    }

    var isOverflowing by remember(row.id, bodyText) { mutableStateOf(bodyText.length > 440) }
    var expanded by remember(row.id) { mutableStateOf(false) }
    var editDraft by remember(row.id, isEditing) { mutableStateOf(row.text) }

    val safeOpenUrl: (String) -> Unit = remember(uriHandler) {
        { url -> runCatching { uriHandler.openUri(url) } }
    }
    val styledBody = remember(bodyText, colors) {
        buildUserHighlightedText(bodyText, colors, safeOpenUrl)
    }

    Column(
        modifier = Modifier.fillMaxWidth(),
        horizontalAlignment = Alignment.End,
        verticalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        // Quoted context card above bubble (WebUI UserQuotedContext)
        if (!quoteBlock.isNullOrBlank()) {
            Row(
                modifier = Modifier
                    .widthIn(max = 310.dp)
                    .height(IntrinsicSize.Min)
                    .padding(horizontal = 4.dp),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Box(
                    modifier = Modifier
                        .width(2.5.dp)
                        .fillMaxHeight()
                        .clip(RoundedCornerShape(2.dp))
                        .background(colors.muted.copy(alpha = 0.45f)),
                )
                Text(
                    text = quoteBlock,
                    color = colors.muted,
                    fontSize = 12.5.sp,
                    lineHeight = 18.sp,
                    maxLines = 4,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        // Media gallery & attachments attached to user message
        if (attachments.isNotEmpty()) {
            Box(modifier = Modifier.widthIn(max = 310.dp)) {
                MessageAttachmentsGallery(
                    attachments = attachments,
                    resolveMediaUrl = resolveMediaUrl,
                    onOpenImage = onOpenImage,
                    onOpenFileUrl = safeOpenUrl,
                )
            }
        }

        // Main bubble (inline editor OR collapsible message surface)
        if (isEditing) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(20.dp))
                    .background(colors.surface)
                    .border(1.dp, colors.brand.copy(alpha = 0.45f), RoundedCornerShape(20.dp))
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                OutlinedTextField(
                    value = editDraft,
                    onValueChange = { editDraft = it },
                    modifier = Modifier.fillMaxWidth(),
                    shape = RoundedCornerShape(14.dp),
                    textStyle = LocalTextStyle.current.copy(
                        color = colors.ink,
                        fontSize = colors.readingSp,
                        lineHeight = colors.readingSp * 1.48f,
                    ),
                    maxLines = 8,
                )
                Text(
                    text = strings.editReplaceHint,
                    color = colors.muted,
                    fontSize = 11.5.sp,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.End,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    TextButton(onClick = onCancelEdit) {
                        Text(strings.cancel, color = colors.muted, fontSize = 13.sp)
                    }
                    Spacer(Modifier.width(4.dp))
                    Button(
                        onClick = { onSubmitEdit(editDraft) },
                        enabled = editDraft.trim().isNotEmpty(),
                        shape = CircleShape,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.primaryButton,
                            contentColor = colors.onPrimaryButton,
                        ),
                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
                    ) {
                        Text(strings.editResend, fontSize = 13.sp)
                    }
                }
            }
        } else if (bodyText.isNotEmpty()) {
            val bubbleShape = RoundedCornerShape(20.dp)
            val isDashed = row.isTemporary || row.deliveryStatus == DeliveryStatus.SENDING || row.waitingForModel
            val bubbleBg = if (row.isTemporary) colors.userBubble.copy(alpha = 0.45f) else colors.userBubble

            Box(
                modifier = Modifier
                    .widthIn(max = 310.dp)
                    .clip(bubbleShape)
                    .background(bubbleBg)
                    .then(
                        if (isDashed) {
                            Modifier.dashedRoundedBorder(
                                color = if (row.isTemporary) colors.brand.copy(alpha = 0.48f) else colors.hairline,
                                cornerRadiusDp = 20.dp,
                            )
                        } else Modifier,
                    ),
            ) {
                Column(
                    modifier = Modifier.padding(horizontal = 15.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Box {
                        Text(
                            text = styledBody,
                            color = colors.ink,
                            fontSize = colors.readingSp,
                            lineHeight = colors.readingSp * 1.52f,
                            maxLines = if (isOverflowing && !expanded) 7 else Int.MAX_VALUE,
                            overflow = TextOverflow.Clip,
                            onTextLayout = { layout ->
                                if (!expanded && (layout.lineCount > 7 || layout.hasVisualOverflow)) {
                                    isOverflowing = true
                                }
                            },
                        )
                        if (isOverflowing && !expanded) {
                            Box(
                                modifier = Modifier
                                    .align(Alignment.BottomCenter)
                                    .fillMaxWidth()
                                    .height(34.dp)
                                    .background(
                                        Brush.verticalGradient(
                                            listOf(Color.Transparent, bubbleBg),
                                        ),
                                    ),
                            )
                        }
                    }

                    if (isOverflowing) {
                        Row(
                            modifier = Modifier
                                .align(Alignment.CenterHorizontally)
                                .clip(CircleShape)
                                .clickable { expanded = !expanded }
                                .padding(horizontal = 10.dp, vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(3.dp),
                        ) {
                            Text(
                                text = if (expanded) strings.collapseMessage else strings.expandMessage,
                                color = colors.muted,
                                fontSize = 11.5.sp,
                                fontWeight = FontWeight.Medium,
                            )
                            RotatingChevron(expanded = expanded, tint = colors.muted, size = 14.dp)
                        }
                    }
                }
            }
        }

        // Delivery status row OR subtle inline Copy / Edit / More actions
        Row(
            modifier = Modifier.padding(horizontal = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            when {
                row.deliveryStatus == DeliveryStatus.SENDING -> {
                    CircularProgressIndicator(
                        modifier = Modifier.size(11.dp),
                        strokeWidth = 1.5.dp,
                        color = colors.muted,
                    )
                    Text(
                        text = strings.rawText("message.delivery.sending"),
                        color = colors.muted.copy(alpha = 0.78f),
                        fontSize = 11.sp,
                    )
                }
                row.deliveryStatus == DeliveryStatus.FAILED -> {
                    Icon(Icons.Outlined.ErrorOutline, null, tint = colors.danger, modifier = Modifier.size(13.dp))
                    Text(
                        text = row.deliveryErrorDetail?.takeIf { it.isNotBlank() }
                            ?: strings.rawText("message.delivery.failed"),
                        color = colors.danger,
                        fontSize = 11.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                row.waitingForModel -> {
                    Text(
                        text = strings.rawText("message.delivery.waiting"),
                        color = colors.muted.copy(alpha = 0.75f),
                        fontSize = 11.sp,
                    )
                }
                !isEditing -> {
                    MessageMiniActionIcon(
                        icon = Icons.Outlined.ContentCopy,
                        contentDescription = strings.copy,
                        onClick = onCopy,
                    )
                    if (canEdit) {
                        MessageMiniActionIcon(
                            icon = Icons.Outlined.Edit,
                            contentDescription = strings.editMessage,
                            onClick = onStartEdit,
                        )
                    }
                    MessageMiniActionIcon(
                        icon = Icons.Rounded.MoreHoriz,
                        contentDescription = strings.moreActions,
                        onClick = onMoreActions,
                    )
                }
            }
        }
    }
}

private fun Modifier.dashedRoundedBorder(color: Color, cornerRadiusDp: Dp): Modifier =
    this.drawWithContent {
        drawContent()
        val radius = cornerRadiusDp.toPx()
        drawRoundRect(
            color = color,
            cornerRadius = CornerRadius(radius, radius),
            style = Stroke(
                width = 1.dp.toPx(),
                pathEffect = PathEffect.dashPathEffect(floatArrayOf(6.dp.toPx(), 4.dp.toPx()), 0f),
            ),
        )
    }

private val USER_TOKEN_REGEX = Regex("""(https?://[^\s<>()]+|(?<=^|\s)\$[A-Za-z0-9_\-]+|(?<=^|\s)@[A-Za-z0-9_.\-]+)""")

private fun buildUserHighlightedText(
    text: String,
    colors: NanobotColors,
    onOpenUrl: (String) -> Unit,
): AnnotatedString = buildAnnotatedString {
    if (text.isEmpty()) return@buildAnnotatedString
    // Highlight leading !shell or /command prefix
    val prefixMatch = Regex("""^([!/][^\s]+)""").find(text)
    var cursor = 0
    if (prefixMatch != null) {
        pushStyle(SpanStyle(color = colors.brand, fontWeight = FontWeight.Medium, fontFamily = FontFamily.Monospace))
        append(prefixMatch.value)
        pop()
        cursor = prefixMatch.range.last + 1
    }
    val linkStyles = TextLinkStyles(SpanStyle(color = colors.teal, textDecoration = TextDecoration.Underline))
    for (m in USER_TOKEN_REGEX.findAll(text, startIndex = cursor)) {
        if (m.range.first > cursor) append(text.substring(cursor, m.range.first))
        val tok = m.value
        when {
            tok.startsWith("http://") || tok.startsWith("https://") -> {
                var cleanUrl = tok
                while (cleanUrl.isNotEmpty() && cleanUrl.last() in ".,;:!?)") cleanUrl = cleanUrl.dropLast(1)
                val suffix = tok.drop(cleanUrl.length)
                withLink(
                    LinkAnnotation.Clickable(
                        tag = "url",
                        styles = linkStyles,
                        linkInteractionListener = LinkInteractionListener { _ -> onOpenUrl(cleanUrl) },
                    ),
                ) {
                    append(cleanUrl)
                }
                if (suffix.isNotEmpty()) append(suffix)
            }
            tok.startsWith("$") -> {
                pushStyle(SpanStyle(color = colors.brand, fontWeight = FontWeight.Medium))
                append(tok)
                pop()
            }
            tok.startsWith("@") -> {
                pushStyle(SpanStyle(color = colors.indigo, fontWeight = FontWeight.Medium))
                append(tok)
                pop()
            }
            else -> append(tok)
        }
        cursor = m.range.last + 1
    }
    if (cursor < text.length) append(text.substring(cursor))
}

// ==================== Assistant Message Block ====================

@Composable
private fun AssistantMessageBlock(
    row: TranscriptRow.Assistant,
    codeWrap: Boolean,
    streamMode: StreamRevealMode,
    resolveMediaUrl: (String) -> String,
    onOpenFile: (String) -> Unit,
    onOpenImage: (url: String, alt: String) -> Unit,
    onCopy: () -> Unit,
    onQuote: () -> Unit,
    onFork: (() -> Unit)?,
    onMoreActions: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val uriHandler = LocalUriHandler.current
    val safeOpenUrl: (String) -> Unit = remember(uriHandler) {
        { url -> runCatching { uriHandler.openUri(url) } }
    }
    val attachments = remember(row.mediaAttachments, row.mediaUrls) {
        resolveDisplayAttachments(row.mediaAttachments, row.mediaUrls)
    }
    var justCopied by remember(row.id) { mutableStateOf(false) }
    LaunchedEffect(justCopied) {
        if (justCopied) {
            delay(1500)
            justCopied = false
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 2.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Optional automation / cross-channel source badge
        row.source?.takeIf { it.kind.isNotBlank() }?.let { src ->
            val label = src.label?.ifBlank { null } ?: strings.rawText("message.automationSourceFallback")
            Box(
                modifier = Modifier
                    .clip(CircleShape)
                    .background(colors.secondary.copy(alpha = 0.72f))
                    .padding(horizontal = 9.dp, vertical = 3.dp),
            ) {
                Text(
                    text = label,
                    color = colors.muted,
                    fontSize = 11.sp,
                    fontWeight = FontWeight.Medium,
                )
            }
        }

        // Answer prose (Markdown OR plain `renderAs == "text"`)
        if (row.text.isNotEmpty()) {
            if (row.renderAs.equals("text", ignoreCase = true)) {
                StreamingBlurText(
                    text = row.text,
                    streaming = row.streaming,
                    mode = streamMode,
                    color = colors.ink,
                    fontSize = colors.readingSp,
                    lineHeight = colors.readingSp * 1.54f,
                    resetKey = row.id,
                    modifier = Modifier.fillMaxWidth(),
                )
            } else {
                RichMarkdown(
                    markdown = row.text,
                    codeWrap = codeWrap,
                    streaming = row.streaming,
                    streamMode = streamMode,
                    onOpenFile = onOpenFile,
                    onOpenImage = onOpenImage,
                    resolveMediaUrl = resolveMediaUrl,
                    codeCopyLabel = strings.codeCopy,
                    codeCopiedLabel = strings.codeCopied,
                    codeCopyAria = strings.codeCopyAria,
                    codeFallbackLanguage = strings.codeFallbackLanguage,
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }

        // Assistant media gallery & attachments
        if (attachments.isNotEmpty()) {
            MessageAttachmentsGallery(
                attachments = attachments,
                resolveMediaUrl = resolveMediaUrl,
                onOpenImage = onOpenImage,
                onOpenFileUrl = safeOpenUrl,
            )
        }

        if (row.streaming && row.text.isBlank()) {
            PulseDot(color = colors.muted, size = 5.dp)
        }

        // Fallback model response indicator (WebUI FallbackResponseSources)
        val fallbackSource = remember(row.responseSources) {
            row.responseSources.lastOrNull { it.fallback }
        }
        if (fallbackSource != null) {
            val presetLabel = fallbackSource.preset.ifBlank { fallbackSource.model }
            if (presetLabel.isNotBlank()) {
                Text(
                    text = strings.rawText("message.fallbackResponse", "preset" to presetLabel),
                    color = colors.muted.copy(alpha = 0.78f),
                    fontSize = 11.5.sp,
                )
            }
        }

        // Subtle WebUI mobile inline action bar below completed replies (zero SelectionContainer conflict)
        if (!row.streaming && (row.text.isNotBlank() || attachments.isNotEmpty())) {
            Row(
                modifier = Modifier.padding(top = 1.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                MessageMiniActionIcon(
                    icon = if (justCopied) Icons.Rounded.Check else Icons.Outlined.ContentCopy,
                    contentDescription = strings.copy,
                    tint = if (justCopied) colors.success else colors.muted.copy(alpha = 0.72f),
                    onClick = {
                        justCopied = true
                        onCopy()
                    },
                )
                if (row.text.isNotBlank()) {
                    MessageMiniActionIcon(
                        icon = Icons.Outlined.FormatQuote,
                        contentDescription = strings.quote,
                        onClick = onQuote,
                    )
                }
                if (onFork != null) {
                    MessageMiniActionIcon(
                        icon = Icons.Outlined.CallSplit,
                        contentDescription = strings.forkFromHere,
                        onClick = onFork,
                    )
                }
                MessageMiniActionIcon(
                    icon = Icons.Rounded.MoreHoriz,
                    contentDescription = strings.moreActions,
                    onClick = onMoreActions,
                )
            }
        }
    }
}

@Composable
private fun MessageMiniActionIcon(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    contentDescription: String,
    tint: Color = NanobotTheme.colors.muted.copy(alpha = 0.72f),
    onClick: () -> Unit,
) {
    Box(
        modifier = Modifier
            .size(26.dp)
            .clip(CircleShape)
            .clickable(onClick = onClick),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = contentDescription,
            tint = tint,
            modifier = Modifier.size(15.dp),
        )
    }
}

// ==================== Media Attachments Gallery & Full-Screen Lightbox ====================

private fun resolveDisplayAttachments(
    attachments: List<MediaAttachmentWire>,
    mediaUrls: List<String>,
): List<MediaAttachmentWire> {
    if (attachments.isNotEmpty()) return attachments.filter { it.url.isNotBlank() }
    return mediaUrls.filter { it.isNotBlank() }.map { url ->
        val name = url.substringAfterLast('/').substringBefore('?').ifBlank { null }
        val lower = url.lowercase()
        val kind = when {
            lower.endsWith(".png") || lower.endsWith(".jpg") || lower.endsWith(".jpeg") ||
                lower.endsWith(".webp") || lower.endsWith(".gif") -> "image"
            lower.endsWith(".mp4") || lower.endsWith(".webm") || lower.endsWith(".mov") -> "video"
            else -> "file"
        }
        MediaAttachmentWire(url = url, name = name, kind = kind)
    }
}

@Composable
private fun MessageAttachmentsGallery(
    attachments: List<MediaAttachmentWire>,
    resolveMediaUrl: (String) -> String,
    onOpenImage: (url: String, title: String) -> Unit,
    onOpenFileUrl: (String) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val images = remember(attachments) { attachments.filter { it.isImage } }
    val others = remember(attachments) { attachments.filterNot { it.isImage } }

    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
        if (images.size == 1) {
            val img = images.first()
            val resolved = resolveMediaUrl(img.url)
            val label = img.name ?: strings.rawText("message.imageAttachment")
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 96.dp, max = 240.dp)
                    .clip(RoundedCornerShape(16.dp))
                    .background(colors.inset)
                    .border(0.5.dp, colors.hairline.copy(alpha = 0.45f), RoundedCornerShape(16.dp))
                    .clickable { onOpenImage(resolved, label) },
            ) {
                AsyncImage(
                    model = resolved,
                    contentDescription = label,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier
                        .fillMaxWidth()
                        .heightIn(min = 96.dp, max = 240.dp),
                )
            }
        } else if (images.size > 1) {
            val visible = images.take(4)
            val overflow = (images.size - 4).coerceAtLeast(0)
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                visible.chunked(2).forEachIndexed { rowIdx, pair ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        pair.forEachIndexed { colIdx, img ->
                            val idx = rowIdx * 2 + colIdx
                            val resolved = resolveMediaUrl(img.url)
                            val label = img.name ?: strings.rawText("message.imageAttachment")
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .aspectRatio(1.15f)
                                    .clip(RoundedCornerShape(14.dp))
                                    .background(colors.inset)
                                    .clickable { onOpenImage(resolved, label) },
                            ) {
                                AsyncImage(
                                    model = resolved,
                                    contentDescription = label,
                                    contentScale = ContentScale.Crop,
                                    modifier = Modifier.fillMaxSize(),
                                )
                                if (overflow > 0 && idx == 3) {
                                    Box(
                                        modifier = Modifier
                                            .fillMaxSize()
                                            .background(Color.Black.copy(alpha = 0.52f)),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Text(
                                            text = "+$overflow",
                                            color = Color.White,
                                            fontSize = 18.sp,
                                            fontWeight = FontWeight.SemiBold,
                                        )
                                    }
                                }
                            }
                        }
                        if (pair.size == 1) Spacer(Modifier.weight(1f))
                    }
                }
            }
        }

        others.forEach { file ->
            val resolved = resolveMediaUrl(file.url)
            val label = file.name?.ifBlank { null }
                ?: if (file.isVideo) strings.rawText("message.videoAttachment")
                else strings.rawText("message.fileAttachment")
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.surface)
                    .border(0.5.dp, colors.hairline, RoundedCornerShape(12.dp))
                    .clickable { onOpenFileUrl(resolved) }
                    .padding(horizontal = 12.dp, vertical = 9.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = if (file.isVideo) Icons.Outlined.Movie else Icons.Outlined.InsertDriveFile,
                    contentDescription = null,
                    tint = colors.muted,
                    modifier = Modifier.size(17.dp),
                )
                Text(
                    text = label,
                    color = colors.ink,
                    fontSize = 13.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Icon(
                    imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
                    contentDescription = null,
                    tint = colors.muted,
                    modifier = Modifier.size(14.dp),
                )
            }
        }
    }
}

@Composable
private fun ImageLightboxDialog(
    media: LightboxMedia,
    onDismiss: () -> Unit,
) {
    val strings = LocalStrings.current
    var scale by remember(media) { mutableFloatStateOf(1f) }
    var offset by remember(media) { mutableStateOf(Offset.Zero) }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        Box(
            modifier = Modifier
                .fillMaxSize()
                .background(Color.Black.copy(alpha = 0.94f))
                .pointerInput(Unit) {
                    detectTapGestures(
                        onDoubleTap = {
                            if (scale > 1.05f) {
                                scale = 1f
                                offset = Offset.Zero
                            } else {
                                scale = 2.4f
                            }
                        },
                    )
                }
                .pointerInput(Unit) {
                    detectTransformGestures { _, pan, zoom, _ ->
                        val nextScale = (scale * zoom).coerceIn(1f, 4.5f)
                        scale = nextScale
                        offset = if (nextScale <= 1.01f) Offset.Zero else offset + pan
                    }
                },
        ) {
            val imageModifier = Modifier
                .fillMaxSize()
                .graphicsLayer(
                    scaleX = scale,
                    scaleY = scale,
                    translationX = offset.x,
                    translationY = offset.y,
                )

            if (media.bitmap != null) {
                Image(
                    bitmap = media.bitmap,
                    contentDescription = media.title.ifBlank { null },
                    contentScale = ContentScale.Fit,
                    modifier = imageModifier,
                )
            } else {
                AsyncImage(
                    model = media.url,
                    contentDescription = media.title.ifBlank { null },
                    contentScale = ContentScale.Fit,
                    modifier = imageModifier,
                )
            }

            Row(
                modifier = Modifier
                    .align(Alignment.TopCenter)
                    .fillMaxWidth()
                    .statusBarsPadding()
                    .padding(horizontal = 16.dp, vertical = 12.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = media.title,
                    color = Color.White.copy(alpha = 0.88f),
                    fontSize = 13.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                Box(
                    modifier = Modifier
                        .size(36.dp)
                        .clip(CircleShape)
                        .background(Color.White.copy(alpha = 0.14f))
                        .clickable(onClick = onDismiss),
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = strings.close,
                        tint = Color.White,
                        modifier = Modifier.size(18.dp),
                    )
                }
            }
        }
    }
}

// ==================== Unified AgentActivityCluster & Git-Graph Timeline ====================

@Composable
private fun ActivityClusterBlock(
    row: TranscriptRow.ActivityCluster,
    retry: RetryBanner?,
    activityMode: String,
    fileEditMode: String,
    codeWrap: Boolean,
    streamMode: StreamRevealMode,
    resolveMediaUrl: (String) -> String,
    onHydrateTrace: (String) -> Unit,
    onOpenFile: (String) -> Unit,
    onOpenImage: (url: String, alt: String) -> Unit,
    onOpenSubagent: (SubagentTaskWire) -> Unit,
    onCopyCommand: (String) -> Unit,
    onToggleDisclosure: () -> Unit = {},
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current

    // Exact WebUI activityMode semantics: "auto" starts collapsed even while running and stays collapsed on finish!
    var userToggled by remember(row.id) { mutableStateOf<Boolean?>(null) }
    val expanded = userToggled ?: (activityMode == "expanded")

    // Snapshot entry IDs that already exist at the moment the cluster opens so existing rows
    // appear rock-solid during the top-anchored disclosure reveal while brand-new live rows
    // arriving after opening still animate in with comet draw-on & bloom.
    val openSnapshot = remember(row.id) { OpenSnapshotRef(expanded, emptySet()) }
    if (expanded && !openSnapshot.wasExpanded) {
        openSnapshot.snapshotIds = row.entries.mapTo(HashSet()) { it.id }
        openSnapshot.wasExpanded = true
    } else if (!expanded && openSnapshot.wasExpanded) {
        openSnapshot.wasExpanded = false
    }

    // Live 1-second ticker while cluster is running or retrying
    var nowMs by remember(row.id) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(row.id, row.isRunning, retry != null) {
        while (row.isRunning || retry != null) {
            nowMs = System.currentTimeMillis()
            delay(1000L)
        }
    }

    val graph = remember(row.entries, row.stopped) { row.buildGraph() }
    val stats = remember(row.calls, row.fileEdits) { row.summaryStats }

    // Live elapsed duration string
    val durationLabel = remember(row.isRunning, row.workingSinceMs, row.latencyMs, nowMs, strings.localeCode) {
        val latency = row.latencyMs
        when {
            row.isRunning && row.workingSinceMs != null -> {
                val parts = TopicCatalog.elapsedParts(row.workingSinceMs, nowMs)
                if (parts.minutes > 0L || parts.seconds > 0L) strings.formatElapsed(parts) else ""
            }
            latency != null && latency > 0L -> {
                val totalSec = (latency / 1000L).coerceAtLeast(1L)
                strings.formatElapsed(ElapsedDurationParts(totalSec / 60L, totalSec % 60L))
            }
            else -> ""
        }
    }

    // Header label (retry countdown -> live verb -> stopped -> worked + structured summary)
    val headerText = remember(row.isRunning, row.stopped, row.pending, row.entries, stats, durationLabel, retry, nowMs, strings.localeCode) {
        when {
            retry != null -> {
                val reason = strings.retryErrorLabel(retry.errorKind)
                val secLeft = retry.nextRetryAtMs?.let { ((it - nowMs) / 1000L).toInt().coerceAtLeast(0) } ?: retry.retryAfterS
                if (secLeft != null && secLeft > 0) "$reason · ${strings.retryInSeconds(secLeft)}"
                else "$reason · ${strings.rawText("message.retrying")}"
            }
            row.isRunning -> {
                val hasStreamingReasoning = row.entries.lastOrNull() is TrajectoryEntry.ReasoningStep
                val verb = when {
                    row.pending && row.calls.isEmpty() -> strings.thinking
                    stats.runningCount > 0 -> strings.formatActivitySummary(stats)
                    hasStreamingReasoning -> strings.thinking
                    else -> strings.working
                }
                if (durationLabel.isNotBlank()) "$verb · $durationLabel" else verb
            }
            row.stopped -> {
                val base = if (durationLabel.isNotBlank()) strings.activityStoppedFor(durationLabel) else strings.activityStopped
                val summary = if (stats.totalTools > 0 || stats.fileEditCount > 0) strings.formatActivitySummary(stats) else ""
                if (summary.isNotBlank() && summary != strings.activityWorked) "$base · $summary" else base
            }
            else -> {
                val base = if (durationLabel.isNotBlank()) strings.activityWorkedFor(durationLabel) else strings.activityWorked
                val summary = if (stats.totalTools > 0 || stats.fileEditCount > 0) strings.formatActivitySummary(stats) else ""
                if (summary.isNotBlank() && summary != strings.activityWorked) "$base · $summary" else base
            }
        }
    }

    // Latest live step text for collapsed LatestActivityWheel
    val latestWheelText = remember(row.entries, strings.localeCode) {
        when (val last = row.entries.lastOrNull()) {
            is TrajectoryEntry.ToolStep -> {
                val label = strings.localizeToolLabel(last.call.name, last.call.state, last.call.action, last.call.label)
                val hint = last.call.redactedDetail.lineSequence().firstOrNull()?.take(60).orEmpty()
                if (hint.isNotBlank()) "$label · $hint" else label
            }
            is TrajectoryEntry.FileEditStep -> last.edit.resolvedPath
            is TrajectoryEntry.ReasoningStep -> last.text.trim().lineSequence().lastOrNull()?.take(70).orEmpty()
            is TrajectoryEntry.NoteStep -> last.text.take(70)
            null -> ""
        }
    }

    val headerTone by animateColorAsState(
        targetValue = when {
            retry != null || row.stopped -> colors.warning
            row.hasError -> colors.danger
            else -> colors.muted
        },
        animationSpec = tween(240, easing = TrajectoryGrowthEasing),
        label = "cluster_header_tone",
    )

    val liveVerbOnly = remember(row.isRunning, row.pending, row.entries, stats, strings.localeCode) {
        val hasStreamingReasoning = row.entries.lastOrNull() is TrajectoryEntry.ReasoningStep
        when {
            row.pending && row.calls.isEmpty() -> strings.thinking
            stats.runningCount > 0 -> strings.formatActivitySummary(stats)
            hasStreamingReasoning -> strings.thinking
            else -> strings.working
        }
    }

    val hasExpandableContent = row.entries.isNotEmpty() || row.hasDeferredTrace

    Column(
        modifier = Modifier.fillMaxWidth(),
    ) {
        // Exact WebUI `.activity-shell-trigger` with locked minimum height so elapsed updates never shift vertically
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 28.dp)
                .clip(RoundedCornerShape(10.dp))
                .then(
                    if (hasExpandableContent) {
                        Modifier.clickable {
                            val nextOpen = !expanded
                            onToggleDisclosure()
                            userToggled = nextOpen
                            if (nextOpen && row.hasDeferredTrace && !row.hydratingTrace) {
                                row.traceDetailRef?.let(onHydrateTrace)
                            }
                        }
                    } else Modifier,
                )
                .padding(horizontal = 2.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            TrajectoryMiniGraph(
                active = row.isRunning,
                errored = row.hasError,
                stopped = row.stopped,
                hasBranches = graph.laneCount > 1 || graph.hasAsyncBranches,
                hasEdits = row.fileEdits.isNotEmpty(),
            )
            if (row.isRunning && retry == null) {
                Row(
                    modifier = Modifier.weight(1f, fill = false),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Text(
                        text = liveVerbOnly,
                        color = headerTone,
                        fontSize = 12.5.sp,
                        lineHeight = 16.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .shimmer(active = true),
                    )
                    if (durationLabel.isNotBlank()) {
                        AnimatedContent(
                            targetState = durationLabel,
                            transitionSpec = {
                                (slideInVertically(tween(180, easing = TrajectoryWheelEasing)) { it / 2 } + fadeIn(tween(160)))
                                    .togetherWith(slideOutVertically(tween(150, easing = TrajectoryWheelEasing)) { -it / 2 } + fadeOut(tween(120)))
                            },
                            label = "elapsed_roll",
                        ) { dur ->
                            Text(
                                text = dur,
                                color = headerTone.copy(alpha = 0.85f),
                                fontSize = 12.sp,
                                lineHeight = 16.sp,
                                fontWeight = FontWeight.Medium,
                                fontFamily = FontFamily.Monospace,
                                maxLines = 1,
                            )
                        }
                    }
                }
            } else {
                Text(
                    text = headerText,
                    color = headerTone,
                    fontSize = 12.5.sp,
                    lineHeight = 16.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier
                        .weight(1f, fill = false)
                        .shimmer(active = row.isRunning),
                )
            }
            if (!row.isRunning && (stats.totalAdded > 0 || stats.totalDeleted > 0)) {
                DiffPair(added = stats.totalAdded, deleted = stats.totalDeleted)
            }
            if (row.hydratingTrace) {
                CircularProgressIndicator(
                    modifier = Modifier.size(12.dp),
                    strokeWidth = 1.5.dp,
                    color = colors.muted,
                )
            } else if (hasExpandableContent) {
                RotatingChevron(
                    expanded = expanded,
                    tint = colors.muted.copy(alpha = 0.7f),
                    size = 15.dp,
                )
            }
        }

        // Unified top-anchored disclosure container (matches WebUI ThinkingReasoningShell.tsx):
        // Single monotonic SizeTransform(clip = true) anchored at TopStart eliminates competing
        // shrink-vs-expand sibling jumps and bottom-anchored twitching.
        AnimatedContent(
            targetState = expanded && row.entries.isNotEmpty(),
            contentAlignment = Alignment.TopStart,
            transitionSpec = {
                if (targetState) {
                    (fadeIn(tween(180, easing = TrajectoryGrowthEasing)) togetherWith fadeOut(tween(100)))
                        .using(
                            SizeTransform(clip = true) { _, _ ->
                                tween(240, easing = TrajectoryGrowthEasing)
                            },
                        )
                } else {
                    (fadeIn(tween(140, delayMillis = 40)) togetherWith fadeOut(tween(160)))
                        .using(
                            SizeTransform(clip = true) { _, _ ->
                                tween(220, easing = TrajectoryGrowthEasing)
                            },
                        )
                }
            },
            label = "activity_cluster_disclosure",
        ) { showExpandedTimeline ->
            if (!showExpandedTimeline) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    // Rolling LatestActivityWheel when collapsed & actively running (WebUI ThinkingReasoningShell.tsx)
                    AnimatedVisibility(
                        visible = !expanded && row.isRunning && latestWheelText.isNotBlank(),
                        enter = expandVertically(
                            animationSpec = tween(200, easing = TrajectoryGrowthEasing),
                            expandFrom = Alignment.Top,
                        ) + fadeIn(tween(160)),
                        exit = shrinkVertically(
                            animationSpec = tween(160, easing = TrajectoryGrowthEasing),
                            shrinkTowards = Alignment.Top,
                        ) + fadeOut(tween(120)),
                    ) {
                        LatestActivityWheel(
                            text = latestWheelText,
                            modifier = Modifier.padding(start = 31.dp, end = 6.dp, top = 2.dp),
                        )
                    }

                    // Pinned File Commits Rail when collapsed and fileEditMode != "summary"
                    if (!expanded && row.fileEdits.isNotEmpty() && fileEditMode != "summary") {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = 2.dp, top = 4.dp),
                            verticalArrangement = Arrangement.spacedBy(0.dp),
                        ) {
                            row.fileEdits.forEachIndexed { idx, edit ->
                                FileEditTrajectoryRow(
                                    edit = edit,
                                    railRow = GraphRailRow(
                                        lane = 0,
                                        continuesAbove = idx > 0,
                                        continuesBelow = idx < row.fileEdits.lastIndex,
                                        node = when (edit.status?.lowercase()) {
                                            "error" -> GraphNodeState.FAILED
                                            "editing" -> GraphNodeState.RUNNING
                                            else -> GraphNodeState.DONE
                                        },
                                        shape = GraphNodeShape.FILE_EDIT,
                                    ),
                                    laneCount = 1,
                                    activeRun = row.isRunning,
                                    animateEntrance = false,
                                    rowIndex = idx,
                                    fileEditMode = fileEditMode,
                                    codeWrap = codeWrap,
                                    onOpenFile = onOpenFile,
                                )
                            }
                        }
                    }
                }
            } else {
                val innerScroll = rememberScrollState()
                // Smoothly follow new steps inside the capped scrollport while running (matches WebUI ThinkingReasoningShell)
                val innerEntryCount = row.entries.size
                LaunchedEffect(innerEntryCount, row.isRunning) {
                    if (row.isRunning && innerScroll.maxValue > 0 && innerScroll.maxValue - innerScroll.value < 180) {
                        innerScroll.animateScrollTo(
                            innerScroll.maxValue,
                            tween(180, easing = TrajectoryGrowthEasing),
                        )
                    }
                }

                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 2.dp, top = 4.dp)
                        .heightIn(max = 360.dp),
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .verticalScroll(innerScroll)
                            .padding(end = 6.dp),
                        verticalArrangement = Arrangement.spacedBy(0.dp),
                    ) {
                        row.entries.forEachIndexed { idx, entry ->
                            key(entry.id) {
                                val seg = graph.segments.getOrNull(idx) ?: TrajectoryGraph.Segment(lane = 0)
                                val continuesAbove = idx > 0
                                val continuesBelow = idx < row.entries.lastIndex
                                val shouldAnimateEntry = row.isRunning && entry.id !in openSnapshot.snapshotIds

                                when (entry) {
                                    is TrajectoryEntry.ReasoningStep -> {
                                        ReasoningTrajectoryRow(
                                            entry = entry,
                                            seg = seg,
                                            laneCount = graph.laneCount,
                                            continuesAbove = continuesAbove,
                                            continuesBelow = continuesBelow,
                                            activeRun = row.isRunning,
                                            animateEntrance = shouldAnimateEntry,
                                            rowIndex = idx,
                                            codeWrap = codeWrap,
                                            streamMode = streamMode,
                                            resolveMediaUrl = resolveMediaUrl,
                                            onOpenFile = onOpenFile,
                                            onOpenImage = onOpenImage,
                                        )
                                    }

                                    is TrajectoryEntry.ToolStep -> {
                                        val linkedSubagent = row.subagents.firstOrNull { task ->
                                            (!entry.call.asyncKey.isNullOrBlank() &&
                                                (task.taskId == entry.call.asyncKey || task.sessionKey == entry.call.asyncKey)) ||
                                                entry.call.detail.contains(task.taskId)
                                        }
                                        ToolTrajectoryRow(
                                            call = entry.call,
                                            seg = seg,
                                            laneCount = graph.laneCount,
                                            continuesAbove = continuesAbove,
                                            continuesBelow = continuesBelow,
                                            activeRun = row.isRunning,
                                            animateEntrance = shouldAnimateEntry,
                                            rowIndex = idx,
                                            linkedSubagent = linkedSubagent,
                                            onOpenFile = onOpenFile,
                                            onOpenSubagent = onOpenSubagent,
                                            onCopyCommand = onCopyCommand,
                                        )
                                    }

                                    is TrajectoryEntry.FileEditStep -> {
                                        FileEditTrajectoryRow(
                                            edit = entry.edit,
                                            railRow = seg.toGraphRailRow(
                                                continuesAbove = continuesAbove,
                                                continuesBelow = continuesBelow,
                                                overrideShape = GraphNodeShape.FILE_EDIT,
                                            ),
                                            laneCount = graph.laneCount,
                                            activeRun = row.isRunning,
                                            animateEntrance = shouldAnimateEntry,
                                            rowIndex = idx,
                                            fileEditMode = fileEditMode,
                                            codeWrap = codeWrap,
                                            onOpenFile = onOpenFile,
                                        )
                                    }

                                    is TrajectoryEntry.NoteStep -> {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .height(IntrinsicSize.Min)
                                                .trajectoryRowGlide(animate = shouldAnimateEntry),
                                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            GraphRail(
                                                row = seg.toGraphRailRow(continuesAbove, continuesBelow),
                                                laneCount = graph.laneCount,
                                                nodeY = 11.dp,
                                                activeRun = row.isRunning,
                                                animateEntrance = shouldAnimateEntry,
                                                rowIndex = idx,
                                            )
                                            Text(
                                                text = entry.text,
                                                color = colors.muted.copy(alpha = 0.82f),
                                                fontSize = 12.sp,
                                                lineHeight = 17.sp,
                                                modifier = Modifier
                                                    .weight(1f)
                                                    .padding(vertical = 3.dp),
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    // Subtle right-edge scroll minimap rail when trajectory overflows 360dp (WebUI TrajectoryScrollRail)
                    if (innerScroll.maxValue > 0) {
                        val fraction = (innerScroll.value.toFloat() / innerScroll.maxValue.toFloat()).coerceIn(0f, 1f)
                        Canvas(
                            modifier = Modifier
                                .align(Alignment.CenterEnd)
                                .fillMaxHeight()
                                .width(3.dp)
                                .padding(vertical = 6.dp),
                        ) {
                            val thumbH = (size.height * 0.24f).coerceAtLeast(24.dp.toPx())
                            val thumbTop = (size.height - thumbH) * fraction
                            drawRoundRect(
                                color = colors.hairline.copy(alpha = 0.4f),
                                cornerRadius = CornerRadius(2.dp.toPx(), 2.dp.toPx()),
                            )
                            drawRoundRect(
                                color = colors.muted.copy(alpha = 0.55f),
                                topLeft = Offset(0f, thumbTop),
                                size = Size(size.width, thumbH),
                                cornerRadius = CornerRadius(2.dp.toPx(), 2.dp.toPx()),
                            )
                        }
                    }
                }
            }
        }
    }
}

private fun TrajectoryGraph.Segment.toGraphRailRow(
    continuesAbove: Boolean,
    continuesBelow: Boolean,
    hasBodyBelow: Boolean = false,
    overrideShape: GraphNodeShape? = null,
): GraphRailRow = GraphRailRow(
    lane = lane,
    continuesAbove = continuesAbove,
    continuesBelow = continuesBelow,
    node = when (state) {
        ToolCallState.RUNNING -> GraphNodeState.RUNNING
        ToolCallState.FAILED -> GraphNodeState.FAILED
        ToolCallState.STOPPED -> GraphNodeState.STOPPED
        ToolCallState.DONE -> GraphNodeState.DONE
    },
    shape = overrideShape ?: when (nodeKind) {
        ToolNodeKind.REASONING -> GraphNodeShape.REASONING
        ToolNodeKind.FILE_EDIT -> GraphNodeShape.FILE_EDIT
        ToolNodeKind.INSPECT -> GraphNodeShape.INSPECT
        ToolNodeKind.SUBAGENT_MERGE, ToolNodeKind.EXEC_SESSION -> GraphNodeShape.MERGE
        ToolNodeKind.CLOCK -> GraphNodeShape.CLOCK
        ToolNodeKind.WEB -> GraphNodeShape.WEB
        ToolNodeKind.COMMAND, ToolNodeKind.SUBAGENT_FORK, ToolNodeKind.SUBAGENT_SEND, ToolNodeKind.TOOL -> GraphNodeShape.COMMAND
    },
    colorIndex = colorIndex,
    forkEdges = forks.map { GraphBranchEdge(it.lane, it.colorIndex, it.dashed, it.stopped, it.failed) },
    joinEdges = joins.map { GraphBranchEdge(it.lane, it.colorIndex, it.dashed, it.stopped, it.failed) },
    passEdges = passes.map { GraphBranchEdge(it.lane, it.colorIndex, it.dashed, it.stopped, it.failed) },
    syncToEdge = syncToLane?.let { GraphBranchEdge(it.lane, it.colorIndex, it.dashed, it.stopped, it.failed) },
    inheritedFromTop = inheritedFromTop,
    stoppedBar = stoppedBar,
    hasBodyBelow = hasBodyBelow,
)

@Composable
private fun ReasoningTrajectoryRow(
    entry: TrajectoryEntry.ReasoningStep,
    seg: TrajectoryGraph.Segment,
    laneCount: Int,
    continuesAbove: Boolean,
    continuesBelow: Boolean,
    activeRun: Boolean,
    animateEntrance: Boolean = false,
    rowIndex: Int = 0,
    codeWrap: Boolean,
    streamMode: StreamRevealMode,
    resolveMediaUrl: (String) -> String,
    onOpenFile: (String) -> Unit,
    onOpenImage: (url: String, alt: String) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val isLong = !entry.streaming && (entry.text.length > 260 || entry.text.count { it == '\n' } >= 4)
    var expanded by remember(entry.id) { mutableStateOf(true) }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(IntrinsicSize.Min)
            .trajectoryRowGlide(animate = animateEntrance),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        GraphRail(
            row = seg.toGraphRailRow(
                continuesAbove = continuesAbove,
                continuesBelow = continuesBelow,
                hasBodyBelow = expanded && !continuesBelow,
                overrideShape = GraphNodeShape.REASONING,
            ),
            laneCount = laneCount,
            nodeY = 12.dp,
            activeRun = activeRun,
            animateEntrance = animateEntrance,
            rowIndex = rowIndex,
        )
        Column(
            modifier = Modifier
                .weight(1f)
                .padding(vertical = 3.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            if (isLong) {
                val firstLine = remember(entry.text) {
                    entry.text.trim().lineSequence().firstOrNull { it.isNotBlank() }.orEmpty()
                }
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(6.dp))
                        .clickable { expanded = !expanded }
                        .padding(vertical = 1.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = if (expanded) strings.thought else firstLine,
                        color = colors.muted.copy(alpha = 0.85f),
                        fontSize = 12.sp,
                        lineHeight = 16.sp,
                        fontWeight = if (expanded) FontWeight.Medium else FontWeight.Normal,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    RotatingChevron(
                        expanded = expanded,
                        tint = colors.muted.copy(alpha = 0.65f),
                        size = 14.dp,
                    )
                }
            }
            AnimatedVisibility(
                visible = expanded,
                enter = TrajectoryExpandEnter,
                exit = TrajectoryExpandExit,
            ) {
                RichMarkdown(
                    markdown = entry.text,
                    codeWrap = codeWrap,
                    streaming = entry.streaming,
                    streamMode = streamMode,
                    onOpenFile = onOpenFile,
                    onOpenImage = onOpenImage,
                    resolveMediaUrl = resolveMediaUrl,
                    codeCopyLabel = strings.codeCopy,
                    codeCopiedLabel = strings.codeCopied,
                    codeCopyAria = strings.codeCopyAria,
                    codeFallbackLanguage = strings.codeFallbackLanguage,
                    selectable = false,
                    baseFontSize = 12.5.sp,
                    baseTextColor = colors.muted.copy(alpha = 0.86f),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
        }
    }
}

@Composable
private fun ToolTrajectoryRow(
    call: ToolCallItem,
    seg: TrajectoryGraph.Segment,
    laneCount: Int,
    continuesAbove: Boolean,
    continuesBelow: Boolean,
    activeRun: Boolean,
    animateEntrance: Boolean = false,
    rowIndex: Int = 0,
    linkedSubagent: SubagentTaskWire?,
    onOpenFile: (String) -> Unit,
    onOpenSubagent: (SubagentTaskWire) -> Unit,
    onCopyCommand: (String) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val uriHandler = LocalUriHandler.current

    val isTerminal = call.nodeKind == ToolNodeKind.COMMAND || call.nodeKind == ToolNodeKind.EXEC_SESSION
    val isClock = call.nodeKind == ToolNodeKind.CLOCK
    val isWaitClock = isClock && (call.name.equals("sleep", ignoreCase = true) || call.name.equals("wait", ignoreCase = true))
    val safeDetail = call.redactedDetail
    val safeCmd = call.redactedCommand ?: if (isTerminal) safeDetail else null
    val safeOutput = call.redactedOutput
    val hasDrawer = !safeOutput.isNullOrBlank() || (isTerminal && !safeCmd.isNullOrBlank())
    var drawerOpen by remember(call.id) { mutableStateOf(false) }
    var showAllFiles by remember(call.id) { mutableStateOf(false) }

    val titleLabel = strings.localizeToolLabel(call.name, call.state, call.action, call.label)
    val titleColor by animateColorAsState(
        targetValue = when (call.state) {
            ToolCallState.FAILED -> colors.danger
            ToolCallState.STOPPED -> colors.warning
            else -> colors.ink.copy(alpha = 0.88f)
        },
        animationSpec = tween(260, easing = TrajectoryGrowthEasing),
        label = "tool_title_color",
    )

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(IntrinsicSize.Min)
            .trajectoryRowGlide(animate = animateEntrance)
            .then(
                when {
                    linkedSubagent != null -> Modifier.clickable { onOpenSubagent(linkedSubagent) }
                    hasDrawer -> Modifier.clickable { drawerOpen = !drawerOpen }
                    else -> Modifier
                },
            ),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        GraphRail(
            row = seg.toGraphRailRow(
                continuesAbove = continuesAbove,
                continuesBelow = continuesBelow,
                hasBodyBelow = drawerOpen && !continuesBelow,
            ),
            laneCount = laneCount,
            nodeY = 12.dp,
            activeRun = activeRun,
            animateEntrance = animateEntrance,
            rowIndex = rowIndex,
        )

        Column(
            modifier = Modifier
                .weight(1f)
                .padding(vertical = 3.5.dp),
            verticalArrangement = Arrangement.spacedBy(3.dp),
        ) {
            // Top headline row: optional ClockActivityIcon + localized verb + exit/timeout chip + elapsed duration + rotating chevron
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (isClock) {
                    ClockActivityIcon(
                        isWait = isWaitClock,
                        active = call.state == ToolCallState.RUNNING,
                        error = call.state == ToolCallState.FAILED,
                        interrupted = call.state == ToolCallState.STOPPED,
                        size = 14.dp,
                    )
                }
                Text(
                    text = titleLabel,
                    color = titleColor,
                    fontSize = 12.5.sp,
                    lineHeight = 16.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )

                // Exit code / timeout chip on terminal steps
                val exitCode = call.exitCode
                if (call.timedOut) {
                    StatusChip(
                        text = strings.rawText("message.agentActivity.commandTimedOut"),
                        fg = colors.warning,
                        bg = colors.warningContainer,
                    )
                } else if (exitCode != null && exitCode != 0) {
                    StatusChip(
                        text = strings.rawText("message.agentActivity.commandExitFailed", "code" to "$exitCode"),
                        fg = colors.danger,
                        bg = colors.dangerContainer,
                    )
                }

                // Linked subagent state chip
                if (linkedSubagent != null) {
                    StatusChip(
                        text = strings.subagentStateLabel(linkedSubagent.state),
                        fg = if (linkedSubagent.isActive) colors.brand else colors.muted,
                        bg = colors.secondary,
                    )
                }

                call.elapsedMs?.takeIf { it > 0L }?.let { ms ->
                    val formatted = if (ms >= 1000L) String.format(Locale.US, "%.1fs", ms / 1000.0) else "${ms}ms"
                    Text(
                        text = formatted,
                        color = colors.muted.copy(alpha = 0.7f),
                        fontSize = 11.sp,
                        lineHeight = 15.sp,
                        fontFamily = FontFamily.Monospace,
                    )
                }

                if (hasDrawer && linkedSubagent == null) {
                    RotatingChevron(
                        expanded = drawerOpen,
                        tint = colors.muted.copy(alpha = 0.6f),
                        size = 14.dp,
                    )
                }
            }

            // Specialized file-read clickable chips
            if (call.nodeKind == ToolNodeKind.INSPECT && call.filePaths.isNotEmpty()) {
                val visibleFiles = if (showAllFiles) call.filePaths else call.filePaths.take(3)
                val overflow = (call.filePaths.size - visibleFiles.size).coerceAtLeast(0)
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    visibleFiles.forEach { path ->
                        val leaf = path.substringAfterLast('/').substringAfterLast('\\').ifBlank { path }
                        Text(
                            text = leaf,
                            color = colors.teal,
                            fontSize = 11.sp,
                            fontFamily = FontFamily.Monospace,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(colors.inset)
                                .clickable { onOpenFile(path) }
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                        )
                    }
                    if (overflow > 0) {
                        Text(
                            text = strings.rawText("message.agentActivity.moreFiles", "count" to "$overflow"),
                            color = colors.muted,
                            fontSize = 11.sp,
                            modifier = Modifier
                                .clip(RoundedCornerShape(6.dp))
                                .background(colors.secondary)
                                .clickable { showAllFiles = true }
                                .padding(horizontal = 6.dp, vertical = 2.dp),
                        )
                    }
                }
            } else if (call.nodeKind == ToolNodeKind.WEB && safeDetail.isNotBlank()) {
                val isUrl = safeDetail.startsWith("http://") || safeDetail.startsWith("https://")
                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                    modifier = if (isUrl) Modifier.clickable { runCatching { uriHandler.openUri(safeDetail) } } else Modifier,
                ) {
                    Icon(Icons.Outlined.Language, null, tint = colors.teal, modifier = Modifier.size(12.dp))
                    Text(
                        text = safeDetail,
                        color = if (isUrl) colors.teal else colors.muted,
                        fontSize = 11.5.sp,
                        lineHeight = 15.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        textDecoration = if (isUrl) TextDecoration.Underline else null,
                    )
                }
            } else if (isTerminal && !safeCmd.isNullOrBlank()) {
                Text(
                    text = "$ ${safeCmd.lineSequence().firstOrNull().orEmpty()}",
                    color = colors.muted.copy(alpha = 0.88f),
                    fontSize = 11.5.sp,
                    lineHeight = 15.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = if (drawerOpen) 3 else 1,
                    overflow = TextOverflow.Ellipsis,
                )
            } else if (safeDetail.isNotBlank()) {
                Text(
                    text = safeDetail,
                    color = colors.muted.copy(alpha = 0.85f),
                    fontSize = 11.5.sp,
                    lineHeight = 15.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = if (drawerOpen) 4 else 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }

            // Expanded inline terminal / tool output drawer (always redacted + smooth expand!)
            AnimatedVisibility(
                visible = drawerOpen && (isTerminal || !safeOutput.isNullOrBlank()),
                enter = TrajectoryExpandEnter,
                exit = TrajectoryExpandExit,
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(top = 3.dp)
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.inset)
                        .border(0.5.dp, colors.hairline.copy(alpha = 0.4f), RoundedCornerShape(10.dp)),
                ) {
                    if (isTerminal && !safeCmd.isNullOrBlank()) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = 10.dp, end = 6.dp, top = 6.dp, bottom = 5.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(
                                text = "$ $safeCmd",
                                color = colors.ink.copy(alpha = 0.9f),
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace,
                                lineHeight = 15.sp,
                                modifier = Modifier.weight(1f),
                            )
                            Box(
                                modifier = Modifier
                                    .size(26.dp)
                                    .clip(CircleShape)
                                    .clickable { onCopyCommand(safeCmd) },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = Icons.Outlined.ContentCopy,
                                    contentDescription = strings.rawText("message.agentActivity.copyCommand"),
                                    tint = colors.muted,
                                    modifier = Modifier.size(13.dp),
                                )
                            }
                        }
                        if (!safeOutput.isNullOrBlank()) {
                            HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.4f))
                        }
                    }
                    if (!safeOutput.isNullOrBlank()) {
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(max = 220.dp)
                                .verticalScroll(rememberScrollState())
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        ) {
                            Text(
                                text = safeOutput.take(4000),
                                color = if (call.state == ToolCallState.FAILED) colors.danger else colors.muted,
                                fontSize = 11.sp,
                                fontFamily = FontFamily.Monospace,
                                lineHeight = 16.sp,
                            )
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun FileEditTrajectoryRow(
    edit: FileEditWire,
    railRow: GraphRailRow,
    laneCount: Int,
    activeRun: Boolean,
    animateEntrance: Boolean = false,
    rowIndex: Int = 0,
    fileEditMode: String,
    codeWrap: Boolean,
    onOpenFile: (String) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current

    val diffText = edit.diff
    val hasDiffContent = !diffText.isNullOrBlank() || !edit.oldText.isNullOrBlank() || !edit.newText.isNullOrBlank()
    val diffLineCount = remember(diffText) { diffText?.count { it == '\n' }?.plus(1) ?: 0 }
    val defaultOpen = fileEditMode == "diff" && hasDiffContent && !edit.diffTruncated && diffLineCount <= 160
    var diffExpanded by remember(edit.callId ?: edit.resolvedPath, fileEditMode) { mutableStateOf(defaultOpen) }

    val fullPath = edit.resolvedPath
    val fileName = fullPath.substringAfterLast('/').substringAfterLast('\\').ifBlank { fullPath }
    val dirPrefix = fullPath.removeSuffix(fileName)
    val openPath = edit.path ?: edit.resolvedPath

    val opBadge = when (edit.resolvedOperation.lowercase()) {
        "create", "created", "add", "added", "write", "write_file" -> "A" to colors.success
        "delete", "deleted", "remove" -> "D" to colors.danger
        else -> "M" to colors.brand
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .height(IntrinsicSize.Min)
            .trajectoryRowGlide(animate = animateEntrance),
        horizontalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        GraphRail(
            row = railRow.copy(hasBodyBelow = diffExpanded && !railRow.continuesBelow),
            laneCount = laneCount,
            nodeY = 12.dp,
            activeRun = activeRun,
            animateEntrance = animateEntrance,
            rowIndex = rowIndex,
        )
        Column(
            modifier = Modifier
                .weight(1f)
                .padding(vertical = 3.5.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(8.dp))
                    .clickable {
                        if (fileEditMode == "summary" || !hasDiffContent) {
                            onOpenFile(openPath)
                        } else {
                            diffExpanded = !diffExpanded
                        }
                    }
                    .padding(vertical = 1.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                // Operation badge A/M/D
                Text(
                    text = opBadge.first,
                    color = opBadge.second,
                    fontSize = 10.5.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.Bold,
                    modifier = Modifier
                        .clip(RoundedCornerShape(4.dp))
                        .background(opBadge.second.copy(alpha = 0.14f))
                        .padding(horizontal = 4.dp, vertical = 1.dp),
                )

                // Muted dir/ + bold filename
                Text(
                    text = buildAnnotatedString {
                        if (dirPrefix.isNotBlank()) {
                            pushStyle(SpanStyle(color = colors.muted.copy(alpha = 0.72f)))
                            append(dirPrefix)
                            pop()
                        }
                        pushStyle(SpanStyle(color = colors.ink, fontWeight = FontWeight.Medium))
                        append(fileName)
                        pop()
                    },
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )

                // Tabular +N -M DiffPair
                DiffPair(added = edit.resolvedAdded, deleted = edit.resolvedRemoved)

                // Separate Open-in-Preview icon button when inline diff is enabled
                if (fileEditMode != "summary") {
                    Box(
                        modifier = Modifier
                            .size(22.dp)
                            .clip(CircleShape)
                            .clickable { onOpenFile(openPath) },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.AutoMirrored.Outlined.OpenInNew,
                            contentDescription = strings.diffOpenFile,
                            tint = colors.muted.copy(alpha = 0.75f),
                            modifier = Modifier.size(13.dp),
                        )
                    }
                }
            }

            AnimatedVisibility(
                visible = diffExpanded && fileEditMode != "summary",
                enter = TrajectoryExpandEnter,
                exit = TrajectoryExpandExit,
            ) {
                StackedDiffView(
                    patch = diffText,
                    oldText = edit.oldText,
                    newText = edit.newText,
                    softWrap = codeWrap,
                    truncated = edit.diffTruncated,
                    filePath = fullPath,
                    unavailableLabel = strings.diffUnavailable,
                    truncatedLabel = strings.diffTruncated,
                    openFileLabel = strings.diffOpenFile,
                    showMoreLabel = { count -> strings.diffShowMoreLines(count) },
                    showFewerLabel = strings.diffShowFewerLines,
                    unchangedLinesLabel = { count -> strings.rawText("message.fileEditUnchangedLinesHidden", "count" to "$count") },
                    onOpenFile = { onOpenFile(openPath) },
                )
            }
        }
    }
}

@Composable
private fun StatusChip(text: String, fg: Color, bg: Color) {
    Text(
        text = text,
        color = fg,
        fontSize = 10.5.sp,
        fontWeight = FontWeight.Medium,
        maxLines = 1,
        modifier = Modifier
            .clip(RoundedCornerShape(6.dp))
            .background(bg)
            .padding(horizontal = 6.dp, vertical = 1.5.dp),
    )
}

// ==================== Goal Island & Subagent Task Dock ====================

@Composable
private fun GoalIslandDock(
    goal: GoalStateWire,
    onCancelGoal: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var expanded by remember { mutableStateOf(false) }
    val isBlocked = goal.status.equals("blocked", ignoreCase = true)
    val summary = goal.uiSummary?.ifBlank { null } ?: goal.objective?.ifBlank { null } ?: strings.goalFallbackTitle

    LiquidGlassBox(
        shape = RoundedCornerShape(18.dp),
        cornerRadiusDp = 18.dp,
        style = LiquidGlassStyle.PANEL,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Flag,
                    contentDescription = null,
                    tint = if (isBlocked) colors.warning else colors.brand,
                    modifier = Modifier.size(15.dp),
                )
                Text(
                    text = summary,
                    color = colors.ink,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = if (expanded) 4 else 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f),
                )
                if (isBlocked) {
                    StatusChip(
                        text = strings.goalBlockedBadge,
                        fg = colors.warning,
                        bg = colors.warningContainer,
                    )
                }
                RotatingChevron(expanded = expanded, tint = colors.muted, size = 16.dp)
            }
            AnimatedVisibility(
                visible = expanded,
                enter = TrajectoryExpandEnter,
                exit = TrajectoryExpandExit,
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    goal.objective?.takeIf { it.isNotBlank() && it != summary }?.let { obj ->
                        Text(text = obj, color = colors.muted, fontSize = 12.sp, lineHeight = 17.sp)
                    }
                    goal.recap?.takeIf { it.isNotBlank() }?.let { recap ->
                        Text(text = recap, color = colors.muted.copy(alpha = 0.85f), fontSize = 11.5.sp, lineHeight = 16.sp)
                    }
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End,
                    ) {
                        TextButton(
                            onClick = onCancelGoal,
                            contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp),
                        ) {
                            Text(strings.cancelGoalLabel, color = colors.danger, fontSize = 12.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun SubagentTaskDock(
    tasks: List<SubagentTaskWire>,
    onOpenTask: (SubagentTaskWire) -> Unit,
    onStopTask: (SubagentTaskWire) -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var expanded by remember { mutableStateOf(false) }

    val runningCount = tasks.count { it.isActive }
    val completedCount = tasks.count { it.state == "done" }

    LiquidGlassBox(
        shape = RoundedCornerShape(18.dp),
        cornerRadiusDp = 18.dp,
        style = LiquidGlassStyle.PANEL,
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 8.dp),
            verticalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { expanded = !expanded },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (runningCount > 0) {
                    PulseDot(color = colors.brand, size = 5.dp)
                } else {
                    Icon(Icons.Outlined.AccountTree, null, tint = colors.muted, modifier = Modifier.size(15.dp))
                }
                Text(
                    text = strings.subagentsTitle,
                    color = colors.ink,
                    fontSize = 12.5.sp,
                    fontWeight = FontWeight.Medium,
                )
                Text(
                    text = strings.rawText(
                        "thread.subagents.progress",
                        "completed" to "$completedCount",
                        "total" to "${tasks.size}",
                    ),
                    color = colors.muted,
                    fontSize = 11.5.sp,
                    modifier = Modifier.weight(1f),
                )
                RotatingChevron(expanded = expanded, tint = colors.muted, size = 16.dp)
            }

            AnimatedVisibility(
                visible = expanded,
                enter = TrajectoryExpandEnter,
                exit = TrajectoryExpandExit,
            ) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.5f))
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 200.dp)
                            .verticalScroll(rememberScrollState()),
                        verticalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        tasks.forEach { task ->
                            val title = task.title.ifBlank { task.taskDescription.ifBlank { task.taskId } }
                            val stateColor = when (task.state) {
                                "running", "queued", "stopping" -> colors.brand
                                "done" -> colors.success
                                "error" -> colors.danger
                                "cancelled", "interrupted" -> colors.warning
                                else -> colors.muted
                            }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(colors.secondary.copy(alpha = 0.45f))
                                    .clickable { onOpenTask(task) }
                                    .padding(horizontal = 10.dp, vertical = 7.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(7.dp)
                                        .clip(CircleShape)
                                        .background(stateColor),
                                )
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = title,
                                        color = colors.ink,
                                        fontSize = 12.5.sp,
                                        fontWeight = FontWeight.Medium,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    Text(
                                        text = strings.subagentStateLabel(task.state),
                                        color = colors.muted,
                                        fontSize = 11.sp,
                                    )
                                }
                                if (task.isActive) {
                                    Box(
                                        modifier = Modifier
                                            .size(26.dp)
                                            .clip(CircleShape)
                                            .background(colors.dangerContainer)
                                            .clickable { onStopTask(task) },
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Stop,
                                            contentDescription = strings.rawText("message.agentActivity.stopSubtaskAction"),
                                            tint = colors.danger,
                                            modifier = Modifier.size(14.dp),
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
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SubagentThreadSheet(
    state: SubagentThreadState,
    activityMode: String,
    fileEditMode: String,
    codeWrap: Boolean,
    streamMode: StreamRevealMode,
    resolveMediaUrl: (String) -> String,
    onDismiss: () -> Unit,
    onPromote: () -> Unit,
    onStop: () -> Unit,
    onOpenFile: (String) -> Unit,
    onOpenImage: (url: String, alt: String) -> Unit,
    onCopyCommand: (String) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val task = state.task

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.card,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(min = 260.dp, max = 600.dp)
                .padding(horizontal = 16.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = task.title.ifBlank { task.taskDescription.ifBlank { task.taskId } },
                        color = colors.ink,
                        fontSize = 15.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = strings.subagentStateLabel(task.state),
                        color = colors.muted,
                        fontSize = 12.sp,
                    )
                }
                if (task.isActive) {
                    OutlinedButton(
                        onClick = onStop,
                        shape = CircleShape,
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                    ) {
                        Text(strings.rawText("message.agentActivity.stopSubtaskAction"), color = colors.danger, fontSize = 12.sp)
                    }
                }
                Button(
                    onClick = onPromote,
                    shape = CircleShape,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.primaryButton,
                        contentColor = colors.onPrimaryButton,
                    ),
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                ) {
                    Text(strings.subagentOpenAsChat, fontSize = 12.sp)
                }
            }

            HorizontalDivider(thickness = 0.5.dp, color = colors.hairline)

            val taskResult = task.result?.takeIf { it.isNotBlank() }
            val taskError = task.error?.takeIf { it.isNotBlank() }
            when {
                state.loading -> {
                    Box(
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(140.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        CircularProgressIndicator(modifier = Modifier.size(22.dp), strokeWidth = 2.dp, color = colors.muted)
                    }
                }
                state.transcript.rows.isNotEmpty() -> {
                    LazyColumn(
                        modifier = Modifier.weight(1f, fill = false),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        items(state.transcript.rows, key = { it.id }) { row ->
                            when (row) {
                                is TranscriptRow.User -> {
                                    Text(
                                        text = row.text,
                                        color = colors.ink,
                                        fontSize = 13.5.sp,
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clip(RoundedCornerShape(14.dp))
                                            .background(colors.userBubble)
                                            .padding(12.dp),
                                    )
                                }
                                is TranscriptRow.ActivityCluster -> ActivityClusterBlock(
                                    row = row,
                                    retry = null,
                                    activityMode = activityMode,
                                    fileEditMode = fileEditMode,
                                    codeWrap = codeWrap,
                                    streamMode = streamMode,
                                    resolveMediaUrl = resolveMediaUrl,
                                    onHydrateTrace = {},
                                    onOpenFile = onOpenFile,
                                    onOpenImage = onOpenImage,
                                    onOpenSubagent = {},
                                    onCopyCommand = onCopyCommand,
                                )
                                is TranscriptRow.Assistant -> RichMarkdown(
                                    markdown = row.text,
                                    codeWrap = codeWrap,
                                    streaming = row.streaming,
                                    streamMode = streamMode,
                                    onOpenFile = onOpenFile,
                                    onOpenImage = onOpenImage,
                                    resolveMediaUrl = resolveMediaUrl,
                                    codeCopyLabel = strings.codeCopy,
                                    codeCopiedLabel = strings.codeCopied,
                                    codeCopyAria = strings.codeCopyAria,
                                    codeFallbackLanguage = strings.codeFallbackLanguage,
                                )
                                is TranscriptRow.TurnStopped -> SubtleDividerRow(strings.responseStopped)
                                else -> Unit
                            }
                        }
                    }
                }
                taskResult != null -> {
                    Box(
                        modifier = Modifier
                            .weight(1f, fill = false)
                            .verticalScroll(rememberScrollState()),
                    ) {
                        RichMarkdown(
                            markdown = taskResult,
                            codeWrap = codeWrap,
                            onOpenFile = onOpenFile,
                            onOpenImage = onOpenImage,
                            resolveMediaUrl = resolveMediaUrl,
                            codeCopyLabel = strings.codeCopy,
                            codeCopiedLabel = strings.codeCopied,
                            codeCopyAria = strings.codeCopyAria,
                            codeFallbackLanguage = strings.codeFallbackLanguage,
                        )
                    }
                }
                taskError != null -> {
                    Text(text = taskError, color = colors.danger, fontSize = 13.sp)
                }
            }
        }
    }
}

// ==================== Rich File Preview Sheet ====================

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun FilePreviewSheet(
    preview: FilePreviewPayload,
    codeWrap: Boolean,
    resolveMediaUrl: (String) -> String,
    onDismiss: () -> Unit,
    onOpenLightbox: (LightboxMedia) -> Unit,
    onCopyContent: (String) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current

    val displayPath = preview.displayPath?.ifBlank { null } ?: preview.path
    val fileName = displayPath.substringAfterLast('/').substringAfterLast('\\').ifBlank { displayPath }
    val isImage = preview.kind.equals("image", ignoreCase = true) ||
        preview.mimeType?.startsWith("image/", ignoreCase = true) == true ||
        !preview.dataUrl.isNullOrBlank()
    val isMarkdown = !isImage && (
        preview.language.equals("markdown", ignoreCase = true) ||
            displayPath.endsWith(".md", ignoreCase = true) ||
            displayPath.endsWith(".mdx", ignoreCase = true)
        )
    var showMarkdownPreview by remember(preview.path) { mutableStateOf(true) }
    val decodedBitmap = remember(preview.dataUrl) {
        preview.dataUrl?.let(::decodeDataUrlBitmap)
    }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.card,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 600.dp)
                .padding(horizontal = 16.dp)
                .padding(bottom = 24.dp),
            verticalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            // Header row: filename, path, optional Markdown Preview/Source toggle, Copy
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(
                        text = fileName,
                        color = colors.ink,
                        fontSize = 14.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (displayPath != fileName) {
                        Text(
                            text = displayPath,
                            color = colors.muted,
                            fontSize = 11.5.sp,
                            fontFamily = FontFamily.Monospace,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                if (isMarkdown) {
                    Row(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(colors.secondary)
                            .padding(2.dp),
                    ) {
                        PreviewTabPill(
                            label = strings.filePreviewTabPreview,
                            selected = showMarkdownPreview,
                            onClick = { showMarkdownPreview = true },
                        )
                        PreviewTabPill(
                            label = strings.filePreviewTabSource,
                            selected = !showMarkdownPreview,
                            onClick = { showMarkdownPreview = false },
                        )
                    }
                }
                val previewContent = preview.content.orEmpty()
                if (!isImage && previewContent.isNotEmpty()) {
                    Box(
                        modifier = Modifier
                            .size(32.dp)
                            .clip(CircleShape)
                            .background(colors.secondary)
                            .clickable { onCopyContent(previewContent) },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.ContentCopy,
                            contentDescription = strings.copy,
                            tint = colors.muted,
                            modifier = Modifier.size(15.dp),
                        )
                    }
                }
            }

            if (preview.truncated) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.warningContainer)
                        .padding(horizontal = 10.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    Icon(Icons.Outlined.WarningAmber, null, tint = colors.warning, modifier = Modifier.size(15.dp))
                    Text(
                        text = strings.filePreviewTruncated,
                        color = colors.warning,
                        fontSize = 12.sp,
                    )
                }
            }

            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .weight(1f, fill = false)
                    .verticalScroll(rememberScrollState()),
            ) {
                when {
                    isImage -> {
                        val previewDataUrl = preview.dataUrl?.takeIf { it.isNotBlank() }
                        val imgBoxModifier = Modifier
                            .fillMaxWidth()
                            .heightIn(min = 160.dp, max = 420.dp)
                            .clip(RoundedCornerShape(14.dp))
                            .background(colors.inset)
                            .clickable {
                                onOpenLightbox(
                                    LightboxMedia(
                                        url = previewDataUrl?.takeIf { decodedBitmap == null } ?: resolveMediaUrl(preview.path),
                                        title = fileName,
                                        bitmap = decodedBitmap,
                                    ),
                                )
                            }
                        Box(modifier = imgBoxModifier, contentAlignment = Alignment.Center) {
                            if (decodedBitmap != null) {
                                Image(
                                    bitmap = decodedBitmap,
                                    contentDescription = fileName,
                                    contentScale = ContentScale.Fit,
                                    modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp),
                                )
                            } else if (previewDataUrl != null) {
                                AsyncImage(
                                    model = previewDataUrl,
                                    contentDescription = fileName,
                                    contentScale = ContentScale.Fit,
                                    modifier = Modifier.fillMaxWidth().heightIn(max = 420.dp),
                                )
                            }
                        }
                    }

                    isMarkdown && showMarkdownPreview -> {
                        RichMarkdown(
                            markdown = preview.content.orEmpty(),
                            codeWrap = codeWrap,
                            resolveMediaUrl = resolveMediaUrl,
                            onOpenImage = { url, alt -> onOpenLightbox(LightboxMedia(url, alt)) },
                            codeCopyLabel = strings.codeCopy,
                            codeCopiedLabel = strings.codeCopied,
                            codeCopyAria = strings.codeCopyAria,
                            codeFallbackLanguage = strings.codeFallbackLanguage,
                            modifier = Modifier.padding(horizontal = 4.dp, vertical = 4.dp),
                        )
                    }

                    else -> {
                        val extLang = preview.language?.ifBlank { null } ?: displayPath.substringAfterLast('.', "")
                        NanobotCodeBlock(
                            lang = extLang,
                            code = preview.content.orEmpty(),
                            softWrap = codeWrap,
                            showCopyButton = false,
                            showLineNumbers = true,
                            fallbackLanguage = strings.codeFallbackLanguage,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun PreviewTabPill(label: String, selected: Boolean, onClick: () -> Unit) {
    val colors = NanobotTheme.colors
    Text(
        text = label,
        color = if (selected) colors.ink else colors.muted,
        fontSize = 11.5.sp,
        fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal,
        modifier = Modifier
            .clip(CircleShape)
            .background(if (selected) colors.card else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 4.dp),
    )
}

private fun decodeDataUrlBitmap(dataUrl: String): ImageBitmap? {
    val commaIdx = dataUrl.indexOf(',')
    if (commaIdx <= 0 || !dataUrl.substring(0, commaIdx).contains("base64", ignoreCase = true)) return null
    return runCatching {
        val bytes = Base64.decode(dataUrl.substring(commaIdx + 1), Base64.DEFAULT)
        BitmapFactory.decodeByteArray(bytes, 0, bytes.size)?.asImageBitmap()
    }.getOrNull()
}

// ==================== Localized Notices & Dividers ====================

@Composable
private fun RetryStatusStrip(retry: RetryBanner) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var nowMs by remember(retry) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(retry) {
        while (true) {
            nowMs = System.currentTimeMillis()
            delay(1000L)
        }
    }
    val reason = strings.retryErrorLabel(retry.errorKind)
    val secLeft = retry.nextRetryAtMs?.let { ((it - nowMs) / 1000L).toInt().coerceAtLeast(0) } ?: retry.retryAfterS
    val text = if (secLeft != null && secLeft > 0) "$reason · ${strings.retryInSeconds(secLeft)}"
    else "$reason · ${strings.rawText("message.retrying")}"

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(colors.warningContainer)
            .padding(horizontal = 12.dp, vertical = 8.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        PulseDot(color = colors.warning, size = 5.dp)
        Text(
            text = text,
            color = colors.warning,
            fontSize = 12.5.sp,
            fontWeight = FontWeight.Medium,
        )
    }
}

@Composable
private fun FailureNoticeCard(
    row: TranscriptRow.FailureNotice,
    onOpenSettings: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val title = strings.failureTitle(row.errorKind)
    val needsModelSettings = row.errorKind?.lowercase() in setOf("authentication", "auth", "billing", "quota", "image_input")

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(16.dp))
            .background(colors.dangerContainer)
            .border(0.5.dp, colors.danger.copy(alpha = 0.25f), RoundedCornerShape(16.dp))
            .padding(horizontal = 14.dp, vertical = 11.dp),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Icon(Icons.Outlined.ErrorOutline, null, tint = colors.danger, modifier = Modifier.size(16.dp))
            Text(
                text = title,
                color = colors.danger,
                fontSize = 13.sp,
                fontWeight = FontWeight.SemiBold,
                modifier = Modifier.weight(1f),
            )
            if (needsModelSettings) {
                Text(
                    text = strings.modelsAndProviders,
                    color = colors.ink,
                    fontSize = 12.sp,
                    fontWeight = FontWeight.Medium,
                    modifier = Modifier
                        .clip(CircleShape)
                        .background(colors.card.copy(alpha = 0.85f))
                        .clickable(onClick = onOpenSettings)
                        .padding(horizontal = 10.dp, vertical = 4.dp),
                )
            }
        }
        row.detail?.takeIf { it.isNotBlank() }?.let { detail ->
            Text(
                text = detail,
                color = colors.ink.copy(alpha = 0.82f),
                fontSize = 12.sp,
                lineHeight = 17.sp,
            )
        }
    }
}

@Composable
private fun RecoveryNoticeCard(
    rec: RecoveryBanner,
    onContinue: () -> Unit,
    onDismiss: () -> Unit,
    onOpenSettings: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var showDetails by remember(rec.recoveryId) { mutableStateOf(false) }

    val headline = strings.recoveryHeadline(rec.reason, rec.status)
    val helperBody = when {
        rec.status == "failed" -> strings.rawText("recovery.failedHelp")
        rec.replyPreserved -> strings.rawText("recovery.replyPreserved")
        else -> strings.rawText("recovery.review")
    }
    val hasDiagnostics = !rec.failureProvider.isNullOrBlank() || !rec.failureModel.isNullOrBlank() || !rec.failureDetail.isNullOrBlank()

    SurfaceGroup(cornerRadius = 18.dp) {
        Column(
            modifier = Modifier.padding(14.dp),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Icon(
                    imageVector = if (rec.status == "failed") Icons.Outlined.ErrorOutline else Icons.Outlined.WarningAmber,
                    contentDescription = null,
                    tint = if (rec.status == "failed") colors.danger else colors.warning,
                    modifier = Modifier.size(17.dp),
                )
                Text(
                    text = headline,
                    color = colors.ink,
                    fontSize = 13.5.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f),
                )
            }
            Text(
                text = helperBody,
                color = colors.muted,
                fontSize = 12.5.sp,
                lineHeight = 18.sp,
            )

            if (hasDiagnostics) {
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(6.dp))
                        .clickable { showDetails = !showDetails }
                        .padding(vertical = 2.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(
                        text = strings.rawText("recovery.details"),
                        color = colors.muted,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.Medium,
                    )
                    RotatingChevron(expanded = showDetails, tint = colors.muted, size = 14.dp)
                }
                AnimatedVisibility(
                    visible = showDetails,
                    enter = TrajectoryExpandEnter,
                    exit = TrajectoryExpandExit,
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.inset)
                            .padding(horizontal = 10.dp, vertical = 8.dp),
                        verticalArrangement = Arrangement.spacedBy(3.dp),
                    ) {
                        rec.failureProvider?.takeIf { it.isNotBlank() }?.let { p ->
                            Text("${strings.rawText("recovery.providerLabel")}: $p", color = colors.muted, fontSize = 11.5.sp, fontFamily = FontFamily.Monospace)
                        }
                        rec.failureModel?.takeIf { it.isNotBlank() }?.let { m ->
                            Text("${strings.rawText("recovery.modelLabel")}: $m", color = colors.muted, fontSize = 11.5.sp, fontFamily = FontFamily.Monospace)
                        }
                        rec.failureDetail?.takeIf { it.isNotBlank() }?.let { d ->
                            Text("${strings.rawText("recovery.errorSummaryLabel")}: $d", color = colors.danger, fontSize = 11.5.sp, fontFamily = FontFamily.Monospace)
                        }
                    }
                }
            }

            Row(
                horizontalArrangement = Arrangement.spacedBy(8.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                if (rec.canContinue) {
                    Button(
                        onClick = onContinue,
                        shape = CircleShape,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.primaryButton,
                            contentColor = colors.onPrimaryButton,
                        ),
                        contentPadding = PaddingValues(horizontal = 16.dp, vertical = 6.dp),
                    ) {
                        Text(strings.continueRun, fontSize = 13.sp)
                    }
                }
                if (!rec.failureProvider.isNullOrBlank() || rec.status == "failed") {
                    OutlinedButton(
                        onClick = onOpenSettings,
                        shape = CircleShape,
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 6.dp),
                    ) {
                        Icon(Icons.Outlined.Settings, null, modifier = Modifier.size(14.dp))
                        Spacer(Modifier.width(5.dp))
                        Text(strings.modelsAndProviders, fontSize = 12.5.sp)
                    }
                }
                TextButton(onClick = onDismiss) {
                    Text(strings.dismiss, color = colors.muted, fontSize = 13.sp)
                }
            }
        }
    }
}

@Composable
private fun SubtleDividerRow(label: String) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(vertical = 4.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        HorizontalDivider(modifier = Modifier.weight(1f), thickness = 0.5.dp, color = colors.hairline)
        Text(text = label, color = colors.muted.copy(alpha = 0.72f), fontSize = 11.5.sp)
        HorizontalDivider(modifier = Modifier.weight(1f), thickness = 0.5.dp, color = colors.hairline)
    }
}

// ==================== Backwards-Compatible Legacy Standalone Row Renderers ====================

@Composable
private fun ReasoningBlock(
    row: TranscriptRow.Reasoning,
    activityMode: String,
    codeWrap: Boolean,
    streamMode: StreamRevealMode,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var userToggled by remember(row.id) { mutableStateOf<Boolean?>(null) }
    val expanded = userToggled ?: (activityMode == "expanded")

    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            modifier = Modifier
                .clip(RoundedCornerShape(10.dp))
                .clickable { userToggled = !expanded }
                .padding(horizontal = 2.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            TrajectoryMiniGraph(active = row.streaming, errored = false, hasBranches = false, hasEdits = false)
            Text(
                text = if (row.streaming) strings.thinking else strings.thought,
                color = colors.muted,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.shimmer(active = row.streaming),
            )
            RotatingChevron(expanded = expanded, tint = colors.muted.copy(alpha = 0.7f), size = 15.dp)
        }
        AnimatedVisibility(
            visible = expanded && row.text.isNotBlank(),
            enter = TrajectoryExpandEnter,
            exit = TrajectoryExpandExit,
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .height(IntrinsicSize.Min)
                    .padding(start = 2.dp),
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                GraphRail(
                    row = GraphRailRow(
                        lane = 0,
                        continuesAbove = false,
                        continuesBelow = false,
                        node = if (row.streaming) GraphNodeState.RUNNING else GraphNodeState.DONE,
                        shape = GraphNodeShape.REASONING,
                        hasBodyBelow = true,
                    ),
                    laneCount = 1,
                    nodeY = 12.dp,
                    activeRun = row.streaming,
                )
                RichMarkdown(
                    markdown = row.text,
                    codeWrap = codeWrap,
                    streaming = row.streaming,
                    streamMode = streamMode,
                    codeCopyLabel = strings.codeCopy,
                    codeCopiedLabel = strings.codeCopied,
                    codeCopyAria = strings.codeCopyAria,
                    codeFallbackLanguage = strings.codeFallbackLanguage,
                    selectable = false,
                    baseFontSize = 12.5.sp,
                    baseTextColor = colors.muted.copy(alpha = 0.86f),
                    modifier = Modifier.weight(1f).padding(vertical = 3.dp),
                )
            }
        }
    }
}

@Composable
private fun ActivityBlock(
    row: TranscriptRow.Activity,
    activityMode: String,
    onOpenTrace: (String) -> Unit,
    onOpenFile: (String) -> Unit,
    onCopyCommand: (String) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val isRunning = row.calls.any { it.state == ToolCallState.RUNNING }
    val hasError = row.calls.any { it.state == ToolCallState.FAILED }
    val hasStopped = row.calls.any { it.state == ToolCallState.STOPPED }
    val hasEdits = remember(row.calls) { row.calls.any { it.nodeKind == ToolNodeKind.FILE_EDIT } }
    var userToggled by remember(row.id) { mutableStateOf<Boolean?>(null) }
    val expanded = userToggled ?: (activityMode == "expanded")
    val entries = remember(row.calls) { row.calls.map { TrajectoryEntry.ToolStep(it) } }
    val graph = remember(entries, hasStopped) { TrajectoryGraph.build(entries, turnStopped = hasStopped) }
    val stats = remember(row.calls) { ToolCallItem.summarize(row.calls) }

    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(4.dp)) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(10.dp))
                .clickable { userToggled = !expanded }
                .padding(horizontal = 2.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(7.dp),
        ) {
            TrajectoryMiniGraph(
                active = isRunning,
                errored = hasError,
                stopped = hasStopped,
                hasBranches = graph.laneCount > 1,
                hasEdits = hasEdits,
            )
            Text(
                text = strings.formatActivitySummary(stats),
                color = if (hasError) colors.danger else colors.muted,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.weight(1f, fill = false).shimmer(active = isRunning),
            )
            RotatingChevron(expanded = expanded, tint = colors.muted.copy(alpha = 0.7f), size = 15.dp)
            if (!row.traceDetailRef.isNullOrBlank()) {
                Spacer(Modifier.weight(1f))
                Icon(
                    imageVector = Icons.Outlined.Code,
                    contentDescription = strings.inspectTrace,
                    tint = colors.muted,
                    modifier = Modifier
                        .size(15.dp)
                        .clickable { onOpenTrace(row.traceDetailRef.orEmpty()) },
                )
            }
        }
        AnimatedVisibility(
            visible = expanded,
            enter = TrajectoryExpandEnter,
            exit = TrajectoryExpandExit,
        ) {
            Column(
                modifier = Modifier.fillMaxWidth().padding(start = 2.dp, top = 2.dp),
                verticalArrangement = Arrangement.spacedBy(0.dp),
            ) {
                row.calls.forEachIndexed { idx, call ->
                    key(call.id) {
                        val seg = graph.segments.getOrNull(idx) ?: TrajectoryGraph.Segment(lane = 0)
                        ToolTrajectoryRow(
                            call = call,
                            seg = seg,
                            laneCount = graph.laneCount,
                            continuesAbove = idx > 0,
                            continuesBelow = idx < row.calls.lastIndex,
                            activeRun = isRunning,
                            animateEntrance = isRunning,
                            rowIndex = idx,
                            linkedSubagent = null,
                            onOpenFile = onOpenFile,
                            onOpenSubagent = {},
                            onCopyCommand = onCopyCommand,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun FileEditsBlock(
    row: TranscriptRow.FileEdits,
    fileEditMode: String,
    codeWrap: Boolean,
    onOpenFile: (String) -> Unit,
) {
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(start = 2.dp),
        verticalArrangement = Arrangement.spacedBy(0.dp),
    ) {
        row.edits.forEachIndexed { idx, edit ->
            FileEditTrajectoryRow(
                edit = edit,
                railRow = GraphRailRow(
                    lane = 0,
                    continuesAbove = idx > 0,
                    continuesBelow = idx < row.edits.lastIndex,
                    node = when (edit.status?.lowercase()) {
                        "error" -> GraphNodeState.FAILED
                        "editing" -> GraphNodeState.RUNNING
                        else -> GraphNodeState.DONE
                    },
                    shape = GraphNodeShape.FILE_EDIT,
                ),
                laneCount = 1,
                activeRun = false,
                fileEditMode = fileEditMode,
                codeWrap = codeWrap,
                onOpenFile = onOpenFile,
            )
        }
    }
}
