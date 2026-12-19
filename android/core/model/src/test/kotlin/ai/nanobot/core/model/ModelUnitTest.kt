package ai.nanobot.core.model

import ai.nanobot.core.protocol.*
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ModelUnitTest {

    @Test
    fun `activity graph forks parallel batch onto side lanes and rejoins`() {
        val calls = listOf(
            ToolCallItem("c1", "read_file", "Read file", "a.kt", batchId = "b1", state = ToolCallState.DONE),
            ToolCallItem("c2", "read_file", "Read file", "b.kt", batchId = "b1", state = ToolCallState.DONE),
            ToolCallItem("c3", "grep", "Grep", "foo", batchId = "b1", state = ToolCallState.RUNNING),
            ToolCallItem("c4", "edit_file", "Edit file", "a.kt", batchId = null, state = ToolCallState.DONE),
        )
        val graph = ActivityGraph.build(calls)
        assertEquals(3, graph.laneCount)
        assertEquals(0, graph.segments[0].lane)
        assertEquals(listOf(1, 2), graph.segments[0].forks)
        assertEquals(1, graph.segments[1].lane)
        assertEquals(listOf(1, 2), graph.segments[1].passes)
        assertEquals(2, graph.segments[2].lane)
        assertEquals(listOf(1, 2), graph.segments[2].joins)
        assertEquals(0, graph.segments[3].lane)
        assertTrue(graph.segments[3].forks.isEmpty() && graph.segments[3].joins.isEmpty())
    }

    @Test
    fun `topic catalog separates live topics and groups projects with General first`() {
        val sessions = listOf(
            ChatSummaryWire(key = "ws:1", title = "Running task", runStartedAt = "2026-12-19T10:00:00Z"),
            ChatSummaryWire(key = "ws:2", title = "Repo work", workspaceScope = WorkspaceScopePayload(projectPath = "/code/nanobot"), updatedAt = "2026-12-19T09:00:00Z"),
            ChatSummaryWire(key = "ws:3", title = "General chat", updatedAt = "2026-12-19T08:00:00Z"),
        )
        val catalog = TopicCatalog.build(
            openSessions = sessions,
            archivedSessions = emptyList(),
            sidebarState = SidebarStatePayload(pinnedKeys = listOf("ws:3")),
            activeDialogues = emptyList(),
        )
        assertEquals(1, catalog.live.size)
        assertEquals("ws:1", catalog.live.first().key)

        val tabs = catalog.tabs(archivedView = false)
        assertEquals("General", tabs.first().name)
        assertEquals("nanobot", tabs[1].name)

        val sections = catalog.sections(TopicScope.All)
        assertEquals(2, sections.size)
        assertTrue(sections[0].project.isGeneral)
        assertTrue(sections[0].topics.first().pinned)
    }

    @Test
    fun `transcript reducer deduplicates turn_seq and merges live stream into final message`() {
        val initial = TranscriptState.fromHistory(
            events = listOf(
                InboundEvent.UserMessage(chatId = "c1", text = "Hello", turnId = "t1", turnSeq = 1),
                InboundEvent.StreamEnd(chatId = "c1", text = "Hi there!", turnId = "t1", turnSeq = 2),
                InboundEvent.TurnEnd(chatId = "c1", turnId = "t1", turnSeq = 3),
            ),
        )
        assertEquals(2, initial.rows.size)
        assertFalse(initial.isWorking)

        // Replaying an already-seen (t1, 1) must be ignored
        val afterReplay = initial.applyEvent(InboundEvent.UserMessage(chatId = "c1", text = "Hello", turnId = "t1", turnSeq = 1))
        assertEquals(2, afterReplay.rows.size)

        // Live streaming turn t2
        var live = afterReplay.withOptimisticUser("t2", "Build Android app")
        live = live.applyEvent(InboundEvent.MessageAccepted("c1", "t2", startsTurn = true))
        live = live.applyEvent(InboundEvent.ReasoningDelta("c1", "Thinking...", turnId = "t2", turnSeq = 1))
        live = live.applyEvent(InboundEvent.Delta("c1", "Sure, ", turnId = "t2", turnSeq = 2))
        live = live.applyEvent(InboundEvent.Delta("c1", "let's go!", turnId = "t2", turnSeq = 3))
        live = live.applyEvent(InboundEvent.TurnEnd("c1", turnId = "t2", turnSeq = 4))

        assertFalse(live.isWorking)
        val assistant = live.rows.last() as TranscriptRow.Assistant
        assertEquals("Sure, let's go!", assistant.text)
        assertFalse(assistant.streaming)
    }
}
