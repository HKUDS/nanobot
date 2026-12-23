package ai.nanobot.android.ui.topics

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.ui.chrome.PopoverActionRow
import ai.nanobot.android.ui.chrome.WebComposer
import ai.nanobot.android.ui.chrome.WorkspaceTopBar
import ai.nanobot.core.design.*
import ai.nanobot.core.model.TopicAttention
import ai.nanobot.core.model.TopicCatalog
import ai.nanobot.core.model.TopicItem
import ai.nanobot.core.model.TopicProject
import ai.nanobot.core.model.TopicScope
import ai.nanobot.core.protocol.WorkspaceScopePayload
import androidx.compose.foundation.ExperimentalFoundationApi
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.combinedClickable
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
import kotlinx.coroutines.delay

private const val DEFAULT_SECTION_VISIBLE_LIMIT = 8

/**
 * Pixel-faithful WebUI Unified Mobile Home + Mission Control:
 * - Floating top bar (`[ 🐱 ]` left, `[ Active | TempChat | ··· ]` right) — ZERO bottom tab dock.
 * - Collapsible/expandable Mission Control topics panel with underlined project tabs, 4-state
 *   attention indicators (`RECOVERY`/`RUNNING` + live elapsed/`UPDATED` unread dot/`IDLE`),
 *   temporary sessions strip, automation protection badges, project rename, stale batch select,
 *   archived search + restore-all, and linked-automation delete confirmation.
 * - Exact WebUI serene welcome / temporary-chat canvas when empty, collapsed, or temporary mode.
 * - Exact WebUI floating Composer + meta footer synced with active project scope.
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
    var archiveQuery by remember { mutableStateOf("") }
    var panelCollapsed by remember { mutableStateOf(false) }
    var overviewMenuOpen by remember { mutableStateOf(false) }
    var selectedKeys by remember { mutableStateOf(setOf<String>()) }
    var expandedSections by remember { mutableStateOf(setOf<String>()) }
    var renameTarget by remember { mutableStateOf<TopicItem?>(null) }
    var renameProjectTarget by remember { mutableStateOf<TopicProject?>(null) }
    var deleteConfirmKeys by remember { mutableStateOf<List<String>?>(null) }
    var contextTopic by remember { mutableStateOf<TopicItem?>(null) }

    val catalog = remember(
        uiState.openSessions,
        uiState.archivedSessions,
        uiState.sidebarState,
        uiState.activeDialogues,
        uiState.workspaces,
        uiState.automationCounts,
        strings.generalScope,
    ) {
        uiState.buildTopicCatalog(strings.generalScope)
    }

    val hasAnyTopics = catalog.open.isNotEmpty() || catalog.archived.isNotEmpty() || uiState.temporarySessions.isNotEmpty()
    val projectList = remember(catalog, showArchived) { catalog.tabs(showArchived) }
    val projectById = remember(projectList) { projectList.associateBy { it.id } }
    val projectTabs = remember(projectList, strings.allScope) {
        listOf("all" to strings.allScope) + projectList.map { it.id to it.name }
    }

    // Reset invalid scope if project disappears after archive/delete
    LaunchedEffect(projectById, selectedScope) {
        if (selectedScope != "all" && selectedScope !in projectById) {
            selectedScope = "all"
            vm.setHomeComposerScope(null)
        }
    }

    val topicScope = remember(selectedScope) {
        if (selectedScope == "all") TopicScope.All else TopicScope.Project(selectedScope)
    }
    val selectedProject = projectById[selectedScope]
    val liveTopics = remember(catalog, selectedScope, showArchived) {
        if (showArchived || selectedScope != "all") emptyList()
        else catalog.live
    }
    val displayedProjects = remember(catalog, topicScope) {
        catalog.sections(topicScope)
    }
    val displayedArchived = remember(catalog, topicScope, archiveQuery) {
        catalog.archived(topicScope, archiveQuery)
    }

    val visibleTopics = remember(showArchived, liveTopics, displayedProjects, displayedArchived) {
        if (showArchived) displayedArchived
        else liveTopics + displayedProjects.flatMap { it.topics }
    }
    val visibleByKey = remember(visibleTopics) { visibleTopics.associateBy { it.key } }

    // Live 1s ticker when any topic is running (or 30s refresh for relative ages)
    val hasRunning = remember(catalog.open) {
        catalog.open.any { it.attention == TopicAttention.RUNNING }
    }
    var nowMs by remember { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(hasRunning) {
        while (true) {
            delay(if (hasRunning) 1000L else 30_000L)
            nowMs = System.currentTimeMillis()
        }
    }

    fun buildScopeForProject(project: TopicProject?): WorkspaceScopePayload? {
        if (project == null || project.isChannel) return null
        val defaultAccess = uiState.workspaces?.defaultScope?.normalizedAccessMode
            ?: WorkspaceScopePayload.ACCESS_MODE_RESTRICTED
        return WorkspaceScopePayload(
            accessMode = defaultAccess,
            projectPath = project.rawPath ?: uiState.workspaces?.defaultScope?.projectPath,
            projectName = if (project.isGeneral) uiState.workspaces?.defaultScope?.projectName else project.name,
        )
    }

    val selectionMode = selectedKeys.isNotEmpty()
    val selectedItems = remember(selectedKeys, visibleByKey, catalog) {
        val allMap = (catalog.open + catalog.archived).associateBy { it.key }
        selectedKeys.mapNotNull { visibleByKey[it] ?: allMap[it] }
    }
    val archivableSelectedKeys = remember(selectedItems, showArchived) {
        selectedItems.filter { showArchived || it.canArchive }.map { it.key }
    }
    val deletableSelectedKeys = remember(selectedItems) {
        selectedItems.filter { it.canDelete }.map { it.key }
    }
    val staleKeys = remember(visibleTopics, nowMs, showArchived) {
        if (showArchived) emptyList()
        else visibleTopics.filter { it.isStale(nowMs) }.map { it.key }
    }

    val statusTop = WindowInsets.statusBars.asPaddingValues().calculateTopPadding()
    val navBottom = WindowInsets.navigationBars.asPaddingValues().calculateBottomPadding()

    LiquidBackdropHost(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.canvas),
        backdrop = {
            ThemeBackdrop(hero = !hasAnyTopics || uiState.chat.isTemporary || panelCollapsed)

            Box(modifier = Modifier.fillMaxSize()) {
                when {
                    uiState.chat.isTemporary -> {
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

                    !hasAnyTopics && !uiState.sessionsLoading -> {
                        Box(modifier = Modifier.fillMaxSize())
                    }

                    panelCollapsed -> {
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .padding(top = statusTop + 68.dp, start = 16.dp, end = 16.dp),
                            contentAlignment = Alignment.TopCenter,
                        ) {
                            GlassSurface(
                                shape = CircleShape,
                                cornerRadiusDp = 999.dp,
                                style = LiquidGlassStyle.CAPSULE,
                                onClick = { panelCollapsed = false },
                            ) {
                                Row(
                                    modifier = Modifier.padding(horizontal = 16.dp, vertical = 9.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    if (catalog.live.isNotEmpty()) {
                                        PulseDot(color = colors.brand, size = 6.dp)
                                    }
                                    Text(
                                        text = strings.topicsTitle,
                                        color = colors.ink,
                                        fontSize = 13.5.sp,
                                        fontWeight = FontWeight.Medium,
                                    )
                                    Text(
                                        text = "${catalog.open.size}",
                                        color = colors.muted,
                                        fontSize = 12.5.sp,
                                    )
                                    Icon(
                                        imageVector = Icons.Rounded.ExpandMore,
                                        contentDescription = strings.expandMessage,
                                        tint = colors.muted,
                                        modifier = Modifier.size(16.dp),
                                    )
                                }
                            }
                        }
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
                                        Column(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 12.dp, vertical = 8.dp),
                                            verticalArrangement = Arrangement.spacedBy(6.dp),
                                        ) {
                                            Row(
                                                modifier = Modifier.fillMaxWidth(),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.SpaceBetween,
                                            ) {
                                                Text(
                                                    text = strings.selectedCount(selectedKeys.size),
                                                    color = colors.ink,
                                                    fontSize = 13.sp,
                                                    fontWeight = FontWeight.Medium,
                                                )
                                                Row(
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(2.dp),
                                                ) {
                                                    val allVisibleSelected = visibleTopics.isNotEmpty() &&
                                                        visibleTopics.all { it.key in selectedKeys }
                                                    TextButton(
                                                        onClick = {
                                                            selectedKeys = if (allVisibleSelected) {
                                                                emptySet()
                                                            } else {
                                                                visibleTopics.map { it.key }.toSet()
                                                            }
                                                        },
                                                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                                    ) {
                                                        Text(
                                                            text = if (allVisibleSelected) strings.clearSelection else strings.selectAll,
                                                            color = colors.muted,
                                                            fontSize = 12.sp,
                                                        )
                                                    }
                                                    if (!showArchived && staleKeys.isNotEmpty()) {
                                                        TextButton(
                                                            onClick = { selectedKeys = staleKeys.toSet() },
                                                            contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                                                        ) {
                                                            Text(
                                                                text = strings.selectStale,
                                                                color = colors.muted,
                                                                fontSize = 12.sp,
                                                            )
                                                        }
                                                    }
                                                    IconButton(
                                                        onClick = { selectedKeys = emptySet() },
                                                        modifier = Modifier.size(30.dp),
                                                    ) {
                                                        Icon(
                                                            Icons.Rounded.Close,
                                                            contentDescription = strings.clearSelection,
                                                            tint = colors.muted,
                                                            modifier = Modifier.size(16.dp),
                                                        )
                                                    }
                                                }
                                            }
                                            Row(
                                                modifier = Modifier.fillMaxWidth(),
                                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                            ) {
                                                TextButton(
                                                    enabled = archivableSelectedKeys.isNotEmpty(),
                                                    onClick = {
                                                        vm.archiveTopics(archivableSelectedKeys, !showArchived, allowUndo = true)
                                                        selectedKeys = emptySet()
                                                    },
                                                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp),
                                                ) {
                                                    Text(
                                                        text = if (showArchived) strings.unarchive else strings.archive,
                                                        color = if (archivableSelectedKeys.isNotEmpty()) colors.ink else colors.muted.copy(alpha = 0.45f),
                                                        fontSize = 12.5.sp,
                                                    )
                                                }
                                                TextButton(
                                                    enabled = deletableSelectedKeys.isNotEmpty(),
                                                    onClick = {
                                                        deleteConfirmKeys = deletableSelectedKeys
                                                    },
                                                    contentPadding = PaddingValues(horizontal = 10.dp, vertical = 2.dp),
                                                ) {
                                                    Text(
                                                        text = strings.delete,
                                                        color = if (deletableSelectedKeys.isNotEmpty()) colors.danger else colors.muted.copy(alpha = 0.45f),
                                                        fontSize = 12.5.sp,
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            // WebUI Mission Control underlined project tab rail + collapse & overflow controls
                            item(key = "tab-rail") {
                                Column {
                                    UnderlinedTabStrip(
                                        tabs = projectTabs,
                                        selected = selectedScope,
                                        onSelect = { scopeId ->
                                            selectedScope = scopeId
                                            selectedKeys = emptySet()
                                            vm.setHomeComposerScope(buildScopeForProject(projectById[scopeId]))
                                        },
                                        trailing = {
                                            Row(
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(2.dp),
                                            ) {
                                                Box(
                                                    modifier = Modifier
                                                        .size(28.dp)
                                                        .clip(RoundedCornerShape(8.dp))
                                                        .clickable { panelCollapsed = true },
                                                    contentAlignment = Alignment.Center,
                                                ) {
                                                    Icon(
                                                        imageVector = Icons.Rounded.ExpandLess,
                                                        contentDescription = strings.collapseMessage,
                                                        tint = colors.muted,
                                                        modifier = Modifier.size(18.dp),
                                                    )
                                                }
                                                Box(
                                                    modifier = Modifier
                                                        .size(28.dp)
                                                        .clip(RoundedCornerShape(8.dp))
                                                        .clickable { overviewMenuOpen = !overviewMenuOpen },
                                                    contentAlignment = Alignment.Center,
                                                ) {
                                                    Icon(
                                                        imageVector = Icons.Rounded.MoreHoriz,
                                                        contentDescription = strings.moreActions,
                                                        tint = colors.muted,
                                                        modifier = Modifier.size(18.dp),
                                                    )
                                                }
                                            }
                                        },
                                    )
                                    Spacer(modifier = Modifier.height(10.dp))
                                }
                            }

                            if (showArchived) {
                                // Archived inline filter + Restore all bar
                                item(key = "archive-controls") {
                                    Column(
                                        modifier = Modifier.padding(bottom = 10.dp),
                                        verticalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            WebSearchField(
                                                value = archiveQuery,
                                                onValueChange = { archiveQuery = it },
                                                placeholder = strings.archivedView,
                                                modifier = Modifier.weight(1f),
                                            )
                                            if (displayedArchived.isNotEmpty()) {
                                                Box(
                                                    modifier = Modifier
                                                        .clip(CircleShape)
                                                        .background(colors.secondary)
                                                        .clickable { vm.restoreAllArchived() }
                                                        .padding(horizontal = 12.dp, vertical = 9.dp),
                                                ) {
                                                    Text(
                                                        text = strings.restoreAll,
                                                        color = colors.ink,
                                                        fontSize = 12.sp,
                                                        fontWeight = FontWeight.Medium,
                                                        maxLines = 1,
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }

                                if (displayedArchived.isEmpty()) {
                                    item(key = "archived-empty") {
                                        QuietEmptyState(title = strings.noArchivedTopics)
                                    }
                                } else {
                                    items(displayedArchived, key = { it.key }) { item ->
                                        TopicEditorialRow(
                                            item = item,
                                            nowMs = nowMs,
                                            selected = item.key in selectedKeys,
                                            selectionMode = selectionMode,
                                            showProjectBadge = selectedScope == "all" && !item.project.isGeneral,
                                            showArchivedActions = true,
                                            onClick = {
                                                if (selectionMode) {
                                                    selectedKeys = if (item.key in selectedKeys) selectedKeys - item.key else selectedKeys + item.key
                                                } else {
                                                    vm.openTopic(item.session, item.title)
                                                }
                                            },
                                            onLongClick = { contextTopic = item },
                                            onQuickRestore = { vm.archiveTopics(listOf(item.key), archived = false, allowUndo = true) },
                                            onQuickDelete = if (item.canDelete) ({ deleteConfirmKeys = listOf(item.key) }) else null,
                                        )
                                    }
                                }
                            } else {
                                // Active Temporary Sessions strip (when present)
                                if (selectedScope == "all" && uiState.temporarySessions.isNotEmpty()) {
                                    item(key = "temp-header") {
                                        SectionHeading(
                                            title = strings.temporarySectionTitle,
                                            trailingText = "${uiState.temporarySessions.size}",
                                            modifier = Modifier.padding(top = 2.dp, bottom = 2.dp),
                                        )
                                        HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))
                                    }
                                    items(uiState.temporarySessions, key = { "temp:${it.resolvedChatId}" }) { temp ->
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .clip(RoundedCornerShape(10.dp))
                                                .clickable { vm.openTopic(temp, temp.title) }
                                                .padding(horizontal = 6.dp, vertical = 10.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Outlined.VisibilityOff,
                                                contentDescription = null,
                                                tint = colors.brand,
                                                modifier = Modifier.size(15.dp),
                                            )
                                            Text(
                                                text = temp.title?.ifBlank { null } ?: strings.temporaryTopic,
                                                color = colors.ink.copy(alpha = 0.92f),
                                                fontSize = 14.sp,
                                                maxLines = 1,
                                                overflow = TextOverflow.Ellipsis,
                                                modifier = Modifier.weight(1f),
                                            )
                                            IconButton(
                                                onClick = { vm.closeTemporaryChat(temp.resolvedChatId) },
                                                modifier = Modifier.size(28.dp),
                                            ) {
                                                Icon(
                                                    imageVector = Icons.Rounded.Close,
                                                    contentDescription = strings.close,
                                                    tint = colors.muted,
                                                    modifier = Modifier.size(15.dp),
                                                )
                                            }
                                        }
                                    }
                                    item(key = "temp-spacer") { Spacer(modifier = Modifier.height(12.dp)) }
                                }

                                // Live Now section (running & recovery)
                                if (liveTopics.isNotEmpty()) {
                                    item(key = "live-header") {
                                        SectionHeading(
                                            title = strings.activeSection,
                                            trailingText = "${liveTopics.size}",
                                            modifier = Modifier.padding(top = 2.dp, bottom = 2.dp),
                                        )
                                        HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))
                                    }
                                    items(liveTopics, key = { "live:${it.key}" }) { item ->
                                        TopicEditorialRow(
                                            item = item,
                                            nowMs = nowMs,
                                            selected = item.key in selectedKeys,
                                            selectionMode = selectionMode,
                                            showProjectBadge = !item.project.isGeneral,
                                            showArchivedActions = false,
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
                                    item(key = "live-spacer") { Spacer(modifier = Modifier.height(14.dp)) }
                                }

                                if (displayedProjects.isEmpty() && liveTopics.isEmpty()) {
                                    item(key = "open-empty") {
                                        QuietEmptyState(
                                            title = if (selectedProject?.isChannel == true) strings.channelEmptyHint else strings.noActiveTopics,
                                        )
                                    }
                                } else {
                                    displayedProjects.forEach { group ->
                                        val proj = group.project
                                        val isExpanded = selectedScope != "all" || proj.id in expandedSections
                                        val visibleRows = if (isExpanded) {
                                            group.topics
                                        } else {
                                            group.topics.take(DEFAULT_SECTION_VISIBLE_LIMIT)
                                        }
                                        val remainingCount = (group.topics.size - visibleRows.size).coerceAtLeast(0)

                                        if (selectedScope == "all") {
                                            item(key = "hdr:${proj.id}") {
                                                SectionHeading(
                                                    title = proj.name,
                                                    modifier = Modifier.padding(top = 8.dp, bottom = 2.dp),
                                                    trailing = {
                                                        Row(
                                                            verticalAlignment = Alignment.CenterVertically,
                                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                        ) {
                                                            if (!proj.isGeneral && !proj.isChannel && !proj.rawPath.isNullOrBlank()) {
                                                                Icon(
                                                                    imageVector = Icons.Outlined.Edit,
                                                                    contentDescription = strings.renameProjectTitle,
                                                                    tint = colors.muted.copy(alpha = 0.65f),
                                                                    modifier = Modifier
                                                                        .size(15.dp)
                                                                        .clip(CircleShape)
                                                                        .clickable { renameProjectTarget = proj },
                                                                )
                                                            }
                                                            if (!proj.isChannel) {
                                                                Icon(
                                                                    imageVector = Icons.Rounded.Add,
                                                                    contentDescription = strings.newTopic,
                                                                    tint = colors.muted.copy(alpha = 0.78f),
                                                                    modifier = Modifier
                                                                        .size(18.dp)
                                                                        .clip(CircleShape)
                                                                        .clickable {
                                                                            vm.startBlankChat(scope = buildScopeForProject(proj))
                                                                        },
                                                                )
                                                            }
                                                        }
                                                    },
                                                )
                                                HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))
                                            }
                                        }

                                        items(visibleRows, key = { it.key }) { item ->
                                            TopicEditorialRow(
                                                item = item,
                                                nowMs = nowMs,
                                                selected = item.key in selectedKeys,
                                                selectionMode = selectionMode,
                                                showProjectBadge = false,
                                                showArchivedActions = false,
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

                                        if (remainingCount > 0) {
                                            item(key = "more:${proj.id}") {
                                                Box(
                                                    modifier = Modifier
                                                        .fillMaxWidth()
                                                        .clip(RoundedCornerShape(8.dp))
                                                        .clickable { expandedSections = expandedSections + proj.id }
                                                        .padding(horizontal = 8.dp, vertical = 8.dp),
                                                ) {
                                                    Text(
                                                        text = strings.rawText("chat.showMore", "count" to "$remainingCount"),
                                                        color = colors.muted,
                                                        fontSize = 12.5.sp,
                                                        fontWeight = FontWeight.Medium,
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
                width = 200.dp,
            ) {
                PopoverActionRow(
                    icon = if (showArchived) Icons.Outlined.Forum else Icons.Outlined.Archive,
                    label = if (showArchived) strings.openView else strings.archivedTab,
                    onClick = {
                        overviewMenuOpen = false
                        showArchived = !showArchived
                        archiveQuery = ""
                        selectedKeys = emptySet()
                    },
                )
                if (!showArchived && staleKeys.isNotEmpty()) {
                    PopoverActionRow(
                        icon = Icons.Outlined.CheckCircle,
                        label = strings.selectStale,
                        onClick = {
                            overviewMenuOpen = false
                            selectedKeys = staleKeys.toSet()
                        },
                    )
                }
                if (selectedProject != null && !selectedProject.isGeneral && !selectedProject.isChannel && !selectedProject.rawPath.isNullOrBlank()) {
                    PopoverActionRow(
                        icon = Icons.Outlined.Edit,
                        label = strings.renameProjectTitle,
                        onClick = {
                            overviewMenuOpen = false
                            renameProjectTarget = selectedProject
                        },
                    )
                }
                PopoverActionRow(
                    icon = Icons.Outlined.Refresh,
                    label = strings.refresh,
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
        val isSelected = item.key in selectedKeys
        TopicActionSheet(
            item = item,
            isSelected = isSelected,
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
                vm.archiveTopics(listOf(item.key), !item.session.archived, allowUndo = true)
                contextTopic = null
            },
            onToggleSelect = {
                selectedKeys = if (isSelected) selectedKeys - item.key else selectedKeys + item.key
                contextTopic = null
            },
            onDelete = {
                deleteConfirmKeys = listOf(item.key)
                contextTopic = null
            },
        )
    }

    // Rename topic dialog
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
                TextButton(
                    enabled = text.isNotBlank(),
                    onClick = {
                        vm.renameTopic(item.key, text)
                        renameTarget = null
                    },
                ) {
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

    // Rename project dialog
    renameProjectTarget?.let { proj ->
        val rawPath = proj.rawPath
        if (rawPath != null) {
            var text by remember(proj.id) { mutableStateOf(proj.name) }
            AlertDialog(
                onDismissRequest = { renameProjectTarget = null },
                containerColor = colors.card,
                title = { Text(strings.renameProjectTitle, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold) },
                text = {
                    Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                        Text(strings.renameProjectDescription, color = colors.muted, fontSize = 13.sp)
                        OutlinedTextField(
                            value = text,
                            onValueChange = { text = it },
                            placeholder = { Text(strings.renameProjectPlaceholder) },
                            singleLine = true,
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                },
                confirmButton = {
                    TextButton(onClick = {
                        vm.renameProject(rawPath, text)
                        renameProjectTarget = null
                    }) {
                        Text(strings.save, color = colors.ink)
                    }
                },
                dismissButton = {
                    TextButton(onClick = { renameProjectTarget = null }) {
                        Text(strings.cancel, color = colors.muted)
                    }
                },
            )
        }
    }

    // Standard delete confirm dialog
    deleteConfirmKeys?.let { keys ->
        AlertDialog(
            onDismissRequest = { deleteConfirmKeys = null },
            containerColor = colors.card,
            title = { Text(strings.delete, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold) },
            text = {
                Text(
                    text = strings.pendingDeleteToast(keys.size),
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

    // Linked-automation protected deletion confirm dialog
    uiState.pendingAutomationDelete?.let { pending ->
        AlertDialog(
            onDismissRequest = { vm.dismissPendingAutomationDelete() },
            containerColor = colors.card,
            title = {
                Text(
                    text = strings.confirmDeleteAutomations(pending.keys.size),
                    color = colors.ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(
                        text = strings.linkedAutomations(pending.automations.size),
                        color = colors.muted,
                        fontSize = 13.sp,
                    )
                    pending.automations.take(6).forEach { auto ->
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.Schedule,
                                contentDescription = null,
                                tint = colors.warning,
                                modifier = Modifier.size(15.dp),
                            )
                            Text(
                                text = auto.name.ifBlank { auto.id },
                                color = colors.ink,
                                fontSize = 13.5.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
                }
            },
            confirmButton = {
                TextButton(onClick = { vm.confirmPendingAutomationDelete() }) {
                    Text(strings.delete, color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { vm.dismissPendingAutomationDelete() }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }
}

/**
 * Calm single-line editorial row matching WebUI `MissionControlView` (all 4 attention states,
 * live ticking elapsed timer, automation badge, optional project badge, localized relative age).
 */
@OptIn(ExperimentalFoundationApi::class)
@Composable
private fun TopicEditorialRow(
    item: TopicItem,
    nowMs: Long,
    selected: Boolean,
    selectionMode: Boolean,
    showProjectBadge: Boolean,
    showArchivedActions: Boolean,
    onClick: () -> Unit,
    onLongClick: () -> Unit,
    onQuickRestore: (() -> Unit)? = null,
    onQuickDelete: (() -> Unit)? = null,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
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
                TopicAttention.RUNNING -> PulseDot(color = colors.brand, size = 6.5.dp)
                TopicAttention.RECOVERY -> PulseDot(color = colors.warning, size = 7.dp)
                TopicAttention.UPDATED -> Box(
                    modifier = Modifier
                        .size(6.5.dp)
                        .clip(CircleShape)
                        .background(colors.brand),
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

        val handleName = item.handle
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
            color = colors.ink.copy(alpha = if (item.session.archived) 0.72f else if (item.attention == TopicAttention.UPDATED) 1f else 0.94f),
            fontSize = 14.sp,
            fontWeight = if (item.attention == TopicAttention.UPDATED) FontWeight.Medium else FontWeight.Normal,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )

        if (showProjectBadge && item.project.name.isNotBlank()) {
            Box(
                modifier = Modifier
                    .clip(RoundedCornerShape(6.dp))
                    .background(colors.secondary)
                    .padding(horizontal = 6.dp, vertical = 2.dp),
            ) {
                Text(
                    text = item.project.name,
                    color = colors.muted,
                    fontSize = 11.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }

        if (item.automationCount > 0) {
            Row(
                modifier = Modifier
                    .clip(CircleShape)
                    .background(colors.secondary.copy(alpha = 0.8f))
                    .padding(horizontal = 6.dp, vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(3.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.Schedule,
                    contentDescription = strings.linkedAutomations(item.automationCount),
                    tint = colors.muted,
                    modifier = Modifier.size(11.dp),
                )
                Text(
                    text = "${item.automationCount}",
                    color = colors.muted,
                    fontSize = 11.sp,
                )
            }
        }

        if (showArchivedActions && !selectionMode) {
            if (onQuickRestore != null) {
                IconButton(onClick = onQuickRestore, modifier = Modifier.size(28.dp)) {
                    Icon(
                        imageVector = Icons.Outlined.Unarchive,
                        contentDescription = strings.unarchive,
                        tint = colors.muted,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
            if (onQuickDelete != null) {
                IconButton(onClick = onQuickDelete, modifier = Modifier.size(28.dp)) {
                    Icon(
                        imageVector = Icons.Outlined.Delete,
                        contentDescription = strings.delete,
                        tint = colors.muted,
                        modifier = Modifier.size(16.dp),
                    )
                }
            }
        } else {
            when (item.attention) {
                TopicAttention.RECOVERY -> {
                    Text(
                        text = strings.waiting,
                        color = colors.warning,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 1,
                    )
                }
                TopicAttention.RUNNING -> {
                    val runStart = item.runStartedMs
                    val elapsed = if (runStart != null && runStart > 0L) {
                        strings.formatElapsed(TopicCatalog.elapsedParts(runStart, nowMs))
                    } else {
                        strings.running
                    }
                    Text(
                        text = elapsed,
                        color = colors.brand,
                        fontSize = 11.5.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                    )
                }
                else -> {
                    val age = strings.formatRelativeTime(TopicCatalog.relativeTimeParts(item.lastActivityMs, nowMs))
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
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun TopicActionSheet(
    item: TopicItem,
    isSelected: Boolean,
    onDismiss: () -> Unit,
    onTogglePin: () -> Unit,
    onRename: () -> Unit,
    onArchive: () -> Unit,
    onToggleSelect: () -> Unit,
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
            PopoverActionRow(
                icon = Icons.Outlined.CheckCircle,
                label = if (isSelected) strings.deselectTopic else strings.selectTopic,
                onClick = onToggleSelect,
            )
            if (item.session.archived || item.canArchive) {
                PopoverActionRow(
                    icon = if (item.session.archived) Icons.Outlined.Unarchive else Icons.Outlined.Archive,
                    label = if (item.session.archived) strings.unarchive else strings.archive,
                    onClick = onArchive,
                )
            }
            if (item.canDelete) {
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
}
