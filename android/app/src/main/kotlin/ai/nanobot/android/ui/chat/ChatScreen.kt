package ai.nanobot.android.ui.chat

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.ui.chrome.PopoverActionRow
import ai.nanobot.android.ui.chrome.WebComposer
import ai.nanobot.android.ui.chrome.WorkspaceTopBar
import ai.nanobot.core.design.*
import ai.nanobot.core.model.*
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.lazy.rememberLazyListState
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Pixel-faithful WebUI mobile Chat screen:
 * - Floating topbar: `[ 🐱 > 话题标题 ]` on left (tapping title/chevron opens topic switcher),
 *   `[ TempChat / ✎ | ··· ]` on right.
 * - Borderless assistant `RichMarkdown` directly on canvas (`16sp`, `1.6x` line height),
 *   calm rounded user bubbles (`colors.userBubble`, `20dp` radius), collapsible `GraphRail` + `DiffBar`.
 * - Shared `WebComposer` pinned at bottom (`26dp` rounded card + separate borderless meta footer).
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
    val chat = uiState.chat
    val transcript = chat.transcript
    val prefs = uiState.preferences

    val listState = rememberLazyListState()
    var showTopicSwitcher by remember { mutableStateOf(false) }
    var actionTarget by remember { mutableStateOf<TranscriptRow?>(null) }

    LaunchedEffect(transcript.rows.size, transcript.isWorking) {
        if (transcript.rows.isNotEmpty()) {
            listState.animateScrollToItem(transcript.rows.lastIndex)
        }
    }

    val isBlankHero = chat.chatId == null && transcript.rows.isEmpty()
    val breadcrumbTitle = when {
        chat.isTemporary && chat.title.isBlank() -> strings.temporaryTopic
        chat.title.isNotBlank() -> chat.title
        else -> null
    }

    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()

    LiquidBackdropHost(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.canvas),
        backdrop = {
            ThemeBackdrop(hero = isBlankHero)

            Box(modifier = Modifier.fillMaxSize()) {
                when {
                    chat.loading && transcript.rows.isEmpty() -> {
                        CircularProgressIndicator(
                            modifier = Modifier
                                .align(Alignment.Center)
                                .size(24.dp),
                            strokeWidth = 2.dp,
                            color = colors.muted,
                        )
                    }

                    transcript.rows.isEmpty() -> {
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
                                    text = if (strings.isZh) {
                                        "不保存聊天记录或记忆，关闭或断开连接后结束。\n请求仍发给模型提供商，工具更改可能保留。"
                                    } else {
                                        "History and memory are not saved; cleared on close.\nRequests still go to the model provider."
                                    },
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
                                bottom = navBottom + 176.dp,
                            ),
                            verticalArrangement = Arrangement.spacedBy(16.dp),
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

                            items(transcript.rows, key = { it.id }) { row ->
                                when (row) {
                                    is TranscriptRow.User -> UserMessageBubble(
                                        row = row,
                                        onLongPress = { actionTarget = row },
                                    )
                                    is TranscriptRow.Reasoning -> ReasoningBlock(
                                        row = row,
                                        defaultExpanded = prefs.activityMode == "expanded",
                                    )
                                    is TranscriptRow.Activity -> ActivityBlock(
                                        row = row,
                                        defaultExpanded = prefs.activityMode == "expanded",
                                        onOpenTrace = { vm.loadTraceDetail(it) },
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
                                        onLongPress = { actionTarget = row },
                                    )
                                    is TranscriptRow.FailureNotice -> SystemNoticeBanner(
                                        text = row.detail?.ifBlank { null } ?: row.errorKind ?: row.kind,
                                        isError = true,
                                    )
                                    is TranscriptRow.ForkBoundary -> SubtleDividerRow(label = strings.forkDivider)
                                    is TranscriptRow.Compaction -> SubtleDividerRow(label = row.reason?.ifBlank { null } ?: strings.compacted)
                                }
                            }

                            transcript.recovery?.let { rec ->
                                item(key = "recovery") {
                                    SurfaceGroup(cornerRadius = 18.dp, bordered = true) {
                                        Column(
                                            modifier = Modifier.padding(14.dp),
                                            verticalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            Text(
                                                text = rec.reason?.ifBlank { null } ?: strings.waiting,
                                                color = colors.ink,
                                                fontSize = 13.5.sp,
                                            )
                                            Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                                if (rec.canContinue) {
                                                    Button(
                                                        onClick = { vm.handleRecovery("continue", rec.recoveryId) },
                                                        shape = CircleShape,
                                                        colors = ButtonDefaults.buttonColors(
                                                            containerColor = colors.primaryButton,
                                                            contentColor = colors.onPrimaryButton,
                                                        ),
                                                    ) {
                                                        Text(strings.continueRun, fontSize = 13.sp)
                                                    }
                                                }
                                                TextButton(
                                                    onClick = { vm.handleRecovery("dismiss", rec.recoveryId) },
                                                ) {
                                                    Text(strings.dismiss, color = colors.muted, fontSize = 13.sp)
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
        },
        overlay = {
            WebComposer(
                uiState = uiState,
                vm = vm,
                isRunning = transcript.isWorking,
                onSend = { vm.sendCurrentDraft() },
                showMetaFooter = true,
                modifier = Modifier.align(Alignment.BottomCenter),
            )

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

    // Topic quick-switcher sheet (launched when tapping breadcrumb title/chevron in active chat)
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

    // Message long-press actions sheet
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
                PopoverActionRow(Icons.Outlined.ContentCopy, strings.copy) {
                    clipboard.setText(AnnotatedString(rawText))
                    vm.showToast(strings.copied, ToastTone.INFO)
                    actionTarget = null
                }
                PopoverActionRow(Icons.Outlined.FormatQuote, strings.quote) {
                    vm.setQuotedText(rawText.take(240))
                    actionTarget = null
                }
                if (target is TranscriptRow.User) {
                    target.turnId?.let { tid ->
                        PopoverActionRow(Icons.Outlined.Edit, strings.editMessage) {
                            vm.startEditingMessage(tid, target.text)
                            actionTarget = null
                        }
                    }
                    PopoverActionRow(Icons.Outlined.CallSplit, strings.forkFromHere) {
                        vm.forkFromUserIndex(target.userIndex)
                        actionTarget = null
                    }
                }
            }
        }
    }

    // File preview sheet
    chat.filePreview?.let { preview ->
        ModalBottomSheet(
            onDismissRequest = { vm.closeFilePreview() },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 560.dp)
                    .padding(horizontal = 18.dp)
                    .padding(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = preview.path,
                    color = colors.ink,
                    fontSize = 14.sp,
                    fontFamily = FontFamily.Monospace,
                    fontWeight = FontWeight.SemiBold,
                )
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f, fill = false)
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.inset)
                        .verticalScroll(rememberScrollState())
                        .padding(14.dp),
                ) {
                    Text(
                        text = preview.content.orEmpty(),
                        color = colors.ink,
                        fontSize = colors.codeSp,
                        fontFamily = FontFamily.Monospace,
                        lineHeight = colors.codeSp * 1.45f,
                    )
                }
            }
        }
    }

    // Trace inspector sheet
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
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f, fill = false)
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.inset)
                        .verticalScroll(rememberScrollState())
                        .padding(14.dp),
                ) {
                    Text(
                        text = trace,
                        color = colors.ink,
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace,
                    )
                }
            }
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun UserMessageBubble(
    row: TranscriptRow.User,
    onLongPress: () -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.End,
    ) {
        Column(
            modifier = Modifier
                .widthIn(max = 310.dp)
                .clip(RoundedCornerShape(20.dp))
                .background(colors.userBubble)
                .combinedClickable(onClick = {}, onLongClick = onLongPress)
                .padding(horizontal = 15.dp, vertical = 10.dp),
            verticalArrangement = Arrangement.spacedBy(4.dp),
        ) {
            Text(
                text = row.text,
                color = colors.ink,
                fontSize = colors.readingSp,
                lineHeight = colors.readingSp * 1.55f,
            )
        }
    }
}

@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun AssistantMessageBlock(
    row: TranscriptRow.Assistant,
    codeWrap: Boolean,
    onLongPress: () -> Unit,
) {
    val colors = NanobotTheme.colors
    Column(
        modifier = Modifier
            .fillMaxWidth()
            .combinedClickable(onClick = {}, onLongClick = onLongPress)
            .padding(horizontal = 2.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        RichMarkdown(
            markdown = row.text,
            codeWrap = codeWrap,
            modifier = Modifier.fillMaxWidth(),
        )
        if (row.streaming) {
            PulseDot(color = colors.muted, size = 5.dp)
        }
    }
}

@Composable
private fun ReasoningBlock(
    row: TranscriptRow.Reasoning,
    defaultExpanded: Boolean,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var expanded by remember(row.id, defaultExpanded) { mutableStateOf(defaultExpanded || row.streaming) }

    Column(modifier = Modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(6.dp)) {
        Row(
            modifier = Modifier
                .clip(RoundedCornerShape(10.dp))
                .clickable { expanded = !expanded }
                .padding(horizontal = 4.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (row.streaming) PulseDot(color = colors.brand, size = 5.dp)
            else Icon(Icons.Outlined.AutoAwesome, null, tint = colors.muted, modifier = Modifier.size(14.dp))
            Text(
                text = if (row.streaming) strings.thinking else strings.thought,
                color = colors.muted,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.shimmer(active = row.streaming),
            )
            Icon(
                imageVector = if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                contentDescription = null,
                tint = colors.muted.copy(alpha = 0.7f),
                modifier = Modifier.size(15.dp),
            )
        }
        if (expanded && row.text.isNotBlank()) {
            SurfaceGroup(cornerRadius = 16.dp, bordered = true) {
                Text(
                    text = row.text,
                    color = colors.muted,
                    fontSize = 12.5.sp,
                    lineHeight = 18.sp,
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                )
            }
        }
    }
}

@Composable
private fun ActivityBlock(
    row: TranscriptRow.Activity,
    defaultExpanded: Boolean,
    onOpenTrace: (String) -> Unit,
) {
    val colors = NanobotTheme.colors
    val isRunning = row.calls.any { it.state == ToolCallState.RUNNING }
    var expanded by remember(row.id, defaultExpanded) { mutableStateOf(defaultExpanded || isRunning) }
    val graph = remember(row.calls) { ActivityGraph.build(row.calls) }
    val summary = remember(row.calls) { ToolCallItem.summaryOf(row.calls) }

    Column(
        modifier = Modifier.fillMaxWidth(),
        verticalArrangement = Arrangement.spacedBy(6.dp),
    ) {
        Row(
            modifier = Modifier
                .clip(RoundedCornerShape(10.dp))
                .clickable { expanded = !expanded }
                .padding(horizontal = 4.dp, vertical = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(6.dp),
        ) {
            if (isRunning) {
                PulseDot(color = colors.brand, size = 5.dp)
            } else {
                Icon(Icons.Outlined.Terminal, null, tint = colors.muted, modifier = Modifier.size(14.dp))
            }
            Text(
                text = summary,
                color = colors.muted,
                fontSize = 12.5.sp,
                fontWeight = FontWeight.Medium,
                modifier = Modifier.shimmer(active = isRunning),
            )
            Icon(
                imageVector = if (expanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                contentDescription = null,
                tint = colors.muted.copy(alpha = 0.7f),
                modifier = Modifier.size(15.dp),
            )
            if (!row.traceDetailRef.isNullOrBlank()) {
                Spacer(Modifier.weight(1f))
                Icon(
                    imageVector = Icons.Outlined.Code,
                    contentDescription = null,
                    tint = colors.muted,
                    modifier = Modifier
                        .size(15.dp)
                        .clickable { onOpenTrace(row.traceDetailRef.orEmpty()) },
                )
            }
        }

        if (expanded) {
            SurfaceGroup(cornerRadius = 16.dp, bordered = true) {
                Column(
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    row.calls.forEachIndexed { idx, call ->
                        val seg = graph.segments.getOrNull(idx)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(IntrinsicSize.Min),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            if (seg != null) {
                                GraphRail(
                                    row = GraphRailRow(
                                        lane = seg.lane,
                                        forks = seg.forks,
                                        joins = seg.joins,
                                        passes = seg.passes,
                                        continuesAbove = idx > 0,
                                        continuesBelow = idx < row.calls.lastIndex,
                                        node = when (call.state) {
                                            ToolCallState.RUNNING -> GraphNodeState.RUNNING
                                            ToolCallState.FAILED -> GraphNodeState.FAILED
                                            ToolCallState.DONE -> GraphNodeState.DONE
                                        },
                                    ),
                                    laneCount = graph.laneCount,
                                )
                            }

                            Column(
                                modifier = Modifier
                                    .weight(1f)
                                    .padding(vertical = 3.dp),
                                verticalArrangement = Arrangement.spacedBy(2.dp),
                            ) {
                                Text(
                                    text = call.label,
                                    color = colors.ink,
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (call.detail.isNotBlank()) {
                                    Text(
                                        text = call.detail,
                                        color = colors.muted,
                                        fontSize = 11.5.sp,
                                        fontFamily = FontFamily.Monospace,
                                        maxLines = 2,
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
}

@Composable
private fun FileEditsBlock(
    row: TranscriptRow.FileEdits,
    fileEditMode: String,
    codeWrap: Boolean,
    onOpenFile: (String) -> Unit,
) {
    val colors = NanobotTheme.colors
    var expanded by remember(row.id, fileEditMode) { mutableStateOf(fileEditMode == "diff") }

    SurfaceGroup(cornerRadius = 16.dp, bordered = true) {
        Column(modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp), verticalArrangement = Arrangement.spacedBy(8.dp)) {
            row.edits.forEach { edit ->
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable {
                                if (!edit.path.isNullOrBlank()) onOpenFile(edit.path.orEmpty())
                                else expanded = !expanded
                            },
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Icon(Icons.Outlined.Description, null, tint = colors.muted, modifier = Modifier.size(15.dp))
                        Text(
                            text = edit.resolvedPath,
                            color = colors.ink,
                            fontSize = 12.5.sp,
                            fontFamily = FontFamily.Monospace,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        DiffBar(added = edit.added ?: 0, deleted = edit.resolvedRemoved)
                    }
                    if (expanded && (!edit.patch.isNullOrBlank() || !edit.diff.isNullOrBlank() || !edit.newText.isNullOrBlank())) {
                        StackedDiffView(
                            patch = edit.patch ?: edit.diff,
                            oldText = edit.oldText,
                            newText = edit.newText,
                            softWrap = codeWrap,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun SystemNoticeBanner(text: String, isError: Boolean) {
    val colors = NanobotTheme.colors
    val tint = if (isError) colors.danger else colors.muted
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(if (isError) colors.dangerContainer else colors.surface)
            .padding(horizontal = 12.dp, vertical = 9.dp),
        horizontalArrangement = Arrangement.spacedBy(8.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Icon(
            imageVector = if (isError) Icons.Outlined.ErrorOutline else Icons.Outlined.Info,
            contentDescription = null,
            tint = tint,
            modifier = Modifier.size(16.dp),
        )
        Text(text = text, color = tint, fontSize = 13.sp, lineHeight = 18.sp)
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
