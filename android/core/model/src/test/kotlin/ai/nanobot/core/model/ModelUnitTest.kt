package ai.nanobot.core.model

import ai.nanobot.core.protocol.*
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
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
    fun `trajectory graph tracks async subagent fork, send, cancel stop bar and exec_session merge`() {
        val entries = listOf(
            TrajectoryEntry.ReasoningStep("r1", "Planning..."),
            TrajectoryEntry.ToolStep(
                ToolCallItem("s1", "subagent", "Subagent", "worker", action = "create", asyncKey = "task-1", nodeKind = ToolNodeKind.SUBAGENT_FORK),
            ),
            TrajectoryEntry.ToolStep(
                ToolCallItem("s2", "subagent", "Subagent", "continue", action = "send", asyncKey = "task-1", nodeKind = ToolNodeKind.SUBAGENT_SEND),
            ),
            TrajectoryEntry.ToolStep(
                ToolCallItem("s3", "subagent", "Subagent", "cancel", action = "cancel", asyncKey = "task-1", nodeKind = ToolNodeKind.SUBAGENT_MERGE),
            ),
            TrajectoryEntry.ToolStep(
                ToolCallItem("e1", "exec", "Exec", "npm test", asyncKey = "sess-1", nodeKind = ToolNodeKind.COMMAND),
            ),
            TrajectoryEntry.ToolStep(
                ToolCallItem("e2", "exec_session", "Exec session", "wait", asyncKey = "sess-1", nodeKind = ToolNodeKind.EXEC_SESSION),
            ),
        )
        val graph = TrajectoryGraph.build(entries)
        assertTrue(graph.hasAsyncBranches)
        assertTrue(graph.laneCount >= 2)
        assertEquals(1, graph.segments[1].forks.size)
        assertTrue(graph.segments[2].syncToLane != null)
        assertTrue(graph.segments[3].stoppedBar)
        assertEquals(ToolCallState.STOPPED, graph.segments[3].state)
        assertEquals(1, graph.segments[4].forks.size)
        assertEquals(1, graph.segments[5].joins.size)
    }

    @Test
    fun `tool node kinds classify edits, commands, exec_session, inspect, and subagent actions`() {
        assertEquals(ToolNodeKind.FILE_EDIT, ToolCallItem.classifyToolNodeKind("edit_file"))
        assertEquals(ToolNodeKind.FILE_EDIT, ToolCallItem.classifyToolNodeKind("write_file"))
        assertEquals(ToolNodeKind.COMMAND, ToolCallItem.classifyToolNodeKind("exec"))
        assertEquals(ToolNodeKind.EXEC_SESSION, ToolCallItem.classifyToolNodeKind("exec_session"))
        assertEquals(ToolNodeKind.SUBAGENT_FORK, ToolCallItem.classifyToolNodeKind("spawn"))
        assertEquals(
            ToolNodeKind.SUBAGENT_SEND,
            ToolCallItem.classifyToolNodeKind("subagent", buildJsonObject { put("action", "send") }),
        )
        assertEquals(ToolNodeKind.INSPECT, ToolCallItem.classifyToolNodeKind("read_file"))
        assertEquals(ToolNodeKind.INSPECT, ToolCallItem.classifyToolNodeKind("grep"))
        assertEquals(ToolNodeKind.WEB, ToolCallItem.classifyToolNodeKind("web_search"))
    }

    @Test
    fun `topic catalog separates live topics, supports 4-state attention, default workspace normalization and automation counts`() {
        val sessions = listOf(
            ChatSummaryWire(
                key = "websocket:1",
                title = "Running task",
                snakeRunStartedAtRaw = JsonPrimitive(1766194210.5),
            ),
            ChatSummaryWire(
                key = "websocket:2",
                title = "Repo work",
                workspaceScope = WorkspaceScopePayload(projectPath = "/code/nanobot"),
                updatedAt = "2026-12-19T09:00:00Z",
            ),
            ChatSummaryWire(
                key = "websocket:3",
                title = "General chat",
                workspaceScope = WorkspaceScopePayload(projectPath = "/default/ws"),
                updatedAt = "2026-12-19T08:00:00Z",
            ),
        )
        val catalog = TopicCatalog.build(
            openSessions = sessions,
            archivedSessions = emptyList(),
            sidebarState = SidebarStatePayload(pinnedKeys = listOf("websocket:3")),
            activeDialogues = listOf(ActiveDialogueWire(key = "websocket:2", unread = true)),
            generalLabel = "General",
            defaultWorkspacePath = "/default/ws",
            automationCounts = mapOf("websocket:2" to 2),
        )
        assertEquals(1, catalog.live.size)
        assertEquals("websocket:1", catalog.live.first().key)
        assertEquals(TopicAttention.RUNNING, catalog.live.first().attention)
        assertEquals(1766194210500L, catalog.live.first().runStartedMs)

        val repoTopic = catalog.open.first { it.key == "websocket:2" }
        assertEquals(TopicAttention.UPDATED, repoTopic.attention)
        assertEquals(2, repoTopic.automationCount)

        val tabs = catalog.tabs(archivedView = false)
        assertEquals("General", tabs.first().name)
        assertEquals("nanobot", tabs[1].name)

        val sections = catalog.sections(TopicScope.All)
        assertEquals(2, sections.size)
        assertTrue(sections[0].project.isGeneral)
        assertTrue(sections[0].topics.first().pinned)
    }

    @Test
    fun `transcript reducer unifies activity cluster, avoids resume duplication, handles fork boundary and cancellation`() {
        val initial = TranscriptState.fromHistory(
            events = listOf(
                InboundEvent.UserMessage(chatId = "c1", text = "Hello", turnId = "t1", turnSeq = 1, inputId = "user:t1"),
                InboundEvent.StreamEnd(chatId = "c1", text = "Hi there!", turnId = "t1", turnSeq = 2),
                InboundEvent.TurnEnd(chatId = "c1", turnId = "t1", turnSeq = 3),
            ),
            forkBoundaryIndex = 3,
        )
        // User + Assistant + ForkBoundary at index == events.size
        assertEquals(3, initial.rows.size)
        assertTrue(initial.rows.last() is TranscriptRow.ForkBoundary)
        assertFalse(initial.isWorking)

        // Replaying an already-seen (t1, 1) must be ignored
        val afterReplay = initial.applyEvent(InboundEvent.UserMessage(chatId = "c1", text = "Hello", turnId = "t1", turnSeq = 1))
        assertEquals(3, afterReplay.rows.size)

        // Live streaming turn t2 groups reasoning + tool + file edit into one ActivityCluster
        var live = afterReplay.withOptimisticUser("t2", "Build Android app")
        live = live.applyEvent(InboundEvent.MessageAccepted("c1", "t2", startsTurn = true))
        live = live.applyEvent(InboundEvent.ReasoningDelta("c1", "Thinking...", turnId = "t2", turnSeq = 1))
        live = live.applyEvent(
            InboundEvent.AgentMessage(
                chatId = "c1",
                text = "",
                kind = "tool_hint",
                toolEvents = listOf(ToolEventWire(phase = "end", callId = "call-1", name = "read_file")),
                turnId = "t2",
                turnSeq = 2,
            ),
        )
        live = live.applyEvent(
            InboundEvent.FileEdits(
                chatId = "c1",
                edits = listOf(FileEditWire(callId = "e1", path = "a.kt", added = 5, deleted = 1, status = "done")),
                turnId = "t2",
                turnSeq = 3,
            ),
        )
        live = live.applyEvent(InboundEvent.Delta("c1", "Sure, ", turnId = "t2", turnSeq = 4))
        // Simulate WS reconnect resume snapshot with text_from_seq — must replace instead of duplicating!
        live = live.applyEvent(InboundEvent.Delta("c1", "Sure, let's go!", turnId = "t2", turnSeq = 5, textFromSeq = 4))
        live = live.applyEvent(InboundEvent.TurnEnd("c1", turnId = "t2", turnSeq = 6))

        assertFalse(live.isWorking)
        val cluster = live.rows.filterIsInstance<TranscriptRow.ActivityCluster>().last()
        assertEquals(3, cluster.entries.size)
        assertEquals(1, cluster.calls.size)
        assertEquals(1, cluster.fileEdits.size)

        val assistant = live.rows.last() as TranscriptRow.Assistant
        assertEquals("Sure, let's go!", assistant.text)
        assertFalse(assistant.streaming)
        assertEquals(2, assistant.forkBeforeUserIndex)

        // Cancelled turn emits TurnStopped and marks cluster stopped
        var cancelled = live.withOptimisticUser("t3", "Long job")
        cancelled = cancelled.applyEvent(InboundEvent.ReasoningDelta("c1", "Working", turnId = "t3", turnSeq = 1))
        cancelled = cancelled.applyEvent(InboundEvent.TurnEnd("c1", turnId = "t3", turnSeq = 2, outcome = "cancelled"))
        assertTrue(cancelled.rows.last() is TranscriptRow.TurnStopped)
        val stoppedCluster = cancelled.rows.filterIsInstance<TranscriptRow.ActivityCluster>().last()
        assertTrue(stoppedCluster.stopped)
    }

    @Test
    fun `activity cluster stays running continuously across reasoning end and tool completion between rounds`() {
        var state = TranscriptState().withOptimisticUser("t-live", "Inspect repo")
        state = state.applyEvent(InboundEvent.MessageAccepted("c1", "t-live", startsTurn = true))
        state = state.applyEvent(InboundEvent.ReasoningDelta("c1", "Step 1", turnId = "t-live", turnSeq = 1))
        state = state.applyEvent(InboundEvent.ReasoningEnd("c1", text = "Step 1", turnId = "t-live", turnSeq = 2))
        // Between reasoning end and tool call start, turn is still active -> cluster must stay running
        val afterReasoningEnd = state.rows.filterIsInstance<TranscriptRow.ActivityCluster>().last()
        assertTrue(afterReasoningEnd.isRunning)

        state = state.applyEvent(
            InboundEvent.AgentMessage(
                chatId = "c1",
                text = "",
                kind = "tool_hint",
                toolEvents = listOf(ToolEventWire(phase = "start", callId = "call-1", name = "read_file")),
                turnId = "t-live",
                turnSeq = 3,
            ),
        )
        assertTrue(state.rows.filterIsInstance<TranscriptRow.ActivityCluster>().last().isRunning)

        // When round-1 tool completes before round-2 starts, cluster must NOT flicker to settled/done
        state = state.applyEvent(
            InboundEvent.AgentMessage(
                chatId = "c1",
                text = "",
                kind = "tool_hint",
                toolEvents = listOf(ToolEventWire(phase = "end", callId = "call-1", name = "read_file")),
                turnId = "t-live",
                turnSeq = 4,
            ),
        )
        assertTrue(state.rows.filterIsInstance<TranscriptRow.ActivityCluster>().last().isRunning)

        // Once final answer starts streaming, cluster settles cleanly
        state = state.applyEvent(InboundEvent.Delta("c1", "Done!", turnId = "t-live", turnSeq = 5))
        assertFalse(state.rows.filterIsInstance<TranscriptRow.ActivityCluster>().last().isRunning)
    }

    @Test
    fun `activity redactor masks api keys and bearer tokens`() {
        val raw = "curl -H 'Authorization: Bearer secretToken123456' --data api_key=sk-abcdefghijklmnop"
        val clean = ActivityTextRedactor.redact(raw).orEmpty()
        assertFalse(clean.contains("secretToken123456"))
        assertFalse(clean.contains("sk-abcdefghijklmnop"))
        assertTrue(clean.contains("[REDACTED]"))
    }
}
