package ai.nanobot.android.ui.apps

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.state.ExtensionsSection
import ai.nanobot.android.ui.chrome.WorkspaceTopBar
import ai.nanobot.core.design.*
import ai.nanobot.core.protocol.*
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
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
import androidx.compose.ui.graphics.Path
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonPrimitive
import java.text.NumberFormat

/**
 * Pixel-faithful Compose port of nanobot WebUI mobile Extensions Hub:
 * - **Tools**: CLI Apps (install/test/update/uninstall + detail sheet), MCP Servers (status badges,
 *   OAuth connect/sign-out, per-tool enable/disable, proxy toggle, test/reconnect/remove, custom + import),
 *   and Agent Plugins (included skills + server inspection).
 * - **Skills**: Installed grouped by Custom / Built-in / Other, Skill Detail sheet with missing
 *   requirements + copyable install commands + collapsible RichMarkdown SKILL.md + typed-name delete,
 *   and ClawHub / skills.sh / SkillHub Marketplace with provider filter, sparkline trends, and security confirm.
 * - **Channels**: Split No-install vs Requires-dependencies catalog, schema-driven multi-type config form
 *   with localized channel translations, Check connection validation, multi-instance selector, live QR/OAuth
 *   Connect flow (`QrCodeCard` + polling), dependency installer, restart banner, and 2-step OTP Pairing approvals.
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
    var toolsKind by remember { mutableStateOf("all") } // all | cli | mcp | plugins
    var toolsReadyOnly by remember { mutableStateOf(false) }

    var skillsMode by remember { mutableStateOf("installed") } // installed | marketplace
    var skillsFilter by remember { mutableStateOf("all") } // all | enabled | disabled
    var marketplaceProvider by remember { mutableStateOf("all") } // all | skills_sh | skillhub
    var confirmInstallSkill by remember { mutableStateOf<MarketplaceSkillWire?>(null) }

    var channelsEnabledOnly by remember { mutableStateOf(false) }
    var confirmDenyCode by remember { mutableStateOf<String?>(null) }

    var activeCliAppName by remember { mutableStateOf<String?>(null) }
    var activeMcpName by remember { mutableStateOf<String?>(null) }
    var showAddMcpSheet by remember { mutableStateOf(false) }
    var showImportMcpSheet by remember { mutableStateOf(false) }
    var activeChannelName by remember { mutableStateOf<String?>(null) }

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

    // Marketplace search with WebUI query threshold (>= 2 ASCII chars or >= 1 non-ASCII char, or empty for trending)
    LaunchedEffect(section, skillsMode, searchQuery, marketplaceProvider) {
        if (section == ExtensionsSection.SKILLS && skillsMode == "marketplace") {
            val trimmed = searchQuery.trim()
            val valid = trimmed.isEmpty() || trimmed.length >= 2 || trimmed.any { it.code > 127 }
            if (valid) {
                delay(260L)
                vm.loadMarketplace(trimmed, marketplaceProvider)
            }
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
                // 3-tab SegmentedTrack: Tools | Skills | Channels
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
                        val hasPlugins = admin.mcpPresets.any { it.isAgentPlugin() }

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
                                    if (hasPlugins) {
                                        FilterPill(strings.rawText("settings.apps.filterPlugins"), toolsKind == "plugins") {
                                            toolsKind = "plugins"
                                        }
                                    }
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
                        val installedCliNames = admin.cliApps.filter { it.installed }.map { it.name }.toSet()
                        val filteredCli = if (toolsKind == "mcp" || toolsKind == "plugins") emptyList() else admin.cliApps.filter { app ->
                            val dn = app.displayName.orEmpty()
                            val desc = app.description.orEmpty()
                            (!toolsReadyOnly || app.installed) &&
                                (q.isEmpty() || app.name.lowercase().contains(q) || dn.lowercase().contains(q) || desc.lowercase().contains(q))
                        }
                        val filteredMcp = if (toolsKind == "cli") emptyList() else admin.mcpPresets.filter { mcp ->
                            val isPlugin = mcp.isAgentPlugin()
                            val kindOk = when (toolsKind) {
                                "plugins" -> isPlugin
                                "mcp" -> !isPlugin
                                else -> true
                            }
                            // Deduplicate plugin/server rows managed by an installed CLI app in All view
                            val cliOwner = mcp.managedByCli
                            val hiddenByCli = toolsKind == "all" && !cliOwner.isNullOrBlank() && cliOwner in installedCliNames
                            val dn = mcp.displayName.orEmpty()
                            val desc = mcp.description.orEmpty()
                            kindOk && !hiddenByCli && (!toolsReadyOnly || mcp.isReady) &&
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
                                        val emptyTitle = when {
                                            admin.appsLoading -> strings.loading
                                            toolsKind == "plugins" -> strings.rawText("settings.apps.emptyPlugins")
                                            toolsReadyOnly -> strings.rawText("settings.apps.emptyReady")
                                            else -> strings.rawText("settings.apps.empty")
                                        }
                                        QuietEmptyState(title = emptyTitle)
                                    } else {
                                        filteredCli.forEach { app ->
                                            CliAppRow(
                                                app = app,
                                                busy = admin.busyKey == "cli:${app.name}",
                                                onClick = { activeCliAppName = app.name },
                                                onInstall = { vm.runCliAppAction("install", app.name) },
                                            )
                                        }
                                        filteredMcp.forEach { mcp ->
                                            McpRow(
                                                mcp = mcp,
                                                busy = admin.busyKey == "mcp:${mcp.name}" || admin.busyKey == "mcp-oauth:${mcp.name}",
                                                onToggle = { enabled ->
                                                    if (enabled && ((mcp.isOAuth && !mcp.oauthAuthenticated) || mcp.hasMissingRequiredFields())) {
                                                        activeMcpName = mcp.name
                                                    } else {
                                                        vm.runMcpAction(if (enabled) "enable" else "disable", mcp.name)
                                                    }
                                                },
                                                onConfigure = { activeMcpName = mcp.name },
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
                                } else {
                                    Row(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .horizontalScroll(rememberScrollState()),
                                        horizontalArrangement = Arrangement.spacedBy(4.dp),
                                        verticalAlignment = Alignment.CenterVertically,
                                    ) {
                                        FilterPill(
                                            strings.rawText("settings.skills.marketplaceProviderAll"),
                                            marketplaceProvider == "all",
                                        ) { marketplaceProvider = "all" }
                                        FilterPill("skills.sh", marketplaceProvider == "skills_sh") { marketplaceProvider = "skills_sh" }
                                        FilterPill("SkillHub", marketplaceProvider == "skillhub") { marketplaceProvider = "skillhub" }
                                    }
                                }

                                WebSearchField(
                                    value = searchQuery,
                                    onValueChange = { searchQuery = it },
                                    placeholder = if (skillsMode == "installed") strings.searchSkills
                                    else strings.rawText("settings.skills.marketplaceSearchPlaceholder"),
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

                            val customSkills = filtered.filter { it.source.equals("workspace", ignoreCase = true) }
                            val builtinSkills = filtered.filter { it.source.equals("builtin", ignoreCase = true) }
                            val otherSkills = filtered.filter {
                                !it.source.equals("workspace", ignoreCase = true) && !it.source.equals("builtin", ignoreCase = true)
                            }
                            val groups = listOf(
                                strings.customSkillsGroup to customSkills,
                                strings.builtInLabel to builtinSkills,
                                strings.otherSkillsGroup to otherSkills,
                            ).filter { it.second.isNotEmpty() }

                            if (groups.isEmpty()) {
                                item(key = "skills-empty") {
                                    SurfaceGroup(cornerRadius = 22.dp) {
                                        QuietEmptyState(
                                            title = if (admin.appsLoading) strings.loading
                                            else strings.rawText("settings.skills.noMatching"),
                                        )
                                    }
                                }
                            } else {
                                groups.forEach { (groupLabel, list) ->
                                    item(key = "skills-group-$groupLabel") {
                                        SurfaceGroup(cornerRadius = 22.dp) {
                                            Column(modifier = Modifier.padding(vertical = 8.dp)) {
                                                Row(
                                                    modifier = Modifier
                                                        .fillMaxWidth()
                                                        .padding(horizontal = 18.dp, vertical = 10.dp),
                                                    verticalAlignment = Alignment.CenterVertically,
                                                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                                                ) {
                                                    Text(groupLabel, color = colors.muted, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                                                    Text("${list.size}", color = colors.muted.copy(alpha = 0.72f), fontSize = 13.sp)
                                                }
                                                list.forEach { sk ->
                                                    SkillWebUiRow(
                                                        skill = sk,
                                                        onClick = { vm.openSkillDetail(sk.name) },
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }
                        } else {
                            item(key = "mkt-card") {
                                SurfaceGroup(cornerRadius = 22.dp) {
                                    Column(modifier = Modifier.padding(vertical = 8.dp)) {
                                        if (searchQuery.isBlank() && admin.marketplaceSkills.isNotEmpty()) {
                                            Text(
                                                text = strings.rawText("settings.skills.marketplaceTrendingTitle"),
                                                color = colors.muted,
                                                fontSize = 13.sp,
                                                fontWeight = FontWeight.Medium,
                                                modifier = Modifier.padding(horizontal = 18.dp, vertical = 8.dp),
                                            )
                                        }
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
                                            val emptyMsg = if (searchQuery.isNotBlank()) {
                                                strings.rawText("settings.skills.marketplaceEmpty", "query" to searchQuery.trim())
                                            } else {
                                                strings.noMatches
                                            }
                                            QuietEmptyState(title = emptyMsg)
                                        } else {
                                            admin.marketplaceSkills.forEachIndexed { idx, item ->
                                                if (idx > 0) GroupHairline()
                                                MarketplaceSkillRow(
                                                    item = item,
                                                    trend = admin.marketplaceTrends[item.resolvedSkillId]
                                                        ?: admin.marketplaceTrends[item.id]
                                                        ?: admin.marketplaceTrends[item.name],
                                                    globalInstallSupported = admin.marketplaceInstallSupported,
                                                    busy = admin.busyKey == "mkt:${item.resolvedSkillId}",
                                                    onInstall = { confirmInstallSkill = item },
                                                )
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }

                    ExtensionsSection.CHANNELS -> {
                        val anyRestartRequired = admin.channels.any { it.requiresRestart || it.restartPending }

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

                        if (anyRestartRequired) {
                            item(key = "ch-restart") {
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(16.dp))
                                        .background(colors.warningContainer)
                                        .padding(horizontal = 14.dp, vertical = 12.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Icon(Icons.Outlined.RestartAlt, null, tint = colors.warning, modifier = Modifier.size(18.dp))
                                    Text(
                                        text = strings.rawText("settings.channels.restartRequired"),
                                        color = colors.ink,
                                        fontSize = 12.5.sp,
                                        modifier = Modifier.weight(1f),
                                    )
                                    SmallOutlineChip(strings.rawText("settings.channels.restartShort")) {
                                        vm.restartGateway()
                                    }
                                }
                            }
                        }

                        // Pending channel pairing approvals with 2-step deny (`settings.pairing.deny`) & expiry/delivery status
                        if (admin.channelPairing.isNotEmpty()) {
                            item(key = "ch-pairing") {
                                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                    SectionHeading(
                                        title = strings.pendingPairing,
                                        trailingText = strings.rawText("app.pairing.queueCount", "count" to "${admin.channelPairing.size}"),
                                    )
                                    SurfaceGroup(cornerRadius = 22.dp) {
                                        admin.channelPairing.forEachIndexed { idx, req ->
                                            if (idx > 0) GroupHairline()
                                            ChannelPairingRow(
                                                request = req,
                                                confirmingDeny = confirmDenyCode == req.code,
                                                busy = admin.busyKey == "pair:${req.code}",
                                                onApprove = {
                                                    confirmDenyCode = null
                                                    vm.decideChannelPairing("approve", req.code)
                                                },
                                                onDeny = {
                                                    if (confirmDenyCode == req.code) {
                                                        confirmDenyCode = null
                                                        vm.decideChannelPairing("deny", req.code)
                                                    } else {
                                                        confirmDenyCode = req.code
                                                    }
                                                },
                                            )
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
                        val readyChannels = filteredChannels.filter { !it.requiresDependencies || it.installed }
                        val installNeededChannels = filteredChannels.filter { it.requiresDependencies && !it.installed }

                        if (filteredChannels.isEmpty()) {
                            item(key = "channels-empty") {
                                SurfaceGroup(cornerRadius = 22.dp) {
                                    QuietEmptyState(title = if (admin.appsLoading) strings.loading else strings.rawText("settings.channels.noResults"))
                                }
                            }
                        } else {
                            if (readyChannels.isNotEmpty()) {
                                item(key = "channels-ready-list") {
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Text(
                                            text = strings.noInstallNeeded,
                                            color = colors.muted,
                                            fontSize = 13.sp,
                                            modifier = Modifier.padding(horizontal = 6.dp),
                                        )
                                        SurfaceGroup(cornerRadius = 22.dp) {
                                            Column(modifier = Modifier.padding(vertical = 6.dp)) {
                                                readyChannels.forEach { ch ->
                                                    ChannelWebUiRow(
                                                        channel = ch,
                                                        busy = admin.busyKey == "ch:${ch.name}" || admin.busyKey == "ch-cfg:${ch.name}",
                                                        onToggle = { enabled ->
                                                            if (enabled && !ch.hasSavedConfig && (ch.allFields.isNotEmpty() || ch.supportsQrConnect)) {
                                                                vm.clearChannelValidation()
                                                                activeChannelName = ch.name
                                                            } else {
                                                                vm.setChannelEnabled(ch.name, enabled)
                                                            }
                                                        },
                                                        onClick = {
                                                            vm.clearChannelValidation()
                                                            activeChannelName = ch.name
                                                        },
                                                    )
                                                }
                                            }
                                        }
                                    }
                                }
                            }

                            if (installNeededChannels.isNotEmpty()) {
                                item(key = "channels-install-list") {
                                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                                        Text(
                                            text = strings.rawText("settings.channels.installNeeded"),
                                            color = colors.muted,
                                            fontSize = 13.sp,
                                            modifier = Modifier.padding(horizontal = 6.dp),
                                        )
                                        SurfaceGroup(cornerRadius = 22.dp) {
                                            Column(modifier = Modifier.padding(vertical = 6.dp)) {
                                                installNeededChannels.forEach { ch ->
                                                    ChannelWebUiRow(
                                                        channel = ch,
                                                        busy = admin.busyKey == "ch:${ch.name}",
                                                        onToggle = {
                                                            vm.clearChannelValidation()
                                                            activeChannelName = ch.name
                                                        },
                                                        onClick = {
                                                            vm.clearChannelValidation()
                                                            activeChannelName = ch.name
                                                        },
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

    // CLI App Detail Sheet (live lookup by name)
    val activeCliApp = remember(activeCliAppName, admin.cliApps) {
        activeCliAppName?.let { name -> admin.cliApps.firstOrNull { it.name == name } }
    }
    activeCliApp?.let { app ->
        CliAppDetailSheet(
            app = app,
            busy = admin.busyKey == "cli:${app.name}",
            onDismiss = { activeCliAppName = null },
            onInstall = { vm.runCliAppAction("install", app.name) },
            onTest = { vm.runCliAppAction("test", app.name) },
            onUpdate = { vm.runCliAppAction("update", app.name) },
            onUninstall = {
                vm.runCliAppAction("uninstall", app.name)
                activeCliAppName = null
            },
            onOpenChat = {
                activeCliAppName = null
                vm.startBlankChat()
            },
        )
    }

    // Skill Detail Sheet
    admin.selectedSkillDetail?.let { detail ->
        SkillDetailSheet(
            detail = detail,
            codeWrap = uiState.preferences.codeWrap,
            onDismiss = { vm.closeSkillDetail() },
            onToggle = { vm.setSkillEnabled(detail.name, it) },
            onCheckAgain = { vm.openSkillDetail(detail.name) },
            onDelete = { vm.deleteSkill(detail.name) },
        )
    }

    // Marketplace install security confirmation dialog
    confirmInstallSkill?.let { skill ->
        AlertDialog(
            onDismissRequest = { confirmInstallSkill = null },
            containerColor = colors.card,
            title = {
                Text(
                    text = strings.rawText("settings.skills.marketplaceConfirmTitle", "name" to skill.name),
                    color = colors.ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    text = strings.rawText(
                        "settings.skills.marketplaceConfirmDescription",
                        "provider" to skill.provider,
                        "source" to skill.source.ifBlank { skill.resolvedSkillId },
                    ),
                    color = colors.muted,
                    fontSize = 13.5.sp,
                    lineHeight = 19.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    vm.installMarketplaceSkill(skill)
                    confirmInstallSkill = null
                }) {
                    Text(strings.rawText("settings.skills.marketplaceConfirmInstall"), color = colors.ink, fontWeight = FontWeight.Medium)
                }
            },
            dismissButton = {
                TextButton(onClick = { confirmInstallSkill = null }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }

    // Channel Configure & Connect Sheet (live lookup by name)
    val activeChannel = remember(activeChannelName, admin.channels) {
        activeChannelName?.let { name -> admin.channels.firstOrNull { it.name == name } }
    }
    activeChannel?.let { ch ->
        ChannelConfigSheet(
            channel = ch,
            validation = admin.channelValidation?.takeIf { it.name.isBlank() || it.name == ch.name },
            connectFlow = admin.channelConnect,
            busy = admin.busyKey == "ch:${ch.name}" || admin.busyKey == "ch-cfg:${ch.name}" || admin.busyKey == "ch-val:${ch.name}" || admin.busyKey == "ch-conn:${ch.name}",
            onDismiss = {
                admin.channelConnect?.let { conn ->
                    if (conn.sessionId.isNotBlank() && conn.status !in setOf("connected", "failed", "expired", "cancelled")) {
                        vm.cancelChannelConnect(ch.name, conn.sessionId)
                    }
                }
                vm.clearChannelValidation()
                activeChannelName = null
            },
            onInstallDependencies = {
                vm.setChannelEnabled(ch.name, enabled = true, installOnly = true)
            },
            onToggleChannel = { enabled, instId ->
                vm.setChannelEnabled(ch.name, enabled = enabled, instanceId = instId)
            },
            onValidate = { values, instId ->
                vm.validateChannel(ch.name, values, instId)
            },
            onSave = { values, enable, instId ->
                vm.configureChannel(ch.name, values, enable = enable, instanceId = instId)
            },
            onStartConnect = { params ->
                vm.startChannelConnect(ch.name, params)
            },
            onPollConnect = { sessionId ->
                vm.pollChannelConnect(ch.name, sessionId)
            },
            onCancelConnect = { sessionId ->
                vm.cancelChannelConnect(ch.name, sessionId)
            },
            onRestart = { vm.restartGateway() },
        )
    }

    // MCP Configure & Tools Sheet (live lookup by name)
    val activeMcp = remember(activeMcpName, admin.mcpPresets) {
        activeMcpName?.let { name -> admin.mcpPresets.firstOrNull { it.name == name } }
    }
    activeMcp?.let { mcp ->
        McpConfigSheet(
            mcp = mcp,
            oauthFlow = admin.mcpOAuthFlow?.takeIf { it.name.isBlank() || it.name == mcp.name },
            busy = admin.busyKey == "mcp:${mcp.name}" || admin.busyKey == "mcp-tools:${mcp.name}" || admin.busyKey == "mcp-oauth:${mcp.name}",
            onDismiss = { activeMcpName = null },
            onSaveEnable = { values -> vm.runMcpAction("enable", mcp.name, values) },
            onTest = { vm.runMcpAction("test", mcp.name) },
            onReconnect = { vm.runMcpAction("reconnect", mcp.name) },
            onToggleProxy = { enabled -> vm.runMcpAction("proxy", mcp.name, mapOf("use_proxy" to enabled.toString())) },
            onUpdateTools = { enabledTools -> vm.updateMcpTools(mcp.name, enabledTools) },
            onStartOAuth = { values -> vm.startMcpOAuth(mcp.name, reset = false, values = values) },
            onPollOAuth = { flowId -> vm.pollMcpOAuth(flowId) },
            onCompleteOAuth = { flowId, callbackUrl -> vm.completeMcpOAuth(flowId, callbackUrl) },
            onCancelOAuth = { flowId -> vm.cancelMcpOAuth(flowId) },
            onSignOutOAuth = { vm.runMcpAction("sign_out", mcp.name) },
            onRemove = {
                vm.runMcpAction("remove", mcp.name)
                activeMcpName = null
            },
        )
    }

    if (showAddMcpSheet) {
        AddCustomMcpSheet(
            onDismiss = { showAddMcpSheet = false },
            onAdd = { name, transport, cmd, url, extra ->
                vm.addCustomMcp(name, transport, cmd, url, extra)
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

private fun McpPresetWire.isAgentPlugin(): Boolean =
    source.equals("plugin", ignoreCase = true) || pluginSkills.isNotEmpty() || pluginServers.isNotEmpty()

private fun McpPresetWire.hasMissingRequiredFields(): Boolean =
    allFields.any { it.required && !it.configured && it.value.isNullOrBlank() }

// ==================== CLI App Row & Detail Sheet ====================

@Composable
private fun CliAppRow(
    app: CliAppWire,
    busy: Boolean,
    onClick: () -> Unit,
    onInstall: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val title = app.displayName?.ifBlank { null } ?: app.name
    val desc = app.description.orEmpty()

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        CatalogLogo(url = app.logoUrl, brandColor = app.brandColor, name = title, size = 34.dp)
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
                app.version?.takeIf { it.isNotBlank() }?.let { ver ->
                    Text(ver, color = colors.muted.copy(alpha = 0.72f), fontSize = 11.sp, fontFamily = FontFamily.Monospace)
                }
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
        } else if (app.installed) {
            ToneBadge(strings.rawText("settings.cliApps.readyStatus"), BadgeTone.SUCCESS, dot = true)
        } else if (app.installSupported) {
            SmallOutlineChip(strings.install, onClick = onInstall)
        } else {
            ToneBadge(strings.rawText("settings.cliApps.unavailable"), BadgeTone.NEUTRAL)
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun CliAppDetailSheet(
    app: CliAppWire,
    busy: Boolean,
    onDismiss: () -> Unit,
    onInstall: () -> Unit,
    onTest: () -> Unit,
    onUpdate: () -> Unit,
    onUninstall: () -> Unit,
    onOpenChat: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val clipboard = LocalClipboardManager.current
    val uriHandler = LocalUriHandler.current
    val title = app.displayName?.ifBlank { null } ?: app.name

    var showUninstallConfirm by remember { mutableStateOf(false) }
    var copiedTry by remember { mutableStateOf(false) }

    LaunchedEffect(copiedTry) {
        if (copiedTry) {
            delay(1500L)
            copiedTry = false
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
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                CatalogLogo(url = app.logoUrl, brandColor = app.brandColor, name = title, size = 38.dp)
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                    Text(title, color = colors.ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        ToneBadge(
                            label = if (app.installed) strings.rawText("settings.cliApps.statusInstalled") else strings.rawText("settings.apps.cliLabel"),
                            tone = if (app.installed) BadgeTone.SUCCESS else BadgeTone.NEUTRAL,
                            dot = app.installed,
                        )
                        app.version?.takeIf { it.isNotBlank() }?.let {
                            Text(it, color = colors.muted, fontSize = 11.5.sp, fontFamily = FontFamily.Monospace)
                        }
                    }
                }
            }

            app.description?.takeIf { it.isNotBlank() }?.let { desc ->
                Text(desc, color = colors.muted, fontSize = 13.5.sp, lineHeight = 19.sp)
            }

            app.entryPoint?.takeIf { it.isNotBlank() }?.let { ep ->
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.inset)
                        .padding(horizontal = 12.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(ep, color = colors.ink, fontSize = 12.5.sp, fontFamily = FontFamily.Monospace)
                    Icon(
                        imageVector = Icons.Outlined.ContentCopy,
                        contentDescription = strings.copy,
                        tint = colors.muted,
                        modifier = Modifier
                            .size(16.dp)
                            .clickable { clipboard.setText(AnnotatedString(ep)) },
                    )
                }
            }

            if (app.installed) {
                // Ready usage hint matching CliAppReadyPanel
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.secondary.copy(alpha = 0.7f))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = strings.rawText("settings.cliApps.readyPrompt", "name" to app.name),
                        color = colors.muted,
                        fontSize = 12.5.sp,
                    )
                    Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                        SmallOutlineChip(
                            label = if (copiedTry) strings.rawText("settings.cliApps.readyCopied")
                            else strings.rawText("settings.cliApps.readyTry", "name" to app.name),
                        ) {
                            clipboard.setText(AnnotatedString("@${app.name} "))
                            copiedTry = true
                        }
                        SmallOutlineChip(strings.rawText("settings.cliApps.openChat"), onClick = onOpenChat)
                    }
                }

                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        enabled = !busy,
                        onClick = onTest,
                        shape = CircleShape,
                        modifier = Modifier.weight(1f),
                    ) {
                        Text(strings.rawText("settings.cliApps.test"), color = colors.ink, fontSize = 12.5.sp)
                    }
                    OutlinedButton(
                        enabled = !busy,
                        onClick = onUpdate,
                        shape = CircleShape,
                        modifier = Modifier.weight(1f),
                    ) {
                        Text(strings.rawText("settings.cliApps.update"), color = colors.ink, fontSize = 12.5.sp)
                    }
                }

                OutlinedButton(
                    enabled = !busy,
                    onClick = { showUninstallConfirm = true },
                    shape = CircleShape,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Icon(Icons.Outlined.Delete, null, tint = colors.danger, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(strings.uninstallCli, color = colors.danger, fontSize = 13.sp)
                }
            } else if (app.installSupported) {
                Button(
                    enabled = !busy,
                    onClick = onInstall,
                    shape = CircleShape,
                    colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                    modifier = Modifier.fillMaxWidth().height(44.dp),
                ) {
                    if (busy) {
                        CircularProgressIndicator(strokeWidth = 2.dp, color = colors.onPrimaryButton, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(8.dp))
                    }
                    Text(strings.install)
                }
            }

            app.docsUrl?.takeIf { it.isNotBlank() }?.let { url ->
                TextButton(
                    onClick = { runCatching { uriHandler.openUri(url) } },
                    modifier = Modifier.align(Alignment.End),
                ) {
                    Icon(Icons.Outlined.OpenInNew, null, tint = colors.muted, modifier = Modifier.size(15.dp))
                    Spacer(Modifier.width(5.dp))
                    Text(strings.rawText("settings.mcp.openDocs"), color = colors.muted, fontSize = 12.5.sp)
                }
            }
        }
    }

    if (showUninstallConfirm) {
        AlertDialog(
            onDismissRequest = { showUninstallConfirm = false },
            containerColor = colors.card,
            title = {
                Text(
                    strings.rawText("settings.cliApps.uninstallConfirmTitle", "name" to title),
                    color = colors.ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    strings.rawText("settings.cliApps.uninstallConfirmDescription", "name" to title),
                    color = colors.muted,
                    fontSize = 13.5.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showUninstallConfirm = false
                    onUninstall()
                }) {
                    Text(strings.uninstallCli, color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { showUninstallConfirm = false }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }
}

// ==================== MCP Row & Rich Management Sheet ====================

@Composable
private fun McpRow(
    mcp: McpPresetWire,
    busy: Boolean,
    onToggle: (Boolean) -> Unit,
    onConfigure: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val title = mcp.displayName?.ifBlank { null } ?: mcp.name
    val desc = mcp.description.orEmpty()
    val isPlugin = mcp.isAgentPlugin()

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onConfigure)
            .padding(horizontal = 18.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        CatalogLogo(url = mcp.logoUrl, brandColor = mcp.brandColor, name = title, size = 34.dp)
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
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
                Text(
                    text = if (isPlugin) strings.rawText("settings.apps.pluginDetails") else strings.rawText("settings.apps.mcpLabel"),
                    color = colors.indigo,
                    fontSize = 10.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                )
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                when {
                    mcp.isFailed -> ToneBadge(strings.rawText("settings.mcp.connectionFailed"), BadgeTone.DANGER, dot = true)
                    mcp.isConnecting -> ToneBadge(strings.rawText("settings.mcp.connectingLabel"), BadgeTone.BRAND, dot = true)
                    mcp.isConnected -> ToneBadge(strings.connected, BadgeTone.SUCCESS, dot = true)
                    mcp.hasMissingRequiredFields() && mcp.configured ->
                        ToneBadge(strings.rawText("settings.mcp.statusMissingCredentials"), BadgeTone.WARNING)
                }
                val toolCount = mcp.toolCount ?: mcp.toolNames.size
                if (toolCount > 0) {
                    Text(
                        text = strings.rawText("settings.mcp.selectedCount", "count" to "${mcp.enabledTools.ifEmpty { mcp.toolNames }.size}"),
                        color = colors.muted.copy(alpha = 0.78f),
                        fontSize = 11.5.sp,
                    )
                }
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
            WebSwitch(checked = mcp.enabled || mcp.isConnected, onCheckedChange = onToggle)
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun McpConfigSheet(
    mcp: McpPresetWire,
    oauthFlow: McpOAuthFlowWire?,
    busy: Boolean,
    onDismiss: () -> Unit,
    onSaveEnable: (Map<String, String>) -> Unit,
    onTest: () -> Unit,
    onReconnect: () -> Unit,
    onToggleProxy: (Boolean) -> Unit,
    onUpdateTools: (List<String>) -> Unit,
    onStartOAuth: (Map<String, String>) -> Unit,
    onPollOAuth: (String) -> Unit,
    onCompleteOAuth: (String, String) -> Unit,
    onCancelOAuth: (String) -> Unit,
    onSignOutOAuth: () -> Unit,
    onRemove: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val uriHandler = LocalUriHandler.current
    val title = mcp.displayName?.ifBlank { null } ?: mcp.name
    val fields = mcp.allFields

    val values = remember(mcp.name) {
        mutableStateMapOf<String, String>().apply {
            fields.forEach { f -> put(f.resolvedKey, f.value.orEmpty()) }
        }
    }
    val dirtyKeys = remember(mcp.name) { mutableStateListOf<String>() }
    val secretVisible = remember(mcp.name) { mutableStateMapOf<String, Boolean>() }

    var toolSearch by remember(mcp.name) { mutableStateOf("") }
    val initialEnabledTools = remember(mcp.name, mcp.toolNames, mcp.enabledTools) {
        if (mcp.enabledTools.isNotEmpty()) mcp.enabledTools.toSet() else mcp.toolNames.toSet()
    }
    var selectedTools by remember(mcp.name, mcp.toolNames, mcp.enabledTools) { mutableStateOf(initialEnabledTools) }
    var callbackUrlInput by remember(oauthFlow?.flowId) { mutableStateOf("") }
    var showRemoveConfirm by remember { mutableStateOf(false) }

    // Poll active MCP OAuth flow while pending
    LaunchedEffect(oauthFlow?.flowId, oauthFlow?.status) {
        val f = oauthFlow ?: return@LaunchedEffect
        val terminal = setOf("connected", "authorized", "failed", "cancelled", "expired")
        while (f.flowId.isNotBlank() && f.status.lowercase() !in terminal) {
            delay(2000L)
            onPollOAuth(f.flowId)
        }
    }

    fun buildChangedValues(): Map<String, String> =
        dirtyKeys.distinct().associateWith { k -> values[k].orEmpty() }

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
            // Header
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                CatalogLogo(url = mcp.logoUrl, brandColor = mcp.brandColor, name = title, size = 36.dp)
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(title, color = colors.ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                    Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                        val (stLabel, stTone) = when {
                            mcp.isFailed -> strings.rawText("settings.mcp.connectionFailed") to BadgeTone.DANGER
                            mcp.isConnecting -> strings.rawText("settings.mcp.connectingLabel") to BadgeTone.BRAND
                            mcp.isConnected -> strings.connected to BadgeTone.SUCCESS
                            mcp.configured -> strings.rawText("settings.mcp.statusConfigured") to BadgeTone.NEUTRAL
                            else -> strings.rawText("settings.mcp.statusNotInstalled") to BadgeTone.NEUTRAL
                        }
                        ToneBadge(stLabel, stTone, dot = true)
                        mcp.transport?.takeIf { it.isNotBlank() }?.let { tr ->
                            Text(tr, color = colors.muted, fontSize = 11.5.sp, fontFamily = FontFamily.Monospace)
                        }
                    }
                }
            }

            mcp.description?.takeIf { it.isNotBlank() }?.let { desc ->
                Text(desc, color = colors.muted, fontSize = 13.sp, lineHeight = 18.sp)
            }
            mcp.connectionSummary?.takeIf { it.isNotBlank() }?.let { summary ->
                Text(summary, color = colors.muted, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
            }

            // Runtime error banner
            mcp.error?.takeIf { it.isNotBlank() }?.let { err ->
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.dangerContainer)
                        .padding(12.dp),
                ) {
                    Text(err, color = colors.danger, fontSize = 12.5.sp, lineHeight = 18.sp)
                }
            }

            // OAuth Sign-in / Flow section
            if (mcp.isOAuth) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.secondary.copy(alpha = 0.7f))
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(strings.rawText("settings.oauth.authentication"), color = colors.ink, fontSize = 13.sp, fontWeight = FontWeight.SemiBold)
                    if (oauthFlow != null && oauthFlow.status.lowercase() !in setOf("connected", "authorized", "cancelled")) {
                        Text(
                            text = oauthFlow.error?.takeIf { it.isNotBlank() }
                                ?: strings.rawText("settings.mcp.finishSignInInBrowser"),
                            color = if (!oauthFlow.error.isNullOrBlank()) colors.danger else colors.muted,
                            fontSize = 12.5.sp,
                        )
                        oauthFlow.authorizationUrl?.takeIf { it.isNotBlank() }?.let { url ->
                            Button(
                                onClick = { runCatching { uriHandler.openUri(url) } },
                                shape = CircleShape,
                                colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Icon(Icons.Outlined.OpenInNew, null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text(strings.rawText("settings.mcp.continueSignIn"))
                            }
                        }
                        if (!oauthFlow.completionInput.isNullOrBlank() || oauthFlow.status == "manual_callback") {
                            Text(strings.rawText("settings.mcp.manualCallbackHelp"), color = colors.muted, fontSize = 12.sp)
                            OutlinedTextField(
                                value = callbackUrlInput,
                                onValueChange = { callbackUrlInput = it },
                                label = { Text(strings.rawText("settings.oauth.callbackUrl")) },
                                singleLine = true,
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.fillMaxWidth(),
                            )
                            Button(
                                enabled = callbackUrlInput.isNotBlank(),
                                onClick = { onCompleteOAuth(oauthFlow.flowId, callbackUrlInput.trim()) },
                                shape = CircleShape,
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                Text(strings.rawText("settings.oauth.finishSignIn"))
                            }
                        }
                        TextButton(onClick = { onCancelOAuth(oauthFlow.flowId) }) {
                            Text(strings.cancel, color = colors.muted)
                        }
                    } else if (mcp.oauthAuthenticated) {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.SpaceBetween,
                            verticalAlignment = Alignment.CenterVertically,
                        ) {
                            ToneBadge(strings.rawText("settings.oauth.signedIn"), BadgeTone.SUCCESS, dot = true)
                            OutlinedButton(onClick = onSignOutOAuth, shape = CircleShape) {
                                Text(strings.rawText("settings.oauth.signOut"), color = colors.danger, fontSize = 12.5.sp)
                            }
                        }
                    } else {
                        Button(
                            enabled = !busy,
                            onClick = { onStartOAuth(buildChangedValues()) },
                            shape = CircleShape,
                            colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                            modifier = Modifier.fillMaxWidth().height(42.dp),
                        ) {
                            Text(strings.rawText("settings.oauth.signIn"))
                        }
                    }
                }
            }

            // Credential / Config fields with secret masking
            if (fields.isNotEmpty()) {
                fields.forEach { field ->
                    val key = field.resolvedKey
                    val isVisible = secretVisible[key] == true
                    OutlinedTextField(
                        value = values[key].orEmpty(),
                        onValueChange = {
                            values[key] = it
                            if (key !in dirtyKeys) dirtyKeys.add(key)
                        },
                        label = { Text(field.label.ifBlank { key }, fontSize = 12.5.sp) },
                        placeholder = {
                            val hint = if (field.configured && field.secret) {
                                strings.rawText("settings.mcp.keepExisting")
                            } else {
                                field.placeholder.orEmpty()
                            }
                            if (hint.isNotBlank()) Text(hint, color = colors.muted.copy(alpha = 0.7f), fontSize = 12.5.sp)
                        },
                        visualTransformation = if (field.secret && !isVisible) PasswordVisualTransformation() else VisualTransformation.None,
                        trailingIcon = if (field.secret) {
                            {
                                IconButton(onClick = { secretVisible[key] = !isVisible }) {
                                    Icon(
                                        imageVector = if (isVisible) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                        contentDescription = null,
                                        tint = colors.muted,
                                        modifier = Modifier.size(18.dp),
                                    )
                                }
                            }
                        } else null,
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }

            // Proxy toggle + Test / Reconnect quick actions
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.inset)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(strings.useProxyLabel, color = colors.ink, fontSize = 13.5.sp)
                WebSwitch(checked = mcp.useProxy, enabled = !busy, onCheckedChange = onToggleProxy)
            }

            Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                OutlinedButton(
                    enabled = !busy,
                    onClick = onTest,
                    shape = CircleShape,
                    modifier = Modifier.weight(1f),
                ) {
                    Text(strings.mcpTest, color = colors.ink, fontSize = 12.5.sp)
                }
                OutlinedButton(
                    enabled = !busy,
                    onClick = onReconnect,
                    shape = CircleShape,
                    modifier = Modifier.weight(1f),
                ) {
                    Text(strings.reconnect, color = colors.ink, fontSize = 12.5.sp)
                }
            }

            // Per-tool enable/disable list
            if (mcp.toolNames.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "${strings.rawText("settings.mcp.toolScope")} (${selectedTools.size}/${mcp.toolNames.size})",
                            color = colors.ink,
                            fontSize = 13.5.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            SmallOutlineChip(strings.rawText("settings.mcp.allTools")) { selectedTools = mcp.toolNames.toSet() }
                            SmallOutlineChip(strings.rawText("settings.mcp.noTools")) { selectedTools = emptySet() }
                        }
                    }

                    if (mcp.toolNames.size > 5) {
                        WebSearchField(
                            value = toolSearch,
                            onValueChange = { toolSearch = it },
                            placeholder = strings.rawText("settings.mcp.searchToolsPlaceholder"),
                        )
                    }

                    val tq = toolSearch.trim().lowercase()
                    val visibleTools = mcp.toolNames.filter { t ->
                        tq.isEmpty() || t.lowercase().contains(tq) || mcp.toolDescriptions[t].orEmpty().lowercase().contains(tq)
                    }
                    SurfaceGroup(cornerRadius = 14.dp) {
                        if (visibleTools.isEmpty()) {
                            QuietEmptyState(title = strings.rawText("settings.mcp.noMatchingTools"))
                        } else {
                            visibleTools.forEachIndexed { idx, toolName ->
                                if (idx > 0) GroupHairline(inset = 12.dp)
                                val checked = toolName in selectedTools
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clickable {
                                            selectedTools = if (checked) selectedTools - toolName else selectedTools + toolName
                                        }
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                                        Text(toolName, color = colors.ink, fontSize = 13.sp, fontFamily = FontFamily.Monospace)
                                        mcp.toolDescriptions[toolName]?.takeIf { it.isNotBlank() }?.let { td ->
                                            Text(td, color = colors.muted, fontSize = 11.5.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                        }
                                    }
                                    WebSwitch(
                                        checked = checked,
                                        onCheckedChange = { on ->
                                            selectedTools = if (on) selectedTools + toolName else selectedTools - toolName
                                        },
                                    )
                                }
                            }
                        }
                    }

                    if (selectedTools != initialEnabledTools) {
                        Button(
                            enabled = !busy,
                            onClick = { onUpdateTools(selectedTools.toList()) },
                            shape = CircleShape,
                            colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                            modifier = Modifier.fillMaxWidth().height(42.dp),
                        ) {
                            Text(strings.rawText("settings.mcp.applyChanges"))
                        }
                    }
                }
            }

            // Agent plugin included skills
            if (mcp.pluginSkills.isNotEmpty()) {
                Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                    Text(
                        text = "${strings.rawText("settings.apps.pluginSkills")} (${strings.rawText("settings.apps.pluginSkillCount", "count" to "${mcp.pluginSkills.size}")})",
                        color = colors.ink,
                        fontSize = 13.5.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    SurfaceGroup(cornerRadius = 14.dp) {
                        mcp.pluginSkills.forEachIndexed { idx, sk ->
                            if (idx > 0) GroupHairline(inset = 12.dp)
                            Column(modifier = Modifier.padding(horizontal = 12.dp, vertical = 9.dp)) {
                                Text(sk.name, color = colors.ink, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                                if (sk.description.isNotBlank()) {
                                    Text(sk.description, color = colors.muted, fontSize = 12.sp, maxLines = 2, overflow = TextOverflow.Ellipsis)
                                }
                            }
                        }
                    }
                }
            }

            // Primary Save / Connect + Remove row
            Row(horizontalArrangement = Arrangement.spacedBy(10.dp), modifier = Modifier.fillMaxWidth()) {
                if (mcp.configured || mcp.installed || mcp.isConnected || mcp.enabled) {
                    OutlinedButton(
                        enabled = !busy,
                        onClick = { showRemoveConfirm = true },
                        shape = CircleShape,
                        modifier = Modifier.weight(1f).height(44.dp),
                    ) {
                        Text(strings.mcpRemove, color = colors.danger)
                    }
                }
                Button(
                    enabled = !busy,
                    onClick = { onSaveEnable(buildChangedValues()) },
                    shape = CircleShape,
                    colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                    modifier = Modifier.weight(1f).height(44.dp),
                ) {
                    Text(if (mcp.configured || mcp.isConnected) strings.save else strings.mcpConnect)
                }
            }

            mcp.docsUrl?.takeIf { it.isNotBlank() }?.let { url ->
                TextButton(
                    onClick = { runCatching { uriHandler.openUri(url) } },
                    modifier = Modifier.align(Alignment.End),
                ) {
                    Icon(Icons.Outlined.OpenInNew, null, tint = colors.muted, modifier = Modifier.size(15.dp))
                    Spacer(Modifier.width(5.dp))
                    Text(strings.rawText("settings.mcp.openDocs"), color = colors.muted, fontSize = 12.5.sp)
                }
            }
        }
    }

    if (showRemoveConfirm) {
        AlertDialog(
            onDismissRequest = { showRemoveConfirm = false },
            containerColor = colors.card,
            title = {
                Text(
                    strings.rawText("settings.mcp.removeConfirmTitle", "name" to title),
                    color = colors.ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    strings.rawText("settings.mcp.removeConfirmDescription", "name" to title),
                    color = colors.muted,
                    fontSize = 13.5.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    showRemoveConfirm = false
                    onRemove()
                }) {
                    Text(strings.mcpRemove, color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { showRemoveConfirm = false }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }
}

// ==================== Skills Rows & Detail Sheet ====================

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

@Composable
private fun MarketplaceSkillRow(
    item: MarketplaceSkillWire,
    trend: List<Int>?,
    globalInstallSupported: Boolean,
    busy: Boolean,
    onInstall: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val uriHandler = LocalUriHandler.current
    val status = item.resolvedStatus
    val canInstall = item.installSupported || globalInstallSupported
    val countVal = item.installs ?: item.downloads

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 18.dp, vertical = 13.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(10.dp),
    ) {
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(5.dp)) {
                item.rank?.takeIf { it > 0 }?.let { r ->
                    Text("#$r", color = colors.muted.copy(alpha = 0.7f), fontSize = 11.5.sp, fontFamily = FontFamily.Monospace)
                }
                Text(
                    text = item.name,
                    color = colors.ink,
                    fontSize = 15.sp,
                    fontWeight = FontWeight.SemiBold,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (item.verified) {
                    Icon(Icons.Rounded.Verified, contentDescription = null, tint = colors.brand, modifier = Modifier.size(14.dp))
                }
            }
            item.description?.takeIf { it.isNotBlank() }?.let { desc ->
                Text(
                    text = desc,
                    color = colors.muted,
                    fontSize = 13.sp,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                if (item.source.isNotBlank()) {
                    Text(item.source, color = colors.muted.copy(alpha = 0.75f), fontSize = 11.5.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                if (countVal != null && countVal > 0L) {
                    val formatted = remember(countVal) { NumberFormat.getIntegerInstance().format(countVal) }
                    Text(
                        text = strings.rawText("settings.skills.marketplaceInstalls", "formattedCount" to formatted),
                        color = colors.muted.copy(alpha = 0.75f),
                        fontSize = 11.5.sp,
                    )
                }
                if (!trend.isNullOrEmpty() && trend.size >= 2) {
                    MiniSparkline(points = trend, color = colors.brand, modifier = Modifier.width(36.dp).height(14.dp))
                }
            }
        }

        if (item.url.isNotBlank()) {
            IconButton(
                onClick = { runCatching { uriHandler.openUri(item.url) } },
                modifier = Modifier.size(28.dp),
            ) {
                Icon(Icons.Outlined.OpenInNew, contentDescription = null, tint = colors.muted, modifier = Modifier.size(15.dp))
            }
        }

        when {
            busy -> CircularProgressIndicator(strokeWidth = 2.dp, color = colors.muted, modifier = Modifier.size(18.dp))
            status == "installed" -> ToneBadge(strings.rawText("settings.skills.marketplaceInstalled"), BadgeTone.SUCCESS)
            status == "conflict" -> ToneBadge(strings.rawText("settings.skills.marketplaceNameConflict"), BadgeTone.WARNING)
            status == "unknown" -> ToneBadge(strings.rawText("settings.skills.marketplaceOriginUnknown"), BadgeTone.NEUTRAL)
            canInstall -> SmallOutlineChip(strings.installSkill, onClick = onInstall)
        }
    }
}

@Composable
private fun MiniSparkline(points: List<Int>, color: Color, modifier: Modifier = Modifier) {
    Canvas(modifier = modifier) {
        if (points.size < 2) return@Canvas
        val minVal = points.min().toFloat()
        val maxVal = points.max().toFloat()
        val span = (maxVal - minVal).coerceAtLeast(1f)
        val stepX = size.width / (points.size - 1).toFloat()
        val path = Path()
        points.forEachIndexed { i, v ->
            val x = i * stepX
            val y = size.height - ((v - minVal) / span) * (size.height - 2f) - 1f
            if (i == 0) path.moveTo(x, y) else path.lineTo(x, y)
        }
        drawPath(path = path, color = color, style = Stroke(width = 1.5.dp.toPx(), cap = StrokeCap.Round))
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun SkillDetailSheet(
    detail: SkillDetailWire,
    codeWrap: Boolean,
    onDismiss: () -> Unit,
    onToggle: (Boolean) -> Unit,
    onCheckAgain: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val clipboard = LocalClipboardManager.current

    var instructionsExpanded by remember(detail.name) { mutableStateOf(true) }
    var showDeleteConfirm by remember(detail.name) { mutableStateOf(false) }
    var deleteTypedName by remember(detail.name) { mutableStateOf("") }

    val sourceLabel = when (detail.source.lowercase()) {
        "workspace" -> strings.customSkillsGroup
        "builtin" -> strings.builtInLabel
        else -> detail.source.ifBlank { strings.otherSkillsGroup }
    }
    val reqs = detail.requirements
    val hasMissing = !detail.available || !reqs?.missingBins.isNullOrEmpty() || !reqs?.missingEnv.isNullOrEmpty()
    val (frontmatterEntries, markdownBody) = remember(detail.rawMarkdown) {
        splitSkillFrontmatter(detail.rawMarkdown.orEmpty())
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
                .padding(bottom = 26.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(4.dp)) {
                    Text(detail.name, color = colors.ink, fontSize = 17.sp, fontWeight = FontWeight.SemiBold)
                    ToneBadge(sourceLabel, BadgeTone.NEUTRAL)
                }
                WebSwitch(checked = detail.enabled, onCheckedChange = onToggle)
            }

            if (detail.description.isNotBlank()) {
                Text(detail.description, color = colors.muted, fontSize = 13.5.sp, lineHeight = 19.sp)
            }

            // Missing requirements & copyable install options
            if (hasMissing) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.warningContainer)
                        .padding(12.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(strings.rawText("settings.skills.setupRequired"), color = colors.warning, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
                        SmallOutlineChip(strings.rawText("settings.skills.checkAgain"), onClick = onCheckAgain)
                    }
                    detail.unavailableReason?.takeIf { it.isNotBlank() }?.let { reason ->
                        Text(reason, color = colors.ink, fontSize = 12.5.sp)
                    }
                    reqs?.missingBins?.takeIf { it.isNotEmpty() }?.let { bins ->
                        Text(
                            text = "${strings.rawText("settings.skills.missingCommands")}: ${bins.joinToString(", ")}",
                            color = colors.ink,
                            fontSize = 12.5.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                    reqs?.missingEnv?.takeIf { it.isNotEmpty() }?.let { envs ->
                        Text(
                            text = "${strings.rawText("settings.skills.missingEnvironment")}: ${envs.joinToString(", ")}",
                            color = colors.ink,
                            fontSize = 12.5.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                    detail.installOptions.forEach { opt ->
                        if (opt.command.isNotBlank()) {
                            Row(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .clip(RoundedCornerShape(10.dp))
                                    .background(colors.inset)
                                    .padding(horizontal = 10.dp, vertical = 8.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(8.dp),
                            ) {
                                Text(
                                    text = opt.command,
                                    color = colors.ink,
                                    fontSize = 12.sp,
                                    fontFamily = FontFamily.Monospace,
                                    modifier = Modifier.weight(1f),
                                )
                                Icon(
                                    imageVector = Icons.Outlined.ContentCopy,
                                    contentDescription = strings.rawText("settings.skills.copySetupCommand"),
                                    tint = colors.muted,
                                    modifier = Modifier
                                        .size(16.dp)
                                        .clickable { clipboard.setText(AnnotatedString(opt.command)) },
                                )
                            }
                        }
                    }
                }
            }

            // Parsed YAML frontmatter metadata chips
            if (frontmatterEntries.isNotEmpty()) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    frontmatterEntries.forEach { (k, v) ->
                        ToneBadge("$k: $v", BadgeTone.NEUTRAL)
                    }
                }
            }

            // Collapsible SKILL.md RichMarkdown viewer
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(10.dp))
                    .clickable { instructionsExpanded = !instructionsExpanded }
                    .padding(vertical = 4.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(strings.rawText("settings.skills.instructionsTitle"), color = colors.ink, fontSize = 13.5.sp, fontWeight = FontWeight.SemiBold)
                Icon(
                    imageVector = if (instructionsExpanded) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                    contentDescription = null,
                    tint = colors.muted,
                    modifier = Modifier.size(18.dp),
                )
            }

            AnimatedVisibility(visible = instructionsExpanded) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.inset)
                        .padding(14.dp),
                ) {
                    if (markdownBody.isBlank()) {
                        Text(strings.rawText("settings.skills.rawInstructionsEmpty"), color = colors.muted, fontSize = 13.sp)
                    } else {
                        RichMarkdown(markdown = markdownBody, codeWrap = codeWrap)
                    }
                }
            }

            if (detail.deletable) {
                OutlinedButton(
                    onClick = {
                        deleteTypedName = ""
                        showDeleteConfirm = true
                    },
                    shape = CircleShape,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Icon(Icons.Outlined.Delete, null, tint = colors.danger, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text(strings.rawText("settings.skills.deleteAction"), color = colors.danger)
                }
            }
        }
    }

    if (showDeleteConfirm) {
        AlertDialog(
            onDismissRequest = { showDeleteConfirm = false },
            containerColor = colors.card,
            title = {
                Text(
                    strings.rawText("settings.skills.deleteConfirmTitle", "name" to detail.name),
                    color = colors.ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    Text(strings.rawText("settings.skills.deleteConfirmDescription"), color = colors.muted, fontSize = 13.sp)
                    Text(strings.rawText("settings.skills.deleteConfirmName", "name" to detail.name), color = colors.ink, fontSize = 12.5.sp)
                    OutlinedTextField(
                        value = deleteTypedName,
                        onValueChange = { deleteTypedName = it },
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(
                    enabled = deleteTypedName.trim() == detail.name,
                    onClick = {
                        showDeleteConfirm = false
                        onDelete()
                    },
                ) {
                    Text(strings.rawText("settings.skills.deleteConfirmAction"), color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { showDeleteConfirm = false }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }
}

private fun splitSkillFrontmatter(raw: String): Pair<List<Pair<String, String>>, String> {
    val norm = raw.replace("\r\n", "\n").trimStart()
    if (!norm.startsWith("---\n")) return emptyList<Pair<String, String>>() to norm
    val endIdx = norm.indexOf("\n---", startIndex = 4)
    if (endIdx < 0) return emptyList<Pair<String, String>>() to norm
    val fmBlock = norm.substring(4, endIdx)
    val body = norm.substring(endIdx + 4).trimStart('\n', '\r')
    val entries = fmBlock.lines().mapNotNull { line ->
        val sep = line.indexOf(':')
        if (sep <= 0) null
        else {
            val k = line.substring(0, sep).trim()
            val v = line.substring(sep + 1).trim().trim('"', '\'')
            if (k.isNotEmpty() && v.isNotEmpty() && k != "description" && k != "name") k to v else null
        }
    }
    return entries to body
}

// ==================== Channels Pairing, Catalog & Schema-Driven Config ====================

@Composable
private fun ChannelPairingRow(
    request: ChannelPairingRequestWire,
    confirmingDeny: Boolean,
    busy: Boolean,
    onApprove: () -> Unit,
    onDeny: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current

    var nowMs by remember(request.code) { mutableLongStateOf(System.currentTimeMillis()) }
    LaunchedEffect(request.code, request.expiresAtMs, request.expiresInSeconds) {
        if (request.expiresAtMs != null || request.expiresInSeconds != null) {
            while (true) {
                delay(1000L)
                nowMs = System.currentTimeMillis()
            }
        }
    }

    val remSec = remember(request, nowMs) {
        val expAt = request.expiresAtMs
        val expIn = request.expiresInSeconds
        when {
            expAt != null && expAt > 0L -> ((expAt - nowMs) / 1000L).coerceAtLeast(0L)
            expIn != null -> expIn.toLong().coerceAtLeast(0L)
            else -> null
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .padding(horizontal = 16.dp, vertical = 13.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            ChannelLogo(name = request.channel, size = 30.dp)
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = request.senderName?.takeIf { it.isNotBlank() } ?: request.senderId,
                    color = colors.ink,
                    fontSize = 14.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Row(horizontalArrangement = Arrangement.spacedBy(6.dp), verticalAlignment = Alignment.CenterVertically) {
                    Text("${request.channel} · ${request.code}", color = colors.muted, fontSize = 12.sp, fontFamily = FontFamily.Monospace)
                    if (remSec != null) {
                        val dur = if (remSec >= 60L) {
                            strings.rawText("app.pairing.expiresMinutes", "count" to "${(remSec + 59L) / 60L}")
                        } else {
                            strings.rawText("app.pairing.expiresSeconds", "count" to "$remSec")
                        }
                        Text(dur, color = if (remSec < 30L) colors.warning else colors.muted, fontSize = 11.sp)
                    }
                }
            }
        }

        when (request.deliveryStatus?.lowercase()) {
            "sending" -> Text(strings.rawText("app.pairing.deliverySending"), color = colors.muted, fontSize = 12.sp, lineHeight = 16.sp)
            "failed" -> Text(strings.rawText("app.pairing.deliveryFailed"), color = colors.danger, fontSize = 12.sp, lineHeight = 16.sp)
        }

        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.End,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (busy) {
                CircularProgressIndicator(strokeWidth = 2.dp, color = colors.muted, modifier = Modifier.size(18.dp))
            } else {
                OutlinedButton(
                    onClick = onDeny,
                    shape = CircleShape,
                    contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
                    modifier = Modifier.height(32.dp),
                ) {
                    Text(
                        text = if (confirmingDeny) strings.confirmDeny else strings.deny,
                        color = if (confirmingDeny) colors.danger else colors.ink,
                        fontSize = 12.sp,
                    )
                }
                Spacer(Modifier.width(8.dp))
                Button(
                    onClick = onApprove,
                    shape = CircleShape,
                    contentPadding = PaddingValues(horizontal = 14.dp, vertical = 4.dp),
                    colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                    modifier = Modifier.height(32.dp),
                ) {
                    Text(strings.approve, fontSize = 12.sp)
                }
            }
        }
    }
}

@Composable
private fun ChannelWebUiRow(
    channel: NanobotFeatureWire,
    busy: Boolean,
    onToggle: (Boolean) -> Unit,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val needsDeps = channel.requiresDependencies && !channel.installed

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onClick)
            .padding(horizontal = 18.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        ChannelLogo(name = channel.name, displayName = channel.displayName, size = 30.dp)
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Text(
                text = channel.displayName?.ifBlank { null } ?: channel.name,
                color = colors.ink,
                fontSize = 15.5.sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
            when {
                !channel.resolvedError.isNullOrBlank() -> {
                    Text(channel.resolvedError.orEmpty(), color = colors.danger, fontSize = 12.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                }
                channel.runtimeStatus == "starting" -> {
                    Text(strings.rawText("settings.channels.runtimeStarting"), color = colors.warning, fontSize = 12.sp)
                }
                channel.instances.size > 1 -> {
                    val activeInst = channel.instances.count { it.enabled }
                    Text("$activeInst / ${channel.instances.size}", color = colors.muted, fontSize = 12.sp)
                }
                !needsDeps && !channel.hasSavedConfig && !channel.enabled && channel.name != "websocket" -> {
                    Text(strings.needsSetup, color = colors.muted, fontSize = 12.sp)
                }
            }
        }
        if (busy) {
            CircularProgressIndicator(strokeWidth = 2.dp, color = colors.muted, modifier = Modifier.size(18.dp))
        } else if (needsDeps) {
            SmallOutlineChip(strings.rawText("settings.channels.install"), onClick = onClick)
        } else {
            WebSwitch(
                checked = channel.enabled,
                onCheckedChange = onToggle,
                enabled = channel.name != "websocket",
            )
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun ChannelConfigSheet(
    channel: NanobotFeatureWire,
    validation: ChannelValidationWire?,
    connectFlow: ChannelConnectWire?,
    busy: Boolean,
    onDismiss: () -> Unit,
    onInstallDependencies: () -> Unit,
    onToggleChannel: (enabled: Boolean, instanceId: String?) -> Unit,
    onValidate: (values: Map<String, String?>, instanceId: String?) -> Unit,
    onSave: (values: Map<String, String?>, enable: Boolean?, instanceId: String?) -> Unit,
    onStartConnect: (params: Map<String, JsonElement>) -> Unit,
    onPollConnect: (sessionId: String) -> Unit,
    onCancelConnect: (sessionId: String) -> Unit,
    onRestart: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val uriHandler = LocalUriHandler.current

    val instances = channel.instances
    var selectedInstanceId by remember(channel.name, instances) {
        mutableStateOf(instances.firstOrNull()?.id)
    }
    val activeInstance = instances.firstOrNull { it.id == selectedInstanceId }

    val fields = channel.allFields
    val requiredFields = remember(fields) { fields.filter { it.required } }
    val optionalFields = remember(fields) { fields.filter { !it.required } }
    val hasFieldSplit = requiredFields.isNotEmpty() && optionalFields.isNotEmpty()
    var showAdvanced by remember(channel.name) { mutableStateOf(!hasFieldSplit) }

    fun savedValueFor(field: ChannelFieldWire): String {
        val instMap = activeInstance?.configValues
        if (instMap != null) {
            instMap[field.resolvedI18nKey]?.let { return it }
            instMap[field.resolvedKey]?.let { return it }
        }
        return channel.fieldValue(field.resolvedI18nKey).ifEmpty { channel.fieldValue(field.resolvedKey) }
    }

    fun isConfiguredFor(field: ChannelFieldWire): Boolean {
        val instFields = activeInstance?.configuredFields
        if (instFields != null) {
            if (field.resolvedI18nKey in instFields || field.resolvedKey in instFields) return true
        }
        return channel.isFieldConfigured(field.resolvedI18nKey) || channel.isFieldConfigured(field.resolvedKey)
    }

    val values = remember(channel.name, selectedInstanceId, channel.configValues, activeInstance?.configValues) {
        mutableStateMapOf<String, String>().apply {
            fields.forEach { f ->
                val saved = savedValueFor(f)
                put(f.resolvedKey, if (saved.isBlank() && !f.isSecret) f.defaultValue.orEmpty() else saved)
            }
        }
    }
    val dirtyKeys = remember(channel.name, selectedInstanceId) { mutableStateListOf<String>() }
    val removedSecrets = remember(channel.name, selectedInstanceId) { mutableStateListOf<String>() }
    val secretVisible = remember(channel.name, selectedInstanceId) { mutableStateMapOf<String, Boolean>() }
    var feishuDomain by remember(channel.name) { mutableStateOf("feishu") }
    var formError by remember(channel.name, selectedInstanceId) { mutableStateOf<String?>(null) }

    // Auto-poll active QR/OAuth channel connect session
    LaunchedEffect(connectFlow?.sessionId, connectFlow?.status) {
        val flow = connectFlow ?: return@LaunchedEffect
        val terminal = setOf("connected", "failed", "expired", "cancelled")
        while (flow.sessionId.isNotBlank() && flow.status.lowercase() !in terminal) {
            delay((flow.intervalMs ?: 2000L).coerceIn(1000L, 10_000L))
            onPollConnect(flow.sessionId)
        }
    }

    fun buildPayloadMap(): Map<String, String?> {
        val map = linkedMapOf<String, String?>()
        for (f in fields) {
            val k = f.resolvedKey
            when {
                k in removedSecrets -> map[k] = null
                k in dirtyKeys -> map[k] = values[k].orEmpty()
            }
        }
        return map
    }

    fun missingRequiredLabels(): List<String> = requiredFields.filter { f ->
        val k = f.resolvedKey
        val current = values[k].orEmpty().trim()
        val hasSaved = isConfiguredFor(f) && k !in removedSecrets
        current.isEmpty() && !hasSaved
    }.map { f -> strings.channelFieldLabel(channel.name, f.resolvedI18nKey, f.resolvedLabel) }

    val needsDeps = channel.requiresDependencies && !channel.installed

    ModalBottomSheet(
        onDismissRequest = onDismiss,
        containerColor = colors.card,
        shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
    ) {
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .heightIn(max = 640.dp)
                .verticalScroll(rememberScrollState())
                .padding(horizontal = 18.dp)
                .padding(bottom = 28.dp),
            verticalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            // Header + status badge + enable toggle
            Row(
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                ChannelLogo(name = channel.name, displayName = channel.displayName, size = 34.dp)
                Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
                    Text(
                        text = channel.displayName?.ifBlank { null } ?: channel.name,
                        color = colors.ink,
                        fontSize = 17.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                    val rtStatus = activeInstance?.runtimeStatus ?: channel.runtimeStatus
                    val (badgeText, badgeTone) = when {
                        rtStatus == "failed" -> strings.rawText("settings.channels.runtimeFailed") to BadgeTone.DANGER
                        rtStatus == "starting" -> strings.rawText("settings.channels.runtimeStarting") to BadgeTone.WARNING
                        (activeInstance?.running ?: channel.running) -> strings.connected to BadgeTone.SUCCESS
                        (activeInstance?.enabled ?: channel.enabled) -> strings.enabled to BadgeTone.NEUTRAL
                        else -> strings.rawText("settings.channels.runtimeStopped") to BadgeTone.NEUTRAL
                    }
                    ToneBadge(badgeText, badgeTone, dot = true)
                }
                if (!needsDeps && channel.name != "websocket") {
                    WebSwitch(
                        checked = activeInstance?.enabled ?: channel.enabled,
                        enabled = !busy,
                        onCheckedChange = { enabled -> onToggleChannel(enabled, selectedInstanceId) },
                    )
                }
            }

            // Runtime error banner
            val errMsg = activeInstance?.runtimeError?.ifBlank { null } ?: channel.resolvedError
            if (!errMsg.isNullOrBlank()) {
                Box(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.dangerContainer)
                        .padding(12.dp),
                ) {
                    Text(errMsg, color = colors.danger, fontSize = 12.5.sp, lineHeight = 18.sp)
                }
            }

            // Restart required notice
            if (channel.requiresRestart || channel.restartPending) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(12.dp))
                        .background(colors.warningContainer)
                        .padding(12.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = strings.rawText("settings.channels.restartAfterInstall"),
                        color = colors.ink,
                        fontSize = 12.5.sp,
                        modifier = Modifier.weight(1f),
                    )
                    SmallOutlineChip(strings.rawText("settings.channels.restartShort"), onClick = onRestart)
                }
            }

            // Dependency installer block
            if (needsDeps) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(14.dp))
                        .background(colors.secondary.copy(alpha = 0.72f))
                        .padding(14.dp),
                    verticalArrangement = Arrangement.spacedBy(8.dp),
                ) {
                    Text(
                        text = strings.rawText("settings.channels.installDependenciesHint", "name" to (channel.displayName ?: channel.name)),
                        color = colors.ink,
                        fontSize = 13.sp,
                        lineHeight = 18.sp,
                    )
                    if (channel.dependencies.isNotEmpty()) {
                        Text(strings.rawText("settings.channels.requiredPackages"), color = colors.muted, fontSize = 11.5.sp)
                        Text(
                            text = channel.dependencies.joinToString("\n"),
                            color = colors.ink,
                            fontSize = 12.sp,
                            fontFamily = FontFamily.Monospace,
                        )
                    }
                    if (channel.installSupported) {
                        Button(
                            enabled = !busy,
                            onClick = onInstallDependencies,
                            shape = CircleShape,
                            colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                            modifier = Modifier.fillMaxWidth().height(42.dp),
                        ) {
                            if (busy) {
                                CircularProgressIndicator(strokeWidth = 2.dp, color = colors.onPrimaryButton, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(8.dp))
                            }
                            Text(strings.installDependencies)
                        }
                    } else {
                        Text(strings.rawText("settings.channels.manualInstallHint"), color = colors.muted, fontSize = 12.sp, lineHeight = 17.sp)
                    }
                }
            }

            // Multi-instance selector (WeChat, Feishu, etc.)
            if (instances.size > 1) {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    instances.forEach { inst ->
                        val label = inst.displayName?.ifBlank { null } ?: inst.name.ifBlank { inst.id }
                        FilterPill(label = label, selected = selectedInstanceId == inst.id) {
                            selectedInstanceId = inst.id
                        }
                    }
                }
            }

            // Interactive QR / OAuth Connect Flow (WhatsApp, Weixin, Feishu, QQ, Linear)
            if (channel.supportsQrConnect && !needsDeps) {
                Column(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(16.dp))
                        .background(colors.secondary.copy(alpha = 0.65f))
                        .padding(14.dp),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    if (channel.name == "feishu" && connectFlow == null) {
                        Row(horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                            FilterPill("Feishu", feishuDomain == "feishu") { feishuDomain = "feishu" }
                            FilterPill("Lark", feishuDomain == "lark") { feishuDomain = "lark" }
                        }
                    }

                    if (connectFlow != null) {
                        connectFlow.qrUrl?.takeIf { it.isNotBlank() }?.let { qrUrl ->
                            QrCodeCard(content = qrUrl, size = 200.dp)
                            if (qrUrl.startsWith("http://", ignoreCase = true) ||
                                qrUrl.startsWith("https://", ignoreCase = true)
                            ) {
                                OutlinedButton(
                                    onClick = { runCatching { uriHandler.openUri(qrUrl) } },
                                    shape = CircleShape,
                                ) {
                                    Icon(Icons.Outlined.OpenInNew, null, tint = colors.ink, modifier = Modifier.size(15.dp))
                                    Spacer(Modifier.width(5.dp))
                                    Text(strings.rawText("settings.channels.open"), color = colors.ink, fontSize = 12.5.sp)
                                }
                            }
                        }
                        val statusTone = when (connectFlow.status.lowercase()) {
                            "connected" -> BadgeTone.SUCCESS
                            "failed", "expired", "cancelled" -> BadgeTone.DANGER
                            else -> BadgeTone.BRAND
                        }
                        ToneBadge(connectFlow.status, statusTone, dot = true)
                        connectFlow.message?.takeIf { it.isNotBlank() }?.let { msg ->
                            Text(msg, color = colors.muted, fontSize = 12.5.sp)
                        }
                        Row(horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                            if (connectFlow.status.lowercase() in setOf("failed", "expired", "cancelled")) {
                                Button(
                                    onClick = {
                                        val params = buildMap<String, JsonElement> {
                                            if (channel.name == "feishu") put("domain", JsonPrimitive(feishuDomain))
                                            selectedInstanceId?.let { put("instance_id", JsonPrimitive(it)) }
                                        }
                                        onStartConnect(params)
                                    },
                                    shape = CircleShape,
                                ) {
                                    Text(strings.rawText("settings.channels.scanAgain"))
                                }
                            }
                            if (connectFlow.sessionId.isNotBlank()) {
                                OutlinedButton(
                                    onClick = { onCancelConnect(connectFlow.sessionId) },
                                    shape = CircleShape,
                                ) {
                                    Text(strings.cancel, color = colors.muted)
                                }
                            }
                        }
                    } else {
                        Button(
                            enabled = !busy,
                            onClick = {
                                val params = buildMap<String, JsonElement> {
                                    if (channel.name == "feishu") put("domain", JsonPrimitive(feishuDomain))
                                    selectedInstanceId?.let { put("instance_id", JsonPrimitive(it)) }
                                }
                                onStartConnect(params)
                            },
                            shape = CircleShape,
                            colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                            modifier = Modifier.fillMaxWidth().height(42.dp),
                        ) {
                            Icon(Icons.Outlined.QrCode2, null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text(strings.rawText("settings.channels.connect"))
                        }
                    }
                }
            }

            // Schema-driven config fields (required + optional/Advanced)
            if (fields.isEmpty() && !channel.supportsQrConnect && !needsDeps) {
                Text(strings.noAdditionalFields, color = colors.muted, fontSize = 13.5.sp)
            } else if (fields.isNotEmpty() && !needsDeps) {
                if (requiredFields.isNotEmpty()) {
                    Text(strings.rawText("settings.channels.requiredSetup"), color = colors.muted, fontSize = 12.sp, fontWeight = FontWeight.Medium)
                    requiredFields.forEach { field ->
                        ChannelSchemaFieldInput(
                            channelName = channel.name,
                            field = field,
                            value = values[field.resolvedKey].orEmpty(),
                            isConfigured = isConfiguredFor(field),
                            markedForRemoval = field.resolvedKey in removedSecrets,
                            secretVisible = secretVisible[field.resolvedKey] == true,
                            onToggleSecretVisible = { secretVisible[field.resolvedKey] = !(secretVisible[field.resolvedKey] == true) },
                            onToggleRemoveSecret = {
                                val k = field.resolvedKey
                                if (k in removedSecrets) removedSecrets.remove(k) else removedSecrets.add(k)
                            },
                            onValueChange = { next ->
                                val k = field.resolvedKey
                                values[k] = next
                                removedSecrets.remove(k)
                                if (k !in dirtyKeys) dirtyKeys.add(k)
                                formError = null
                            },
                        )
                    }
                }

                if (optionalFields.isNotEmpty()) {
                    if (hasFieldSplit) {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .clip(RoundedCornerShape(8.dp))
                                .clickable { showAdvanced = !showAdvanced }
                                .padding(vertical = 4.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.SpaceBetween,
                        ) {
                            Text(strings.rawText("settings.channels.advanced"), color = colors.muted, fontSize = 13.sp, fontWeight = FontWeight.Medium)
                            Icon(
                                imageVector = if (showAdvanced) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                                contentDescription = null,
                                tint = colors.muted,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    }
                    AnimatedVisibility(visible = showAdvanced) {
                        Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                            optionalFields.forEach { field ->
                                ChannelSchemaFieldInput(
                                    channelName = channel.name,
                                    field = field,
                                    value = values[field.resolvedKey].orEmpty(),
                                    isConfigured = isConfiguredFor(field),
                                    markedForRemoval = field.resolvedKey in removedSecrets,
                                    secretVisible = secretVisible[field.resolvedKey] == true,
                                    onToggleSecretVisible = { secretVisible[field.resolvedKey] = !(secretVisible[field.resolvedKey] == true) },
                                    onToggleRemoveSecret = {
                                        val k = field.resolvedKey
                                        if (k in removedSecrets) removedSecrets.remove(k) else removedSecrets.add(k)
                                    },
                                    onValueChange = { next ->
                                        val k = field.resolvedKey
                                        values[k] = next
                                        removedSecrets.remove(k)
                                        if (k !in dirtyKeys) dirtyKeys.add(k)
                                        formError = null
                                    },
                                )
                            }
                        }
                    }
                }

                // Validation results card
                if (validation != null) {
                    Column(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(
                                when (validation.status) {
                                    "connected" -> colors.successContainer
                                    "invalid" -> colors.dangerContainer
                                    else -> colors.secondary
                                },
                            )
                            .padding(12.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        val valKey = "settings.channels.validation.${validation.status}"
                        Text(
                            text = if (strings.hasKey(valKey)) strings.rawText(valKey) else validation.status,
                            color = colors.ink,
                            fontSize = 13.sp,
                            fontWeight = FontWeight.SemiBold,
                        )
                        validation.identity?.let { id ->
                            val who = listOfNotNull(id.name, id.workspace, id.account).filter { it.isNotBlank() }.joinToString(" · ")
                            if (who.isNotBlank()) Text(who, color = colors.muted, fontSize = 12.sp)
                        }
                        validation.message?.takeIf { it.isNotBlank() }?.let { msg ->
                            Text(msg, color = colors.muted, fontSize = 12.sp)
                        }
                        validation.checks.forEach { chk ->
                            Row(
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(6.dp),
                            ) {
                                Icon(
                                    imageVector = when (chk.status) {
                                        "ok", "pass", "passed" -> Icons.Rounded.CheckCircle
                                        "error", "fail", "failed" -> Icons.Outlined.ErrorOutline
                                        else -> Icons.Outlined.Info
                                    },
                                    contentDescription = null,
                                    tint = when (chk.status) {
                                        "ok", "pass", "passed" -> colors.success
                                        "error", "fail", "failed" -> colors.danger
                                        else -> colors.muted
                                    },
                                    modifier = Modifier.size(14.dp),
                                )
                                Text(
                                    text = listOfNotNull(chk.label.ifBlank { chk.id }, chk.message?.ifBlank { null }).joinToString(": "),
                                    color = colors.ink,
                                    fontSize = 12.sp,
                                )
                            }
                        }
                    }
                }

                if (!formError.isNullOrBlank()) {
                    Text(formError.orEmpty(), color = colors.danger, fontSize = 12.5.sp)
                }

                // Action buttons: Check connection, Save settings, Save & Enable
                if (channel.setup?.verifiesConnection == true) {
                    OutlinedButton(
                        enabled = !busy,
                        onClick = { onValidate(buildPayloadMap(), selectedInstanceId) },
                        shape = CircleShape,
                        modifier = Modifier.fillMaxWidth().height(42.dp),
                    ) {
                        Text(strings.checkConnection, color = colors.ink, fontSize = 13.sp)
                    }
                }

                Row(modifier = Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                    OutlinedButton(
                        enabled = !busy,
                        onClick = {
                            onSave(buildPayloadMap(), null, selectedInstanceId)
                        },
                        shape = CircleShape,
                        modifier = Modifier.weight(1f).height(44.dp),
                    ) {
                        Text(strings.saveSettings, color = colors.ink, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
                    }
                    if (channel.name != "websocket") {
                        Button(
                            enabled = !busy,
                            onClick = {
                                val missing = missingRequiredLabels()
                                if (missing.isNotEmpty()) {
                                    formError = strings.rawText("settings.channels.validationFailed")
                                } else {
                                    onSave(buildPayloadMap(), true, selectedInstanceId)
                                }
                            },
                            shape = CircleShape,
                            colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                            modifier = Modifier.weight(1f).height(44.dp),
                        ) {
                            Text(strings.saveAndEnable, fontSize = 13.sp, fontWeight = FontWeight.Medium, maxLines = 1, overflow = TextOverflow.Ellipsis)
                        }
                    }
                }
            }

            // Official setup link
            channel.setup?.officialUrl?.takeIf { it.isNotBlank() }?.let { url ->
                TextButton(
                    onClick = { runCatching { uriHandler.openUri(url) } },
                    modifier = Modifier.align(Alignment.End),
                ) {
                    Icon(Icons.Outlined.OpenInNew, null, tint = colors.muted, modifier = Modifier.size(15.dp))
                    Spacer(Modifier.width(5.dp))
                    Text(strings.rawText("settings.channels.officialSetup"), color = colors.muted, fontSize = 12.5.sp)
                }
            }
        }
    }
}

@Composable
private fun ChannelSchemaFieldInput(
    channelName: String,
    field: ChannelFieldWire,
    value: String,
    isConfigured: Boolean,
    markedForRemoval: Boolean,
    secretVisible: Boolean,
    onToggleSecretVisible: () -> Unit,
    onToggleRemoveSecret: () -> Unit,
    onValueChange: (String) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val label = strings.channelFieldLabel(channelName, field.resolvedI18nKey, field.resolvedLabel)
    val placeholder = strings.channelFieldPlaceholder(channelName, field.resolvedI18nKey, field.placeholder.orEmpty())
    val kind = field.kind?.lowercase().orEmpty()

    when {
        kind == "bool" || kind == "boolean" -> {
            val checked = value.equals("true", ignoreCase = true) || value == "1"
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .clip(RoundedCornerShape(12.dp))
                    .background(colors.inset)
                    .padding(horizontal = 12.dp, vertical = 10.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                Text(label, color = colors.ink, fontSize = 13.5.sp, modifier = Modifier.weight(1f))
                WebSwitch(checked = checked, onCheckedChange = { onValueChange(it.toString()) })
            }
        }

        field.choices.isNotEmpty() -> {
            Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(label, color = colors.muted, fontSize = 12.5.sp)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(6.dp),
                ) {
                    field.choices.forEach { choice ->
                        val choiceLabel = strings.channelFieldChoice(channelName, field.resolvedI18nKey, choice)
                        FilterPill(label = choiceLabel, selected = value == choice) {
                            onValueChange(choice)
                        }
                    }
                }
            }
        }

        field.isSecret -> {
            Column(verticalArrangement = Arrangement.spacedBy(4.dp)) {
                OutlinedTextField(
                    value = if (markedForRemoval) "" else value,
                    onValueChange = onValueChange,
                    enabled = !markedForRemoval,
                    label = { Text(label, fontSize = 12.5.sp) },
                    placeholder = {
                        val hint = when {
                            markedForRemoval -> strings.rawText("settings.channels.secretWillBeRemoved")
                            isConfigured -> strings.rawText("settings.channels.savedSecretPlaceholder")
                            else -> placeholder
                        }
                        if (hint.isNotBlank()) Text(hint, color = colors.muted.copy(alpha = 0.7f), fontSize = 12.5.sp)
                    },
                    singleLine = true,
                    visualTransformation = if (secretVisible) VisualTransformation.None else PasswordVisualTransformation(),
                    trailingIcon = {
                        IconButton(onClick = onToggleSecretVisible) {
                            Icon(
                                imageVector = if (secretVisible) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                contentDescription = if (secretVisible) strings.rawText("settings.channels.hideSecret") else strings.rawText("settings.channels.showSecret"),
                                tint = colors.muted,
                                modifier = Modifier.size(18.dp),
                            )
                        }
                    },
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                if (isConfigured) {
                    Text(
                        text = if (markedForRemoval) strings.rawText("settings.channels.keepSavedSecret")
                        else strings.rawText("settings.channels.removeSavedSecret"),
                        color = if (markedForRemoval) colors.brand else colors.muted,
                        fontSize = 11.5.sp,
                        modifier = Modifier
                            .align(Alignment.End)
                            .clickable(onClick = onToggleRemoveSecret)
                            .padding(horizontal = 4.dp, vertical = 2.dp),
                    )
                }
            }
        }

        kind == "int" || kind == "float" || kind == "number" -> {
            OutlinedTextField(
                value = value,
                onValueChange = onValueChange,
                label = { Text(label, fontSize = 12.5.sp) },
                placeholder = if (placeholder.isNotBlank()) ({ Text(placeholder, color = colors.muted.copy(alpha = 0.7f), fontSize = 12.5.sp) }) else null,
                keyboardOptions = KeyboardOptions(
                    keyboardType = if (kind == "float") KeyboardType.Decimal else KeyboardType.Number,
                ),
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            )
        }

        kind == "list" || kind == "string_list" || kind == "json" -> {
            OutlinedTextField(
                value = value,
                onValueChange = onValueChange,
                label = { Text(label, fontSize = 12.5.sp) },
                placeholder = if (placeholder.isNotBlank()) ({ Text(placeholder, color = colors.muted.copy(alpha = 0.7f), fontSize = 12.5.sp) }) else null,
                textStyle = LocalTextStyle.current.copy(fontFamily = FontFamily.Monospace, fontSize = 12.5.sp),
                minLines = 2,
                maxLines = 5,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            )
        }

        else -> {
            OutlinedTextField(
                value = value,
                onValueChange = onValueChange,
                label = { Text(label, fontSize = 12.5.sp) },
                placeholder = if (placeholder.isNotBlank()) ({ Text(placeholder, color = colors.muted.copy(alpha = 0.7f), fontSize = 12.5.sp) }) else null,
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            )
        }
    }
}

// ==================== Custom MCP & Import Sheets ====================

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun AddCustomMcpSheet(
    onDismiss: () -> Unit,
    onAdd: (name: String, transport: String, command: String, url: String, extra: Map<String, JsonElement>) -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    var name by remember { mutableStateOf("") }
    var transport by remember { mutableStateOf("stdio") }
    var command by remember { mutableStateOf("") }
    var url by remember { mutableStateOf("") }
    var auth by remember { mutableStateOf("none") } // none | oauth | headers
    var showAdvanced by remember { mutableStateOf(false) }
    var argsJson by remember { mutableStateOf("") }
    var headersJson by remember { mutableStateOf("") }
    var envJson by remember { mutableStateOf("") }
    var timeoutSec by remember { mutableStateOf("") }
    var useProxy by remember { mutableStateOf(false) }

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
            Text(strings.addCustomMcp, color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            OutlinedTextField(
                value = name,
                onValueChange = { name = it },
                label = { Text(strings.mcpServerName) },
                singleLine = true,
                shape = RoundedCornerShape(12.dp),
                modifier = Modifier.fillMaxWidth(),
            )
            Text(strings.mcpTransport, color = colors.muted, fontSize = 12.sp)
            SegmentedTrack(
                options = listOf("stdio" to "stdio", "streamableHttp" to "HTTP", "sse" to "SSE"),
                selected = transport,
                onSelect = { transport = it },
            )
            if (transport == "stdio") {
                OutlinedTextField(
                    value = command,
                    onValueChange = { command = it },
                    label = { Text(strings.mcpCommand) },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
            } else {
                OutlinedTextField(
                    value = url,
                    onValueChange = { url = it },
                    label = { Text(strings.mcpServerUrl) },
                    singleLine = true,
                    shape = RoundedCornerShape(12.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                Text(strings.rawText("settings.mcp.authentication"), color = colors.muted, fontSize = 12.sp)
                SegmentedTrack(
                    options = listOf(
                        "none" to strings.rawText("settings.mcp.authNone"),
                        "oauth" to strings.rawText("settings.providers.providerGroupOAuth"),
                        "headers" to strings.rawText("settings.mcp.authHeaders"),
                    ),
                    selected = auth,
                    onSelect = { auth = it },
                )
                if (auth == "headers") {
                    OutlinedTextField(
                        value = headersJson,
                        onValueChange = { headersJson = it },
                        label = { Text(strings.rawText("settings.mcp.headers")) },
                        minLines = 2,
                        maxLines = 4,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            }

            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .clickable { showAdvanced = !showAdvanced }
                    .padding(vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Text(
                    text = if (showAdvanced) strings.rawText("settings.mcp.hideAdvanced") else strings.rawText("settings.mcp.advancedOptions"),
                    color = colors.muted,
                    fontSize = 12.5.sp,
                )
                Icon(
                    imageVector = if (showAdvanced) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                    contentDescription = null,
                    tint = colors.muted,
                    modifier = Modifier.size(16.dp),
                )
            }

            AnimatedVisibility(visible = showAdvanced) {
                Column(verticalArrangement = Arrangement.spacedBy(10.dp)) {
                    if (transport == "stdio") {
                        OutlinedTextField(
                            value = argsJson,
                            onValueChange = { argsJson = it },
                            label = { Text(strings.rawText("settings.mcp.args")) },
                            singleLine = true,
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        OutlinedTextField(
                            value = envJson,
                            onValueChange = { envJson = it },
                            label = { Text(strings.rawText("settings.mcp.env")) },
                            minLines = 2,
                            maxLines = 4,
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.fillMaxWidth(),
                        )
                    }
                    OutlinedTextField(
                        value = timeoutSec,
                        onValueChange = { timeoutSec = it.filter(Char::isDigit) },
                        label = { Text(strings.rawText("settings.mcp.timeout")) },
                        keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Number),
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(12.dp))
                            .background(colors.inset)
                            .padding(horizontal = 12.dp, vertical = 10.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.SpaceBetween,
                    ) {
                        Text(strings.useProxyLabel, color = colors.ink, fontSize = 13.5.sp)
                        WebSwitch(checked = useProxy, onCheckedChange = { useProxy = it })
                    }
                }
            }

            Button(
                onClick = {
                    val extra = buildMap<String, JsonElement> {
                        if (transport != "stdio") {
                            put("auth", JsonPrimitive(auth))
                            if (auth == "headers" && headersJson.isNotBlank()) put("headers", JsonPrimitive(headersJson.trim()))
                        } else {
                            if (argsJson.isNotBlank()) put("args", JsonPrimitive(argsJson.trim()))
                            if (envJson.isNotBlank()) put("env", JsonPrimitive(envJson.trim()))
                        }
                        timeoutSec.toIntOrNull()?.takeIf { it > 0 }?.let { put("tool_timeout", JsonPrimitive(it)) }
                        if (useProxy) put("use_proxy", JsonPrimitive(true))
                    }
                    onAdd(name.trim(), transport, command.trim(), url.trim(), extra)
                },
                enabled = name.isNotBlank() && (if (transport == "stdio") command.isNotBlank() else url.isNotBlank()),
                shape = CircleShape,
                colors = ButtonDefaults.buttonColors(containerColor = colors.primaryButton, contentColor = colors.onPrimaryButton),
                modifier = Modifier.fillMaxWidth().height(44.dp),
            ) {
                Text(strings.rawText("settings.mcp.saveCustom"))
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
            Text(strings.rawText("settings.mcp.configImport"), color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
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
                Text(strings.rawText("settings.mcp.importConfig"))
            }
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
