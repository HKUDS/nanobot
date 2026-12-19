package ai.nanobot.android.ui.automations

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.ui.chrome.WorkspaceTopBar
import ai.nanobot.core.design.*
import ai.nanobot.core.protocol.AutomationJobWire
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import java.text.SimpleDateFormat
import java.util.*

/**
 * Pixel-faithful Compose port of nanobot WebUI mobile Automations (`webui-dark-view-automations.png`):
 * - Floating topbar: `[ 🐱 > 任务 ]` + circular `[ ← ]` + `[ ✎ | ··· ]`.
 * - Top pill-shaped natural-language prompt bar (`📎 想让 nanobot 自动做什么？` + circular `↑`)
 *   with quiet model link directly below.
 * - Single unified `22dp` `SurfaceGroup` card with inline `[ 任务 | 日历 ]` switch + month header,
 *   showing tasks or schedule cleanly inside without stacked multi-layer pills!
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AutomationsScreen(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val jobs = uiState.admin.automations

    var promptDraft by remember { mutableStateOf("") }
    var viewMode by remember { mutableStateOf("tasks") } // tasks | calendar
    var monthOffset by remember { mutableIntStateOf(0) }
    var editTarget by remember { mutableStateOf<AutomationJobWire?>(null) }

    LaunchedEffect(Unit) {
        vm.refreshAutomations()
    }

    val calendarHeader = remember(monthOffset, strings.isZh) {
        val cal = Calendar.getInstance().apply { add(Calendar.MONTH, monthOffset) }
        val fmt = if (strings.isZh) SimpleDateFormat("yyyy年M月", Locale.CHINESE) else SimpleDateFormat("MMM yyyy", Locale.ENGLISH)
        fmt.format(cal.time)
    }
    val modelCaption = remember(uiState.defaultModelName, strings.setModelLabel) {
        uiState.defaultModelName?.substringAfterLast("/")?.takeIf { it.isNotBlank() } ?: strings.setModelLabel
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
                    top = statusTop + 60.dp,
                    bottom = navBottom + 24.dp,
                ),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                // Exact WebUI top natural-language automation prompt bar
                item(key = "auto-composer") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        val barShape = RoundedCornerShape(26.dp)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(barShape)
                                .background(colors.card)
                                .border(0.75.dp, colors.hairline.copy(alpha = 0.85f), barShape)
                                .padding(start = 14.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.AttachFile,
                                contentDescription = null,
                                tint = colors.muted,
                                modifier = Modifier.size(18.dp),
                            )
                            Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
                                if (promptDraft.isEmpty()) {
                                    Text(
                                        text = strings.quickAutomationPlaceholder,
                                        color = colors.muted.copy(alpha = 0.78f),
                                        fontSize = 15.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                BasicTextField(
                                    value = promptDraft,
                                    onValueChange = { promptDraft = it },
                                    singleLine = true,
                                    textStyle = TextStyle(color = colors.ink, fontSize = 15.sp),
                                    cursorBrush = SolidColor(colors.ink),
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }
                            val canSend = promptDraft.isNotBlank()
                            Box(
                                modifier = Modifier
                                    .size(34.dp)
                                    .clip(CircleShape)
                                    .background(if (canSend) colors.primaryButton else colors.secondary)
                                    .clickable(enabled = canSend) {
                                        val p = promptDraft.trim()
                                        promptDraft = ""
                                        vm.createAutomationFromPrompt(p)
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.ArrowUpward,
                                    contentDescription = null,
                                    tint = if (canSend) colors.onPrimaryButton else colors.muted.copy(alpha = 0.6f),
                                    modifier = Modifier.size(17.dp),
                                )
                            }
                        }

                        Text(
                            text = modelCaption,
                            color = colors.muted,
                            fontSize = 12.5.sp,
                            modifier = Modifier
                                .padding(start = 14.dp)
                                .clickable { vm.openSettings(ai.nanobot.android.state.SettingsSubpage.MODELS) },
                        )
                    }
                }

                // Exact WebUI single unified Automations panel card (`webui-dark-view-automations.png`)
                item(key = "auto-panel") {
                    SurfaceGroup(cornerRadius = 22.dp) {
                        Column(modifier = Modifier.fillMaxWidth()) {
                            // Inline card header: [ 任务 | 日历 ] on left + Month nav on right
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 14.dp, vertical = 12.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.SpaceBetween,
                            ) {
                                SegmentedTrack(
                                    options = listOf("tasks" to strings.tasksTab, "calendar" to strings.calendarTab),
                                    selected = viewMode,
                                    onSelect = { viewMode = it },
                                    compact = true,
                                )

                                Row(
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Text(
                                        text = calendarHeader,
                                        color = colors.muted,
                                        fontSize = 13.sp,
                                    )
                                    Box(
                                        modifier = Modifier
                                            .clip(CircleShape)
                                            .background(colors.secondary)
                                            .clickable { monthOffset = 0 }
                                            .padding(horizontal = 10.dp, vertical = 4.dp),
                                    ) {
                                        Text(
                                            text = if (strings.isZh) "今天" else "Today",
                                            color = colors.ink,
                                            fontSize = 12.sp,
                                        )
                                    }
                                    Icon(
                                        imageVector = Icons.Rounded.ChevronLeft,
                                        contentDescription = null,
                                        tint = colors.muted,
                                        modifier = Modifier
                                            .size(20.dp)
                                            .clip(CircleShape)
                                            .clickable { monthOffset-- },
                                    )
                                    Icon(
                                        imageVector = Icons.Rounded.ChevronRight,
                                        contentDescription = null,
                                        tint = colors.muted,
                                        modifier = Modifier
                                            .size(20.dp)
                                            .clip(CircleShape)
                                            .clickable { monthOffset++ },
                                    )
                                }
                            }

                            HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))

                            if (jobs.isEmpty()) {
                                QuietEmptyState(
                                    title = if (strings.isZh) "暂无自动任务。" else "No automations yet.",
                                )
                            } else if (viewMode == "tasks") {
                                Column(modifier = Modifier.padding(vertical = 6.dp)) {
                                    jobs.forEachIndexed { idx, job ->
                                        if (idx > 0) GroupHairline()
                                        AutomationJobRow(
                                            job = job,
                                            busy = uiState.admin.busyKey == "auto:${job.id}",
                                            onToggle = { enabled ->
                                                vm.runAutomationAction(if (enabled) "enable" else "disable", job.id)
                                            },
                                            onRunNow = { vm.runAutomationAction("run", job.id) },
                                            onInspectOutput = { vm.inspectAutomationOutput(job) },
                                            onEdit = { editTarget = job },
                                            onDelete = { vm.runAutomationAction("delete", job.id) },
                                        )
                                    }
                                }
                            } else {
                                // Calendar / upcoming runs chronological agenda inside same card
                                val sorted = remember(jobs) {
                                    jobs.sortedBy { it.nextRunAtMs ?: Long.MAX_VALUE }
                                }
                                Column(modifier = Modifier.padding(vertical = 6.dp)) {
                                    sorted.forEachIndexed { idx, job ->
                                        if (idx > 0) GroupHairline()
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .clickable { editTarget = job }
                                                .padding(horizontal = 18.dp, vertical = 14.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(12.dp),
                                        ) {
                                            Box(
                                                modifier = Modifier
                                                    .size(7.dp)
                                                    .clip(CircleShape)
                                                    .background(
                                                        when {
                                                            job.lastStatus == "error" -> colors.danger
                                                            job.enabled -> colors.success
                                                            else -> colors.muted
                                                        },
                                                    ),
                                            )
                                            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                                Text(job.name, color = colors.ink, fontSize = 14.5.sp, fontWeight = FontWeight.Medium)
                                                Text(
                                                    text = formatTimestamp(job.nextRunAtMs) ?: job.schedule?.expr.orEmpty(),
                                                    color = colors.muted,
                                                    fontSize = 12.sp,
                                                    fontFamily = FontFamily.Monospace,
                                                )
                                            }
                                            IconButton(
                                                onClick = { vm.runAutomationAction("run", job.id) },
                                                modifier = Modifier.size(32.dp),
                                            ) {
                                                Icon(Icons.Rounded.PlayArrow, null, tint = colors.ink, modifier = Modifier.size(18.dp))
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }

                item { Spacer(modifier = Modifier.height(12.dp)) }
            }
        },
        overlay = {
            WorkspaceTopBar(
                uiState = uiState,
                vm = vm,
                breadcrumbLabel = strings.automationsTitle,
                showBackCapsule = true,
            )
        },
    )

    // Edit automation sheet
    editTarget?.let { job ->
        var name by remember(job.id) { mutableStateOf(job.name) }
        var message by remember(job.id) { mutableStateOf(job.message.orEmpty()) }
        var cronExpr by remember(job.id) { mutableStateOf(job.schedule?.expr.orEmpty()) }

        ModalBottomSheet(
            onDismissRequest = { editTarget = null },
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
                Text(job.name, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                OutlinedTextField(
                    value = name,
                    onValueChange = { name = it },
                    label = { Text(if (strings.isZh) "名称" else "Name") },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = cronExpr,
                    onValueChange = { cronExpr = it },
                    label = { Text("Cron") },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = message,
                    onValueChange = { message = it },
                    label = { Text(if (strings.isZh) "指令内容" else "Prompt") },
                    minLines = 3,
                    maxLines = 6,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                Button(
                    onClick = {
                        vm.updateAutomation(job.id, name.trim(), message.trim(), cronExpr.trim())
                        editTarget = null
                    },
                    shape = CircleShape,
                    colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                    modifier = Modifier.fillMaxWidth().height(44.dp),
                ) {
                    Text(strings.save)
                }
            }
        }
    }

    // Run output viewer sheet
    uiState.admin.automationOutput?.let { (title, output) ->
        ModalBottomSheet(
            onDismissRequest = { vm.closeAutomationOutput() },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 520.dp)
                    .padding(horizontal = 18.dp)
                    .padding(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(title, color = colors.ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f, fill = false)
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.inset)
                        .verticalScroll(rememberScrollState())
                        .padding(14.dp),
                ) {
                    Text(output, color = colors.ink, fontSize = 12.5.sp, fontFamily = FontFamily.Monospace)
                }
            }
        }
    }
}

@Composable
private fun AutomationJobRow(
    job: AutomationJobWire,
    busy: Boolean,
    onToggle: (Boolean) -> Unit,
    onRunNow: () -> Unit,
    onInspectOutput: () -> Unit,
    onEdit: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onEdit)
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = job.name,
                    color = colors.ink,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                val sched = job.schedule?.expr ?: job.schedule?.kind.orEmpty()
                if (sched.isNotBlank()) {
                    Text(
                        text = sched,
                        color = colors.muted,
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace,
                    )
                }
            }
            if (busy) {
                CircularProgressIndicator(strokeWidth = 2.dp, color = colors.muted, modifier = Modifier.size(18.dp))
            } else {
                WebSwitch(checked = job.enabled, onCheckedChange = onToggle)
            }
        }

        if (!job.message.isNullOrBlank()) {
            Text(
                text = job.message.orEmpty(),
                color = colors.muted,
                fontSize = 13.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                if (job.lastStatus == "error") {
                    ToneBadge(strings.filterFailed, BadgeTone.DANGER, dot = true)
                }
                TextButton(
                    onClick = onRunNow,
                    contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                    modifier = Modifier.height(28.dp),
                ) {
                    Icon(Icons.Rounded.PlayArrow, null, tint = colors.ink, modifier = Modifier.size(15.dp))
                    Spacer(Modifier.width(3.dp))
                    Text(strings.runNow, color = colors.ink, fontSize = 12.sp)
                }
                if (job.lastRunAtMs != null) {
                    TextButton(
                        onClick = onInspectOutput,
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                        modifier = Modifier.height(28.dp),
                    ) {
                        Text(strings.inspectOutput, color = colors.muted, fontSize = 12.sp)
                    }
                }
            }
            IconButton(onClick = onDelete, modifier = Modifier.size(28.dp)) {
                Icon(Icons.Outlined.Delete, null, tint = colors.muted, modifier = Modifier.size(16.dp))
            }
        }
    }
}

private fun formatTimestamp(ms: Long?): String? {
    if (ms == null || ms <= 0L) return null
    return SimpleDateFormat("MM-dd HH:mm", Locale.getDefault()).format(Date(ms))
}
