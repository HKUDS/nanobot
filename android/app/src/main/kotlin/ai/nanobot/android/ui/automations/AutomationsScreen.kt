package ai.nanobot.android.ui.automations

import ai.nanobot.android.i18n.AppStrings
import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.state.SettingsSubpage
import ai.nanobot.android.ui.chrome.WorkspaceTopBar
import ai.nanobot.core.design.*
import ai.nanobot.core.model.DraftAttachment
import ai.nanobot.core.model.ElapsedDurationParts
import ai.nanobot.core.protocol.AutomationJobWire
import ai.nanobot.core.protocol.AutomationRunHistoryWire
import ai.nanobot.core.protocol.AutomationScheduleWire
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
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
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import java.text.SimpleDateFormat
import java.util.*

private sealed interface CalendarEntry {
    val job: AutomationJobWire
    val timestampMs: Long

    data class Recorded(
        override val job: AutomationJobWire,
        val record: AutomationRunHistoryWire,
    ) : CalendarEntry {
        override val timestampMs: Long get() = record.runAtMs
    }

    data class Planned(
        override val job: AutomationJobWire,
        override val timestampMs: Long,
    ) : CalendarEntry
}

/**
 * Pixel-faithful Compose port of nanobot WebUI Automations (`AutomationsSettings.tsx` + `AutomationCalendar.tsx`):
 * - Floating Liquid Glass quick-prompt composer with working attachment picker & inline model preset picker.
 * - Defaults to `calendar` view (matching WebUI), with status filters (`All`/`Active`/`Disabled`/`Needs attention`).
 * - Real month calendar grid + chronological recorded & planned runs filtered by selected month/day.
 * - Localized humanized schedules (`every` / `cron` / `at` / `local_trigger`).
 * - Rich Task Detail sheet with metadata, `lastError` banner, `local_trigger` command copy, Linked Chat
 *   display + interactive Rebind Chat picker, Edit schedule/prompt dialog (interval/cron/once/trigger),
 *   RichMarkdown run output & run history, and Undo-staged delete.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun AutomationsScreen(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val context = LocalContext.current
    val scope = rememberCoroutineScope()

    var promptDraft by remember { mutableStateOf("") }
    var draftAttachments by remember { mutableStateOf<List<DraftAttachment>>(emptyList()) }
    var showModelPicker by remember { mutableStateOf(false) }

    var viewMode by remember { mutableStateOf("calendar") } // calendar (WebUI default) | tasks
    var statusFilter by remember { mutableStateOf("all") } // all | active | paused | failed
    var monthOffset by remember { mutableIntStateOf(0) }
    var selectedDayOfMonth by remember { mutableStateOf<Int?>(null) }

    var detailTargetId by remember { mutableStateOf<String?>(null) }
    var editTarget by remember { mutableStateOf<AutomationJobWire?>(null) }
    var rebindTarget by remember { mutableStateOf<AutomationJobWire?>(null) }
    var inspectedRun by remember { mutableStateOf<Pair<AutomationJobWire, AutomationRunHistoryWire>?>(null) }

    // Undo-staged delete tracking
    var pendingDeleteIds by remember { mutableStateOf(setOf<String>()) }
    val pendingDeleteJobs = remember { mutableMapOf<String, Job>() }

    DisposableEffect(Unit) {
        onDispose {
            val remaining = pendingDeleteIds.toList()
            pendingDeleteJobs.values.forEach { it.cancel() }
            pendingDeleteJobs.clear()
            remaining.forEach { id -> vm.runAutomationAction("delete", id) }
        }
    }

    LaunchedEffect(Unit) {
        vm.refreshAutomations()
    }

    val filePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri: Uri? ->
        if (uri != null) {
            runCatching {
                val cr = context.contentResolver
                val mime = cr.getType(uri) ?: "application/octet-stream"
                var fileName = "attachment"
                cr.query(uri, null, null, null, null)?.use { c ->
                    val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (idx >= 0 && c.moveToFirst()) fileName = c.getString(idx) ?: fileName
                }
                val bytes = cr.openInputStream(uri)?.use { it.readBytes() } ?: return@runCatching
                draftAttachments = draftAttachments + DraftAttachment(
                    name = fileName,
                    mimeType = mime,
                    bytes = bytes,
                    localUri = uri.toString(),
                )
            }
        }
    }

    fun stageDelete(job: AutomationJobWire) {
        if (job.protected) return
        if (detailTargetId == job.id) detailTargetId = null
        pendingDeleteIds = pendingDeleteIds + job.id
        pendingDeleteJobs.remove(job.id)?.cancel()
        val delayedJob = scope.launch {
            delay(5000L)
            if (job.id in pendingDeleteIds) {
                pendingDeleteIds = pendingDeleteIds - job.id
                pendingDeleteJobs.remove(job.id)
                vm.runAutomationAction("delete", job.id)
            }
        }
        pendingDeleteJobs[job.id] = delayedJob
        vm.showToast(
            message = strings.rawText("toast.pendingDeleteAutomation"),
            tone = ToastTone.INFO,
            actionLabel = strings.undo,
            onAction = {
                pendingDeleteJobs.remove(job.id)?.cancel()
                pendingDeleteIds = pendingDeleteIds - job.id
            },
            durationMs = 5000L,
        )
    }

    // Filter out system-protected jobs & pending undo-deletes
    val userJobs = remember(uiState.admin.automations, pendingDeleteIds) {
        uiState.admin.automations.filter { !it.protected && it.id !in pendingDeleteIds }
    }
    val activeCount = remember(userJobs) { userJobs.count { it.enabled } }
    val pausedCount = remember(userJobs) { userJobs.count { !it.enabled } }
    val failedCount = remember(userJobs) { userJobs.count { it.lastStatus == "error" } }

    val filteredJobs = remember(userJobs, statusFilter) {
        when (statusFilter) {
            "active" -> userJobs.filter { it.enabled }
            "paused" -> userJobs.filter { !it.enabled }
            "failed" -> userJobs.filter { it.lastStatus == "error" }
            else -> userJobs
        }
    }

    val javaLocale = remember(strings.localeCode) { Locale.forLanguageTag(strings.localeCode) }
    val targetMonthCal = remember(monthOffset) {
        Calendar.getInstance().apply {
            set(Calendar.DAY_OF_MONTH, 1)
            set(Calendar.HOUR_OF_DAY, 0)
            set(Calendar.MINUTE, 0)
            set(Calendar.SECOND, 0)
            set(Calendar.MILLISECOND, 0)
            add(Calendar.MONTH, monthOffset)
        }
    }
    val targetYear = targetMonthCal.get(Calendar.YEAR)
    val targetMonth = targetMonthCal.get(Calendar.MONTH)
    val calendarHeader = remember(monthOffset, javaLocale, strings.localeCode) {
        val pattern = if (strings.localeCode.startsWith("zh") || strings.localeCode == "ja") "yyyy年M月" else "MMM yyyy"
        SimpleDateFormat(pattern, javaLocale).format(targetMonthCal.time)
    }

    // Build month entries from BOTH runHistory and planned nextRunAtMs
    val monthEntries = remember(filteredJobs, targetYear, targetMonth) {
        val list = mutableListOf<CalendarEntry>()
        val scratch = Calendar.getInstance()
        for (job in filteredJobs) {
            for (rec in job.runHistory) {
                if (rec.runAtMs > 0L) {
                    scratch.timeInMillis = rec.runAtMs
                    if (scratch.get(Calendar.YEAR) == targetYear && scratch.get(Calendar.MONTH) == targetMonth) {
                        list.add(CalendarEntry.Recorded(job, rec))
                    }
                }
            }
            val nextMs = job.nextRunAtMs
            if (job.enabled && nextMs != null && nextMs > 0L) {
                scratch.timeInMillis = nextMs
                if (scratch.get(Calendar.YEAR) == targetYear && scratch.get(Calendar.MONTH) == targetMonth) {
                    list.add(CalendarEntry.Planned(job, nextMs))
                }
            }
        }
        list.sortedBy { it.timestampMs }
    }

    val entriesByDay = remember(monthEntries) {
        val map = mutableMapOf<Int, MutableList<CalendarEntry>>()
        val scratch = Calendar.getInstance()
        for (e in monthEntries) {
            scratch.timeInMillis = e.timestampMs
            val day = scratch.get(Calendar.DAY_OF_MONTH)
            map.getOrPut(day) { mutableListOf() }.add(e)
        }
        map
    }
    val displayedCalendarEntries = remember(monthEntries, selectedDayOfMonth, entriesByDay) {
        val day = selectedDayOfMonth
        if (day == null) monthEntries else entriesByDay[day].orEmpty()
    }

    val modelCaption = remember(uiState.chat.selectedModelPreset, uiState.defaultModelPreset, uiState.defaultModelName, strings.setModelLabel) {
        uiState.chat.selectedModelPreset?.takeIf { it.isNotBlank() }
            ?: uiState.defaultModelPreset?.takeIf { it.isNotBlank() }
            ?: uiState.defaultModelName?.substringAfterLast("/")?.takeIf { it.isNotBlank() }
            ?: strings.setModelLabel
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
                // Liquid Glass top natural-language automation prompt bar
                item(key = "auto-composer") {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        val barShape = RoundedCornerShape(26.dp)
                        LiquidGlassBox(
                            shape = barShape,
                            cornerRadiusDp = 26.dp,
                            style = LiquidGlassStyle.SURFACE,
                            elevation = if (colors.isDark) 8.dp else 10.dp,
                            modifier = Modifier.fillMaxWidth(),
                            contentAlignment = Alignment.TopStart,
                        ) {
                            Column(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(start = 12.dp, end = 8.dp, top = 8.dp, bottom = 8.dp),
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                if (draftAttachments.isNotEmpty()) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .horizontalScroll(rememberScrollState()),
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        draftAttachments.forEachIndexed { idx, att ->
                                            Row(
                                                modifier = Modifier
                                                    .clip(RoundedCornerShape(10.dp))
                                                    .background(colors.secondary)
                                                    .padding(horizontal = 9.dp, vertical = 5.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(5.dp),
                                            ) {
                                                Icon(Icons.Outlined.Description, null, tint = colors.muted, modifier = Modifier.size(13.dp))
                                                Text(
                                                    text = att.name,
                                                    color = colors.ink,
                                                    fontSize = 11.5.sp,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                                Icon(
                                                    imageVector = Icons.Rounded.Close,
                                                    contentDescription = strings.close,
                                                    tint = colors.muted,
                                                    modifier = Modifier
                                                        .size(14.dp)
                                                        .clickable {
                                                            draftAttachments = draftAttachments.toMutableList().apply { removeAt(idx) }
                                                        },
                                                )
                                            }
                                        }
                                    }
                                }

                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    IconButton(
                                        onClick = { filePicker.launch("*/*") },
                                        modifier = Modifier.size(32.dp),
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.AttachFile,
                                            contentDescription = strings.attachFilesAria,
                                            tint = colors.muted,
                                            modifier = Modifier.size(18.dp),
                                        )
                                    }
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
                                            maxLines = 4,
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
                                                val atts = draftAttachments
                                                promptDraft = ""
                                                draftAttachments = emptyList()
                                                if (atts.isEmpty()) {
                                                    vm.createAutomationFromPrompt(p)
                                                } else {
                                                    vm.startBlankChat()
                                                    atts.forEach { vm.addDraftAttachment(it) }
                                                    vm.sendCurrentDraft(overrideText = p, intent = "create_automation")
                                                }
                                            },
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.ArrowUpward,
                                            contentDescription = strings.sendMessageAria,
                                            tint = if (canSend) colors.onPrimaryButton else colors.muted.copy(alpha = 0.6f),
                                            modifier = Modifier.size(17.dp),
                                        )
                                    }
                                }
                            }
                        }

                        // Inline model preset selector trigger
                        Row(
                            modifier = Modifier
                                .padding(start = 14.dp)
                                .clip(RoundedCornerShape(8.dp))
                                .clickable { showModelPicker = true }
                                .padding(horizontal = 4.dp, vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(
                                text = modelCaption,
                                color = colors.muted,
                                fontSize = 12.5.sp,
                            )
                            Icon(
                                imageVector = Icons.Rounded.KeyboardArrowDown,
                                contentDescription = strings.switchModelLabel,
                                tint = colors.muted.copy(alpha = 0.78f),
                                modifier = Modifier.size(15.dp),
                            )
                        }
                    }
                }

                // Status Filter Pills (`All` / `Active` / `Disabled` / `Needs attention`)
                item(key = "auto-filters") {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        FilterPill(strings.filterAll, statusFilter == "all", count = userJobs.size) { statusFilter = "all" }
                        FilterPill(strings.filterActive, statusFilter == "active", count = activeCount) { statusFilter = "active" }
                        FilterPill(strings.filterPaused, statusFilter == "paused", count = pausedCount) { statusFilter = "paused" }
                        FilterPill(strings.filterFailed, statusFilter == "failed", count = failedCount) { statusFilter = "failed" }
                    }
                }

                // Single unified Automations panel card
                item(key = "auto-panel") {
                    SurfaceGroup(cornerRadius = 22.dp) {
                        Column(modifier = Modifier.fillMaxWidth()) {
                            // Inline card header: [ Tasks | Calendar ] on left + Month nav on right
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

                                if (viewMode == "calendar") {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(
                                            text = calendarHeader,
                                            color = colors.muted,
                                            fontSize = 12.5.sp,
                                        )
                                        Box(
                                            modifier = Modifier
                                                .clip(CircleShape)
                                                .background(colors.secondary)
                                                .clickable {
                                                    monthOffset = 0
                                                    selectedDayOfMonth = null
                                                }
                                                .padding(horizontal = 9.dp, vertical = 4.dp),
                                        ) {
                                            Text(
                                                text = strings.todayLabel,
                                                color = colors.ink,
                                                fontSize = 11.5.sp,
                                            )
                                        }
                                        Icon(
                                            imageVector = Icons.Rounded.ChevronLeft,
                                            contentDescription = strings.rawText("settings.automations.calendar.previousMonth"),
                                            tint = colors.muted,
                                            modifier = Modifier
                                                .size(20.dp)
                                                .clip(CircleShape)
                                                .clickable {
                                                    monthOffset--
                                                    selectedDayOfMonth = null
                                                },
                                        )
                                        Icon(
                                            imageVector = Icons.Rounded.ChevronRight,
                                            contentDescription = strings.rawText("settings.automations.calendar.nextMonth"),
                                            tint = colors.muted,
                                            modifier = Modifier
                                                .size(20.dp)
                                                .clip(CircleShape)
                                                .clickable {
                                                    monthOffset++
                                                    selectedDayOfMonth = null
                                                },
                                        )
                                    }
                                }
                            }

                            HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))

                            if (userJobs.isEmpty()) {
                                QuietEmptyState(title = strings.noAutomations)
                            } else if (filteredJobs.isEmpty()) {
                                QuietEmptyState(title = strings.rawText("settings.automations.noMatches"))
                            } else if (viewMode == "tasks") {
                                Column(modifier = Modifier.padding(vertical = 6.dp)) {
                                    filteredJobs.forEachIndexed { idx, job ->
                                        if (idx > 0) GroupHairline()
                                        AutomationJobRow(
                                            job = job,
                                            scheduleSummary = formatHumanSchedule(job, strings, javaLocale),
                                            busy = uiState.admin.busyKey == "auto:${job.id}",
                                            onOpenDetail = { detailTargetId = job.id },
                                            onToggle = { enabled ->
                                                vm.runAutomationAction(if (enabled) "enable" else "disable", job.id)
                                            },
                                            onRunNow = { vm.runAutomationAction("run", job.id) },
                                            onInspectOutput = { vm.inspectAutomationOutput(job) },
                                            onDelete = { stageDelete(job) },
                                        )
                                    }
                                }
                            } else {
                                // Compact interactive Month Grid + Month Entries list
                                Column(modifier = Modifier.fillMaxWidth()) {
                                    MonthCalendarGrid(
                                        year = targetYear,
                                        month = targetMonth,
                                        javaLocale = javaLocale,
                                        entriesByDay = entriesByDay,
                                        selectedDay = selectedDayOfMonth,
                                        onSelectDay = { day ->
                                            selectedDayOfMonth = if (selectedDayOfMonth == day) null else day
                                        },
                                    )
                                    HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))

                                    if (displayedCalendarEntries.isEmpty()) {
                                        QuietEmptyState(
                                            title = strings.rawText("settings.automations.calendar.noEntries"),
                                        )
                                    } else {
                                        Column(modifier = Modifier.padding(vertical = 6.dp)) {
                                            displayedCalendarEntries.forEachIndexed { idx, entry ->
                                                if (idx > 0) GroupHairline()
                                                CalendarEntryRow(
                                                    entry = entry,
                                                    javaLocale = javaLocale,
                                                    onClick = {
                                                        when (entry) {
                                                            is CalendarEntry.Recorded -> {
                                                                inspectedRun = entry.job to entry.record
                                                                vm.inspectAutomationOutput(entry.job, entry.record.runAtMs)
                                                            }
                                                            is CalendarEntry.Planned -> {
                                                                detailTargetId = entry.job.id
                                                            }
                                                        }
                                                    },
                                                    onRunNow = if (!entry.job.isLocalTrigger) {
                                                        { vm.runAutomationAction("run", entry.job.id) }
                                                    } else null,
                                                )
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

    // Inline model selector sheet
    if (showModelPicker) {
        val presets = uiState.admin.settings?.modelPresets.orEmpty()
        ModalBottomSheet(
            onDismissRequest = { showModelPicker = false },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp)
                    .padding(bottom = 26.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = strings.switchModelLabel,
                    color = colors.ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 4.dp),
                )
                presets.forEach { preset ->
                    val isSelected = preset.name == (uiState.chat.selectedModelPreset ?: uiState.defaultModelPreset)
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(if (isSelected) colors.secondary else Color.Transparent)
                            .clickable {
                                vm.selectModelPreset(preset.name, preset.model)
                                showModelPicker = false
                            }
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        ProviderLogo(providerName = preset.effectiveProvider, size = 26.dp)
                        Column(modifier = Modifier.weight(1f)) {
                            Text(preset.name, color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                            if (preset.model.isNotBlank()) {
                                Text(preset.model, color = colors.muted, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                            }
                        }
                        if (isSelected) {
                            Icon(Icons.Rounded.Check, contentDescription = null, tint = colors.brand, modifier = Modifier.size(18.dp))
                        }
                    }
                }
                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp), thickness = 0.5.dp, color = colors.hairline)
                TextButton(
                    onClick = {
                        showModelPicker = false
                        vm.openSettings(SettingsSubpage.MODELS)
                    },
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text(strings.manageModels, color = colors.ink)
                }
            }
        }
    }

    // Rich Task Detail Sheet (resolves live job updates by ID)
    val detailJob = remember(detailTargetId, uiState.admin.automations) {
        detailTargetId?.let { id -> uiState.admin.automations.firstOrNull { it.id == id } }
    }
    detailJob?.let { job ->
        AutomationDetailSheet(
            job = job,
            scheduleSummary = formatHumanSchedule(job, strings, javaLocale),
            javaLocale = javaLocale,
            onDismiss = { detailTargetId = null },
            onToggle = { enabled -> vm.runAutomationAction(if (enabled) "enable" else "disable", job.id) },
            onRunNow = { vm.runAutomationAction("run", job.id) },
            onEdit = {
                editTarget = job
                detailTargetId = null
            },
            onOpenLinkedChat = {
                val key = job.sessionKey ?: job.chatId
                if (!key.isNullOrBlank()) {
                    detailTargetId = null
                    vm.openTopicById(key)
                }
            },
            onRebindChat = {
                rebindTarget = job
                vm.loadAutomationChats(job.id)
            },
            onInspectRun = { record ->
                inspectedRun = job to record
                vm.inspectAutomationOutput(job, record.runAtMs)
            },
            onDelete = { stageDelete(job) },
        )
    }

    // Full Edit Automation Sheet (Interval / Cron / Once / Local trigger)
    editTarget?.let { job ->
        AutomationEditSheet(
            job = job,
            javaLocale = javaLocale,
            onDismiss = { editTarget = null },
            onSave = { name, message, schedule ->
                vm.updateAutomationSchedule(id = job.id, name = name, message = message, schedule = schedule)
                editTarget = null
            },
        )
    }

    // Linked Chat Rebind Sheet
    rebindTarget?.let { job ->
        AutomationChatRebindSheet(
            job = job,
            chatsResponse = uiState.admin.automationChats,
            onDismiss = { rebindTarget = null },
            onRetry = { vm.loadAutomationChats(job.id) },
            onConfirm = { targetId, revision, updatedMsg ->
                vm.changeAutomationChat(job.id, targetId, revision, updatedMsg)
                rebindTarget = null
            },
        )
    }

    // Run Detail / Output Sheet (with RichMarkdown)
    val activeRunPair = inspectedRun
    val outputPair = uiState.admin.automationOutput
    if (activeRunPair != null || outputPair != null) {
        ModalBottomSheet(
            onDismissRequest = {
                inspectedRun = null
                vm.closeAutomationOutput()
            },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(max = 560.dp)
                    .padding(horizontal = 18.dp)
                    .padding(bottom = 26.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                val sheetTitle = activeRunPair?.first?.name ?: outputPair?.first.orEmpty()
                Text(sheetTitle, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)

                activeRunPair?.let { (job, rec) ->
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        val (stLabel, stTone) = when (rec.status.lowercase()) {
                            "ok", "completed", "success" -> strings.rawText("settings.automations.status.completed") to BadgeTone.SUCCESS
                            "error", "failed" -> strings.rawText("settings.automations.status.failed") to BadgeTone.DANGER
                            "skipped" -> strings.rawText("settings.automations.skipped") to BadgeTone.WARNING
                            else -> rec.status to BadgeTone.NEUTRAL
                        }
                        ToneBadge(stLabel, stTone, dot = true)
                        formatTimestamp(rec.runAtMs, javaLocale)?.let { ts ->
                            Text(ts, color = colors.muted, fontSize = 12.sp)
                        }
                        rec.durationMs?.takeIf { it > 0L }?.let { durMs ->
                            Text(formatDurationMs(durMs, strings), color = colors.muted, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
                        }
                    }

                    rec.error?.takeIf { it.isNotBlank() }?.let { errText ->
                        Box(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(colors.dangerContainer)
                                .padding(12.dp),
                        ) {
                            Text(errText, color = colors.danger, fontSize = 12.5.sp)
                        }
                    }

                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        val openKey = rec.webuiSessionKey ?: job.sessionKey
                        if (!openKey.isNullOrBlank()) {
                            OutlinedButton(
                                onClick = {
                                    inspectedRun = null
                                    vm.closeAutomationOutput()
                                    vm.openTopicById(openKey)
                                },
                                shape = CircleShape,
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                            ) {
                                Text(strings.rawText("settings.cliApps.openChat"), color = colors.ink, fontSize = 12.5.sp)
                            }
                        }
                        if (!job.isLocalTrigger) {
                            OutlinedButton(
                                onClick = { vm.runAutomationAction("run", job.id) },
                                shape = CircleShape,
                                contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                            ) {
                                Icon(Icons.Rounded.PlayArrow, null, tint = colors.ink, modifier = Modifier.size(15.dp))
                                Spacer(Modifier.width(4.dp))
                                Text(strings.runNow, color = colors.ink, fontSize = 12.5.sp)
                            }
                        }
                    }
                }

                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .weight(1f, fill = false)
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.inset)
                        .verticalScroll(rememberScrollState())
                        .padding(14.dp),
                ) {
                    val body = outputPair?.second
                    if (body == null) {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            CircularProgressIndicator(strokeWidth = 2.dp, color = colors.muted, modifier = Modifier.size(16.dp))
                            Text(strings.rawText("settings.automations.runDetails.loading"), color = colors.muted, fontSize = 13.sp)
                        }
                    } else {
                        RichMarkdown(
                            markdown = body,
                            codeWrap = uiState.preferences.codeWrap,
                        )
                    }
                }
            }
        }
    }
}

@Composable
private fun MonthCalendarGrid(
    year: Int,
    month: Int,
    javaLocale: Locale,
    entriesByDay: Map<Int, List<CalendarEntry>>,
    selectedDay: Int?,
    onSelectDay: (Int) -> Unit,
) {
    val colors = NanobotTheme.colors
    val todayCal = remember { Calendar.getInstance() }
    val isCurrentMonth = todayCal.get(Calendar.YEAR) == year && todayCal.get(Calendar.MONTH) == month
    val todayDay = todayCal.get(Calendar.DAY_OF_MONTH)

    val monthCal = remember(year, month) {
        Calendar.getInstance().apply {
            set(Calendar.YEAR, year)
            set(Calendar.MONTH, month)
            set(Calendar.DAY_OF_MONTH, 1)
        }
    }
    val daysInMonth = monthCal.getActualMaximum(Calendar.DAY_OF_MONTH)
    val startOffset = (monthCal.get(Calendar.DAY_OF_WEEK) - Calendar.SUNDAY + 7) % 7

    val weekdayHeaders = remember(javaLocale) {
        val fmt = SimpleDateFormat("EEE", javaLocale)
        val c = Calendar.getInstance()
        (Calendar.SUNDAY..Calendar.SATURDAY).map { dow ->
            c.set(Calendar.DAY_OF_WEEK, dow)
            fmt.format(c.time).take(2)
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 12.dp, vertical = 10.dp),
        verticalArrangement = Arrangement.spacedBy(4.dp),
    ) {
        Row(modifier = Modifier.fillMaxWidth()) {
            weekdayHeaders.forEach { label ->
                Text(
                    text = label,
                    color = colors.muted.copy(alpha = 0.72f),
                    fontSize = 11.sp,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.weight(1f),
                )
            }
        }

        val totalCells = startOffset + daysInMonth
        val rows = (totalCells + 6) / 7
        for (r in 0 until rows) {
            Row(modifier = Modifier.fillMaxWidth()) {
                for (c in 0 until 7) {
                    val cellIdx = r * 7 + c
                    val day = cellIdx - startOffset + 1
                    if (day !in 1..daysInMonth) {
                        Spacer(modifier = Modifier.weight(1f).height(34.dp))
                    } else {
                        val dayEntries = entriesByDay[day].orEmpty()
                        val hasError = dayEntries.any { it is CalendarEntry.Recorded && it.record.status == "error" }
                        val hasPlanned = dayEntries.any { it is CalendarEntry.Planned }
                        val hasRecorded = dayEntries.any { it is CalendarEntry.Recorded }
                        val isToday = isCurrentMonth && day == todayDay
                        val isSelected = selectedDay == day

                        Column(
                            modifier = Modifier
                                .weight(1f)
                                .height(34.dp)
                                .clip(RoundedCornerShape(9.dp))
                                .background(
                                    when {
                                        isSelected -> colors.primaryButton
                                        isToday -> colors.secondary
                                        else -> Color.Transparent
                                    },
                                )
                                .clickable { onSelectDay(day) },
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.Center,
                        ) {
                            Text(
                                text = "$day",
                                color = when {
                                    isSelected -> colors.onPrimaryButton
                                    isToday -> colors.ink
                                    else -> colors.ink.copy(alpha = if (dayEntries.isNotEmpty()) 0.96f else 0.62f)
                                },
                                fontSize = 12.sp,
                                fontWeight = if (isToday || isSelected || dayEntries.isNotEmpty()) FontWeight.Medium else FontWeight.Normal,
                            )
                            if (dayEntries.isNotEmpty()) {
                                Row(horizontalArrangement = Arrangement.spacedBy(2.dp)) {
                                    if (hasError) {
                                        Box(Modifier.size(4.dp).clip(CircleShape).background(colors.danger))
                                    }
                                    if (hasRecorded && !hasError) {
                                        Box(Modifier.size(4.dp).clip(CircleShape).background(if (isSelected) colors.onPrimaryButton else colors.success))
                                    }
                                    if (hasPlanned) {
                                        Box(Modifier.size(4.dp).clip(CircleShape).background(if (isSelected) colors.onPrimaryButton else colors.brand))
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

@Composable
private fun CalendarEntryRow(
    entry: CalendarEntry,
    javaLocale: Locale,
    onClick: () -> Unit,
    onRunNow: (() -> Unit)?,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current

    val dotColor = when (entry) {
        is CalendarEntry.Planned -> colors.brand
        is CalendarEntry.Recorded -> when (entry.record.status.lowercase()) {
            "error", "failed" -> colors.danger
            "skipped" -> colors.warning
            else -> colors.success
        }
    }
    val kindBadge = when (entry) {
        is CalendarEntry.Planned -> strings.rawText("settings.automations.calendar.planned") to BadgeTone.BRAND
        is CalendarEntry.Recorded -> when (entry.record.status.lowercase()) {
            "error", "failed" -> strings.rawText("settings.automations.status.failed") to BadgeTone.DANGER
            "skipped" -> strings.rawText("settings.automations.skipped") to BadgeTone.WARNING
            else -> strings.rawText("settings.automations.calendar.recorded") to BadgeTone.SUCCESS
        }
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Box(
            modifier = Modifier
                .size(7.dp)
                .clip(CircleShape)
                .background(dotColor),
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(
                    text = entry.job.name,
                    color = colors.ink,
                    fontSize = 14.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                ToneBadge(label = kindBadge.first, tone = kindBadge.second)
            }
            Text(
                text = formatTimestamp(entry.timestampMs, javaLocale).orEmpty(),
                color = colors.muted,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
            )
        }
        if (onRunNow != null && entry is CalendarEntry.Planned) {
            IconButton(onClick = onRunNow, modifier = Modifier.size(32.dp)) {
                Icon(Icons.Rounded.PlayArrow, contentDescription = strings.runNow, tint = colors.ink, modifier = Modifier.size(18.dp))
            }
        } else {
            Icon(Icons.Rounded.ChevronRight, contentDescription = null, tint = colors.muted, modifier = Modifier.size(18.dp))
        }
    }
}

@Composable
private fun AutomationJobRow(
    job: AutomationJobWire,
    scheduleSummary: String,
    busy: Boolean,
    onOpenDetail: () -> Unit,
    onToggle: (Boolean) -> Unit,
    onRunNow: () -> Unit,
    onInspectOutput: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onOpenDetail)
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
                if (scheduleSummary.isNotBlank()) {
                    Text(
                        text = scheduleSummary,
                        color = colors.muted,
                        fontSize = 12.5.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
            }
            if (busy) {
                CircularProgressIndicator(strokeWidth = 2.dp, color = colors.muted, modifier = Modifier.size(18.dp))
            } else {
                WebSwitch(checked = job.enabled, onCheckedChange = onToggle)
            }
        }

        val preview = if (job.isLocalTrigger) job.command else job.message
        if (!preview.isNullOrBlank()) {
            Text(
                text = preview,
                color = colors.muted,
                fontSize = 13.sp,
                fontFamily = if (job.isLocalTrigger) FontFamily.Monospace else FontFamily.Default,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        if (!job.lastError.isNullOrBlank()) {
            Text(
                text = job.lastError.orEmpty(),
                color = colors.danger,
                fontSize = 12.sp,
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                if (job.isPending) {
                    ToneBadge(strings.rawText("settings.automations.status.running"), BadgeTone.BRAND, dot = true)
                } else if (job.lastStatus == "error") {
                    ToneBadge(strings.filterFailed, BadgeTone.DANGER, dot = true)
                }
                if (!job.isLocalTrigger) {
                    TextButton(
                        onClick = onRunNow,
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 0.dp),
                        modifier = Modifier.height(28.dp),
                    ) {
                        Icon(Icons.Rounded.PlayArrow, null, tint = colors.ink, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(3.dp))
                        Text(strings.runNow, color = colors.ink, fontSize = 12.sp)
                    }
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
                Icon(Icons.Outlined.Delete, contentDescription = strings.delete, tint = colors.muted, modifier = Modifier.size(16.dp))
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AutomationDetailSheet(
    job: AutomationJobWire,
    scheduleSummary: String,
    javaLocale: Locale,
    onDismiss: () -> Unit,
    onToggle: (Boolean) -> Unit,
    onRunNow: () -> Unit,
    onEdit: () -> Unit,
    onOpenLinkedChat: () -> Unit,
    onRebindChat: () -> Unit,
    onInspectRun: (AutomationRunHistoryWire) -> Unit,
    onDelete: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val clipboard = LocalClipboardManager.current
    var copiedCmd by remember { mutableStateOf(false) }

    LaunchedEffect(copiedCmd) {
        if (copiedCmd) {
            delay(1500L)
            copiedCmd = false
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
                .heightIn(max = 620.dp)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 18.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Header + enable switch
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(job.name, color = colors.ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                        val (stText, stTone) = when {
                            job.isPending -> strings.rawText("settings.automations.status.running") to BadgeTone.BRAND
                            !job.enabled -> strings.rawText("settings.automations.status.paused") to BadgeTone.NEUTRAL
                            job.lastStatus == "error" -> strings.rawText("settings.automations.status.failed") to BadgeTone.DANGER
                            else -> strings.filterActive to BadgeTone.SUCCESS
                        }
                        ToneBadge(stText, stTone, dot = true)
                        if (job.deleteAfterRun) {
                            ToneBadge(strings.rawText("settings.automations.oneShot"), BadgeTone.NEUTRAL)
                        }
                    }
                }
                WebSwitch(checked = job.enabled, onCheckedChange = onToggle)
            }

            // Last error banner
            if (!job.lastError.isNullOrBlank()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.dangerContainer)
                        .padding(12.dp),
                ) {
                    Text(job.lastError.orEmpty(), color = colors.danger, fontSize = 12.5.sp, lineHeight = 18.sp)
                }
            }

            // Prompt or Local Trigger command + latest message
            if (job.isLocalTrigger) {
                val cmd = job.command.orEmpty()
                if (cmd.isNotBlank()) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(colors.inset)
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            Text(strings.rawText("settings.automations.fields.command"), color = colors.muted, fontSize = 12.sp)
                            Text(
                                text = if (copiedCmd) strings.rawText("settings.automations.commandCopied") else strings.rawText("settings.automations.copyCommand"),
                                color = if (copiedCmd) colors.success else colors.brand,
                                fontSize = 12.sp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.clickable {
                                    clipboard.setText(AnnotatedString(cmd))
                                    copiedCmd = true
                                },
                            )
                        }
                        Text(cmd, color = colors.ink, fontSize = 12.5.sp, fontFamily = FontFamily.Monospace)
                    }
                }
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.inset)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(strings.rawText("settings.automations.trigger.latestMessage"), color = colors.muted, fontSize = 12.sp)
                    Text(
                        text = job.message?.takeIf { it.isNotBlank() } ?: strings.rawText("settings.automations.trigger.noMessageYet"),
                        color = colors.ink,
                        fontSize = 13.sp,
                    )
                }
            } else if (!job.message.isNullOrBlank()) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.inset)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Text(strings.taskPromptLabel, color = colors.muted, fontSize = 12.sp)
                    Text(job.message.orEmpty(), color = colors.ink, fontSize = 13.5.sp, lineHeight = 19.sp)
                }
            }

            // Task Information metadata card
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(colors.secondary.copy(alpha = 0.65f))
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Text(strings.rawText("settings.automations.taskInfo"), color = colors.ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                DetailMetaRow(strings.rawText("settings.automations.labels.schedule"), scheduleSummary)
                job.schedule?.tz?.takeIf { it.isNotBlank() }?.let { tz ->
                    DetailMetaRow(strings.rawText("settings.automations.fields.timezone"), tz)
                }
                val nextText = when {
                    job.isPending -> strings.rawText("settings.automations.next.pending")
                    !job.enabled -> strings.rawText("settings.automations.next.paused")
                    job.isLocalTrigger -> strings.rawText("settings.automations.next.local")
                    else -> formatTimestamp(job.nextRunAtMs, javaLocale) ?: strings.rawText("settings.automations.next.none")
                }
                DetailMetaRow(strings.rawText("settings.automations.sort.next"), nextText)
                DetailMetaRow(
                    strings.rawText("settings.automations.sort.last"),
                    formatTimestamp(job.lastRunAtMs, javaLocale) ?: strings.rawText("settings.automations.neverRun"),
                )
                job.createdAtMs?.let { ts ->
                    formatTimestamp(ts, javaLocale)?.let {
                        DetailMetaRow(strings.rawText("settings.automations.labels.created"), it)
                    }
                }
                job.updatedAtMs?.let { ts ->
                    formatTimestamp(ts, javaLocale)?.let {
                        DetailMetaRow(strings.rawText("settings.automations.labels.updated"), it)
                    }
                }
                DetailMetaRow("ID", job.id, mono = true)
            }

            // Linked Chat card with Open Chat + Change Chat rebinding
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(14.dp))
                    .background(colors.secondary.copy(alpha = 0.65f))
                    .padding(12.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(strings.automationLinkedChat, color = colors.ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                val chatLabel = job.origin?.title?.takeIf { it.isNotBlank() }
                    ?: job.origin?.preview?.takeIf { it.isNotBlank() }
                    ?: job.channel?.takeIf { it.isNotBlank() }
                    ?: strings.rawText("settings.automations.chat.web")
                Text(chatLabel, color = colors.muted, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    if (!job.sessionKey.isNullOrBlank() || !job.chatId.isNullOrBlank()) {
                        OutlinedButton(
                            onClick = onOpenLinkedChat,
                            shape = CircleShape,
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                        ) {
                            Text(strings.rawText("settings.cliApps.openChat"), color = colors.ink, fontSize = 12.sp)
                        }
                    }
                    if (!job.isLocalTrigger && !job.chatBindingRevision.isNullOrBlank()) {
                        OutlinedButton(
                            onClick = onRebindChat,
                            shape = CircleShape,
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                        ) {
                            Text(strings.automationChangeChat, color = colors.ink, fontSize = 12.sp)
                        }
                    }
                }
            }

            // Recent Run History
            if (job.runHistory.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(strings.rawText("settings.automations.calendar.recorded"), color = colors.muted, fontSize = 12.5.sp, fontWeight = FontWeight.Medium)
                    SurfaceGroup(cornerRadius = 14.dp) {
                        job.runHistory.asReversed().forEachIndexed { idx, rec ->
                            if (idx > 0) GroupHairline(inset = 12.dp)
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable { onInspectRun(rec) }
                                    .padding(horizontal = 12.dp, vertical = 10.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Box(
                                    modifier = Modifier
                                        .size(6.dp)
                                        .clip(CircleShape)
                                        .background(
                                            when (rec.status.lowercase()) {
                                                "error", "failed" -> colors.danger
                                                "skipped" -> colors.warning
                                                else -> colors.success
                                            },
                                        ),
                                )
                                Text(
                                    text = formatTimestamp(rec.runAtMs, javaLocale).orEmpty(),
                                    color = colors.ink,
                                    fontSize = 12.5.sp,
                                    fontFamily = FontFamily.Monospace,
                                    modifier = Modifier.weight(1f),
                                )
                                rec.durationMs?.takeIf { it > 0L }?.let {
                                    Text(formatDurationMs(it, strings), color = colors.muted, fontSize = 11.5.sp, fontFamily = FontFamily.Monospace)
                                }
                                Icon(Icons.Rounded.ChevronRight, null, tint = colors.muted, modifier = Modifier.size(16.dp))
                            }
                        }
                    }
                }
            }

            // Bottom Actions: Run now + Edit + Delete
            Row(
                modifier = Modifier.fillMaxWidth(),
                horizontalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                if (!job.isLocalTrigger) {
                    Button(
                        onClick = onRunNow,
                        shape = CircleShape,
                        colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                        modifier = Modifier.weight(1f).height(42.dp),
                    ) {
                        Icon(Icons.Rounded.PlayArrow, null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(4.dp))
                        Text(strings.runNow, fontSize = 13.sp)
                    }
                }
                OutlinedButton(
                    onClick = onEdit,
                    shape = CircleShape,
                    modifier = Modifier.weight(1f).height(42.dp),
                ) {
                    Text(strings.edit, color = colors.ink, fontSize = 13.sp)
                }
                IconButton(
                    onClick = onDelete,
                    modifier = Modifier
                        .size(42.dp)
                        .clip(CircleShape)
                        .background(colors.dangerContainer),
                ) {
                    Icon(Icons.Outlined.Delete, contentDescription = strings.delete, tint = colors.danger, modifier = Modifier.size(18.dp))
                }
            }
        }
    }
}

@Composable
private fun DetailMetaRow(label: String, value: String, mono: Boolean = false) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier.fillMaxWidth(),
        horizontalArrangement = Arrangement.SpaceBetween,
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(label, color = colors.muted, fontSize = 12.sp)
        Text(
            text = value,
            color = colors.ink,
            fontSize = 12.sp,
            fontFamily = if (mono) FontFamily.Monospace else FontFamily.Default,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(start = 12.dp),
        )
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AutomationEditSheet(
    job: AutomationJobWire,
    javaLocale: Locale,
    onDismiss: () -> Unit,
    onSave: (name: String, message: String?, schedule: AutomationScheduleWire?) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current

    var name by remember(job.id) { mutableStateOf(job.name) }
    var message by remember(job.id) { mutableStateOf(job.message.orEmpty()) }

    val initialKind = remember(job.id) {
        when (val k = job.schedule?.kind) {
            "every", "cron", "at" -> k
            else -> "cron"
        }
    }
    var scheduleKind by remember(job.id) { mutableStateOf(initialKind) }

    // Interval state
    val (initVal, initUnit) = remember(job.id) { decomposeIntervalMs(job.schedule?.everyMs ?: 3_600_000L) }
    var intervalValue by remember(job.id) { mutableStateOf(initVal.toString()) }
    var intervalUnit by remember(job.id) { mutableStateOf(initUnit) } // second | minute | hour | day

    // Cron state
    var cronExpr by remember(job.id) { mutableStateOf(job.schedule?.expr ?: "0 9 * * *") }
    var cronTz by remember(job.id) { mutableStateOf(job.schedule?.tz ?: TimeZone.getDefault().id) }

    // One-time (at) state
    val initAtMs = remember(job.id) {
        job.schedule?.atMs?.takeIf { it > System.currentTimeMillis() }
            ?: (System.currentTimeMillis() + 3_600_000L)
    }
    var runDateText by remember(job.id) {
        mutableStateOf(SimpleDateFormat("yyyy-MM-dd", Locale.US).format(Date(initAtMs)))
    }
    var runTimeText by remember(job.id) {
        mutableStateOf(SimpleDateFormat("HH:mm", Locale.US).format(Date(initAtMs)))
    }

    var validationError by remember { mutableStateOf<String?>(null) }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.card,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 600.dp)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 18.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                text = strings.rawText("settings.automations.editTitle"),
                color = colors.ink,
                fontSize = 16.sp,
                fontWeight = FontWeight.SemiBold,
            )

            OutlinedTextField(
                value = name,
                onValueChange = {
                    name = it
                    validationError = null
                },
                label = { Text(strings.automationNameLabel) },
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            )

            if (!job.isLocalTrigger) {
                Text(
                    text = strings.rawText("settings.automations.fields.scheduleType"),
                    color = colors.muted,
                    fontSize = 12.sp,
                )
                SegmentedTrack(
                    options = listOf(
                        "every" to strings.rawText("settings.automations.scheduleTypes.every"),
                        "cron" to strings.rawText("settings.automations.scheduleTypes.cron"),
                        "at" to strings.rawText("settings.automations.scheduleTypes.at"),
                    ),
                    selected = scheduleKind,
                    onSelect = {
                        scheduleKind = it
                        validationError = null
                    },
                )

                when (scheduleKind) {
                    "every" -> {
                        OutlinedTextField(
                            value = intervalValue,
                            onValueChange = {
                                intervalValue = it.filter(Char::isDigit)
                                validationError = null
                            },
                            label = { Text(strings.automationEveryLabel) },
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                            singleLine = true,
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            listOf(
                                "second" to strings.rawText("settings.automations.everyUnits.second"),
                                "minute" to strings.rawText("settings.automations.everyUnits.minute"),
                                "hour" to strings.rawText("settings.automations.everyUnits.hour"),
                                "day" to strings.rawText("settings.automations.everyUnits.day"),
                            ).forEach { (unitKey, unitLabel) ->
                                FilterPill(label = unitLabel, selected = intervalUnit == unitKey) {
                                    intervalUnit = unitKey
                                    validationError = null
                                }
                            }
                        }
                    }

                    "cron" -> {
                        OutlinedTextField(
                            value = cronExpr,
                            onValueChange = {
                                cronExpr = it
                                validationError = null
                            },
                            label = { Text(strings.automationCronLabel) },
                            placeholder = { Text("0 9 * * *", fontFamily = FontFamily.Monospace) },
                            singleLine = true,
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        val livePreview = remember(cronExpr, javaLocale) {
                            humanizeCron(cronExpr.trim(), strings, javaLocale)
                        }
                        if (!livePreview.isNullOrBlank()) {
                            Text(livePreview, color = colors.brand, fontSize = 12.sp)
                        }
                        OutlinedTextField(
                            value = cronTz,
                            onValueChange = { cronTz = it },
                            label = { Text(strings.rawText("settings.automations.fields.timezone")) },
                            singleLine = true,
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }

                    "at" -> {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            OutlinedTextField(
                                value = runDateText,
                                onValueChange = {
                                    runDateText = it
                                    validationError = null
                                },
                                label = { Text(strings.rawText("settings.automations.fields.runDate")) },
                                placeholder = { Text("YYYY-MM-DD", fontFamily = FontFamily.Monospace) },
                                singleLine = true,
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.weight(1.2f),
                            )
                            OutlinedTextField(
                                value = runTimeText,
                                onValueChange = {
                                    runTimeText = it
                                    validationError = null
                                },
                                label = { Text(strings.rawText("settings.automations.fields.runTime")) },
                                placeholder = { Text("HH:mm", fontFamily = FontFamily.Monospace) },
                                singleLine = true,
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }
                }

                OutlinedTextField(
                    value = message,
                    onValueChange = {
                        message = it
                        validationError = null
                    },
                    label = { Text(strings.taskPromptLabel) },
                    minLines = 3,
                    maxLines = 6,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            if (!validationError.isNullOrBlank()) {
                Text(validationError.orEmpty(), color = colors.danger, fontSize = 12.5.sp)
            }

            Button(
                onClick = {
                    val trimmedName = name.trim()
                    if (trimmedName.isEmpty()) {
                        validationError = strings.rawText("settings.automations.validation.nameRequired")
                        return@Button
                    }
                    if (job.isLocalTrigger) {
                        onSave(trimmedName, null, null)
                        return@Button
                    }
                    val trimmedMsg = message.trim()
                    if (trimmedMsg.isEmpty()) {
                        validationError = strings.rawText("settings.automations.validation.messageRequired")
                        return@Button
                    }
                    val builtSchedule: AutomationScheduleWire = when (scheduleKind) {
                        "every" -> {
                            val num = intervalValue.toLongOrNull()
                            if (num == null || num <= 0L) {
                                validationError = strings.rawText("settings.automations.validation.intervalRequired")
                                return@Button
                            }
                            val mult = when (intervalUnit) {
                                "second" -> 1000L
                                "minute" -> 60_000L
                                "hour" -> 3_600_000L
                                else -> 86_400_000L
                            }
                            AutomationScheduleWire(kind = "every", everyMs = num * mult)
                        }
                        "cron" -> {
                            val expr = cronExpr.trim()
                            if (expr.isEmpty()) {
                                validationError = strings.rawText("settings.automations.validation.cronRequired")
                                return@Button
                            }
                            if (expr.split(Regex("\\s+")).size != 5) {
                                validationError = strings.rawText("settings.automations.validation.cronInvalid")
                                return@Button
                            }
                            AutomationScheduleWire(kind = "cron", expr = expr, tz = cronTz.trim().ifBlank { null })
                        }
                        else -> {
                            val parsedMs = runCatching {
                                SimpleDateFormat("yyyy-MM-dd HH:mm", Locale.US).apply { isLenient = false }
                                    .parse("${runDateText.trim()} ${runTimeText.trim()}")?.time
                            }.getOrNull()
                            if (parsedMs == null) {
                                validationError = strings.rawText("settings.automations.validation.timeRequired")
                                return@Button
                            }
                            if (parsedMs <= System.currentTimeMillis()) {
                                validationError = strings.rawText("settings.automations.validation.futureRequired")
                                return@Button
                            }
                            AutomationScheduleWire(kind = "at", atMs = parsedMs)
                        }
                    }
                    onSave(trimmedName, trimmedMsg, builtSchedule)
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

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AutomationChatRebindSheet(
    job: AutomationJobWire,
    chatsResponse: ai.nanobot.core.protocol.AutomationChatsResponse?,
    onDismiss: () -> Unit,
    onRetry: () -> Unit,
    onConfirm: (targetId: String, revision: String, message: String) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var selectedChatId by remember(job.id, chatsResponse) {
        mutableStateOf(chatsResponse?.chats?.firstOrNull { !it.unavailable && it.id != chatsResponse.current?.id }?.id)
    }
    var editedMsg by remember(job.id) { mutableStateOf(job.message.orEmpty()) }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.card,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 580.dp)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 18.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(strings.automationChangeChat, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            Text(strings.rawText("settings.automations.chat.effect"), color = colors.muted, fontSize = 12.5.sp, lineHeight = 18.sp)

            if (chatsResponse == null) {
                Row(
                    modifier = Modifier.fillMaxWidth().padding(vertical = 18.dp),
                    horizontalArrangement = Arrangement.Center,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    CircularProgressIndicator(strokeWidth = 2.dp, color = colors.muted, modifier = Modifier.size(18.dp))
                    Spacer(Modifier.width(8.dp))
                    Text(strings.loading, color = colors.muted, fontSize = 13.sp)
                }
            } else {
                val options = chatsResponse.chats.filter { it.id != chatsResponse.current?.id }
                if (options.isEmpty()) {
                    Text(strings.rawText("settings.automations.chat.available"), color = colors.muted, fontSize = 13.sp, lineHeight = 18.sp)
                    OutlinedButton(onClick = onRetry, shape = CircleShape) {
                        Text(strings.rawText("settings.automations.chat.retry"), color = colors.ink)
                    }
                } else {
                    SurfaceGroup(cornerRadius = 14.dp) {
                        options.forEachIndexed { idx, chat ->
                            if (idx > 0) GroupHairline(inset = 12.dp)
                            val isSel = selectedChatId == chat.id
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable(enabled = !chat.unavailable) { selectedChatId = chat.id }
                                    .padding(horizontal = 12.dp, vertical = 11.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                            ) {
                                Icon(
                                    imageVector = if (isSel) Icons.Rounded.RadioButtonChecked else Icons.Outlined.RadioButtonUnchecked,
                                    contentDescription = null,
                                    tint = if (chat.unavailable) colors.muted.copy(alpha = 0.4f) else if (isSel) colors.brand else colors.muted,
                                    modifier = Modifier.size(18.dp),
                                )
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = chat.title.ifBlank { chat.id },
                                        color = if (chat.unavailable) colors.muted else colors.ink,
                                        fontSize = 14.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                    if (chat.channel.isNotBlank()) {
                                        Text(chat.channel, color = colors.muted, fontSize = 11.5.sp)
                                    }
                                }
                            }
                        }
                    }

                    OutlinedTextField(
                        value = editedMsg,
                        onValueChange = { editedMsg = it },
                        label = { Text(strings.rawText("settings.automations.chat.editInstructions")) },
                        minLines = 2,
                        maxLines = 5,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )

                    val rev = chatsResponse.revision.ifBlank { job.chatBindingRevision.orEmpty() }
                    Button(
                        enabled = !selectedChatId.isNullOrBlank() && editedMsg.isNotBlank() && rev.isNotBlank(),
                        onClick = {
                            val target = selectedChatId ?: return@Button
                            onConfirm(target, rev, editedMsg.trim())
                        },
                        shape = CircleShape,
                        colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                        modifier = Modifier.fillMaxWidth().height(44.dp),
                    ) {
                        Text(strings.rawText("settings.automations.chat.confirm"))
                    }
                }
            }
        }
    }
}

// ==================== Localized Schedule Humanization ====================

private fun formatHumanSchedule(job: AutomationJobWire, strings: AppStrings, javaLocale: Locale): String {
    if (job.isLocalTrigger) return strings.rawText("settings.automations.commandCondition")
    val sched = job.schedule ?: return ""
    return when (sched.kind) {
        "every" -> {
            val ms = sched.everyMs ?: return strings.rawText("settings.automations.schedule.custom")
            val (amount, unitKey) = decomposeIntervalMs(ms)
            val unitLabel = strings.rawText("settings.automations.everyUnits.$unitKey")
            strings.rawText("settings.automations.schedule.every", "duration" to "$amount $unitLabel")
        }
        "at" -> {
            val ts = formatTimestamp(sched.atMs, javaLocale) ?: return strings.rawText("settings.automations.schedule.custom")
            strings.rawText("settings.automations.schedule.at", "time" to ts)
        }
        "cron" -> {
            val expr = sched.expr?.trim().orEmpty()
            humanizeCron(expr, strings, javaLocale) ?: expr.ifBlank { strings.rawText("settings.automations.schedule.custom") }
        }
        else -> sched.expr?.takeIf { it.isNotBlank() } ?: strings.rawText("settings.automations.schedule.custom")
    }
}

private fun humanizeCron(expr: String, strings: AppStrings, javaLocale: Locale): String? {
    val parts = expr.split(Regex("\\s+"))
    if (parts.size != 5) return null
    val (minStr, hourStr, dom, month, dow) = parts
    val min = minStr.toIntOrNull()
    val hour = hourStr.toIntOrNull()

    fun pad2(n: Int) = n.toString().padStart(2, '0')

    if (min != null && hour != null && dom == "*" && month == "*" && dow == "*") {
        return strings.rawText("settings.automations.schedule.dailyAt", "time" to "${pad2(hour)}:${pad2(min)}")
    }
    if (min != null && hour != null && dom == "*" && month == "*" && dow == "1-5") {
        return strings.rawText("settings.automations.schedule.weekdaysAt", "time" to "${pad2(hour)}:${pad2(min)}")
    }
    if (min != null && hour != null && dom == "*" && month == "*" && dow.toIntOrNull() != null) {
        val d = dow.toInt().mod(7) // 0=Sun..6=Sat
        val cal = Calendar.getInstance().apply { set(Calendar.DAY_OF_WEEK, Calendar.SUNDAY + d) }
        val dayName = SimpleDateFormat("EEEE", javaLocale).format(cal.time)
        return strings.rawText("settings.automations.schedule.weeklyAt", "day" to dayName, "time" to "${pad2(hour)}:${pad2(min)}")
    }
    if (min != null && hour != null && dom.toIntOrNull() != null && month == "*" && dow == "*") {
        return strings.rawText("settings.automations.schedule.monthlyAt", "day" to dom, "time" to "${pad2(hour)}:${pad2(min)}")
    }
    if (min != null && hourStr == "*" && dom == "*" && month == "*" && dow == "*") {
        return strings.rawText("settings.automations.schedule.hourlyAt", "minute" to pad2(min))
    }
    val rangeMatch = Regex("^(\\d{1,2})-(\\d{1,2})$").matchEntire(hourStr)
    if (min != null && rangeMatch != null && dom == "*" && month == "*" && dow == "*") {
        val start = rangeMatch.groupValues[1].toIntOrNull() ?: return null
        val end = rangeMatch.groupValues[2].toIntOrNull() ?: return null
        return strings.rawText(
            "settings.automations.schedule.hourlyWindow",
            "start" to "${pad2(start)}:00",
            "end" to "${pad2(end)}:00",
            "minute" to pad2(min),
        )
    }
    return null
}

private fun decomposeIntervalMs(ms: Long): Pair<Long, String> {
    val sec = (ms / 1000L).coerceAtLeast(1L)
    return when {
        sec % 86_400L == 0L -> (sec / 86_400L) to "day"
        sec % 3_600L == 0L -> (sec / 3_600L) to "hour"
        sec % 60L == 0L -> (sec / 60L) to "minute"
        else -> sec to "second"
    }
}

private fun formatTimestamp(ms: Long?, javaLocale: Locale): String? {
    if (ms == null || ms <= 0L) return null
    return SimpleDateFormat("MMM d, HH:mm", javaLocale).format(Date(ms))
}

private fun formatDurationMs(ms: Long, strings: AppStrings): String {
    val sec = (ms / 1000L).coerceAtLeast(0L)
    return strings.formatElapsed(ElapsedDurationParts(minutes = sec / 60L, seconds = sec % 60L))
}
