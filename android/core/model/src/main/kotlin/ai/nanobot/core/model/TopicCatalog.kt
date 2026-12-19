package ai.nanobot.core.model

import ai.nanobot.core.protocol.ActiveDialogueWire
import ai.nanobot.core.protocol.ChatSummaryWire
import ai.nanobot.core.protocol.SidebarStatePayload
import java.time.Instant

enum class TopicAttention { IDLE, RUNNING, RECOVERY }

sealed interface TopicScope {
    data object All : TopicScope
    data class Project(val id: String) : TopicScope
}

data class TopicProject(
    val id: String,
    val name: String,
    val isGeneral: Boolean = false,
    val isChannel: Boolean = false,
)

data class TopicItem(
    val session: ChatSummaryWire,
    val title: String,
    val project: TopicProject,
    val pinned: Boolean,
    val unread: Boolean,
    val attention: TopicAttention,
    val lastActivityMs: Long,
    val runStartedMs: Long?,
) {
    val id: String get() = session.resolvedChatId
    val key: String get() = session.key
    val isLive: Boolean get() = attention != TopicAttention.IDLE
    val automationCount: Int get() = session.automationCount
}

data class TopicSection(
    val project: TopicProject,
    val topics: List<TopicItem>,
)

/**
 * Mirrors WebUI's mobile Overview arrangement (`TopicCatalog`):
 * project tabs, live Active section at top, quiet per-project sections underneath,
 * and Archived list with the same scope filter.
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
            generalLabel: String = "General",
        ): TopicCatalog {
            val pinned = sidebarState.pinnedKeys.toSet()
            val titles = sidebarState.titleOverrides
            val projectNames = sidebarState.projectNameOverrides
            val dialogues = activeDialogues.associateBy { it.key }

            fun toTopic(s: ChatSummaryWire): TopicItem {
                val dlg = dialogues[s.key]
                val rawTitle = titles[s.key]?.takeIf { it.isNotBlank() }
                    ?: s.title?.takeIf { it.isNotBlank() }
                    ?: s.preview?.lineSequence()?.firstOrNull()?.take(60)?.takeIf { it.isNotBlank() }
                    ?: s.resolvedChatId
                val proj = resolveProject(s, projectNames, generalLabel)
                val attention = when {
                    s.hasRecovery || dlg?.recovery == true -> TopicAttention.RECOVERY
                    s.resolvedRunStartedAt != null || dlg?.running == true -> TopicAttention.RUNNING
                    else -> TopicAttention.IDLE
                }
                return TopicItem(
                    session = s,
                    title = rawTitle,
                    project = proj,
                    pinned = pinned.contains(s.key) || dlg?.pinned == true,
                    unread = dlg?.unread == true,
                    attention = attention,
                    lastActivityMs = parseIsoMs(s.resolvedUpdatedAt),
                    runStartedMs = s.resolvedRunStartedAt?.let(::parseIsoMs)?.takeIf { it > 0L },
                )
            }

            return TopicCatalog(
                open = openSessions.map(::toTopic).sortedWith(TOPIC_COMPARATOR),
                archived = archivedSessions.map(::toTopic).sortedWith(TOPIC_COMPARATOR),
            )
        }

        private fun resolveProject(
            s: ChatSummaryWire,
            overrides: Map<String, String>,
            generalLabel: String,
        ): TopicProject {
            if (s.kind == "channel") {
                val ch = s.key.substringBefore(':').ifBlank { "channel" }
                val label = ch.replaceFirstChar { it.uppercase() }
                return TopicProject(id = "channel:$ch", name = label, isChannel = true)
            }
            val rawPath = s.resolvedWorkspaceScope?.projectPath?.trim()?.trimEnd('/', '\\')
            if (!rawPath.isNullOrBlank()) {
                val custom = overrides[rawPath]?.takeIf { it.isNotBlank() }
                    ?: s.resolvedWorkspaceScope?.projectName?.takeIf { it.isNotBlank() }
                val leaf = rawPath.substringAfterLast('/').substringAfterLast('\\').ifBlank { rawPath }
                return TopicProject(id = "project:$rawPath", name = custom ?: leaf)
            }
            return TopicProject(id = GENERAL_PROJECT_ID, name = generalLabel, isGeneral = true)
        }

        fun parseIsoMs(iso: String?): Long {
            if (iso.isNullOrBlank()) return 0L
            return runCatching { Instant.parse(iso).toEpochMilli() }.getOrElse {
                iso.toLongOrNull() ?: 0L
            }
        }

        fun formatAge(ms: Long, nowMs: Long = System.currentTimeMillis()): String {
            if (ms <= 0L) return ""
            val diffSec = ((nowMs - ms).coerceAtLeast(0L)) / 1000L
            return when {
                diffSec < 60 -> "now"
                diffSec < 3600 -> "${diffSec / 60}m"
                diffSec < 86_400 -> "${diffSec / 3600}h"
                diffSec < 604_800 -> "${diffSec / 86_400}d"
                else -> "${diffSec / 604_800}w"
            }
        }

        fun formatElapsed(startMs: Long?, nowMs: Long = System.currentTimeMillis()): String {
            if (startMs == null || startMs <= 0L) return "0s"
            val sec = ((nowMs - startMs).coerceAtLeast(0L)) / 1000L
            return if (sec < 60) "${sec}s" else "${sec / 60}m ${sec % 60}s"
        }
    }
}

private fun TopicItem.matchesQuery(lowerQuery: String): Boolean =
    title.lowercase().contains(lowerQuery) ||
        project.name.lowercase().contains(lowerQuery) ||
        session.preview.orEmpty().lowercase().contains(lowerQuery)
