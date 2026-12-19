package ai.nanobot.android.ui.topics

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.ui.chrome.PopoverActionRow
import ai.nanobot.android.ui.chrome.TopBarPopoverMenu
import ai.nanobot.android.ui.chrome.WebComposer
import ai.nanobot.android.ui.chrome.WorkspaceTopBar
import ai.nanobot.core.design.*
import ai.nanobot.core.model.TopicAttention
import ai.nanobot.core.model.TopicItem
import ai.nanobot.core.model.TopicScope
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.combinedClickable
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Pixel-faithful WebUI Unified Mobile Home + Mission Control:
 * - Floating top bar (`[ 🐱 ]` left, `[ TempChat | ··· ]` right) — ZERO bottom tab dock.
 * - Clean editorial Mission Control topics panel when sessions exist (underlined project tabs,
 *   single-line serene rows, subtle pin/live dot, tabular relative age).
 * - Exact WebUI serene welcome / temporary-chat canvas when empty or temporary mode toggled.
 * - Exact WebUI floating Composer + separate borderless `📁 workspace ⌄` / `🔓 完全访问 >` footer pinned at bottom!
 */
@Composable
fun TopicsScreen(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current

    var selectedScope by remember { mutableStateOf("all") }
    var showArchived by remember { mutableStateOf(false) }
    var overviewMenuOpen by remember { mutableStateOf(false) }
    var selectedKeys by remember { mutableStateOf(setOf<String>()) }
    var renameTarget by remember { mutableStateOf<TopicItem?>(null) }
    var deleteConfirmKeys by remember { mutableStateOf<List<String>?>(null) }
    var contextTopic by remember { mutableStateOf<TopicItem?>(null) }

    val catalog = remember(uiState.openSessions, uiState.archivedSessions, uiState.sidebarState, uiState.activeDialogues, strings.generalScope) {
        uiState.buildTopicCatalog(strings.generalScope)
    }
    val hasAnyTopics = catalog.open.isNotEmpty() || catalog.archived.isNotEmpty()
    val projectTabs = remember(catalog, showArchived, strings.allScope) {
        listOf("all" to strings.allScope) + catalog.tabs(showArchived).map { it.id to it.name }
    }

    val topicScope = remember(selectedScope) {
        if (selectedScope == "all") TopicScope.All else TopicScope.Project(selectedScope)
    }
    val liveTopics = remember(catalog, selectedScope, showArchived) {
        if (showArchived || selectedScope != "all") emptyList()
        else catalog.live
    }
    val displayedProjects = remember(catalog, topicScope) {
        catalog.sections(topicScope)
    }
    val displayedArchived = remember(catalog, topicScope) {
        catalog.archived(topicScope)
    }

    val selectionMode = selectedKeys.isNotEmpty()

    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()

    LiquidBackdropHost(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.canvas),
        backdrop = {
            ThemeBackdrop(hero = !hasAnyTopics || uiState.chat.isTemporary)

            // Full-bleed main content gliding directly behind floating Liquid Glass topbar & composer
            Box(modifier = Modifier.fillMaxSize()) {
                when {
                    uiState.chat.isTemporary -> {
                        // Exact WebUI Temporary Chat notice (`webui-dark-03-topmenu.png`)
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

                    !hasAnyTopics && !uiState.sessionsLoading -> {
                        // Exact serene WebUI empty hero (`webui-dark-01-welcome.png`)
                        Box(modifier = Modifier.fillMaxSize())
                    }

                    else -> {
                        LazyColumn(
                            modifier = Modifier.fillMaxSize(),
                            contentPadding = PaddingValues(
                                start = 16.dp,
                                end = 16.dp,
                                top = statusTop + 60.dp,
                                bottom = navBottom + 176.dp,
                            ),
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            // Selection action bar when multi-selecting
                            if (selectionMode) {
                                item(key = "selection-bar") {
                                    SurfaceGroup(
                                        cornerRadius = 14.dp,
                                        modifier = Modifier.padding(bottom = 10.dp),
                                    ) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 12.dp, vertical = 8.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.SpaceBetween,
                                        ) {
                                            Text(
                                                text = strings.selectedCount(selectedKeys.size),
                                                color = colors.ink,
                                                fontSize = 13.sp,
                                                fontWeight = FontWeight.Medium,
                                            )
                                            Row(horizontalArrangement = Arrangement.spacedBy(4.dp)) {
                                                TextButton(onClick = {
                                                    vm.archiveTopics(selectedKeys.toList(), !showArchived)
                                                    selectedKeys = emptySet()
                                                }) {
                                                    Text(
                                                        if (showArchived) strings.unarchive else strings.archive,
                                                        color = colors.ink,
                                                        fontSize = 12.5.sp,
                                                    )
                                                }
                                                TextButton(onClick = {
                                                    deleteConfirmKeys = selectedKeys.toList()
                                                }) {
                                                    Text(strings.delete, color = colors.danger, fontSize = 12.5.sp)
                                                }
                                                IconButton(
                                                    onClick = { selectedKeys = emptySet() },
                                                    modifier = Modifier.size(32.dp),
                                                ) {
                                                    Icon(Icons.Rounded.Close, null, tint = colors.muted, modifier = Modifier.size(16.dp))
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            // WebUI Mission Control underlined project tab rail + overflow menu
                            item(key = "tab-rail") {
                                Column {
                                    UnderlinedTabStrip(
                                        tabs = projectTabs,
                                        selected = selectedScope,
                                        onSelect = { selectedScope = it },
                                        trailing = {
                                            Box(
                                                modifier = Modifier
                                                    .size(28.dp)
                                                    .clip(RoundedCornerShape(8.dp))
                                                    .clickable { overviewMenuOpen = !overviewMenuOpen },
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Rounded.MoreHoriz,
                                                    contentDescription = null,
                                                    tint = colors.muted,
                                                    modifier = Modifier.size(18.dp),
                                                )
                                            }
                                        },
                                    )
                                    Spacer(modifier = Modifier.height(10.dp))
                                }
                            }
                                if (showArchived) {
                                    if (displayedArchived.isEmpty()) {
                                        item {
                                            QuietEmptyState(title = strings.noArchivedTopics)
                                        }
                                    } else {
                                        items(displayedArchived, key = { it.key }) { item ->
                                            TopicEditorialRow(
                                                item = item,
                                                selected = item.key in selectedKeys,
                                                selectionMode = selectionMode,
                                                onClick = {
                                                    if (selectionMode) {
                                                        selectedKeys = if (item.key in selectedKeys) selectedKeys - item.key else selectedKeys + item.key
                                                    } else {
                                                        vm.openTopic(item.session, item.title)
                                                    }
                                                },
                                                onLongClick = { contextTopic = item },
                                            )
                                        }
                                    }
                                } else {
                                    if (liveTopics.isNotEmpty()) {
                                        item(key = "live-header") {
                                            SectionHeading(
                                                title = strings.activeSection,
                                                modifier = Modifier.padding(top = 2.dp, bottom = 2.dp),
                                            )
                                            HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))
                                        }
                                        items(liveTopics, key = { "live:${it.key}" }) { item ->
                                            TopicEditorialRow(
                                                item = item,
                                                selected = item.key in selectedKeys,
                                                selectionMode = selectionMode,
                                                onClick = { vm.openTopic(item.session, item.title) },
                                                onLongClick = { contextTopic = item },
                                            )
                                        }
                                        item { Spacer(modifier = Modifier.height(14.dp)) }
                                    }

                                    if (displayedProjects.isEmpty() && liveTopics.isEmpty()) {
                                        item {
                                            QuietEmptyState(title = strings.noActiveTopics)
                                        }
                                    } else {
                                        displayedProjects.forEach { group ->
                                            if (selectedScope == "all") {
                                                item(key = "hdr:${group.project.id}") {
                                                    SectionHeading(
                                                        title = group.project.name,
                                                        modifier = Modifier.padding(top = 8.dp, bottom = 2.dp),
                                                        trailing = {
                                                            Icon(
                                                                imageVector = Icons.Rounded.Add,
                                                                contentDescription = strings.newTopic,
                                                                tint = colors.muted.copy(alpha = 0.72f),
                                                                modifier = Modifier
                                                                    .size(18.dp)
                                                                    .clip(CircleShape)
                                                                    .clickable { vm.startBlankChat() },
                                                            )
                                                        },
                                                    )
                                                    HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))
                                                }
                                            }
                                            items(group.topics, key = { it.key }) { item ->
                                                TopicEditorialRow(
                                                    item = item,
                                                    selected = item.key in selectedKeys,
                                                    selectionMode = selectionMode,
                                                    onClick = {
                                                        if (selectionMode) {
                                                            selectedKeys = if (item.key in selectedKeys) selectedKeys - item.key else selectedKeys + item.key
                                                        } else {
                                                            vm.openTopic(item.session, item.title)
                                                        }
                                                    },
                                                    onLongClick = { contextTopic = item },
                                                )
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
            // Floating GPU Liquid Glass Composer + Meta Footer at bottom of Home
            WebComposer(
                uiState = uiState,
                vm = vm,
                isRunning = false,
                onSend = { vm.sendFromHomeComposer() },
                showMetaFooter = true,
                modifier = Modifier.align(Alignment.BottomCenter),
            )

            // In-window GPU Liquid Glass Topics overview menu
            LiquidGlassPopoverOverlay(
                expanded = overviewMenuOpen,
                onDismiss = { overviewMenuOpen = false },
                alignment = Alignment.TopEnd,
                topPadding = statusTop + 98.dp,
                horizontalPadding = 16.dp,
                width = 176.dp,
            ) {
                PopoverActionRow(
                    icon = if (showArchived) Icons.Outlined.Forum else Icons.Outlined.Archive,
                    label = if (showArchived) strings.openView else strings.archivedView,
                    onClick = {
                        overviewMenuOpen = false
                        showArchived = !showArchived
                        selectedKeys = emptySet()
                    },
                )
                PopoverActionRow(
                    icon = Icons.Outlined.Refresh,
                    label = strings.reconnect,
                    onClick = {
                        overviewMenuOpen = false
                        vm.refreshSessions()
                    },
                )
            }

            // Floating GPU Liquid Glass TopBar capsules + in-window menus
            WorkspaceTopBar(
                uiState = uiState,
                vm = vm,
                breadcrumbLabel = null,
                isHeroSurface = true,
            )
        },
    )

    // Topic long-press action sheet
    contextTopic?.let { item ->
        TopicActionSheet(
            item = item,
            onDismiss = { contextTopic = null },
            onTogglePin = {
                vm.togglePin(item.key)
                contextTopic = null
            },
            onRename = {
                renameTarget = item
                contextTopic = null
            },
            onArchive = {
                vm.archiveTopics(listOf(item.key), !item.session.archived)
                contextTopic = null
            },
            onSelect = {
                selectedKeys = selectedKeys + item.key
                contextTopic = null
            },
            onDelete = {
                deleteConfirmKeys = listOf(item.key)
                contextTopic = null
            },
        )
    }

    // Rename dialog
    renameTarget?.let { item ->
        var text by remember(item.key) { mutableStateOf(item.title) }
        AlertDialog(
            onDismissRequest = { renameTarget = null },
            containerColor = colors.card,
            title = { Text(strings.rename, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold) },
            text = {
                OutlinedTextField(
                    value = text,
                    onValueChange = { text = it },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    vm.renameTopic(item.key, text)
                    renameTarget = null
                }) {
                    Text(strings.save, color = colors.ink)
                }
            },
            dismissButton = {
                TextButton(onClick = { renameTarget = null }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }

    // Delete confirm dialog
    deleteConfirmKeys?.let { keys ->
        AlertDialog(
            onDismissRequest = { deleteConfirmKeys = null },
            containerColor = colors.card,
            title = { Text(strings.delete, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold) },
            text = {
                Text(
                    if (strings.isZh) "确定删除选中的 ${keys.size} 个话题？此操作不可撤销。" else "Delete ${keys.size} topic(s)? This cannot be undone.",
                    color = colors.muted,
                    fontSize = 14.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    vm.deleteTopics(keys)
                    selectedKeys = emptySet()
                    deleteConfirmKeys = null
                }) {
                    Text(strings.delete, color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { deleteConfirmKeys = null }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }
}

/**
 * Calm single-line editorial row matching WebUI `MissionControlView` (zero nested boxes, clean 44dp cadence).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TopicEditorialRow(
    item: TopicItem,
    selected: Boolean,
    selectionMode: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val rowBg = if (selected) colors.secondary.copy(alpha = 0.72f) else Color.Transparent

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(rowBg)
            .combinedClickable(onClick = onClick, onLongClick = onLongClick)
            .padding(horizontal = 6.dp, vertical = 11.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (selectionMode) {
            Icon(
                imageVector = if (selected) Icons.Rounded.CheckCircle else Icons.Outlined.RadioButtonUnchecked,
                contentDescription = null,
                tint = if (selected) colors.ink else colors.muted,
                modifier = Modifier.size(18.dp),
            )
        } else {
            when (item.attention) {
                TopicAttention.RUNNING -> PulseDot(color = colors.brand, size = 6.dp)
                TopicAttention.RECOVERY -> Box(
                    modifier = Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(colors.warning),
                )
                TopicAttention.IDLE -> if (item.pinned) {
                    Icon(
                        imageVector = Icons.Rounded.PushPin,
                        contentDescription = null,
                        tint = colors.muted.copy(alpha = 0.65f),
                        modifier = Modifier.size(13.dp),
                    )
                }
            }
        }

        val handleName = item.session.handle?.name
        if (!handleName.isNullOrBlank()) {
            Text(
                text = "@$handleName",
                color = colors.muted.copy(alpha = 0.72f),
                fontSize = 11.5.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 1,
            )
        }

        Text(
            text = item.title,
            color = colors.ink.copy(alpha = if (item.session.archived) 0.72f else 0.94f),
            fontSize = 14.sp,
            fontWeight = FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )

        val age = formatRelativeAge(item.lastActivityMs)
        if (age.isNotEmpty()) {
            Text(
                text = age,
                color = colors.muted.copy(alpha = 0.65f),
                fontSize = 12.sp,
                maxLines = 1,
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TopicActionSheet(
    item: TopicItem,
    onDismiss: () -> Unit,
    onTogglePin: () -> Unit,
    onRename: () -> Unit,
    onArchive: () -> Unit,
    onSelect: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    ModalBottomSheet(
        onDismissRequest = onDismiss,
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
            Text(
                text = item.title,
                color = colors.ink,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
                modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp),
            )
            PopoverActionRow(Icons.Outlined.PushPin, if (item.pinned) strings.unpin else strings.pin, onClick = onTogglePin)
            PopoverActionRow(Icons.Outlined.Edit, strings.rename, onClick = onRename)
            PopoverActionRow(Icons.Outlined.CheckCircle, strings.selectAll, onClick = onSelect)
            PopoverActionRow(Icons.Outlined.Archive, if (item.session.archived) strings.unarchive else strings.archive, onClick = onArchive)
            HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp), thickness = 0.5.dp, color = colors.hairline)
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .clickable(onClick = onDelete)
                    .padding(horizontal = 12.dp, vertical = 11.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Icon(Icons.Outlined.Delete, null, tint = colors.danger, modifier = Modifier.size(18.dp))
                Text(strings.delete, color = colors.danger, fontSize = 14.sp, fontWeight = FontWeight.Medium)
            }
        }
    }
}

private fun formatRelativeAge(updatedMs: Long): String {
    if (updatedMs <= 0L) return ""
    val diffSec = ((System.currentTimeMillis() - updatedMs) / 1000L).coerceAtLeast(0L)
    return when {
        diffSec < 60L -> "now"
        diffSec < 3600L -> "${diffSec / 60L}m"
        diffSec < 86400L -> "${diffSec / 3600L}h"
        diffSec < 86400L * 30L -> "${diffSec / 86400L}d"
        else -> "${diffSec / (86400L * 30L)}mo"
    }
}
