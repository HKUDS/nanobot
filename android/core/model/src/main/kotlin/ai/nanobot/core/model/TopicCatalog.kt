package ai.nanobot.core.model

import ai.nanobot.core.protocol.ActiveDialogueWire
import ai.nanobot.core.protocol.ChatSummaryWire
import ai.nanobot.core.protocol.SidebarStatePayload
import java.time.Instant

enum class TopicAttention { IDLE, UPDATED, RUNNING, RECOVERY }

enum class RelativeTimeUnit { NOW, MINUTES, HOURS, DAYS, WEEKS, MONTHS }

data class RelativeTimeParts(
    val unit: RelativeTimeUnit,
    val value: Long = 0L,
)

data class ElapsedDurationParts(
    val minutes: Long,
    val seconds: Long,
)

sealed interface TopicScope {
    data object All : TopicScope
    data class Project(val id: String) : TopicScope
}

data class TopicProject(
    val id: String,
    val name: String,
    val rawPath: String? = null,
    val isGeneral: Boolean = false,
    val isChannel: Boolean = false,
)

data class TopicItem(
    val session: ChatSummaryWire,
    val title: String,
    val project: TopicProject,
    val pinned: Boolean,
    val unread: Boolean,
    val queued: Boolean = false,
    val attention: TopicAttention,
    val lastActivityMs: Long,
    val runStartedMs: Long?,
    val automationCount: Int = session.automationCount,
) {
    val id: String get() = session.resolvedChatId
    val key: String get() = session.key
    val handle: String? get() = session.handle?.name?.takeIf { it.isNotBlank() }
    val isChannel: Boolean get() = session.isChannelSession
    val isTemporary: Boolean get() = session.isTemporary
    val isLive: Boolean get() = attention == TopicAttention.RUNNING || attention == TopicAttention.RECOVERY
    val canArchive: Boolean get() = !isLive && !isTemporary
    val canDelete: Boolean get() = !isChannel

    fun isStale(nowMs: Long = System.currentTimeMillis(), staleThresholdMs: Long = STALE_THRESHOLD_MS): Boolean =
        !pinned && !isLive && !unread && automationCount == 0 && lastActivityMs > 0L && (nowMs - lastActivityMs) >= staleThresholdMs

    companion object {
        const val STALE_THRESHOLD_MS: Long = 7L * 24L * 60L * 60L * 1000L
    }
}

data class TopicSection(
    val project: TopicProject,
    val topics: List<TopicItem>,
)

enum class SearchStatusFilter { ALL, ACTIVE, ARCHIVED, LIVE, RUNNING }

data class ParsedSearchQuery(
    val statusFilter: SearchStatusFilter = SearchStatusFilter.ACTIVE,
    val projectFilter: String? = null,
    val handleFilter: String? = null,
    val textTerms: List<String> = emptyList(),
) {
    val freeText: String get() = textTerms.joinToString(" ")
    val includeArchived: Boolean get() = statusFilter == SearchStatusFilter.ARCHIVED || statusFilter == SearchStatusFilter.ALL

    companion object {
        fun parse(raw: String, includeArchivedDefault: Boolean = false): ParsedSearchQuery {
            var status = if (includeArchivedDefault) SearchStatusFilter.ALL else SearchStatusFilter.ACTIVE
            var project: String? = null
            var handle: String? = null
            val terms = mutableListOf<String>()
            for (token in raw.trim().split(Regex("\\s+")).filter { it.isNotBlank() }) {
                val lower = token.lowercase()
                when {
                    lower.startsWith("is:") -> {
                        when (lower.removePrefix("is:")) {
                            "archived" -> status = SearchStatusFilter.ARCHIVED
                            "active", "open" -> status = SearchStatusFilter.ACTIVE
                            "live" -> status = SearchStatusFilter.LIVE
                            "running" -> status = SearchStatusFilter.RUNNING
                            "all" -> status = SearchStatusFilter.ALL
                            else -> terms.add(token)
                        }
                    }
                    lower.startsWith("in:") -> project = token.substring(3).trim().ifBlank { null }
                    lower.startsWith("project:") -> project = token.substring(8).trim().ifBlank { null }
                    token.startsWith("@") && token.length > 1 -> handle = token.substring(1).lowercase()
                    else -> terms.add(token)
                }
            }
            return ParsedSearchQuery(
                statusFilter = status,
                projectFilter = project,
                handleFilter = handle,
                textTerms = terms,
            )
        }
    }
}

/**
 * Mirrors WebUI's mobile Overview arrangement (`TopicCatalog` / `session-intelligence.ts`):
 * project tabs, live Active section at top, 4-state attention (`recovery`, `running`, `updated`, `idle`),
 * quiet per-project sections underneath, and Archived list with the same scope filter.
 */
data class TopicCatalog(
    val open: List<TopicItem>,
    val archived: List<TopicItem>,
) {
    val live: List<TopicItem>
        get() = open.filter { it.isLive }

    fun live(matching: String): List<TopicItem> {
        val q = matching.trim().lowercase()
        if (q.isEmpty()) return live
        return live.filter { it.matchesQuery(q) }
    }

    fun tabs(archivedView: Boolean): List<TopicProject> {
        val source = if (archivedView) archived else open
        val seen = LinkedHashMap<String, TopicProject>()
        for (item in source) {
            seen.putIfAbsent(item.project.id, item.project)
        }
        return seen.values.sortedWith(PROJECT_COMPARATOR)
    }

    fun sections(scope: TopicScope, matching: String = ""): List<TopicSection> {
        val q = matching.trim().lowercase()
        val filtered = open.filter { item ->
            val scopeOk = when (scope) {
                TopicScope.All -> !item.isLive
                is TopicScope.Project -> item.project.id == scope.id
            }
            scopeOk && (q.isEmpty() || item.matchesQuery(q))
        }
        return groupByProject(filtered)
    }

    fun archived(scope: TopicScope, matching: String = ""): List<TopicItem> {
        val q = matching.trim().lowercase()
        return archived.filter { item ->
            val scopeOk = when (scope) {
                TopicScope.All -> true
                is TopicScope.Project -> item.project.id == scope.id
            }
            scopeOk && (q.isEmpty() || item.matchesQuery(q))
        }
    }

    fun searchTopics(parsed: ParsedSearchQuery): List<TopicItem> {
        val pool = when (parsed.statusFilter) {
            SearchStatusFilter.ARCHIVED -> archived
            SearchStatusFilter.ALL -> open + archived
            SearchStatusFilter.LIVE -> open.filter { it.isLive }
            SearchStatusFilter.RUNNING -> open.filter { it.attention == TopicAttention.RUNNING }
            SearchStatusFilter.ACTIVE -> open
        }
        return pool.filter { item ->
            val projectOk = parsed.projectFilter == null ||
                item.project.name.contains(parsed.projectFilter, ignoreCase = true) ||
                item.project.rawPath.orEmpty().contains(parsed.projectFilter, ignoreCase = true)
            val handleOk = parsed.handleFilter == null ||
                item.handle.orEmpty().contains(parsed.handleFilter, ignoreCase = true)
            val termsOk = parsed.textTerms.all { term -> item.matchesQuery(term.lowercase()) }
            projectOk && handleOk && termsOk
        }
    }

    private fun groupByProject(items: List<TopicItem>): List<TopicSection> {
        val buckets = LinkedHashMap<String, MutableList<TopicItem>>()
        val projects = LinkedHashMap<String, TopicProject>()
        for (item in items) {
            projects.putIfAbsent(item.project.id, item.project)
            buckets.getOrPut(item.project.id) { mutableListOf() }.add(item)
        }
        return projects.values
            .sortedWith(PROJECT_COMPARATOR)
            .mapNotNull { proj ->
                val rows = buckets[proj.id]?.sortedWith(TOPIC_COMPARATOR).orEmpty()
                if (rows.isEmpty()) null else TopicSection(proj, rows)
            }
    }

    companion object {
        const val GENERAL_PROJECT_ID = "__general__"

        private val PROJECT_COMPARATOR = compareBy<TopicProject>(
            { !it.isGeneral },
            { it.isChannel },
            { it.name.lowercase() },
        )

        private val TOPIC_COMPARATOR = compareBy<TopicItem>(
            { !it.pinned },
            { -it.lastActivityMs },
        )

        fun build(
            openSessions: List<ChatSummaryWire>,
            archivedSessions: List<ChatSummaryWire>,
            sidebarState: SidebarStatePayload,
            activeDialogues: List<ActiveDialogueWire>,
            generalLabel: String,
            defaultWorkspacePath: String? = null,
            automationCounts: Map<String, Int> = emptyMap(),
        ): TopicCatalog {
            val pinned = sidebarState.pinnedKeys.toSet()
            val titles = sidebarState.titleOverrides
            val projectNames = sidebarState.projectNameOverrides
            val dialogues = activeDialogues.associateBy { it.key }
            val normalizedDefaultPath = normalizePath(defaultWorkspacePath)

            fun toTopic(s: ChatSummaryWire): TopicItem {
                val dlg = dialogues[s.key]
                val rawTitle = titles[s.key]?.takeIf { it.isNotBlank() }
                    ?: s.title?.takeIf { it.isNotBlank() }
                    ?: s.preview?.lineSequence()?.firstOrNull()?.take(60)?.takeIf { it.isNotBlank() }
                    ?: s.resolvedChatId
                val proj = resolveProject(s, projectNames, generalLabel, normalizedDefaultPath)
                val runStartedMs = s.runStartedAtMs
                val unread = dlg?.unread == true || s.isUnread
                val attention = when {
                    s.hasRecovery || dlg?.recovery == true -> TopicAttention.RECOVERY
                    runStartedMs != null || dlg?.running == true -> TopicAttention.RUNNING
                    unread -> TopicAttention.UPDATED
                    else -> TopicAttention.IDLE
                }
                val count = automationCounts[s.key] ?: automationCounts[s.resolvedChatId] ?: s.automationCount
                return TopicItem(
                    session = s,
                    title = rawTitle,
                    project = proj,
                    pinned = pinned.contains(s.key) || dlg?.pinned == true,
                    unread = unread,
                    queued = dlg?.queued == true,
                    attention = attention,
                    lastActivityMs = parseIsoMs(s.resolvedUpdatedAt),
                    runStartedMs = runStartedMs,
                    automationCount = count,
                )
            }

            return TopicCatalog(
                open = openSessions.map(::toTopic).sortedWith(TOPIC_COMPARATOR),
                archived = archivedSessions.map(::toTopic).sortedWith(TOPIC_COMPARATOR),
            )
        }

        private fun normalizePath(path: String?): String? =
            path?.trim()?.trimEnd('/', '\\')?.takeIf { it.isNotEmpty() }

        private fun resolveProject(
            s: ChatSummaryWire,
            overrides: Map<String, String>,
            generalLabel: String,
            normalizedDefaultPath: String?,
        ): TopicProject {
            if (s.isChannelSession) {
                val ch = s.channel.ifBlank { s.key }
                val label = ch.replaceFirstChar { it.uppercase() }
                return TopicProject(id = "channel:$ch", name = label, isChannel = true)
            }
            val rawPath = normalizePath(s.resolvedWorkspaceScope?.projectPath)
            if (rawPath != null && rawPath != normalizedDefaultPath) {
                val custom = overrides[rawPath]?.takeIf { it.isNotBlank() }
                    ?: s.resolvedWorkspaceScope?.projectName?.takeIf { it.isNotBlank() }
                val leaf = rawPath.substringAfterLast('/').substringAfterLast('\\').ifBlank { rawPath }
                return TopicProject(id = "project:$rawPath", name = custom ?: leaf, rawPath = rawPath)
            }
            return TopicProject(id = GENERAL_PROJECT_ID, name = generalLabel, rawPath = normalizedDefaultPath, isGeneral = true)
        }

        fun parseIsoMs(iso: String?): Long {
            if (iso.isNullOrBlank()) return 0L
            return runCatching { Instant.parse(iso).toEpochMilli() }.getOrElse {
                iso.toDoubleOrNull()?.let { num ->
                    if (num <= 0.0) 0L else if (num < 100_000_000_000.0) (num * 1000.0).toLong() else num.toLong()
                } ?: 0L
            }
        }

        fun relativeTimeParts(ms: Long, nowMs: Long = System.currentTimeMillis()): RelativeTimeParts? {
            if (ms <= 0L) return null
            val diffSec = ((nowMs - ms).coerceAtLeast(0L)) / 1000L
            return when {
                diffSec < 60L -> RelativeTimeParts(RelativeTimeUnit.NOW, 0L)
                diffSec < 3600L -> RelativeTimeParts(RelativeTimeUnit.MINUTES, diffSec / 60L)
                diffSec < 86_400L -> RelativeTimeParts(RelativeTimeUnit.HOURS, diffSec / 3600L)
                diffSec < 604_800L -> RelativeTimeParts(RelativeTimeUnit.DAYS, diffSec / 86_400L)
                diffSec < 2_592_000L -> RelativeTimeParts(RelativeTimeUnit.WEEKS, diffSec / 604_800L)
                else -> RelativeTimeParts(RelativeTimeUnit.MONTHS, diffSec / 2_592_000L)
            }
        }

        fun elapsedParts(startMs: Long?, nowMs: Long = System.currentTimeMillis()): ElapsedDurationParts {
            if (startMs == null || startMs <= 0L) return ElapsedDurationParts(0L, 0L)
            val totalSec = ((nowMs - startMs).coerceAtLeast(0L)) / 1000L
            return ElapsedDurationParts(minutes = totalSec / 60L, seconds = totalSec % 60L)
        }
    }
}

private fun TopicItem.matchesQuery(lowerQuery: String): Boolean =
    title.lowercase().contains(lowerQuery) ||
        project.name.lowercase().contains(lowerQuery) ||
        handle.orEmpty().lowercase().contains(lowerQuery) ||
        session.preview.orEmpty().lowercase().contains(lowerQuery)
