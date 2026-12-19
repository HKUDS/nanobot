package ai.nanobot.android.ui.apps

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.state.ExtensionsSection
import ai.nanobot.android.ui.chrome.WorkspaceTopBar
import ai.nanobot.core.design.*
import ai.nanobot.core.protocol.*
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.lazy.items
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
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

/**
 * Pixel-faithful Compose port of nanobot WebUI mobile Extensions
 * (`webui-dark-view-apps.png`, `webui-dark-view-skills.png`, `webui-dark-view-channels.png`):
 * - Floating top bar (`[ 🐱 > 应用 / 技能 / 聊天平台 ]` + circular `[ ← ]` + `[ ✎ | ··· ]`).
 * - Single clean 3-tab `SegmentedTrack` (`工具 | 技能 | 聊天平台`).
 * - Quiet filter strip + sleek monochrome `WebSwitch` + flat `WebSearchField`.
 * - Single calm `22dp` `SurfaceGroup` card with restrained spacing and official brand marks.
 */
@Composable
fun AppsHubScreen(
    uiState: AppUiState,
    vm: AppViewModel,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val section = uiState.extensionsSection
    val admin = uiState.admin

    var searchQuery by remember(section) { mutableStateOf("") }
    var toolsKind by remember { mutableStateOf("all") } // all | cli | mcp
    var toolsReadyOnly by remember { mutableStateOf(false) }
    var skillsMode by remember { mutableStateOf("installed") } // installed | marketplace
    var skillsFilter by remember { mutableStateOf("all") } // all | enabled | disabled
    var channelsEnabledOnly by remember { mutableStateOf(false) }

    var activeMcpSheet by remember { mutableStateOf<McpPresetWire?>(null) }
    var showAddMcpSheet by remember { mutableStateOf(false) }
    var showImportMcpSheet by remember { mutableStateOf(false) }
    var activeChannelSheet by remember { mutableStateOf<NanobotFeatureWire?>(null) }

    LaunchedEffect(section) {
        val emptyForSection = when (section) {
            ExtensionsSection.TOOLS -> admin.cliApps.isEmpty() && admin.mcpPresets.isEmpty()
            ExtensionsSection.SKILLS -> admin.skills.isEmpty()
            ExtensionsSection.CHANNELS -> admin.channels.isEmpty()
        }
        if (emptyForSection && !admin.appsLoading) {
            vm.refreshAppsHub()
        }
    }

    LaunchedEffect(skillsMode, searchQuery) {
        if (section == ExtensionsSection.SKILLS && skillsMode == "marketplace") {
            kotlinx.coroutines.delay(250)
            vm.loadMarketplace(searchQuery)
        }
    }

    val breadcrumbTitle = when (section) {
        ExtensionsSection.TOOLS -> strings.appsTitle
        ExtensionsSection.SKILLS -> strings.skillsTab
        ExtensionsSection.CHANNELS -> strings.channelsTab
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
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                // Exact WebUI 3-tab SegmentedTrack: 工具 | 技能 | 聊天平台
                item(key = "seg-tabs") {
                    SegmentedTrack(
                        options = listOf(
                            ExtensionsSection.TOOLS to strings.appsTab,
                            ExtensionsSection.SKILLS to strings.skillsTab,
                            ExtensionsSection.CHANNELS to strings.channelsTab,
                        ),
                        selected = section,
                        onSelect = { vm.setExtensionsSection(it) },
                    )
                }

                when (section) {
                    ExtensionsSection.TOOLS -> {
                        item(key = "tools-filters") {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .horizontalScroll(rememberScrollState()),
                                    horizontalArrangement = Arrangement.spacedBy(4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    FilterPill(strings.filterAll, toolsKind == "all") { toolsKind = "all" }
                                    FilterPill(strings.filterCli, toolsKind == "cli") { toolsKind = "cli" }
                                    FilterPill(strings.filterMcp, toolsKind == "mcp") { toolsKind = "mcp" }
                                }

                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.SpaceBetween,
                                ) {
                                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                                        SmallOutlineChip(strings.addCustomMcp) { showAddMcpSheet = true }
                                        SmallOutlineChip(strings.importJson) { showImportMcpSheet = true }
                                    }
                                    Row(
                                        verticalAlignment = Alignment.CenterVertically,
                                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                                    ) {
                                        Text(strings.showReadyOnly, color = colors.muted, fontSize = 13.sp)
                                        WebSwitch(checked = toolsReadyOnly, onCheckedChange = { toolsReadyOnly = it })
                                    }
                                }

                                WebSearchField(
                                    value = searchQuery,
                                    onValueChange = { searchQuery = it },
                                    placeholder = strings.searchTools,
                                )
                            }
                        }

                        val q = searchQuery.trim().lowercase()
                        val filteredCli = if (toolsKind == "mcp") emptyList() else admin.cliApps.filter { app ->
                            val dn = app.displayName.orEmpty()
                            val desc = app.description.orEmpty()
                            (!toolsReadyOnly || app.installed) &&
                                (q.isEmpty() || app.name.lowercase().contains(q) || dn.lowercase().contains(q) || desc.lowercase().contains(q))
                        }
                        val filteredMcp = if (toolsKind == "cli") emptyList() else admin.mcpPresets.filter { mcp ->
                            val dn = mcp.displayName.orEmpty()
                            val desc = mcp.description.orEmpty()
                            (!toolsReadyOnly || mcp.connected || mcp.installed) &&
                                (q.isEmpty() || mcp.name.lowercase().contains(q) || dn.lowercase().contains(q) || desc.lowercase().contains(q))
                        }
                        val totalCount = filteredCli.size + filteredMcp.size

                        item(key = "tools-card") {
                            SurfaceGroup(cornerRadius = 22.dp) {
                                Column(modifier = Modifier.padding(vertical = 8.dp)) {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .padding(horizontal = 18.dp, vertical = 10.dp),
                                        horizontalArrangement = Arrangement.SpaceBetween,
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        Text(strings.appsTab, color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                                        Text(
                                            text = if (admin.appsLoading && totalCount == 0) "-" else "$totalCount",
                                            color = colors.muted,
                                            fontSize = 13.sp,
                                        )
                                    }

                                    if (totalCount == 0) {
                                        QuietEmptyState(
                                            title = if (admin.appsLoading) strings.loading else strings.noMatches,
                                        )
                                    } else {
                                        filteredCli.forEach { app ->
                                            CliAppRow(
                                                app = app,
                                                busy = admin.busyKey == "cli:${app.name}",
                                                onInstall = { vm.runCliAppAction("install", app.name) },
                                                onUpdate = { vm.runCliAppAction("update", app.name) },
                                                onUninstall = { vm.runCliAppAction("uninstall", app.name) },
                                            )
                                        }
                                        filteredMcp.forEach { mcp ->
                                            McpRow(
                                                mcp = mcp,
                                                busy = admin.busyKey == "mcp:${mcp.name}",
                                                onToggle = { enabled ->
                                                    vm.runMcpAction(if (enabled) "enable" else "disable", mcp.name)
                                                },
                                                onConfigure = { activeMcpSheet = mcp },
                                            )
                                        }
                                    }
                                }
                            }
                        }
                    }

                    ExtensionsSection.SKILLS -> {
                        val enabledCount = admin.skills.count { it.enabled }
                        val disabledCount = admin.skills.size - enabledCount

                        item(key = "skills-controls") {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    FilterPill(strings.installedTab, skillsMode == "installed") { skillsMode = "installed" }
                                    FilterPill(strings.discoverTab, skillsMode == "marketplace") { skillsMode = "marketplace" }
                                }

                                if (skillsMode == "installed") {
                                    Row(
                                        modifier = Modifier.fillMaxWidth(),
                                        horizontalArrangement = Arrangement.End,
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        FilterPill(strings.filterAll, skillsFilter == "all", count = admin.skills.size) { skillsFilter = "all" }
                                        FilterPill(strings.enabled, skillsFilter == "enabled", count = enabledCount) { skillsFilter = "enabled" }
                                        FilterPill(strings.disabled, skillsFilter == "disabled", count = disabledCount) { skillsFilter = "disabled" }
                                    }
                                }

                                WebSearchField(
                                    value = searchQuery,
                                    onValueChange = { searchQuery = it },
                                    placeholder = strings.searchSkills,
                                )
                            }
                        }

                        if (skillsMode == "installed") {
                            val q = searchQuery.trim().lowercase()
                            val filtered = admin.skills.filter { sk ->
                                val matchesFilter = when (skillsFilter) {
                                    "enabled" -> sk.enabled
                                    "disabled" -> !sk.enabled
                                    else -> true
                                }
                                matchesFilter && (q.isEmpty() || sk.name.lowercase().contains(q) || sk.description.lowercase().contains(q))
                            }

                            item(key = "skills-card") {
                                SurfaceGroup(cornerRadius = 22.dp) {
                                    Column(modifier = Modifier.padding(vertical = 8.dp)) {
                                        Row(
                                            modifier = Modifier
                                                .fillMaxWidth()
                                                .padding(horizontal = 18.dp, vertical = 10.dp),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Text(strings.builtInLabel, color = colors.muted, fontSize = 13.sp)
                                            Text("${filtered.size}", color = colors.muted.copy(alpha = 0.72f), fontSize = 13.sp)
                                        }

                                        if (filtered.isEmpty()) {
                                            QuietEmptyState(title = strings.noMatches)
                                        } else {
                                            filtered.forEach { sk ->
                                                SkillWebUiRow(
                                                    skill = sk,
                                                    onClick = { vm.openSkillDetail(sk.name) },
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        } else {
                            item(key = "mkt-card") {
                                SurfaceGroup(cornerRadius = 22.dp) {
                                    Column(modifier = Modifier.padding(vertical = 8.dp)) {
                                        if (admin.busyKey == "marketplace" && admin.marketplaceSkills.isEmpty()) {
                                            Box(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .padding(vertical = 40.dp),
                                                contentAlignment = Alignment.Center,
                                            ) {
                                                CircularProgressIndicator(strokeWidth = 2.dp, color = colors.muted, modifier = Modifier.size(22.dp))
                                            }
                                        } else if (admin.marketplaceSkills.isEmpty()) {
                                            QuietEmptyState(title = strings.noMatches)
                                        } else {
                                            admin.marketplaceSkills.forEach { item ->
                                                Row(
                                                    modifier = Modifier
                                                        .fillMaxWidth()
                                                        .padding(horizontal = 18.dp, vertical = 13.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                                                ) {
                                                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                                                        Text(item.name, color = colors.ink, fontSize = 15.sp, fontWeight = FontWeight.SemiBold)
                                                        val desc = item.description.orEmpty()
                                                        if (desc.isNotBlank()) {
                                                            Text(
                                                                desc,
                                                                color = colors.muted,
                                                                fontSize = 13.sp,
                                                                maxLines = 2,
                                                                overflow = TextOverflow.Ellipsis,
                                                            )
                                                        }
                                                    }
                                                    if (item.installed) {
                                                        ToneBadge(strings.installedTab, BadgeTone.SUCCESS)
                                                    } else if (admin.marketplaceInstallSupported) {
                                                        SmallOutlineChip(strings.install) {
                                                            vm.installMarketplaceSkill(item)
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

                    ExtensionsSection.CHANNELS -> {
                        item(key = "channels-controls") {
                            Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                                Row(
                                    modifier = Modifier.fillMaxWidth(),
                                    horizontalArrangement = Arrangement.End,
                                    verticalAlignment = Alignment.CenterVertically,
                                ) {
                                    Text(strings.showEnabledOnly, color = colors.muted, fontSize = 13.sp)
                                    Spacer(Modifier.width(8.dp))
                                    WebSwitch(
                                        checked = channelsEnabledOnly,
                                        onCheckedChange = { channelsEnabledOnly = it },
                                    )
                                }
                                WebSearchField(
                                    value = searchQuery,
                                    onValueChange = { searchQuery = it },
                                    placeholder = strings.searchChannels,
                                )
                            }
                        }

                        // Pending channel pairing approvals (if any)
                        if (admin.channelPairing.isNotEmpty()) {
                            item(key = "ch-pairing") {
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    SectionHeading(title = strings.pendingPairing, trailingText = "${admin.channelPairing.size}")
                                    SurfaceGroup(cornerRadius = 22.dp, bordered = true) {
                                        admin.channelPairing.forEachIndexed { idx, req ->
                                            if (idx > 0) GroupHairline()
                                            Row(
                                                modifier = Modifier
                                                    .fillMaxWidth()
                                                    .padding(horizontal = 16.dp, vertical = 13.dp),
                                                verticalAlignment = Alignment.CenterVertically,
                                                horizontalArrangement = Arrangement.spacedBy(10.dp),
                                            ) {
                                                ChannelLogo(name = req.channel, size = 28.dp)
                                                Column(modifier = Modifier.weight(1f)) {
                                                    Text(req.senderId, color = colors.ink, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                                                    Text("${req.channel} · ${req.code}", color = colors.muted, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
                                                }
                                                SmallOutlineChip(strings.deny) { vm.decideChannelPairing("reject", req.code) }
                                                Button(
                                                    onClick = { vm.decideChannelPairing("approve", req.code) },
                                                    shape = CircleShape,
                                                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                                                    colors = ButtonDefaults.buttonColors(
                                                        containerColor = colors.primaryButton,
                                                        contentColor = colors.onPrimaryButton,
                                                    ),
                                                    modifier = Modifier.height(30.dp),
                                                ) {
                                                    Text(strings.approve, fontSize = 12.sp)
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        }

                        val q = searchQuery.trim().lowercase()
                        val filteredChannels = admin.channels.filter { ch ->
                            val dn = ch.displayName.orEmpty()
                            (!channelsEnabledOnly || ch.enabled) &&
                                (q.isEmpty() || ch.name.lowercase().contains(q) || dn.lowercase().contains(q))
                        }

                        item(key = "channels-list") {
                            Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                Text(
                                    text = strings.noInstallNeeded,
                                    color = colors.muted,
                                    fontSize = 13.sp,
                                    modifier = Modifier.padding(horizontal = 6.dp),
                                )
                                SurfaceGroup(cornerRadius = 22.dp) {
                                    Column(modifier = Modifier.padding(vertical = 6.dp)) {
                                        if (filteredChannels.isEmpty()) {
                                            QuietEmptyState(title = strings.noMatches)
                                        } else {
                                            filteredChannels.forEach { ch ->
                                                ChannelWebUiRow(
                                                    channel = ch,
                                                    busy = admin.busyKey == "ch:${ch.name}",
                                                    onToggle = { enabled ->
                                                        if (enabled && ch.status != "connected" && ch.allFields.isNotEmpty() && ch.config == null) {
                                                            activeChannelSheet = ch
                                                        } else {
                                                            vm.setChannelEnabled(ch.name, enabled)
                                                        }
                                                    },
                                                    onClick = { activeChannelSheet = ch },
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
                breadcrumbLabel = breadcrumbTitle,
                showBackCapsule = true,
            )
        },
    )

    // Skill detail sheet
    admin.selectedSkillDetail?.let { detail ->
        SkillDetailSheet(
            detail = detail,
            onDismiss = { vm.closeSkillDetail() },
            onToggle = { vm.setSkillEnabled(detail.name, it) },
            onDelete = { vm.deleteSkill(detail.name) },
        )
    }

    // Channel configure sheet
    activeChannelSheet?.let { ch ->
        ChannelConfigSheet(
            channel = ch,
            onDismiss = { activeChannelSheet = null },
            onSave = { values, enable ->
                vm.configureChannel(ch.name, values, enable)
                activeChannelSheet = null
            },
        )
    }

    // MCP configure sheet
    activeMcpSheet?.let { mcp ->
        McpConfigSheet(
            mcp = mcp,
            onDismiss = { activeMcpSheet = null },
            onSave = { values ->
                vm.runMcpAction("configure", mcp.name, values)
                activeMcpSheet = null
            },
            onDisconnect = {
                vm.runMcpAction("disconnect", mcp.name)
                activeMcpSheet = null
            },
        )
    }

    if (showAddMcpSheet) {
        AddCustomMcpSheet(
            onDismiss = { showAddMcpSheet = false },
            onAdd = { name, transport, cmd, url ->
                vm.addCustomMcp(name, transport, cmd, url)
                showAddMcpSheet = false
            },
        )
    }

    if (showImportMcpSheet) {
        ImportMcpJsonSheet(
            onDismiss = { showImportMcpSheet = false },
            onImport = { raw ->
                vm.importMcpJson(raw)
                showImportMcpSheet = false
            },
        )
    }
}

@Composable
private fun CliAppRow(
    app: CliAppWire,
    busy: Boolean,
    onInstall: () -> Unit,
    onUpdate: () -> Unit,
    onUninstall: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val title = app.displayName?.ifBlank { null } ?: app.name
    val desc = app.description.orEmpty()
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 18.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        CatalogLogo(url = app.logoUrl, brandColor = app.brandColor, name = title, size = 34.dp)
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = title,
                color = colors.ink,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (desc.isNotBlank()) {
                Text(
                    text = desc,
                    color = colors.muted,
                    fontSize = 13.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (busy) {
            CircularProgressIndicator(strokeWidth = 2.dp, color = colors.muted, modifier = Modifier.size(18.dp))
        } else if (app.installed) {
            if (app.updateAvailable) {
                SmallOutlineChip(strings.update, onClick = onUpdate)
            } else {
                ToneBadge(strings.filterReady, BadgeTone.SUCCESS)
            }
        } else {
            SmallOutlineChip(strings.install, onClick = onInstall)
        }
    }
}

@Composable
private fun McpRow(
    mcp: McpPresetWire,
    busy: Boolean,
    onToggle: (Boolean) -> Unit,
    onConfigure: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val title = mcp.displayName?.ifBlank { null } ?: mcp.name
    val desc = mcp.description.orEmpty()
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onConfigure)
            .padding(horizontal = 18.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        CatalogLogo(url = mcp.logoUrl, brandColor = mcp.brandColor, name = title, size = 34.dp)
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = title,
                    color = colors.ink,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                Text("MCP", color = colors.indigo, fontSize = 11.sp, fontWeight = FontWeight.Medium)
            }
            if (desc.isNotBlank()) {
                Text(
                    text = desc,
                    color = colors.muted,
                    fontSize = 13.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (busy) {
            CircularProgressIndicator(strokeWidth = 2.dp, color = colors.muted, modifier = Modifier.size(18.dp))
        } else {
            WebSwitch(checked = mcp.enabled, onCheckedChange = onToggle)
        }
    }
}

/**
 * Exact WebUI Skills row (`webui-dark-view-skills.png`):
 * Quiet 6dp dot on left, crisp SemiBold skill name, 1-line muted description, subtle amber setup badge if unavailable.
 */
@Composable
private fun SkillWebUiRow(
    skill: SkillSummaryWire,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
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
                .size(6.dp)
                .clip(CircleShape)
                .background(if (skill.enabled) colors.muted.copy(alpha = 0.65f) else colors.hairline),
        )
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Text(
                text = skill.name,
                color = colors.ink,
                fontSize = 15.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            if (skill.description.isNotBlank()) {
                Text(
                    text = skill.description,
                    color = colors.muted,
                    fontSize = 13.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
        if (!skill.available) {
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Icon(Icons.Outlined.ErrorOutline, null, tint = colors.warning, modifier = Modifier.size(14.dp))
                Text(strings.needsSetup, color = colors.warning, fontSize = 12.sp)
            }
        }
    }
}

/**
 * Exact WebUI Channel row (`webui-dark-view-channels.png`):
 * Official brand logo (`30dp`), crisp `15.5sp` SemiBold display name, sleek `WebSwitch` on the right!
 */
@Composable
private fun ChannelWebUiRow(
    channel: NanobotFeatureWire,
    busy: Boolean,
    onToggle: (Boolean) -> Unit,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        ChannelLogo(name = channel.name, displayName = channel.displayName, size = 30.dp)
        Text(
            text = channel.displayName?.ifBlank { null } ?: channel.name,
            color = colors.ink,
            fontSize = 15.5.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.weight(1f),
        )
        if (busy) {
            CircularProgressIndicator(strokeWidth = 2.dp, color = colors.muted, modifier = Modifier.size(18.dp))
        } else {
            WebSwitch(
                checked = channel.enabled,
                onCheckedChange = onToggle,
                enabled = channel.name != "websocket",
            )
        }
    }
}

@Composable
private fun SmallOutlineChip(label: String, onClick: () -> Unit) {
    val colors = NanobotTheme.colors
    Box(
        modifier = Modifier
            .clip(CircleShape)
            .background(colors.secondary)
            .clickable(onClick = onClick)
            .padding(horizontal = 12.dp, vertical = 6.dp),
        contentAlignment = Alignment.Center,
    ) {
        Text(label, color = colors.ink, fontSize = 12.sp, fontWeight = FontWeight.Medium, maxLines = 1)
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SkillDetailSheet(
    detail: SkillDetailWire,
    onDismiss: () -> Unit,
    onToggle: (Boolean) -> Unit,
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
                .heightIn(max = 560.dp)
                .padding(horizontal = 18.dp)
                .padding(bottom = 26.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(modifier = Modifier.weight(1f)) {
                    Text(detail.name, color = colors.ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                    if (!detail.source.isNullOrBlank()) {
                        Text(detail.source.orEmpty(), color = colors.muted, fontSize = 12.sp)
                    }
                }
                WebSwitch(checked = detail.enabled, onCheckedChange = onToggle)
            }
            if (detail.description.isNotBlank()) {
                Text(detail.description, color = colors.muted, fontSize = 13.5.sp, lineHeight = 19.sp)
            }
            val rawMd = detail.rawMarkdown.orEmpty()
            if (rawMd.isNotBlank()) {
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
                        text = rawMd,
                        color = colors.ink,
                        fontSize = 12.5.sp,
                        fontFamily = FontFamily.Monospace,
                        lineHeight = 18.sp,
                    )
                }
            }
            if (detail.deletable) {
                TextButton(onClick = onDelete) {
                    Icon(Icons.Outlined.Delete, null, tint = colors.danger, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(strings.delete, color = colors.danger)
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChannelConfigSheet(
    channel: NanobotFeatureWire,
    onDismiss: () -> Unit,
    onSave: (Map<String, String?>, Boolean) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val fields = channel.allFields
    val values = remember(channel.name) {
        mutableStateMapOf<String, String>().apply {
            fields.forEach { f ->
                val cfgVal = channel.config?.get(f.resolvedKey)?.toString()?.trim('"').orEmpty()
                put(f.resolvedKey, if (cfgVal == "null") "" else cfgVal)
            }
        }
    }
    var enableAfter by remember(channel.name) { mutableStateOf(channel.enabled) }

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
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                ChannelLogo(name = channel.name, displayName = channel.displayName, size = 32.dp)
                Text(
                    channel.displayName?.ifBlank { null } ?: channel.name,
                    color = colors.ink,
                    fontSize = 17.sp,
                    fontWeight = FontWeight.SemiBold,
                    modifier = Modifier.weight(1f),
                )
                WebSwitch(checked = enableAfter, onCheckedChange = { enableAfter = it })
            }

            if (fields.isEmpty()) {
                Text(
                    if (strings.isZh) "此平台无需额外字段配置。" else "No additional fields required for this channel.",
                    color = colors.muted,
                    fontSize = 13.5.sp,
                )
            } else {
                fields.forEach { field ->
                    OutlinedTextField(
                        value = values[field.resolvedKey].orEmpty(),
                        onValueChange = { values[field.resolvedKey] = it },
                        label = { Text(field.resolvedLabel, fontSize = 12.5.sp) },
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }

            Button(
                onClick = { onSave(values.toMap(), enableAfter) },
                shape = CircleShape,
                colors = ButtonDefaults.buttonColors(
                    containerColor = colors.primaryButton,
                    contentColor = colors.onPrimaryButton,
                ),
                modifier = Modifier
                    .fillMaxWidth()
                    .height(44.dp),
            ) {
                Text(strings.save, fontSize = 14.sp, fontWeight = FontWeight.Medium)
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun McpConfigSheet(
    mcp: McpPresetWire,
    onDismiss: () -> Unit,
    onSave: (Map<String, String>) -> Unit,
    onDisconnect: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val fields = mcp.allFields
    val values = remember(mcp.name) {
        mutableStateMapOf<String, String>().apply {
            fields.forEach { f -> put(f.resolvedKey, f.value.orEmpty()) }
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
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 18.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(mcp.displayName?.ifBlank { null } ?: mcp.name, color = colors.ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
            val desc = mcp.description.orEmpty()
            if (desc.isNotBlank()) {
                Text(desc, color = colors.muted, fontSize = 13.sp)
            }
            fields.forEach { field ->
                OutlinedTextField(
                    value = values[field.resolvedKey].orEmpty(),
                    onValueChange = { values[field.resolvedKey] = it },
                    label = { Text(field.label.ifBlank { field.resolvedKey }, fontSize = 12.5.sp) },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                if (mcp.connected) {
                    OutlinedButton(
                        onClick = onDisconnect,
                        shape = CircleShape,
                        modifier = Modifier.weight(1f),
                    ) {
                        Text(strings.disabled, color = colors.danger)
                    }
                }
                Button(
                    onClick = { onSave(values.toMap()) },
                    shape = CircleShape,
                    colors = ButtonDefaults.buttonColors(
                        containerColor = colors.primaryButton,
                        contentColor = colors.onPrimaryButton,
                    ),
                    modifier = Modifier.weight(1f),
                ) {
                    Text(strings.save)
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AddCustomMcpSheet(
    onDismiss: () -> Unit,
    onAdd: (String, String, String, String) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var name by remember { mutableStateOf("") }
    var transport by remember { mutableStateOf("stdio") }
    var command by remember { mutableStateOf("") }
    var url by remember { mutableStateOf("") }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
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
            Text(strings.addCustomMcp, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            OutlinedTextField(
                value = name,
                onValueChange = { name = it },
                label = { Text("Name") },
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            )
            SegmentedTrack(
                options = listOf("stdio" to "stdio", "streamableHttp" to "HTTP", "sse" to "SSE"),
                selected = transport,
                onSelect = { transport = it },
            )
            if (transport == "stdio") {
                OutlinedTextField(
                    value = command,
                    onValueChange = { command = it },
                    label = { Text("Command (e.g. npx -y ...)") },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
            } else {
                OutlinedTextField(
                    value = url,
                    onValueChange = { url = it },
                    label = { Text("Server URL") },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
            }
            Button(
                onClick = { onAdd(name.trim(), transport, command.trim(), url.trim()) },
                enabled = name.isNotBlank() && (if (transport == "stdio") command.isNotBlank() else url.isNotBlank()),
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
private fun ImportMcpJsonSheet(
    onDismiss: () -> Unit,
    onImport: (String) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var raw by remember { mutableStateOf("") }

    ModalBottomSheet(
        onDismissRequest = onDismiss,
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
            Text(strings.importJson, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            OutlinedTextField(
                value = raw,
                onValueChange = { raw = it },
                placeholder = { Text("{\"mcpServers\": { ... }}", fontFamily = FontFamily.Monospace, fontSize = 12.sp) },
                minLines = 5,
                maxLines = 10,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            )
            Button(
                onClick = { onImport(raw) },
                enabled = raw.isNotBlank(),
                shape = CircleShape,
                colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                modifier = Modifier.fillMaxWidth().height(44.dp),
            ) {
                Text(strings.confirm)
            }
        }
    }
}
