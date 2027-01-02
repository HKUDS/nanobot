package ai.nanobot.android.ui.chrome

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.state.OverlaySurface
import ai.nanobot.android.state.SettingsSubpage
import ai.nanobot.core.design.*
import ai.nanobot.core.model.ConnectionStatus
import ai.nanobot.core.model.ContextUsageSummary
import ai.nanobot.core.model.DraftAttachment
import ai.nanobot.core.protocol.*
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.expandHorizontally
import androidx.compose.animation.expandVertically
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.shrinkHorizontally
import androidx.compose.animation.shrinkVertically
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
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
import androidx.compose.ui.draw.scale
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextRange
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.input.TextFieldValue
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.Dialog
import androidx.compose.ui.window.DialogProperties
import java.util.Locale

private sealed interface ActivePalette {
    data class Slash(val query: String, val tokenStart: Int, val tokenEnd: Int) : ActivePalette
    data class Skill(val query: String, val tokenStart: Int, val tokenEnd: Int) : ActivePalette
    data class Mention(val query: String, val tokenStart: Int, val tokenEnd: Int) : ActivePalette
}

private enum class ComposerActionMode { SEND, SHELL, STOP }

/**
 * Full-parity Compose port of nanobot WebUI's mobile composer (`ThreadComposer.tsx`):
 * - Real GPU-blurred `LiquidGlassMetaDockScrim` behind the bottom dock
 * - Hero (`28dp`) vs compact thread (`22dp`) `LiquidGlassStyle.SURFACE` card
 * - Inline `/` slash commands, cursor-aware `$skill` & `@mention` (sessions / CLI / MCP) palettes
 *   inside floating `LiquidGlassStyle.PANEL` glass + inline syntax highlighting
 * - Multi-select attachments with `88×88dp` image thumbnails (tap to preview) & compact file cards
 * - Multi-quote vertical-bar stack + edit banner + queued prompt preview strip
 * - Context usage ring (`15dp`) + Context Inspector sheet
 * - Provider-logo Model pill + ordered preset picker with Thinking Effort rail & Codex Fast Mode
 * - Orbiting progress ring stop button, `!` shell mode, offline indicator, & expand/collapse editor
 * - Separate live Host Directory Browser (`WorkspaceProjectPickerDialog`) & Access Mode selector
 *   using canonical `"restricted"` / `"full"` wire values.
 */
@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun WebComposer(
    uiState: AppUiState,
    vm: AppViewModel,
    isRunning: Boolean,
    onSend: () -> Unit,
    showMetaFooter: Boolean = true,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val context = LocalContext.current
    val chat = uiState.chat

    val isHero = uiState.overlay != OverlaySurface.CHAT || chat.chatId.isNullOrBlank()
    val isOffline = uiState.connectionStatus != ConnectionStatus.OPEN
    val isTempDisconnected = chat.isTemporary && isOffline && !chat.chatId.isNullOrBlank()

    var showModelSheet by remember { mutableStateOf(false) }
    var showProjectDialog by remember { mutableStateOf(false) }
    var showAccessSheet by remember { mutableStateOf(false) }
    var showContextSheet by remember { mutableStateOf(false) }
    var previewAttachment by remember { mutableStateOf<DraftAttachment?>(null) }
    var expandedEditor by remember { mutableStateOf(false) }
    var quotesExpanded by remember { mutableStateOf(false) }
    var lineCount by remember { mutableIntStateOf(1) }

    // Track recent slash commands & active @mention attachments for the current draft
    val recentCommands = remember { mutableStateListOf<String>() }
    val selectedCliMentions = remember { mutableStateMapOf<String, CliAppAttachmentWire>() }
    val selectedMcpMentions = remember { mutableStateMapOf<String, McpPresetAttachmentWire>() }
    val selectedSessionMentions = remember { mutableStateMapOf<String, SessionMentionWire>() }

    // Synchronize cursor-aware TextFieldValue with ViewModel's chat.draftText
    var tfv by remember { mutableStateOf(TextFieldValue(chat.draftText, TextRange(chat.draftText.length))) }
    LaunchedEffect(chat.draftText) {
        if (chat.draftText != tfv.text) {
            tfv = TextFieldValue(chat.draftText, TextRange(chat.draftText.length))
            if (chat.draftText.isEmpty()) {
                expandedEditor = false
                selectedCliMentions.clear()
                selectedMcpMentions.clear()
                selectedSessionMentions.clear()
            }
        }
    }

    val multiFilePicker = rememberLauncherForActivityResult(ActivityResultContracts.GetMultipleContents()) { uris: List<Uri> ->
        uris.forEach { uri ->
            runCatching {
                val cr = context.contentResolver
                val mime = cr.getType(uri) ?: "application/octet-stream"
                var fileName = "attachment"
                cr.query(uri, null, null, null, null)?.use { c ->
                    val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                    if (idx >= 0 && c.moveToFirst()) fileName = c.getString(idx) ?: fileName
                }
                val bytes = cr.openInputStream(uri)?.use { it.readBytes() } ?: return@runCatching
                vm.addDraftAttachment(
                    DraftAttachment(
                        name = fileName,
                        mimeType = mime,
                        bytes = bytes,
                        localUri = uri.toString(),
                    ),
                )
            }
        }
    }

    // Detect active cursor-aware autocomplete trigger (`/`, `$`, `@`)
    val activePalette = remember(tfv.text, tfv.selection) {
        detectActivePalette(tfv.text, tfv.selection.end)
    }

    val slashSuggestions = remember(activePalette, uiState.commands, isRunning, recentCommands.toList()) {
        val pal = activePalette as? ActivePalette.Slash ?: return@remember emptyList()
        val needle = pal.query.lowercase()
        val filtered = uiState.commands.filter { cmd ->
            val name = cmd.command.removePrefix("/").lowercase()
            if (needle.isEmpty() && name == "restart") return@filter false
            name.contains(needle) || cmd.title.lowercase().contains(needle) || cmd.description.lowercase().contains(needle)
        }
        filtered.sortedWith(
            compareBy<SlashCommandWire>(
                { !(isRunning && it.command.removePrefix("/").equals("stop", ignoreCase = true)) },
                { !it.command.removePrefix("/").lowercase().startsWith(needle) },
                {
                    val idx = recentCommands.indexOf(it.command.removePrefix("/").lowercase())
                    if (idx < 0) Int.MAX_VALUE else idx
                },
                { it.command.lowercase() },
            ),
        ).take(6)
    }

    val skillSuggestions = remember(activePalette, uiState.admin.skills) {
        val pal = activePalette as? ActivePalette.Skill ?: return@remember emptyList()
        val needle = pal.query.lowercase()
        uiState.admin.skills
            .filter { it.enabled && it.available }
            .filter {
                needle.isEmpty() ||
                    it.name.lowercase().contains(needle) ||
                    it.description.lowercase().contains(needle)
            }
            .sortedWith(
                compareBy<SkillSummaryWire>(
                    { it.source.equals("builtin", ignoreCase = true) },
                    { !it.name.lowercase().startsWith(needle) },
                    { it.name.lowercase() },
                ),
            )
            .take(8)
    }

    val mentionSessions = remember(activePalette, uiState.openSessions, chat.sessionKey) {
        val pal = activePalette as? ActivePalette.Mention ?: return@remember emptyList()
        val needle = pal.query.lowercase()
        uiState.openSessions
            .filter { it.key != chat.sessionKey && !it.handle?.name.isNullOrBlank() }
            .filter { s ->
                val h = s.handle?.name.orEmpty().lowercase()
                val title = s.title.orEmpty().lowercase()
                needle.isEmpty() || h.contains(needle) || title.contains(needle)
            }
            .take(4)
    }

    val mentionCliApps = remember(activePalette, uiState.admin.cliApps) {
        val pal = activePalette as? ActivePalette.Mention ?: return@remember emptyList()
        val needle = pal.query.lowercase()
        uiState.admin.cliApps
            .filter { it.installed }
            .filter { app ->
                needle.isEmpty() ||
                    app.name.lowercase().contains(needle) ||
                    app.displayName.orEmpty().lowercase().contains(needle)
            }
            .take(4)
    }

    val mentionMcpPresets = remember(activePalette, uiState.admin.mcpPresets) {
        val pal = activePalette as? ActivePalette.Mention ?: return@remember emptyList()
        val needle = pal.query.lowercase()
        uiState.admin.mcpPresets
            .filter { it.isReady || it.configured }
            .filter { preset ->
                needle.isEmpty() ||
                    preset.name.lowercase().contains(needle) ||
                    preset.displayName.orEmpty().lowercase().contains(needle)
            }
            .take(4)
    }

    val hasPaletteContent = slashSuggestions.isNotEmpty() ||
        skillSuggestions.isNotEmpty() ||
        mentionSessions.isNotEmpty() ||
        mentionCliApps.isNotEmpty() ||
        mentionMcpPresets.isNotEmpty()

    // Canonical workspace scope (restricted | full)
    val currentScope = chat.workspaceScope ?: uiState.workspaces?.defaultScope
    val scopeLabel = remember(currentScope, uiState.workspaces) {
        currentScope?.projectName?.takeIf { it.isNotBlank() }
            ?: currentScope?.projectPath?.trimEnd('/', '\\')?.substringAfterLast('/')?.substringAfterLast('\\')?.ifBlank { "workspace" }
            ?: "workspace"
    }
    val isFullAccess = currentScope?.isFullAccess == true

    // Active model preset & provider logo resolution
    val settings = uiState.admin.settings
    val orderedPresets = remember(settings?.modelPresets, settings?.modelCallOrder) {
        val list = settings?.modelPresets.orEmpty()
        val order = settings?.modelCallOrder.orEmpty()
        if (order.isEmpty()) list
        else {
            val rank = order.withIndex().associate { it.value to it.index }
            list.sortedWith(compareBy({ rank[it.name] ?: Int.MAX_VALUE }, { !it.isDefault }, { it.name.lowercase() }))
        }
    }
    val activePreset = remember(chat.selectedModelPreset, chat.selectedModel, uiState.defaultModelPreset, uiState.defaultModelName, orderedPresets) {
        val byPresetName = (chat.selectedModelPreset ?: uiState.defaultModelPreset)?.let { name ->
            orderedPresets.firstOrNull { it.name == name }
        }
        byPresetName
            ?: (chat.selectedModel ?: uiState.defaultModelName)?.let { model ->
                orderedPresets.firstOrNull { it.model == model || it.name == model }
            }
            ?: orderedPresets.firstOrNull { it.active || it.isDefault }
    }
    val rawModel = chat.selectedModel ?: activePreset?.model ?: uiState.defaultModelName
    val modelNeedsSetup = rawModel.isNullOrBlank() && activePreset == null
    val modelLabel = remember(activePreset, rawModel, strings.setModelLabel) {
        activePreset?.name?.takeIf { it.isNotBlank() }
            ?: rawModel?.substringAfterLast("/")?.takeIf { it.isNotBlank() }
            ?: strings.setModelLabel
    }
    val resolvedProvider = remember(activePreset, rawModel) {
        activePreset?.effectiveProvider?.takeIf { it.isNotBlank() }
            ?: inferProviderFromModelName(rawModel)
    }

    val activeQuotes = remember(chat.quotes, chat.quotedText) {
        if (chat.quotes.isNotEmpty()) chat.quotes
        else listOfNotNull(chat.quotedText?.takeIf { it.isNotBlank() })
    }
    val waitingPrompts = chat.transcript.waitingPrompts
    val contextUsage = chat.transcript.contextUsage ?: chat.contextInspection?.let { insp ->
        if (insp.contextWindowTokens > 0L) {
            ContextUsageSummary(
                usedTokens = insp.estimatedTokens,
                contextWindowTokens = insp.contextWindowTokens,
            )
        } else null
    }

    val isShellCommand = tfv.text.startsWith("!")
    val shellBlockedByContext = isShellCommand && (chat.draftAttachments.isNotEmpty() || activeQuotes.isNotEmpty())
    val canSend = !isTempDisconnected && !shellBlockedByContext &&
        (tfv.text.trim().isNotEmpty() || chat.draftAttachments.isNotEmpty()) &&
        (!isShellCommand || tfv.text.trim().length > 1)

    fun dispatchSend() {
        if (!canSend) return
        val trimmed = tfv.text.trim()
        if (trimmed.startsWith("/")) {
            val cmdName = trimmed.removePrefix("/").substringBefore(' ').lowercase()
            if (cmdName == "stop" && isRunning) {
                vm.setDraftText("")
                vm.stopActiveTurn()
                return
            }
            if (cmdName.isNotBlank()) {
                recentCommands.remove(cmdName)
                recentCommands.add(0, cmdName)
                if (recentCommands.size > 6) recentCommands.removeAt(recentCommands.lastIndex)
            }
        }
        val activeCli = selectedCliMentions.filterKeys { trimmed.contains("@$it") }.values.toList()
        val activeMcp = selectedMcpMentions.filterKeys { trimmed.contains("@$it") }.values.toList()
        val activeSessions = selectedSessionMentions.filterKeys { trimmed.contains("@$it") }.values.toList()

        if ((activeCli.isNotEmpty() || activeMcp.isNotEmpty() || activeSessions.isNotEmpty()) &&
            uiState.overlay == OverlaySurface.CHAT
        ) {
            vm.sendCurrentDraft(
                cliApps = activeCli,
                mcpPresets = activeMcp,
                sessionMentions = activeSessions,
            )
        } else {
            onSend()
        }
        selectedCliMentions.clear()
        selectedMcpMentions.clear()
        selectedSessionMentions.clear()
        expandedEditor = false
    }

    fun replaceActiveToken(tokenStart: Int, tokenEnd: Int, replacement: String) {
        val current = tfv.text
        val safeStart = tokenStart.coerceIn(0, current.length)
        val safeEnd = tokenEnd.coerceIn(safeStart, current.length)
        val nextText = current.substring(0, safeStart) + replacement + current.substring(safeEnd)
        val nextCursor = (safeStart + replacement.length).coerceIn(0, nextText.length)
        tfv = TextFieldValue(nextText, TextRange(nextCursor))
        vm.setDraftText(nextText)
    }

    val syntaxTransformation = remember(colors.brand, colors.teal, colors.indigo) {
        ComposerTokenVisualTransformation(
            slashAndSkillColor = colors.brand,
            mentionColor = colors.teal,
        )
    }

    LiquidGlassMetaDockScrim(
        modifier = modifier.fillMaxWidth(),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .navigationBarsPadding()
                .imePadding()
                .padding(horizontal = 12.dp)
                .padding(top = 6.dp, bottom = 8.dp),
        ) {
            val statusStripEase = CubicBezierEasing(0.16f, 1f, 0.3f, 1f)
            val paletteEase = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)

            // Queued / Waiting prompts strip above composer (`composer-status-strip-enter 280ms`)
            AnimatedVisibility(
                visible = waitingPrompts.isNotEmpty(),
                enter = expandVertically(tween(280, easing = statusStripEase)) + fadeIn(tween(220, easing = statusStripEase)),
                exit = shrinkVertically(tween(200, easing = statusStripEase)) + fadeOut(tween(150)),
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 6.dp),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    waitingPrompts.take(2).forEach { queued ->
                        LiquidGlassBox(
                            shape = RoundedCornerShape(14.dp),
                            cornerRadiusDp = 14.dp,
                            style = LiquidGlassStyle.PANEL,
                            elevation = 6.dp,
                            modifier = Modifier.fillMaxWidth(),
                            contentAlignment = Alignment.CenterStart,
                        ) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .padding(horizontal = 12.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Outlined.Schedule,
                                    contentDescription = null,
                                    tint = colors.brand,
                                    modifier = Modifier.size(14.dp),
                                )
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(
                                        text = strings.queuedWaitingLabel,
                                        color = colors.muted,
                                        fontSize = 11.sp,
                                        fontWeight = FontWeight.Medium,
                                    )
                                    Text(
                                        text = queued.text,
                                        color = colors.ink,
                                        fontSize = 12.5.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                            }
                        }
                    }
                }
            }

            // Floating Liquid Glass PANEL palette (`/`, `$`, `@`) with smooth slide+scale+fade entrance
            AnimatedVisibility(
                visible = hasPaletteContent && activePalette != null,
                enter = fadeIn(tween(160, easing = paletteEase)) +
                    slideInVertically(tween(180, easing = paletteEase)) { it / 5 } +
                    scaleIn(
                        initialScale = 0.96f,
                        transformOrigin = TransformOrigin(0.5f, 1f),
                        animationSpec = tween(180, easing = paletteEase),
                    ),
                exit = fadeOut(tween(120)) +
                    slideOutVertically(tween(130)) { it / 6 } +
                    scaleOut(
                        targetScale = 0.96f,
                        transformOrigin = TransformOrigin(0.5f, 1f),
                        animationSpec = tween(120),
                    ),
            ) {
                val pal = activePalette ?: return@AnimatedVisibility
                LiquidGlassBox(
                    shape = RoundedCornerShape(18.dp),
                    cornerRadiusDp = 18.dp,
                    style = LiquidGlassStyle.PANEL,
                    elevation = 16.dp,
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(bottom = 8.dp),
                    contentAlignment = Alignment.TopStart,
                ) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .animateContentSize(animationSpec = tween(180, easing = paletteEase))
                            .heightIn(max = 260.dp)
                            .verticalScroll(rememberScrollState())
                            .padding(vertical = 6.dp),
                    ) {
                        when (pal) {
                            is ActivePalette.Slash -> {
                                slashSuggestions.forEach { cmd ->
                                    val cmdName = cmd.command.removePrefix("/")
                                    val isStopLive = isRunning && cmdName.equals("stop", ignoreCase = true)
                                    val isRecent = recentCommands.contains(cmdName.lowercase())
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 6.dp, vertical = 1.dp)
                                            .clip(RoundedCornerShape(10.dp))
                                            .clickable {
                                                if (isStopLive) {
                                                    vm.setDraftText("")
                                                    vm.stopActiveTurn()
                                                } else {
                                                    val suffix = if (cmd.acceptsArgs) " " else ""
                                                    replaceActiveToken(pal.tokenStart, pal.tokenEnd, "/$cmdName$suffix")
                                                }
                                            }
                                            .padding(horizontal = 10.dp, vertical = 9.dp),
                                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Icon(
                                            imageVector = slashCommandIcon(cmdName),
                                            contentDescription = null,
                                            tint = if (isStopLive) colors.danger else colors.brand,
                                            modifier = Modifier.size(16.dp),
                                        )
                                        Text(
                                            text = "/$cmdName",
                                            color = if (isStopLive) colors.danger else colors.ink,
                                            fontSize = 13.5.sp,
                                            fontFamily = FontFamily.Monospace,
                                            fontWeight = FontWeight.SemiBold,
                                            maxLines = 1,
                                        )
                                        val argHint = cmd.argHint
                                        if (!argHint.isNullOrBlank()) {
                                            Text(
                                                text = argHint,
                                                color = colors.muted.copy(alpha = 0.78f),
                                                fontSize = 11.5.sp,
                                                fontFamily = FontFamily.Monospace,
                                                maxLines = 1,
                                            )
                                        }
                                        Text(
                                            text = if (isStopLive) strings.rawText("thread.composer.slash.details.stopRunning")
                                            else cmd.description.ifBlank { cmd.title },
                                            color = colors.muted,
                                            fontSize = 12.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f),
                                        )
                                        if (isRecent && !isStopLive) {
                                            ToneBadge(
                                                label = strings.rawText("thread.composer.slash.badges.recent"),
                                                tone = BadgeTone.NEUTRAL,
                                            )
                                        }
                                    }
                                }
                            }

                            is ActivePalette.Skill -> {
                                val custom = skillSuggestions.filterNot { it.source.equals("builtin", ignoreCase = true) }
                                val builtin = skillSuggestions.filter { it.source.equals("builtin", ignoreCase = true) }
                                if (custom.isNotEmpty()) {
                                    PaletteGroupHeader(strings.customSkillsGroup)
                                    custom.forEach { sk ->
                                        SkillPaletteRow(sk, colors.brand) {
                                            replaceActiveToken(pal.tokenStart, pal.tokenEnd, "$${sk.name} ")
                                        }
                                    }
                                }
                                if (builtin.isNotEmpty()) {
                                    PaletteGroupHeader(strings.builtInLabel)
                                    builtin.forEach { sk ->
                                        SkillPaletteRow(sk, colors.brand) {
                                            replaceActiveToken(pal.tokenStart, pal.tokenEnd, "$${sk.name} ")
                                        }
                                    }
                                }
                            }

                            is ActivePalette.Mention -> {
                                if (mentionSessions.isNotEmpty()) {
                                    PaletteGroupHeader(strings.rawText("thread.composer.mentions.sessionGroup"))
                                    mentionSessions.forEach { sess ->
                                        val handle = sess.handle?.name.orEmpty()
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 6.dp, vertical = 1.dp)
                                                .clip(RoundedCornerShape(10.dp))
                                                .clickable {
                                                    selectedSessionMentions[handle] = SessionMentionWire(
                                                        id = sess.resolvedChatId,
                                                        name = handle,
                                                        sessionKey = sess.key,
                                                        title = sess.title.orEmpty(),
                                                    )
                                                    replaceActiveToken(pal.tokenStart, pal.tokenEnd, "@$handle ")
                                                }
                                                .padding(horizontal = 10.dp, vertical = 8.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            Icon(
                                                imageVector = Icons.Outlined.ChatBubbleOutline,
                                                contentDescription = null,
                                                tint = colors.teal,
                                                modifier = Modifier.size(16.dp),
                                            )
                                            Column(modifier = Modifier.weight(1f)) {
                                                Text(
                                                    text = "@$handle",
                                                    color = colors.teal,
                                                    fontSize = 13.sp,
                                                    fontFamily = FontFamily.Monospace,
                                                    fontWeight = FontWeight.Medium,
                                                )
                                                val sessTitle = sess.title
                                                if (!sessTitle.isNullOrBlank()) {
                                                    Text(
                                                        text = sessTitle,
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
                                if (mentionCliApps.isNotEmpty()) {
                                    PaletteGroupHeader(strings.rawText("thread.composer.mentions.cliGroup"))
                                    mentionCliApps.forEach { app ->
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 6.dp, vertical = 1.dp)
                                                .clip(RoundedCornerShape(10.dp))
                                                .clickable {
                                                    selectedCliMentions[app.name] = CliAppAttachmentWire(
                                                        name = app.name,
                                                        displayName = app.displayName,
                                                        category = app.category,
                                                        entryPoint = app.entryPoint,
                                                        logoUrl = app.logoUrl,
                                                        brandColor = app.brandColor,
                                                    )
                                                    replaceActiveToken(pal.tokenStart, pal.tokenEnd, "@${app.name} ")
                                                }
                                                .padding(horizontal = 10.dp, vertical = 8.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            CatalogLogo(
                                                url = app.logoUrl,
                                                brandColor = app.brandColor,
                                                name = app.displayName ?: app.name,
                                                size = 22.dp,
                                            )
                                            Column(modifier = Modifier.weight(1f)) {
                                                Text(
                                                    text = app.displayName ?: app.name,
                                                    color = colors.ink,
                                                    fontSize = 13.sp,
                                                    fontWeight = FontWeight.Medium,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                                val appDesc = app.description
                                                if (!appDesc.isNullOrBlank()) {
                                                    Text(
                                                        text = appDesc,
                                                        color = colors.muted,
                                                        fontSize = 11.5.sp,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                            }
                                            ToneBadge(
                                                label = strings.rawText("thread.composer.mentions.cliBadge"),
                                                tone = BadgeTone.BRAND,
                                            )
                                        }
                                    }
                                }
                                if (mentionMcpPresets.isNotEmpty()) {
                                    PaletteGroupHeader(strings.rawText("thread.composer.mentions.mcpGroup"))
                                    mentionMcpPresets.forEach { preset ->
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 6.dp, vertical = 1.dp)
                                                .clip(RoundedCornerShape(10.dp))
                                                .clickable {
                                                    selectedMcpMentions[preset.name] = McpPresetAttachmentWire(
                                                        name = preset.name,
                                                        displayName = preset.displayName,
                                                        category = preset.category,
                                                        transport = preset.transport,
                                                        status = preset.status,
                                                        configured = preset.configured,
                                                        logoUrl = preset.logoUrl,
                                                        brandColor = preset.brandColor,
                                                    )
                                                    replaceActiveToken(pal.tokenStart, pal.tokenEnd, "@${preset.name} ")
                                                }
                                                .padding(horizontal = 10.dp, vertical = 8.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                                        ) {
                                            CatalogLogo(
                                                url = preset.logoUrl,
                                                brandColor = preset.brandColor,
                                                name = preset.displayName ?: preset.name,
                                                size = 22.dp,
                                            )
                                            Column(modifier = Modifier.weight(1f)) {
                                                Text(
                                                    text = preset.displayName ?: preset.name,
                                                    color = colors.ink,
                                                    fontSize = 13.sp,
                                                    fontWeight = FontWeight.Medium,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                                val presetDesc = preset.description
                                                if (!presetDesc.isNullOrBlank()) {
                                                    Text(
                                                        text = presetDesc,
                                                        color = colors.muted,
                                                        fontSize = 11.5.sp,
                                                        maxLines = 1,
                                                        overflow = TextOverflow.Ellipsis,
                                                    )
                                                }
                                            }
                                            ToneBadge(
                                                label = strings.rawText("thread.composer.mentions.mcpBadge"),
                                                tone = BadgeTone.NEUTRAL,
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // Main floating Liquid Glass SURFACE composer card (28dp hero / 22dp compact thread)
            val composerRadius = if (isHero) 28.dp else 22.dp
            val composerShape = RoundedCornerShape(composerRadius)
            val panelEnter = expandVertically(tween(220, easing = paletteEase)) + fadeIn(tween(180, easing = paletteEase))
            val panelExit = shrinkVertically(tween(180, easing = paletteEase)) + fadeOut(tween(140))
            LiquidGlassBox(
                shape = composerShape,
                cornerRadiusDp = composerRadius,
                style = LiquidGlassStyle.SURFACE,
                elevation = if (colors.isDark) 10.dp else 12.dp,
                modifier = Modifier.fillMaxWidth(),
                contentAlignment = Alignment.TopStart,
            ) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .animateContentSize(animationSpec = tween(240, easing = statusStripEase))
                        .padding(start = 16.dp, end = 12.dp, top = 13.dp, bottom = 10.dp),
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    // Edit banner
                    AnimatedVisibility(
                        visible = chat.editingTurnId != null,
                        enter = panelEnter,
                        exit = panelExit,
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(10.dp))
                                .background(colors.brand.copy(alpha = 0.12f))
                                .padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.Edit,
                                contentDescription = null,
                                tint = colors.brand,
                                modifier = Modifier.size(14.dp),
                            )
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = strings.editMessage,
                                    color = colors.ink,
                                    fontSize = 12.sp,
                                    fontWeight = FontWeight.Medium,
                                )
                                Text(
                                    text = strings.editReplaceHint,
                                    color = colors.muted,
                                    fontSize = 11.sp,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            Box(
                                modifier = Modifier
                                    .size(22.dp)
                                    .clip(CircleShape)
                                    .clickable { vm.cancelEditingMessage() },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Close,
                                    contentDescription = strings.cancel,
                                    tint = colors.muted,
                                    modifier = Modifier.size(14.dp),
                                )
                            }
                        }
                    }

                    // Multi-quote list (`ComposerQuotes` — vertical 2dp start bar, collapsible >3)
                    AnimatedVisibility(
                        visible = activeQuotes.isNotEmpty(),
                        enter = panelEnter,
                        exit = panelExit,
                    ) {
                        val visibleQuotes = if (quotesExpanded || activeQuotes.size <= 3) activeQuotes else activeQuotes.take(2)
                        Column(
                            modifier = Modifier.fillMaxWidth(),
                            verticalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            visibleQuotes.forEachIndexed { idx, quoteText ->
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(8.dp))
                                        .background(colors.secondary.copy(alpha = 0.65f))
                                        .padding(start = 8.dp, end = 6.dp, top = 5.dp, bottom = 5.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .width(2.dp)
                                            .height(22.dp)
                                            .clip(CircleShape)
                                            .background(colors.brand.copy(alpha = 0.78f)),
                                    )
                                    Text(
                                        text = quoteText,
                                        color = colors.muted,
                                        fontSize = 12.sp,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    Box(
                                        modifier = Modifier
                                            .size(20.dp)
                                            .clip(CircleShape)
                                            .clickable { vm.removeQuote(idx) },
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Icon(
                                            imageVector = Icons.Rounded.Close,
                                            contentDescription = strings.close,
                                            tint = colors.muted,
                                            modifier = Modifier.size(13.dp),
                                        )
                                    }
                                }
                            }
                            if (activeQuotes.size > 3) {
                                Text(
                                    text = if (quotesExpanded) strings.collapseMessage else "+${activeQuotes.size - 2} ${strings.quotedContextLabel}",
                                    color = colors.brand,
                                    fontSize = 11.5.sp,
                                    fontWeight = FontWeight.Medium,
                                    modifier = Modifier
                                        .clip(RoundedCornerShape(6.dp))
                                        .clickable { quotesExpanded = !quotesExpanded }
                                        .padding(horizontal = 4.dp, vertical = 2.dp),
                                )
                            }
                        }
                    }

                    // Shell context warning if user typed `!` while attachments or quotes exist
                    AnimatedVisibility(
                        visible = shellBlockedByContext,
                        enter = panelEnter,
                        exit = panelExit,
                    ) {
                        Text(
                            text = strings.rawText("thread.composer.shell.removeContext"),
                            color = colors.warning,
                            fontSize = 11.5.sp,
                        )
                    }

                    // Rich Attachments strip (`84×84dp` image thumbnails + `176×54dp` file cards)
                    AnimatedVisibility(
                        visible = chat.draftAttachments.isNotEmpty(),
                        enter = panelEnter,
                        exit = panelExit,
                    ) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .horizontalScroll(rememberScrollState()),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            chat.draftAttachments.forEachIndexed { idx, att ->
                                if (att.isImage) {
                                    ImageAttachmentCard(
                                        attachment = att,
                                        removeDescription = strings.rawText("thread.composer.remove"),
                                        onPreview = { previewAttachment = att },
                                        onRemove = { vm.removeDraftAttachment(idx) },
                                    )
                                } else {
                                    FileAttachmentCard(
                                        attachment = att,
                                        removeDescription = strings.rawText("thread.composer.remove"),
                                        onRemove = { vm.removeDraftAttachment(idx) },
                                    )
                                }
                            }
                        }
                    }

                    // Width-adaptive multiline input + optional Expand/Collapse toggle
                    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
                        val placeholderText = when {
                            isTempDisconnected -> strings.temporaryDisconnectedPlaceholder
                            isHero && maxWidth >= 310.dp -> strings.chatPlaceholderFull
                            else -> strings.chatPlaceholder
                        }
                        val showExpandToggle = expandedEditor || lineCount >= 5 || tfv.text.length > 200
                        val maxInputHeight = if (expandedEditor) 360.dp else 220.dp

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            verticalAlignment = Alignment.Top,
                        ) {
                            Box(
                                modifier = Modifier
                                    .weight(1f)
                                    .heightIn(min = 26.dp, max = maxInputHeight),
                                contentAlignment = Alignment.CenterStart,
                            ) {
                                if (tfv.text.isEmpty()) {
                                    Text(
                                        text = placeholderText,
                                        color = colors.muted.copy(alpha = 0.78f),
                                        fontSize = 15.5.sp,
                                        maxLines = 2,
                                        overflow = TextOverflow.Ellipsis,
                                    )
                                }
                                BasicTextField(
                                    value = tfv,
                                    onValueChange = { next ->
                                        tfv = next
                                        if (next.text != chat.draftText) vm.setDraftText(next.text)
                                    },
                                    enabled = !isTempDisconnected,
                                    textStyle = TextStyle(
                                        color = colors.ink,
                                        fontSize = 15.5.sp,
                                        lineHeight = 22.sp,
                                    ),
                                    cursorBrush = SolidColor(
                                        if (colors.style != ThemeStyle.PLAIN) colors.brand else colors.ink,
                                    ),
                                    visualTransformation = syntaxTransformation,
                                    maxLines = if (expandedEditor) 16 else 9,
                                    onTextLayout = { layout -> lineCount = layout.lineCount },
                                    modifier = Modifier.fillMaxWidth(),
                                )
                            }

                            if (showExpandToggle) {
                                Box(
                                    modifier = Modifier
                                        .size(26.dp)
                                        .clip(CircleShape)
                                        .clickable { expandedEditor = !expandedEditor },
                                    contentAlignment = Alignment.Center,
                                ) {
                                    Icon(
                                        imageVector = if (expandedEditor) Icons.Rounded.CloseFullscreen else Icons.Rounded.OpenInFull,
                                        contentDescription = strings.rawText(
                                            if (expandedEditor) "thread.composer.collapseDraft" else "thread.composer.expandDraft",
                                        ),
                                        tint = colors.muted,
                                        modifier = Modifier.size(14.dp),
                                    )
                                }
                            }
                        }
                    }

                    // Bottom control row inside composer: 📎 on left; Context ring + Model pill + Send/Stop orb on right
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Box(
                            modifier = Modifier
                                .size(34.dp)
                                .clip(CircleShape)
                                .clickable(enabled = !isTempDisconnected) { multiFilePicker.launch("*/*") },
                            contentAlignment = Alignment.Center,
                        ) {
                            Icon(
                                imageVector = Icons.Rounded.AttachFile,
                                contentDescription = strings.attachFilesAria,
                                tint = colors.muted,
                                modifier = Modifier.size(19.dp),
                            )
                        }

                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                        ) {
                            // Context Usage Ring (`15dp` circular meter)
                            if (contextUsage != null && contextUsage.contextWindowTokens > 0L) {
                                ContextUsageMeterButton(
                                    usage = contextUsage,
                                    onClick = {
                                        vm.refreshContextInspection()
                                        showContextSheet = true
                                    },
                                )
                            }

                            // Model Pill with ProviderLogo + Preset Name
                            Row(
                                modifier = Modifier
                                    .height(32.dp)
                                    .clip(CircleShape)
                                    .background(
                                        if (modelNeedsSetup) colors.brand.copy(alpha = 0.14f)
                                        else colors.secondary.copy(alpha = 0.80f),
                                    )
                                    .border(
                                        width = 0.5.dp,
                                        color = if (modelNeedsSetup) colors.brand.copy(alpha = 0.45f)
                                        else Color.Transparent,
                                        shape = CircleShape,
                                    )
                                    .clickable { showModelSheet = true }
                                    .padding(
                                        start = if (resolvedProvider != null) 7.dp else 11.dp,
                                        end = 11.dp,
                                    ),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                if (resolvedProvider != null) {
                                    ProviderLogo(
                                        providerName = resolvedProvider,
                                        size = 17.dp,
                                    )
                                }
                                Text(
                                    text = modelLabel,
                                    color = if (modelNeedsSetup) colors.brand else colors.ink.copy(alpha = 0.90f),
                                    fontSize = 12.5.sp,
                                    fontWeight = if (modelNeedsSetup) FontWeight.Medium else FontWeight.Normal,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                    modifier = Modifier.widthIn(max = 132.dp),
                                )
                            }

                            // When streaming AND user typed follow-up guidance, smoothly reveal compact Stop beside Queue-Send
                            AnimatedVisibility(
                                visible = isRunning && canSend,
                                enter = fadeIn(tween(160)) +
                                    scaleIn(initialScale = 0.72f, animationSpec = tween(180, easing = CubicBezierEasing(0.2f, 0.8f, 0.2f, 1f))) +
                                    expandHorizontally(tween(180, easing = paletteEase)),
                                exit = fadeOut(tween(120)) +
                                    scaleOut(targetScale = 0.72f, animationSpec = tween(140)) +
                                    shrinkHorizontally(tween(140)),
                            ) {
                                OrbitingStopButton(
                                    isOffline = isOffline,
                                    contentDescription = strings.stopResponseAria,
                                    onClick = { vm.stopActiveTurn() },
                                    size = 34.dp,
                                )
                            }

                            // Primary Action Orb: smooth morph between Stop (orbiting ring), Shell (`!`), and Send (`↑`)
                            val actionMode = when {
                                isRunning && !canSend -> ComposerActionMode.STOP
                                isShellCommand -> ComposerActionMode.SHELL
                                else -> ComposerActionMode.SEND
                            }
                            val actionEnabled = actionMode == ComposerActionMode.STOP || canSend
                            val targetBgColor = when {
                                actionMode == ComposerActionMode.STOP -> colors.primaryButton
                                !canSend -> colors.secondary
                                isOffline -> colors.warning.copy(alpha = 0.88f)
                                actionMode == ComposerActionMode.SHELL -> colors.brand
                                else -> colors.primaryButton
                            }
                            val targetFgColor = when {
                                actionMode == ComposerActionMode.STOP -> colors.onPrimaryButton
                                !canSend -> colors.muted.copy(alpha = 0.65f)
                                actionMode == ComposerActionMode.SHELL || isOffline -> Color.White
                                else -> colors.onPrimaryButton
                            }
                            val bgColor by animateColorAsState(
                                targetValue = targetBgColor,
                                animationSpec = tween(160, easing = FastOutSlowInEasing),
                                label = "composer_action_bg",
                            )
                            val fgColor by animateColorAsState(
                                targetValue = targetFgColor,
                                animationSpec = tween(160, easing = FastOutSlowInEasing),
                                label = "composer_action_fg",
                            )
                            val actionInteraction = remember { MutableInteractionSource() }
                            val actionPressed by actionInteraction.collectIsPressedAsState()
                            val actionPressScale by animateFloatAsState(
                                targetValue = if (actionPressed && actionEnabled) 0.92f else 1f,
                                animationSpec = tween(120, easing = FastOutSlowInEasing),
                                label = "composer_action_press",
                            )

                            Box(
                                modifier = Modifier
                                    .size(36.dp)
                                    .scale(actionPressScale)
                                    .clip(CircleShape)
                                    .background(bgColor)
                                    .clickable(
                                        enabled = actionEnabled,
                                        interactionSource = actionInteraction,
                                        indication = null,
                                    ) {
                                        if (actionMode == ComposerActionMode.STOP) vm.stopActiveTurn()
                                        else dispatchSend()
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                val morphEase = CubicBezierEasing(0.2f, 0.8f, 0.2f, 1f)
                                AnimatedContent(
                                    targetState = actionMode,
                                    contentAlignment = Alignment.Center,
                                    modifier = Modifier.fillMaxSize(),
                                    transitionSpec = {
                                        val enter = fadeIn(tween(140, easing = FastOutSlowInEasing)) +
                                            scaleIn(initialScale = 0.72f, animationSpec = tween(180, easing = morphEase))
                                        val exit = if (initialState == ComposerActionMode.SEND && targetState == ComposerActionMode.STOP) {
                                            fadeOut(tween(140, easing = FastOutSlowInEasing)) +
                                                scaleOut(targetScale = 0.80f, animationSpec = tween(160, easing = morphEase)) +
                                                slideOutVertically(tween(160, easing = morphEase)) { -it / 5 }
                                        } else {
                                            fadeOut(tween(140, easing = FastOutSlowInEasing)) +
                                                scaleOut(targetScale = 0.72f, animationSpec = tween(160, easing = morphEase))
                                        }
                                        enter.togetherWith(exit)
                                    },
                                    label = "composer_action_morph",
                                ) { mode ->
                                    Box(
                                        modifier = Modifier.fillMaxSize(),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        when (mode) {
                                            ComposerActionMode.STOP -> {
                                                OrbitingStopGlyph(
                                                    isOffline = isOffline,
                                                    fgColor = fgColor,
                                                    contentDescription = strings.stopResponseAria,
                                                )
                                            }
                                            ComposerActionMode.SHELL -> {
                                                Icon(
                                                    imageVector = Icons.Rounded.Terminal,
                                                    contentDescription = strings.rawText("thread.composer.shell.run"),
                                                    tint = fgColor,
                                                    modifier = Modifier.size(18.dp),
                                                )
                                            }
                                            ComposerActionMode.SEND -> {
                                                Icon(
                                                    imageVector = Icons.Rounded.ArrowUpward,
                                                    contentDescription = strings.sendMessageAria,
                                                    tint = fgColor,
                                                    modifier = Modifier.size(18.dp),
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

            // Borderless Meta Footer BELOW the composer card (separate Workspace picker + Access mode)
            if (showMetaFooter && !chat.isTemporary) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 10.dp, vertical = 7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    val canPickProject = !chat.projectLocked && !chat.isChannel
                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .then(
                                if (canPickProject) Modifier.clickable {
                                    val initialPath = currentScope?.projectPath
                                        ?: uiState.workspaces?.defaultScope?.projectPath
                                        ?: uiState.workspaces?.locations?.home
                                        ?: ""
                                    if (uiState.workspaces?.controls?.canBrowseDirectories == true && initialPath.isNotBlank()) {
                                        vm.browseWorkspaceDirectory(initialPath)
                                    }
                                    showProjectDialog = true
                                } else Modifier,
                            )
                            .padding(horizontal = 4.dp, vertical = 3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(5.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.Folder,
                            contentDescription = strings.rawText("thread.composer.workspace.projectAria"),
                            tint = colors.muted.copy(alpha = if (canPickProject) 1f else 0.72f),
                            modifier = Modifier.size(15.dp),
                        )
                        Text(
                            text = scopeLabel,
                            color = colors.muted.copy(alpha = if (canPickProject) 1f else 0.78f),
                            fontSize = 13.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.widthIn(max = 152.dp),
                        )
                        if (canPickProject) {
                            Icon(
                                imageVector = Icons.Rounded.KeyboardArrowDown,
                                contentDescription = null,
                                tint = colors.muted.copy(alpha = 0.72f),
                                modifier = Modifier.size(15.dp),
                            )
                        }
                    }

                    Row(
                        modifier = Modifier
                            .clip(RoundedCornerShape(8.dp))
                            .clickable(enabled = !chat.isChannel) { showAccessSheet = true }
                            .padding(horizontal = 4.dp, vertical = 3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                    ) {
                        Icon(
                            imageVector = if (isFullAccess) Icons.Outlined.LockOpen else Icons.Outlined.Lock,
                            contentDescription = strings.rawText("thread.composer.workspace.accessAria"),
                            tint = if (isFullAccess) colors.brand else colors.muted,
                            modifier = Modifier.size(14.dp),
                        )
                        Text(
                            text = if (isFullAccess) strings.fullAccess else strings.workspaceScope,
                            color = if (isFullAccess) colors.brand else colors.muted,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Normal,
                        )
                        if (!chat.isChannel) {
                            Icon(
                                imageVector = Icons.Rounded.ChevronRight,
                                contentDescription = null,
                                tint = if (isFullAccess) colors.brand.copy(alpha = 0.78f) else colors.muted.copy(alpha = 0.72f),
                                modifier = Modifier.size(14.dp),
                            )
                        }
                    }
                }
            }
        }
    }

    // ==================== Model Selector + Thinking Effort & Codex Fast Sheet ====================
    if (showModelSheet) {
        val providers = remember(settings) { settings?.parsedProviders().orEmpty() }
        val activeProviderMeta = remember(activePreset, providers) {
            activePreset?.let { p ->
                providers.firstOrNull { it.name == p.provider || it.name == p.effectiveProvider }
            }
        }
        val thinkingLevels = remember(activePreset) {
            activePreset?.reasoningEffortValues?.takeIf { it.isNotEmpty() } ?: emptyList()
        }
        val showCodexFast = remember(activePreset, activeProviderMeta) {
            activeProviderMeta?.codexFastModeSupported == true ||
                activePreset?.codexFastMode != null ||
                activePreset?.provider?.contains("codex", ignoreCase = true) == true
        }
        val currentEffort = uiState.preferences.reasoningEffort ?: activePreset?.reasoningEffort ?: "auto"

        ModalBottomSheet(
            onDismissRequest = { showModelSheet = false },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 18.dp)
                    .padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = strings.switchModelLabel,
                        color = colors.ink,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    TextButton(
                        onClick = {
                            showModelSheet = false
                            vm.openSettings(SettingsSubpage.MODELS)
                        },
                        contentPadding = PaddingValues(horizontal = 8.dp, vertical = 2.dp),
                    ) {
                        Text(strings.manageModels, color = colors.brand, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                    }
                }

                // Thinking / Reasoning Effort control rail
                if (thinkingLevels.isNotEmpty()) {
                    val railOptions = remember(thinkingLevels) {
                        val seen = LinkedHashSet<String>()
                        val out = mutableListOf<String>()
                        for (raw in listOf("auto") + thinkingLevels) {
                            val norm = when (raw.trim().lowercase()) {
                                "", "default", "auto" -> "auto"
                                "off", "disabled", "disable", "none" -> "none"
                                else -> raw.trim().lowercase()
                            }
                            if (seen.add(norm)) out.add(if (norm == "auto") "auto" else raw)
                        }
                        out
                    }
                    SurfaceGroup(cornerRadius = 16.dp) {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(14.dp),
                            verticalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Row(
                                modifier = Modifier.fillMaxWidth(),
                                horizontalArrangement = Arrangement.SpaceBetween,
                                verticalAlignment = Alignment.CenterVertically,
                            ) {
                                Text(
                                    text = strings.thinkingModeTitle,
                                    color = colors.ink,
                                    fontSize = 13.5.sp,
                                    fontWeight = FontWeight.SemiBold,
                                )
                                Text(
                                    text = strings.thinkingOptionName(currentEffort),
                                    color = colors.brand,
                                    fontSize = 12.5.sp,
                                    fontWeight = FontWeight.Medium,
                                )
                            }
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .horizontalScroll(rememberScrollState()),
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                railOptions.forEach { level ->
                                    val label = strings.thinkingOptionShort(level)
                                    FilterPill(
                                        label = label,
                                        selected = currentEffort.equals(level, ignoreCase = true),
                                        onClick = { vm.setReasoningEffort(if (level == "auto") null else level) },
                                    )
                                }
                            }
                            val helpText = strings.thinkingOptionHelp(currentEffort)
                            if (helpText.isNotBlank()) {
                                Text(
                                    text = helpText,
                                    color = colors.muted,
                                    fontSize = 12.sp,
                                )
                            }
                        }
                    }
                }

                // Codex Fast Mode toggle
                if (showCodexFast) {
                    SurfaceGroup(cornerRadius = 16.dp) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(horizontal = 14.dp, vertical = 12.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Icon(
                                    imageVector = Icons.Rounded.Bolt,
                                    contentDescription = null,
                                    tint = colors.brand,
                                    modifier = Modifier.size(18.dp),
                                )
                                Text(
                                    text = strings.codexFastLabel,
                                    color = colors.ink,
                                    fontSize = 14.sp,
                                    fontWeight = FontWeight.Medium,
                                )
                            }
                            WebSwitch(
                                checked = uiState.preferences.codexFastMode,
                                onCheckedChange = { vm.setCodexFastMode(it) },
                            )
                        }
                    }
                }

                if (orderedPresets.isEmpty()) {
                    QuietEmptyState(
                        title = strings.modelPresets,
                        action = {
                            Button(
                                onClick = {
                                    showModelSheet = false
                                    vm.openSettings(SettingsSubpage.MODELS)
                                },
                                shape = CircleShape,
                            ) {
                                Text(strings.setModelLabel)
                            }
                        },
                    )
                } else {
                    SurfaceGroup(cornerRadius = 18.dp) {
                        orderedPresets.forEachIndexed { idx, preset ->
                            if (idx > 0) GroupHairline()
                            val selected = preset.name == activePreset?.name ||
                                (activePreset == null && preset.model == chat.selectedModel)
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        vm.selectModelPreset(preset.name, preset.model)
                                        showModelSheet = false
                                    }
                                    .padding(horizontal = 14.dp, vertical = 13.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                ProviderLogo(
                                    providerName = preset.effectiveProvider.ifBlank { inferProviderFromModelName(preset.model).orEmpty() },
                                    size = 28.dp,
                                )
                                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(
                                            text = preset.name,
                                            color = colors.ink,
                                            fontSize = 14.sp,
                                            fontWeight = FontWeight.Medium,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f, fill = false),
                                        )
                                        if (preset.isDefault) {
                                            ToneBadge(label = strings.modelPrimaryBadge, tone = BadgeTone.NEUTRAL)
                                        }
                                    }
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Text(
                                            text = "${preset.effectiveProvider.ifBlank { preset.provider }} · ${preset.model}",
                                            color = colors.muted,
                                            fontSize = 11.5.sp,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                            modifier = Modifier.weight(1f, fill = false),
                                        )
                                        if (preset.supportsImages) {
                                            Icon(
                                                imageVector = Icons.Outlined.Image,
                                                contentDescription = strings.modelImageInput,
                                                tint = colors.muted,
                                                modifier = Modifier.size(13.dp),
                                            )
                                        }
                                        if (preset.reasoningEffortValues.isNotEmpty()) {
                                            Icon(
                                                imageVector = Icons.Outlined.Psychology,
                                                contentDescription = strings.modelReasoningEffort,
                                                tint = colors.muted,
                                                modifier = Modifier.size(13.dp),
                                            )
                                        }
                                    }
                                }
                                if (selected) {
                                    Icon(Icons.Rounded.Check, null, tint = colors.ink, modifier = Modifier.size(18.dp))
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    // ==================== Workspace Access Mode Sheet (`restricted` vs `full`) ====================
    if (showAccessSheet) {
        ModalBottomSheet(
            onDismissRequest = { showAccessSheet = false },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp)
                    .padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Text(
                    text = strings.rawText("thread.composer.workspace.accessAria"),
                    color = colors.ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                SurfaceGroup(cornerRadius = 18.dp) {
                    WorkspaceAccessOptionRow(
                        icon = Icons.Outlined.Lock,
                        tint = colors.ink,
                        title = strings.workspaceScope,
                        description = strings.workspaceDefaultDesc,
                        selected = !isFullAccess,
                        onClick = {
                            vm.setChatWorkspaceScope(
                                WorkspaceScopePayload(
                                    projectPath = currentScope?.projectPath,
                                    projectName = currentScope?.projectName,
                                    accessMode = WorkspaceScopePayload.ACCESS_MODE_RESTRICTED,
                                ),
                            )
                            showAccessSheet = false
                        },
                    )
                    GroupHairline()
                    WorkspaceAccessOptionRow(
                        icon = Icons.Outlined.LockOpen,
                        tint = colors.brand,
                        title = strings.fullAccess,
                        description = strings.workspaceFullDesc,
                        selected = isFullAccess,
                        onClick = {
                            vm.setChatWorkspaceScope(
                                WorkspaceScopePayload(
                                    projectPath = currentScope?.projectPath,
                                    projectName = currentScope?.projectName,
                                    accessMode = WorkspaceScopePayload.ACCESS_MODE_FULL,
                                ),
                            )
                            showAccessSheet = false
                        },
                    )
                }
            }
        }
    }

    // ==================== Live Host Workspace Directory Browser Dialog ====================
    if (showProjectDialog) {
        WorkspaceProjectPickerDialog(
            uiState = uiState,
            vm = vm,
            currentScope = currentScope,
            onDismiss = { showProjectDialog = false },
        )
    }

    // ==================== Context Usage Inspector Sheet ====================
    if (showContextSheet && contextUsage != null) {
        ContextInspectorSheet(
            usage = contextUsage,
            inspection = chat.contextInspection,
            onOpenFile = { path ->
                showContextSheet = false
                vm.openFilePreview(path)
            },
            onDismiss = { showContextSheet = false },
        )
    }

    // ==================== Image Attachment Preview Dialog ====================
    previewAttachment?.let { att ->
        val bmp = remember(att.bytes) { decodeAttachmentBitmap(att.bytes, maxDim = 1280) }
        Dialog(onDismissRequest = { previewAttachment = null }) {
            SurfaceGroup(cornerRadius = 20.dp) {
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
                            text = att.name,
                            color = colors.ink,
                            fontSize = 14.sp,
                            fontWeight = FontWeight.Medium,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        IconButton(onClick = { previewAttachment = null }, modifier = Modifier.size(28.dp)) {
                            Icon(Icons.Rounded.Close, contentDescription = strings.close, tint = colors.muted, modifier = Modifier.size(18.dp))
                        }
                    }
                    if (bmp != null) {
                        Image(
                            bitmap = bmp,
                            contentDescription = att.name,
                            contentScale = ContentScale.Fit,
                            modifier = Modifier
                                .fillMaxWidth()
                                .heightIn(max = 380.dp)
                                .clip(RoundedCornerShape(12.dp)),
                        )
                    }
                    Text(
                        text = formatFileBytes(att.sizeBytes),
                        color = colors.muted,
                        fontSize = 12.sp,
                    )
                }
            }
        }
    }
}

// ==================== Sub-Components ====================

@Composable
private fun PaletteGroupHeader(title: String) {
    val colors = NanobotTheme.colors
    Text(
        text = title,
        color = colors.muted,
        fontSize = 11.5.sp,
        fontWeight = FontWeight.SemiBold,
        modifier = Modifier.padding(horizontal = 14.dp, vertical = 5.dp),
    )
}

@Composable
private fun SkillPaletteRow(
    skill: SkillSummaryWire,
    accent: Color,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 6.dp, vertical = 1.dp)
            .clip(RoundedCornerShape(10.dp))
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 9.dp),
        horizontalArrangement = Arrangement.spacedBy(10.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = "$${skill.name}",
            color = accent,
            fontSize = 13.sp,
            fontFamily = FontFamily.Monospace,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
        )
        Text(
            text = skill.description,
            color = colors.muted,
            fontSize = 12.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
    }
}

@Composable
private fun OrbitingStopButton(
    isOffline: Boolean,
    contentDescription: String,
    onClick: () -> Unit,
    size: androidx.compose.ui.unit.Dp = 36.dp,
) {
    val colors = NanobotTheme.colors
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    val pressScale by animateFloatAsState(
        targetValue = if (pressed) 0.92f else 1f,
        animationSpec = tween(120, easing = FastOutSlowInEasing),
        label = "stop_btn_press",
    )

    Box(
        modifier = Modifier
            .size(size)
            .scale(pressScale)
            .clip(CircleShape)
            .background(colors.primaryButton)
            .clickable(
                interactionSource = interactionSource,
                indication = null,
                onClick = onClick,
            ),
        contentAlignment = Alignment.Center,
    ) {
        OrbitingStopGlyph(
            isOffline = isOffline,
            fgColor = colors.onPrimaryButton,
            contentDescription = contentDescription,
        )
    }
}

@Composable
private fun OrbitingStopGlyph(
    isOffline: Boolean,
    fgColor: Color,
    contentDescription: String,
) {
    val colors = NanobotTheme.colors
    val infinite = rememberInfiniteTransition(label = "stop_orbit")
    val sweepAngleState = infinite.animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 1400, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "orbit_rotation",
    )
    val ringColor by animateColorAsState(
        targetValue = if (isOffline) colors.warning else fgColor.copy(alpha = 0.85f),
        animationSpec = tween(220),
        label = "orbit_ring_color",
    )

    Box(
        modifier = Modifier.fillMaxSize(),
        contentAlignment = Alignment.Center,
    ) {
        Canvas(modifier = Modifier.fillMaxSize()) {
            val stroke = 2.dp.toPx()
            val inset = stroke * 1.1f
            drawArc(
                color = ringColor.copy(alpha = 0.22f),
                startAngle = 0f,
                sweepAngle = 360f,
                useCenter = false,
                topLeft = Offset(inset, inset),
                size = Size(this.size.width - inset * 2f, this.size.height - inset * 2f),
                style = Stroke(width = stroke),
            )
            drawArc(
                color = ringColor,
                startAngle = sweepAngleState.value,
                sweepAngle = 112f,
                useCenter = false,
                topLeft = Offset(inset, inset),
                size = Size(this.size.width - inset * 2f, this.size.height - inset * 2f),
                style = Stroke(width = stroke, cap = StrokeCap.Round),
            )
        }
        Box(
            modifier = Modifier
                .size(11.dp)
                .clip(RoundedCornerShape(2.5.dp))
                .background(fgColor),
        )
        Icon(
            imageVector = Icons.Rounded.Stop,
            contentDescription = contentDescription,
            tint = Color.Transparent,
            modifier = Modifier.size(1.dp),
        )
    }
}

@Composable
private fun ContextUsageMeterButton(
    usage: ContextUsageSummary,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val pct = usage.fillPercent.coerceIn(0, 100)
    val animatedFill by animateFloatAsState(
        targetValue = usage.fillRatio.coerceIn(0f, 1f),
        animationSpec = tween(380, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)),
        label = "context_ring_fill",
    )
    val arcColor by animateColorAsState(
        targetValue = when {
            pct >= 90 -> colors.danger
            pct >= 75 -> colors.warning
            else -> colors.muted
        },
        animationSpec = tween(260),
        label = "context_ring_color",
    )

    Row(
        modifier = Modifier
            .height(30.dp)
            .clip(CircleShape)
            .clickable(onClick = onClick)
            .padding(horizontal = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Canvas(modifier = Modifier.size(15.dp)) {
            val stroke = 2.dp.toPx()
            val inset = stroke * 0.5f
            val sz = Size(size.width - stroke, size.height - stroke)
            drawArc(
                color = colors.hairline.copy(alpha = 0.7f),
                startAngle = -90f,
                sweepAngle = 360f,
                useCenter = false,
                topLeft = Offset(inset, inset),
                size = sz,
                style = Stroke(width = stroke),
            )
            drawArc(
                color = arcColor,
                startAngle = -90f,
                sweepAngle = (animatedFill * 360f).coerceIn(8f, 360f),
                useCenter = false,
                topLeft = Offset(inset, inset),
                size = sz,
                style = Stroke(width = stroke, cap = StrokeCap.Round),
            )
        }
        Text(
            text = "$pct%",
            color = arcColor,
            fontSize = 11.5.sp,
            fontFamily = FontFamily.Monospace,
            fontWeight = if (pct >= 75) FontWeight.SemiBold else FontWeight.Normal,
        )
        Icon(
            imageVector = Icons.Outlined.Info,
            contentDescription = strings.contextTooltip(pct),
            tint = Color.Transparent,
            modifier = Modifier.size(1.dp),
        )
    }
}

@Composable
private fun ImageAttachmentCard(
    attachment: DraftAttachment,
    removeDescription: String,
    onPreview: () -> Unit,
    onRemove: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val thumb = remember(attachment.bytes) { decodeAttachmentBitmap(attachment.bytes, maxDim = 280) }
    Box(
        modifier = Modifier
            .size(84.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(colors.secondary)
            .border(0.5.dp, colors.hairline.copy(alpha = 0.65f), RoundedCornerShape(12.dp))
            .clickable(onClick = onPreview),
    ) {
        if (thumb != null) {
            Image(
                bitmap = thumb,
                contentDescription = attachment.name,
                contentScale = ContentScale.Crop,
                modifier = Modifier.fillMaxSize(),
            )
        } else {
            Icon(
                imageVector = Icons.Outlined.Image,
                contentDescription = attachment.name,
                tint = colors.muted,
                modifier = Modifier.align(Alignment.Center).size(24.dp),
            )
        }
        Box(
            modifier = Modifier
                .align(Alignment.TopEnd)
                .padding(5.dp)
                .size(20.dp)
                .clip(CircleShape)
                .background(Color.Black.copy(alpha = 0.68f))
                .clickable(onClick = onRemove),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = Icons.Rounded.Close,
                contentDescription = removeDescription,
                tint = Color.White,
                modifier = Modifier.size(12.dp),
            )
        }
    }
}

@Composable
private fun FileAttachmentCard(
    attachment: DraftAttachment,
    removeDescription: String,
    onRemove: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val ext = remember(attachment.name) {
        attachment.name.substringAfterLast('.', "").uppercase(Locale.ROOT).take(4).ifBlank { "FILE" }
    }
    Row(
        modifier = Modifier
            .width(176.dp)
            .height(54.dp)
            .clip(RoundedCornerShape(12.dp))
            .background(colors.secondary)
            .border(0.5.dp, colors.hairline.copy(alpha = 0.65f), RoundedCornerShape(12.dp))
            .padding(horizontal = 9.dp, vertical = 7.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Box(
            modifier = Modifier
                .size(34.dp)
                .clip(RoundedCornerShape(8.dp))
                .background(colors.inset),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = ext,
                color = colors.muted,
                fontSize = 10.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
            )
        }
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = attachment.name,
                color = colors.ink,
                fontSize = 12.sp,
                fontWeight = FontWeight.Medium,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            Text(
                text = formatFileBytes(attachment.sizeBytes),
                color = colors.muted,
                fontSize = 11.sp,
                maxLines = 1,
            )
        }
        Box(
            modifier = Modifier
                .size(20.dp)
                .clip(CircleShape)
                .clickable(onClick = onRemove),
            contentAlignment = Alignment.Center,
        ) {
            Icon(
                imageVector = Icons.Rounded.Close,
                contentDescription = removeDescription,
                tint = colors.muted,
                modifier = Modifier.size(13.dp),
            )
        }
    }
}

@Composable
private fun WorkspaceAccessOptionRow(
    icon: ImageVector,
    tint: Color,
    title: String,
    description: String,
    selected: Boolean,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.Top,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = tint,
            modifier = Modifier.padding(top = 2.dp).size(18.dp),
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                text = title,
                color = if (selected) tint else colors.ink,
                fontSize = 14.5.sp,
                fontWeight = FontWeight.Medium,
            )
            Text(
                text = description,
                color = colors.muted,
                fontSize = 12.5.sp,
                lineHeight = 17.sp,
            )
        }
        if (selected) {
            Icon(
                imageVector = Icons.Rounded.Check,
                contentDescription = null,
                tint = tint,
                modifier = Modifier.padding(top = 2.dp).size(18.dp),
            )
        }
    }
}

@Composable
private fun WorkspaceProjectPickerDialog(
    uiState: AppUiState,
    vm: AppViewModel,
    currentScope: WorkspaceScopePayload?,
    onDismiss: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val ws = uiState.workspaces
    val browser = uiState.workspaceBrowser
    val canBrowse = ws?.controls?.canBrowseDirectories == true
    val canResolve = ws?.controls?.canResolveProject == true
    val canFav = ws?.controls?.canManageFavorites == true

    var filterQuery by remember { mutableStateOf("") }
    var showHidden by remember { mutableStateOf(false) }
    var editingPath by remember { mutableStateOf(false) }
    var manualPath by remember { mutableStateOf(browser?.path ?: currentScope?.projectPath.orEmpty()) }

    val activeBrowsePath = browser?.path?.takeIf { it.isNotBlank() }
        ?: currentScope?.projectPath
        ?: ws?.defaultScope?.projectPath
        ?: ws?.locations?.home
        ?: ""
    val favoritePaths = remember(ws?.favoriteProjects) {
        ws?.favoriteProjects?.map { it.path }?.toSet().orEmpty()
    }
    val accessMode = currentScope?.normalizedAccessMode ?: WorkspaceScopePayload.ACCESS_MODE_RESTRICTED

    LaunchedEffect(activeBrowsePath, filterQuery, showHidden) {
        if (canBrowse && activeBrowsePath.isNotBlank()) {
            kotlinx.coroutines.delay(180)
            vm.browseWorkspaceDirectory(activeBrowsePath, filterQuery, showHidden)
        }
    }

    fun applyFolder(path: String, name: String) {
        vm.setChatWorkspaceScope(
            WorkspaceScopePayload(
                projectPath = path,
                projectName = name.ifBlank { path.trimEnd('/', '\\').substringAfterLast('/').substringAfterLast('\\') },
                accessMode = accessMode,
            ),
        )
        onDismiss()
    }

    Dialog(
        onDismissRequest = onDismiss,
        properties = DialogProperties(usePlatformDefaultWidth = false),
    ) {
        SurfaceGroup(
            cornerRadius = 24.dp,
            bordered = true,
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 16.dp, vertical = 24.dp)
                .heightIn(min = 360.dp, max = 620.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(16.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = strings.workspaceDirectoryTitle,
                        color = colors.ink,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    IconButton(onClick = onDismiss, modifier = Modifier.size(30.dp)) {
                        Icon(Icons.Rounded.Close, contentDescription = strings.close, tint = colors.muted, modifier = Modifier.size(18.dp))
                    }
                }

                // Shortcuts row (Home, Desktop, Drives, Manual path edit)
                if (canBrowse || canResolve) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .horizontalScroll(rememberScrollState()),
                        horizontalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        val homePath = ws?.locations?.home?.takeIf { it.isNotBlank() }
                        if (homePath != null && canBrowse) {
                            FilterPill(
                                label = strings.rawText("workspace.picker.homeDirectory"),
                                selected = activeBrowsePath == homePath,
                                onClick = { vm.browseWorkspaceDirectory(homePath, filterQuery, showHidden) },
                            )
                        }
                        val desktopPath = ws?.locations?.desktop?.takeIf { it.isNotBlank() }
                        if (desktopPath != null && canBrowse) {
                            FilterPill(
                                label = strings.rawText("workspace.picker.desktop"),
                                selected = activeBrowsePath == desktopPath,
                                onClick = { vm.browseWorkspaceDirectory(desktopPath, filterQuery, showHidden) },
                            )
                        }
                        if (canBrowse) {
                            FilterPill(
                                label = strings.workspaceShowHidden,
                                selected = showHidden,
                                onClick = { showHidden = !showHidden },
                            )
                        }
                        if (canResolve) {
                            FilterPill(
                                label = strings.rawText("workspace.picker.editPath"),
                                selected = editingPath,
                                onClick = {
                                    manualPath = activeBrowsePath
                                    editingPath = !editingPath
                                },
                            )
                        }
                    }
                }

                // Optional manual path resolver bar
                if (editingPath && canResolve) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        OutlinedTextField(
                            value = manualPath,
                            onValueChange = { manualPath = it },
                            singleLine = true,
                            modifier = Modifier.weight(1f),
                            textStyle = TextStyle(fontSize = 13.sp, fontFamily = FontFamily.Monospace),
                        )
                        Button(
                            onClick = {
                                vm.resolveAndSelectWorkspacePath(manualPath) {
                                    onDismiss()
                                }
                            },
                            shape = CircleShape,
                            contentPadding = PaddingValues(horizontal = 14.dp, vertical = 8.dp),
                        ) {
                            Text(strings.confirm, fontSize = 13.sp)
                        }
                    }
                }

                // Current path bar + up button + filter
                if (canBrowse && activeBrowsePath.isNotBlank()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(10.dp))
                            .background(colors.inset)
                            .padding(horizontal = 10.dp, vertical = 7.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        val parent = browser?.parent?.takeIf { it.isNotBlank() }
                        if (parent != null) {
                            Box(
                                modifier = Modifier
                                    .size(24.dp)
                                    .clip(CircleShape)
                                    .clickable { vm.browseWorkspaceDirectory(parent, "", showHidden) },
                                contentAlignment = Alignment.Center,
                            ) {
                                Icon(
                                    imageVector = Icons.AutoMirrored.Rounded.ArrowBack,
                                    contentDescription = strings.back,
                                    tint = colors.ink,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                        Text(
                            text = activeBrowsePath,
                            color = colors.ink,
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        if (canFav) {
                            val isFav = activeBrowsePath in favoritePaths
                            Icon(
                                imageVector = if (isFav) Icons.Rounded.Star else Icons.Outlined.StarBorder,
                                contentDescription = null,
                                tint = if (isFav) colors.brand else colors.muted,
                                modifier = Modifier
                                    .size(18.dp)
                                    .clickable { vm.toggleWorkspaceFavorite(activeBrowsePath, !isFav) },
                            )
                        }
                    }

                    WebSearchField(
                        value = filterQuery,
                        onValueChange = { filterQuery = it },
                        placeholder = strings.workspaceFilterHint,
                    )
                }

                // Main directory / favorites / recents list
                LazyColumn(
                    modifier = Modifier.weight(1f),
                    verticalArrangement = Arrangement.spacedBy(2.dp),
                ) {
                    if (canBrowse) {
                        if (uiState.workspaceBrowserLoading && browser == null) {
                            item { QuietEmptyState(title = strings.loading) }
                        } else if (browser != null && browser.entries.isNotEmpty()) {
                            items(browser.entries, key = { it.path }) { entry ->
                                val isFav = entry.path in favoritePaths
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(10.dp))
                                        .clickable {
                                            filterQuery = ""
                                            vm.browseWorkspaceDirectory(entry.path, "", showHidden)
                                        }
                                        .padding(horizontal = 10.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Icon(Icons.Outlined.Folder, null, tint = colors.muted, modifier = Modifier.size(17.dp))
                                    Text(
                                        text = entry.name,
                                        color = colors.ink,
                                        fontSize = 13.5.sp,
                                        maxLines = 1,
                                        overflow = TextOverflow.Ellipsis,
                                        modifier = Modifier.weight(1f),
                                    )
                                    if (canFav) {
                                        Icon(
                                            imageVector = if (isFav) Icons.Rounded.Star else Icons.Outlined.StarBorder,
                                            contentDescription = null,
                                            tint = if (isFav) colors.brand else colors.muted.copy(alpha = 0.65f),
                                            modifier = Modifier
                                                .size(17.dp)
                                                .clickable { vm.toggleWorkspaceFavorite(entry.path, !isFav) },
                                        )
                                    }
                                    Icon(Icons.Rounded.ChevronRight, null, tint = colors.muted.copy(alpha = 0.6f), modifier = Modifier.size(16.dp))
                                }
                            }
                        } else if (browser != null) {
                            item { QuietEmptyState(title = strings.workspaceEmptyDir) }
                        }
                    }

                    val favorites = ws?.favoriteProjects.orEmpty()
                    if (favorites.isNotEmpty()) {
                        item { SectionHeading(title = strings.workspaceFavoritesTitle) }
                        items(favorites, key = { "fav_${it.path}" }) { proj ->
                            ProjectQuickRow(
                                project = proj,
                                selected = proj.path == currentScope?.projectPath,
                                isFavorite = true,
                                canToggleFav = canFav && !proj.fixed,
                                onToggleFav = { vm.toggleWorkspaceFavorite(proj.path, false) },
                                onClick = { applyFolder(proj.path, proj.name) },
                            )
                        }
                    }

                    val recents = ws?.recentProjects.orEmpty().filterNot { it.path in favoritePaths }
                    if (recents.isNotEmpty()) {
                        item { SectionHeading(title = strings.workspaceRecentTitle) }
                        items(recents, key = { "rec_${it.path}" }) { proj ->
                            ProjectQuickRow(
                                project = proj,
                                selected = proj.path == currentScope?.projectPath,
                                isFavorite = false,
                                canToggleFav = canFav,
                                onToggleFav = { vm.toggleWorkspaceFavorite(proj.path, true) },
                                onClick = { applyFolder(proj.path, proj.name) },
                            )
                        }
                    }
                }

                // Bottom action row when browsing a live host directory
                if (canBrowse && activeBrowsePath.isNotBlank()) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.End,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        TextButton(onClick = onDismiss) {
                            Text(strings.cancel, color = colors.muted)
                        }
                        Spacer(modifier = Modifier.width(8.dp))
                        Button(
                            onClick = {
                                val leaf = activeBrowsePath.trimEnd('/', '\\')
                                    .substringAfterLast('/')
                                    .substringAfterLast('\\')
                                    .ifBlank { activeBrowsePath }
                                applyFolder(activeBrowsePath, leaf)
                            },
                            shape = CircleShape,
                        ) {
                            Text(strings.confirm)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun ProjectQuickRow(
    project: ProjectDirectoryWire,
    selected: Boolean,
    isFavorite: Boolean,
    canToggleFav: Boolean,
    onToggleFav: () -> Unit,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(10.dp))
            .background(if (selected) colors.secondary.copy(alpha = 0.7f) else Color.Transparent)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp, vertical = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Icon(Icons.Outlined.Folder, null, tint = colors.muted, modifier = Modifier.size(17.dp))
        Column(modifier = Modifier.weight(1f)) {
            Text(project.name, color = colors.ink, fontSize = 13.5.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
            Text(project.path, color = colors.muted, fontSize = 11.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
        }
        if (canToggleFav) {
            Icon(
                imageVector = if (isFavorite) Icons.Rounded.Star else Icons.Outlined.StarBorder,
                contentDescription = null,
                tint = if (isFavorite) colors.brand else colors.muted.copy(alpha = 0.65f),
                modifier = Modifier
                    .size(17.dp)
                    .clickable(onClick = onToggleFav),
            )
        }
        if (selected) {
            Icon(Icons.Rounded.Check, null, tint = colors.ink, modifier = Modifier.size(17.dp))
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ContextInspectorSheet(
    usage: ContextUsageSummary,
    inspection: ContextInspectionWire?,
    onOpenFile: (String) -> Unit,
    onDismiss: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val pct = usage.fillPercent.coerceIn(0, 100)
    val nodes = inspection?.graph?.nodes.orEmpty()

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.card,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 520.dp)
                .padding(horizontal = 18.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(
                    text = strings.contextUsageTitle,
                    color = colors.ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                )
                ToneBadge(
                    label = "$pct%",
                    tone = when {
                        pct >= 90 -> BadgeTone.DANGER
                        pct >= 75 -> BadgeTone.WARNING
                        else -> BadgeTone.NEUTRAL
                    },
                )
            }

            SurfaceGroup(cornerRadius = 16.dp) {
                Column(
                    modifier = Modifier.padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = strings.rawText(
                            "thread.composer.context.tokenUsage",
                            "used" to formatCompactTokens(usage.usedTokens),
                            "limit" to formatCompactTokens(usage.contextWindowTokens),
                        ),
                        color = colors.ink,
                        fontSize = 14.sp,
                        fontFamily = FontFamily.Monospace,
                        fontWeight = FontWeight.SemiBold,
                    )
                    val animatedBarProgress by animateFloatAsState(
                        targetValue = usage.fillRatio.coerceIn(0f, 1f),
                        animationSpec = tween(380, easing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)),
                        label = "context_inspector_progress",
                    )
                    LinearProgressIndicator(
                        progress = { animatedBarProgress },
                        modifier = Modifier
                            .fillMaxWidth()
                            .height(6.dp)
                            .clip(CircleShape),
                        color = when {
                            pct >= 90 -> colors.danger
                            pct >= 75 -> colors.warning
                            else -> colors.brand
                        },
                        trackColor = colors.secondary,
                    )
                    if (usage.cachedTokens > 0L && usage.promptTokens > 0L) {
                        val cachePct = ((usage.cachedTokens.toDouble() / usage.promptTokens.toDouble()) * 100.0).toInt().coerceIn(0, 100)
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(strings.rawText("thread.composer.context.cacheHitRate"), color = colors.muted, fontSize = 12.5.sp)
                            Text("$cachePct%", color = colors.ink, fontSize = 12.5.sp, fontFamily = FontFamily.Monospace)
                        }
                    }
                }
            }

            if (nodes.isEmpty()) {
                QuietEmptyState(title = strings.rawText("thread.composer.context.noFiles"))
            } else {
                LazyColumn(
                    modifier = Modifier.weight(1f, fill = false),
                    verticalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    items(nodes.take(30), key = { it.path.ifBlank { it.name } }) { node ->
                        val loaded = node.state.equals("loaded", ignoreCase = true)
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(12.dp))
                                .background(colors.surface.copy(alpha = 0.72f))
                                .clickable(enabled = node.path.isNotBlank()) { onOpenFile(node.path) }
                                .padding(horizontal = 12.dp, vertical = 10.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.Description,
                                contentDescription = null,
                                tint = if (loaded) colors.brand else colors.muted,
                                modifier = Modifier.size(16.dp),
                            )
                            Column(modifier = Modifier.weight(1f)) {
                                Text(
                                    text = node.name.ifBlank { node.path.substringAfterLast('/') },
                                    color = colors.ink,
                                    fontSize = 13.sp,
                                    fontWeight = FontWeight.Medium,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                                if (node.tokens > 0L) {
                                    Text(
                                        text = strings.rawText("thread.composer.context.estimatedNodeTokens", "value" to formatCompactTokens(node.tokens)),
                                        color = colors.muted,
                                        fontSize = 11.5.sp,
                                    )
                                }
                            }
                            ToneBadge(
                                label = strings.rawText(
                                    if (loaded) "thread.composer.context.loaded" else "thread.composer.context.unloaded",
                                ),
                                tone = if (loaded) BadgeTone.SUCCESS else BadgeTone.NEUTRAL,
                            )
                        }
                    }
                }
            }
        }
    }
}

// ==================== Helpers & Token Highlighting ====================

private fun detectActivePalette(text: String, cursor: Int): ActivePalette? {
    val safeCursor = cursor.coerceIn(0, text.length)
    val prefix = text.substring(0, safeCursor)

    // Leading `/` command (single token at start of input)
    if (prefix.startsWith("/") && !prefix.contains(' ') && !prefix.contains('\n')) {
        return ActivePalette.Slash(
            query = prefix.removePrefix("/"),
            tokenStart = 0,
            tokenEnd = safeCursor,
        )
    }

    // Cursor-aware `$skill` or `@mention` anywhere in text
    var tokenStart = safeCursor
    while (tokenStart > 0 && !prefix[tokenStart - 1].isWhitespace()) {
        tokenStart--
    }
    if (tokenStart >= safeCursor) return null
    val token = prefix.substring(tokenStart, safeCursor)
    return when {
        token.startsWith("$") -> ActivePalette.Skill(
            query = token.removePrefix("$"),
            tokenStart = tokenStart,
            tokenEnd = safeCursor,
        )
        token.startsWith("@") -> ActivePalette.Mention(
            query = token.removePrefix("@"),
            tokenStart = tokenStart,
            tokenEnd = safeCursor,
        )
        else -> null
    }
}

private class ComposerTokenVisualTransformation(
    private val slashAndSkillColor: Color,
    private val mentionColor: Color,
) : VisualTransformation {
    override fun filter(text: AnnotatedString): TransformedText {
        val raw = text.text
        if (raw.isEmpty()) return TransformedText(text, OffsetMapping.Identity)
        val styled = buildAnnotatedString {
            append(raw)
            // Leading `!` shell prefix or leading `/command`
            if (raw.startsWith("!")) {
                addStyle(SpanStyle(color = slashAndSkillColor, fontWeight = FontWeight.Bold), 0, 1)
            } else if (raw.startsWith("/")) {
                val end = raw.indexOfFirst { it.isWhitespace() }.let { if (it < 0) raw.length else it }
                if (end > 0) {
                    addStyle(SpanStyle(color = slashAndSkillColor, fontWeight = FontWeight.SemiBold), 0, end)
                }
            }
            // Inline `$skill` and `@mention` tokens
            TOKEN_REGEX.findAll(raw).forEach { m ->
                val token = m.value
                val start = m.range.first
                val end = m.range.last + 1
                val col = if (token.startsWith("$")) slashAndSkillColor else mentionColor
                addStyle(SpanStyle(color = col, fontWeight = FontWeight.Medium), start, end)
            }
        }
        return TransformedText(styled, OffsetMapping.Identity)
    }

    companion object {
        private val TOKEN_REGEX = Regex("(?<=^|\\s)[$@][A-Za-z0-9._:/-]+")
    }
}

private fun slashCommandIcon(name: String): ImageVector = when (name.lowercase()) {
    "stop" -> Icons.Rounded.StopCircle
    "new" -> Icons.Outlined.AddComment
    "model" -> Icons.Outlined.AutoAwesome
    "compact" -> Icons.Outlined.Compress
    "goal", "cancel_goal" -> Icons.Outlined.Flag
    "restart" -> Icons.Rounded.RestartAlt
    "help" -> Icons.Outlined.HelpOutline
    else -> Icons.Rounded.Terminal
}

private fun decodeAttachmentBitmap(bytes: ByteArray, maxDim: Int): ImageBitmap? = runCatching {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return@runCatching null
    var sample = 1
    val largest = maxOf(bounds.outWidth, bounds.outHeight)
    while (largest / sample > maxDim) sample *= 2
    val opts = BitmapFactory.Options().apply { inSampleSize = sample }
    BitmapFactory.decodeByteArray(bytes, 0, bytes.size, opts)?.asImageBitmap()
}.getOrNull()

private fun formatFileBytes(bytes: Long): String = when {
    bytes >= 1024L * 1024L -> String.format(Locale.US, "%.1f MB", bytes / (1024.0 * 1024.0))
    bytes >= 1024L -> String.format(Locale.US, "%.0f KB", bytes / 1024.0)
    else -> "$bytes B"
}

private fun formatCompactTokens(tokens: Long): String = when {
    tokens >= 1_000_000L -> String.format(Locale.US, "%.1fM", tokens / 1_000_000.0)
    tokens >= 1_000L -> String.format(Locale.US, "%.1fk", tokens / 1_000.0)
    else -> "$tokens"
}
