package ai.nanobot.android.ui.chrome

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.core.design.*
import ai.nanobot.core.model.DraftAttachment
import ai.nanobot.core.protocol.WorkspaceScopePayload
import android.net.Uri
import android.provider.OpenableColumns
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Pixel-exact port of nanobot WebUI's mobile composer (`webui-dark-01-welcome.png`):
 * - Elevated `26dp` rounded composer surface (`colors.card`, `0.75dp` hairline border):
 *   - Top: clean multiline `BasicTextField` with `输入消息` placeholder
 *   - Bottom row inside card: `📎` on left; compact model pill + circular `36dp` `↑`/`■` orb on right
 * - Separate borderless meta footer directly BELOW the composer card on canvas:
 *   - Left: `📁 workspace ⌄`
 *   - Right: `🔓 完全访问 >` (warm orange `#EF8E30`) / `工作区 >` (muted)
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

    var showModelSheet by remember { mutableStateOf(false) }
    var showScopeSheet by remember { mutableStateOf(false) }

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
                vm.addDraftAttachment(
                    DraftAttachment(
                        name = fileName,
                        mimeType = mime,
                        bytes = bytes,
                    ),
                )
            }
        }
    }

    // Inline slash / skill autocomplete popover
    val slashSuggestions = remember(chat.draftText, uiState.commands) {
        val raw = chat.draftText
        if (raw.startsWith("/") && !raw.contains(" ")) {
            val needle = raw.removePrefix("/").lowercase()
            uiState.commands.filter { it.command.removePrefix("/").lowercase().contains(needle) }.take(5)
        } else emptyList()
    }
    val skillSuggestions = remember(chat.draftText, uiState.admin.skills) {
        val raw = chat.draftText
        if (raw.startsWith("$") && !raw.contains(" ")) {
            val needle = raw.removePrefix("$").lowercase()
            uiState.admin.skills.filter { it.enabled && it.name.lowercase().contains(needle) }.take(5)
        } else emptyList()
    }

    val currentScope = chat.workspaceScope ?: uiState.workspaces?.defaultScope
    val scopeLabel = remember(currentScope, uiState.workspaces) {
        currentScope?.projectName?.takeIf { it.isNotBlank() }
            ?: currentScope?.projectPath?.trimEnd('/')?.substringAfterLast('/')?.ifBlank { "workspace" }
            ?: "workspace"
    }
    val isFullAccess = currentScope?.accessMode != "workspace"

    val rawModel = chat.selectedModel ?: uiState.defaultModelName
    val modelLabel = remember(rawModel, strings.setModelLabel) {
        rawModel?.substringAfterLast("/")?.takeIf { it.isNotBlank() } ?: strings.setModelLabel
    }

    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(
                Brush.verticalGradient(
                    0f to Color.Transparent,
                    0.55f to colors.canvas.copy(alpha = if (colors.style == ThemeStyle.PLAIN) 0.55f else 0.18f),
                    1f to colors.canvas.copy(alpha = if (colors.style == ThemeStyle.PLAIN) 0.88f else 0.36f),
                ),
            )
            .navigationBarsPadding()
            .imePadding()
            .padding(horizontal = 12.dp)
            .padding(top = 6.dp, bottom = 8.dp),
    ) {
        // Slash / Skill autocomplete card directly above composer
        if (slashSuggestions.isNotEmpty() || skillSuggestions.isNotEmpty()) {
            SurfaceGroup(
                cornerRadius = 16.dp,
                bordered = true,
                modifier = Modifier.padding(bottom = 8.dp),
            ) {
                slashSuggestions.forEach { cmd ->
                    val cmdName = cmd.command.removePrefix("/")
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { vm.setDraftText("/$cmdName ") }
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "/$cmdName",
                            color = colors.brand,
                            fontSize = 13.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Medium,
                        )
                        Text(
                            text = cmd.description.ifBlank { cmd.title },
                            color = colors.muted,
                            fontSize = 12.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
                skillSuggestions.forEach { sk ->
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clickable { vm.setDraftText("$${sk.name} ") }
                            .padding(horizontal = 14.dp, vertical = 10.dp),
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "$${sk.name}",
                            color = colors.teal,
                            fontSize = 13.sp,
                            fontFamily = FontFamily.Monospace,
                            fontWeight = FontWeight.Medium,
                        )
                        Text(
                            text = sk.description,
                            color = colors.muted,
                            fontSize = 12.5.sp,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }

        // Main floating Liquid Glass composer card (exact 26dp WebUI radius + GPU blur/refraction)
        val composerShape = RoundedCornerShape(26.dp)
        LiquidGlassBox(
            shape = composerShape,
            cornerRadiusDp = 26.dp,
            style = LiquidGlassStyle.SURFACE,
            elevation = if (colors.isDark) 10.dp else 12.dp,
            modifier = Modifier.fillMaxWidth(),
            contentAlignment = Alignment.TopStart,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(start = 16.dp, end = 12.dp, top = 14.dp, bottom = 10.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
            // Optional quote / edit context chip
            if (chat.editingTurnId != null || !chat.quotedText.isNullOrBlank()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .background(colors.secondary)
                        .padding(horizontal = 10.dp, vertical = 6.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Icon(
                        imageVector = if (chat.editingTurnId != null) Icons.Rounded.Edit else Icons.Rounded.FormatQuote,
                        contentDescription = null,
                        tint = colors.brand,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = if (chat.editingTurnId != null) strings.editMessage else chat.quotedText.orEmpty(),
                        color = colors.muted,
                        fontSize = 12.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f),
                    )
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = null,
                        tint = colors.muted,
                        modifier = Modifier
                            .size(15.dp)
                            .clickable {
                                vm.cancelEditingMessage()
                                vm.setQuotedText(null)
                            },
                    )
                }
            }

            // Optional attached files strip
            if (chat.draftAttachments.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    chat.draftAttachments.forEachIndexed { idx, att ->
                        Row(
                            modifier = Modifier
                                .clip(RoundedCornerShape(10.dp))
                                .background(colors.secondary)
                                .padding(horizontal = 10.dp, vertical = 6.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            Icon(Icons.Outlined.Description, null, tint = colors.muted, modifier = Modifier.size(14.dp))
                            Text(
                                text = att.name,
                                color = colors.ink,
                                fontSize = 12.sp,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                                modifier = Modifier.widthIn(max = 120.dp),
                            )
                            Icon(
                                imageVector = Icons.Rounded.Close,
                                contentDescription = null,
                                tint = colors.muted,
                                modifier = Modifier
                                    .size(14.dp)
                                    .clickable { vm.removeDraftAttachment(idx) },
                            )
                        }
                    }
                }
            }

            // Text input field
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .heightIn(min = 26.dp, max = 120.dp),
                contentAlignment = Alignment.CenterStart,
            ) {
                if (chat.draftText.isEmpty()) {
                    Text(
                        text = strings.chatPlaceholder,
                        color = colors.muted.copy(alpha = 0.78f),
                        fontSize = 16.sp,
                    )
                }
                BasicTextField(
                    value = chat.draftText,
                    onValueChange = { vm.setDraftText(it) },
                    textStyle = TextStyle(
                        color = colors.ink,
                        fontSize = 16.sp,
                        lineHeight = 22.sp,
                    ),
                    cursorBrush = SolidColor(colors.ink),
                    maxLines = 5,
                    modifier = Modifier.fillMaxWidth(),
                )
            }

            // Bottom control row inside composer: 📎 on left; Model pill + circular ↑ on right
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Box(
                    modifier = Modifier
                        .size(34.dp)
                        .clip(CircleShape)
                        .clickable { filePicker.launch("*/*") },
                    contentAlignment = Alignment.Center,
                ) {
                    Icon(
                        imageVector = Icons.Rounded.AttachFile,
                        contentDescription = null,
                        tint = colors.muted,
                        modifier = Modifier.size(19.dp),
                    )
                }

                Row(
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    // Compact WebUI model pill ("设置模型" or active model name)
                    Box(
                        modifier = Modifier
                            .height(34.dp)
                            .clip(CircleShape)
                            .background(colors.secondary)
                            .clickable { showModelSheet = true }
                            .padding(horizontal = 13.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = modelLabel,
                            color = colors.ink.copy(alpha = 0.90f),
                            fontSize = 13.sp,
                            fontWeight = FontWeight.Normal,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.widthIn(max = 150.dp),
                        )
                    }

                    // Circular ↑ Send / ■ Stop button
                    val canSend = chat.draftText.isNotBlank() || chat.draftAttachments.isNotEmpty()
                    Box(
                        modifier = Modifier
                            .size(36.dp)
                            .clip(CircleShape)
                            .background(
                                when {
                                    isRunning -> colors.primaryButton
                                    canSend -> colors.primaryButton
                                    else -> colors.secondary
                                },
                            )
                            .clickable(enabled = isRunning || canSend) {
                                if (isRunning) vm.stopActiveTurn() else onSend()
                            },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = if (isRunning) Icons.Rounded.Stop else Icons.Rounded.ArrowUpward,
                            contentDescription = null,
                            tint = when {
                                isRunning || canSend -> colors.onPrimaryButton
                                else -> colors.muted.copy(alpha = 0.65f)
                            },
                            modifier = Modifier.size(18.dp),
                        )
                    }
                }
            }
            }
        }

        // Borderless Meta Footer BELOW the composer card (exact WebUI mobile layout!)
        if (showMetaFooter && !chat.isTemporary) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 12.dp, vertical = 8.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable { showScopeSheet = true }
                        .padding(horizontal = 4.dp, vertical = 3.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                ) {
                    Icon(
                        imageVector = Icons.Outlined.Folder,
                        contentDescription = null,
                        tint = colors.muted,
                        modifier = Modifier.size(15.dp),
                    )
                    Text(
                        text = scopeLabel,
                        color = colors.muted,
                        fontSize = 13.sp,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.widthIn(max = 140.dp),
                    )
                    Icon(
                        imageVector = Icons.Rounded.KeyboardArrowDown,
                        contentDescription = null,
                        tint = colors.muted.copy(alpha = 0.72f),
                        modifier = Modifier.size(15.dp),
                    )
                }

                Row(
                    modifier = Modifier
                        .clip(RoundedCornerShape(8.dp))
                        .clickable { showScopeSheet = true }
                        .padding(horizontal = 4.dp, vertical = 3.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                ) {
                    Icon(
                        imageVector = if (isFullAccess) Icons.Outlined.LockOpen else Icons.Outlined.Lock,
                        contentDescription = null,
                        tint = if (isFullAccess) colors.brand else colors.muted,
                        modifier = Modifier.size(14.dp),
                    )
                    Text(
                        text = if (isFullAccess) strings.fullAccess else strings.workspaceScope,
                        color = if (isFullAccess) colors.brand else colors.muted,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Normal,
                    )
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

    // Model selector sheet
    if (showModelSheet) {
        val presets = uiState.admin.settings?.modelPresets.orEmpty()
        ModalBottomSheet(
            onDismissRequest = { showModelSheet = false },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp)
                    .padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(8.dp),
            ) {
                Text(strings.selectModel, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
                if (presets.isEmpty()) {
                    QuietEmptyState(
                        title = strings.modelPresets,
                        action = {
                            Button(
                                onClick = {
                                    showModelSheet = false
                                    vm.openSettings(ai.nanobot.android.state.SettingsSubpage.MODELS)
                                },
                                shape = CircleShape,
                            ) {
                                Text(strings.setModelLabel)
                            }
                        },
                    )
                } else {
                    SurfaceGroup {
                        presets.forEachIndexed { idx, preset ->
                            if (idx > 0) GroupHairline()
                            val selected = preset.model == chat.selectedModel || preset.name == chat.selectedModel
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        vm.setChatModel(preset.model)
                                        showModelSheet = false
                                    }
                                    .padding(horizontal = 16.dp, vertical = 14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                ProviderLogo(providerName = preset.provider, size = 30.dp)
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(preset.name, color = colors.ink, fontSize = 14.5.sp, fontWeight = FontWeight.Medium)
                                    Text("${preset.provider} · ${preset.model}", color = colors.muted, fontSize = 12.sp)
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

    // Workspace & Access selector sheet
    if (showScopeSheet) {
        val current = chat.workspaceScope ?: uiState.workspaces?.defaultScope
        val accessMode = current?.accessMode ?: "full_access"
        val projects = remember(uiState.workspaces) {
            val ws = uiState.workspaces
            if (ws == null) emptyList()
            else (ws.favoriteProjects + ws.recentProjects).distinctBy { it.path }
        }
        ModalBottomSheet(
            onDismissRequest = { showScopeSheet = false },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 18.dp)
                    .padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(14.dp),
            ) {
                Text(strings.selectWorkspace, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)

                SegmentedTrack(
                    options = listOf("workspace" to strings.workspaceScope, "full_access" to strings.fullAccess),
                    selected = accessMode,
                    onSelect = { nextMode ->
                        vm.setChatWorkspaceScope(
                            WorkspaceScopePayload(
                                projectPath = current?.projectPath,
                                projectName = current?.projectName,
                                accessMode = nextMode,
                            ),
                        )
                    },
                )

                if (projects.isNotEmpty()) {
                    SurfaceGroup {
                        projects.forEachIndexed { idx, proj ->
                            if (idx > 0) GroupHairline()
                            val selected = proj.path == current?.projectPath
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clickable {
                                        vm.setChatWorkspaceScope(
                                            WorkspaceScopePayload(
                                                projectPath = proj.path,
                                                projectName = proj.name,
                                                accessMode = accessMode,
                                            ),
                                        )
                                        showScopeSheet = false
                                    }
                                    .padding(horizontal = 16.dp, vertical = 14.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(12.dp),
                            ) {
                                Icon(Icons.Outlined.Folder, null, tint = colors.muted, modifier = Modifier.size(18.dp))
                                Column(modifier = Modifier.weight(1f)) {
                                    Text(proj.name, color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                                    Text(proj.path, color = colors.muted, fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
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
}
