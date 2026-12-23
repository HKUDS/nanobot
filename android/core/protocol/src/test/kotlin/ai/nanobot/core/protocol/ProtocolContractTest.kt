package ai.nanobot.core.protocol

import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.charset.StandardCharsets
import java.util.Base64

class ProtocolContractTest {

    @Test
    fun `decodes every shared client-events fixture cleanly`() {
        val fixtureCandidates = listOf(
            File("../../../packages/client-events/fixtures.json"),
            File("../../packages/client-events/fixtures.json"),
            File("../packages/client-events/fixtures.json"),
        )
        val fixtureFile = fixtureCandidates.firstOrNull { it.exists() }
            ?: error("Could not locate packages/client-events/fixtures.json from ${File(".").absolutePath}")

        val array = ProtocolJson.parseToJsonElement(fixtureFile.readText()).jsonArray
        assertTrue("Expected non-empty shared event fixtures", array.size >= 10)

        for (element in array) {
            val event = InboundEventParser.parseObject(element.jsonObject)
            assertFalse(
                "Fixture decoded as Unknown: $element",
                event is InboundEvent.Unknown,
            )
            assertEquals("chat", event.chatId)
        }
    }

    @Test
    fun `decodes pairing uri, raw nbmp1 payload with embedded whitespace, and checks expiry`() {
        val jsonPayload = """{"v":1,"t":"tok-abc","u":["http://192.168.1.5:18765"],"g":"gw-1","n":"MacBook","e":1800000000}"""
        val b64 = Base64.getUrlEncoder().withoutPadding().encodeToString(jsonPayload.toByteArray(StandardCharsets.UTF_8))
        val rawCode = "nbmp1.$b64"
        val wrappedCode = "nbmp1.${b64.substring(0, 12)}\n  ${b64.substring(12)}"
        val uri = "nanobot://pair?code=$rawCode"

        val fromRaw = PairingCodec.decode(rawCode).getOrThrow()
        val fromWrapped = PairingCodec.decode(wrappedCode).getOrThrow()
        val fromUri = PairingCodec.decode(uri).getOrThrow()

        assertEquals("tok-abc", fromRaw.pairToken)
        assertEquals("MacBook", fromRaw.gatewayName)
        assertEquals("gw-1", fromRaw.gatewayId)
        assertEquals(fromRaw, fromWrapped)
        assertEquals(fromRaw, fromUri)
        assertFalse(fromRaw.isExpired(nowEpochSeconds = 1799999999L))
        assertTrue(fromRaw.isExpired(nowEpochSeconds = 1800000001L))
        assertEquals(
            listOf("http://10.0.0.2:18765", "http://192.168.1.5:18765"),
            PairingCodec.candidateUrls(fromRaw, overrideHost = "10.0.0.2:18765"),
        )
    }

    @Test
    fun `normalizes bare tailscale and lan hosts`() {
        assertEquals("https://my-mac.tailnet.ts.net", PairingCodec.normalizeBaseUrl("my-mac.tailnet.ts.net"))
        assertEquals("http://192.168.1.5:18765", PairingCodec.normalizeBaseUrl("192.168.1.5:18765/"))
        assertEquals("http://localhost:18790", PairingCodec.normalizeBaseUrl("localhost:18790"))
    }

    @Test
    fun `decodes parallel tool_events with batch_id and object file_edits diffs and trace_detail`() {
        val frame = """
            {
              "event": "message",
              "chat_id": "c1",
              "kind": "tool_hint",
              "turn_id": "t1",
              "turn_seq": 4,
              "trace_detail": {"ref": "123.history-0123456789abcdef0123", "bytes": 4096, "traceCount": 5},
              "tool_events": [
                {"phase": "start", "call_id": "call-1", "batch_id": "b1", "name": "read_file"},
                {"phase": "end", "call_id": "call-2", "batch_id": "b1", "name": "grep", "result": "ok"}
              ],
              "file_edits": [
                {
                  "call_id": "edit-1",
                  "tool": "edit_file",
                  "path": "src/app.kt",
                  "added": 4,
                  "deleted": 1,
                  "status": "done",
                  "operation": "edit",
                  "diff": {"format": "unified", "context": 3, "truncated": false, "text": "@@ -1 +1 @@\n-old\n+new"}
                }
              ]
            }
        """.trimIndent()
        val decoded = InboundEventParser.decode(frame) as InboundEvent.AgentMessage
        assertTrue(decoded.isActivity)
        assertEquals(TurnPosition("t1", 4), decoded.position)
        assertEquals(2, decoded.toolEvents.size)
        assertEquals("b1", decoded.toolEvents[0].batchId)
        assertEquals("call-2", decoded.toolEvents[1].resolvedCallId)
        assertEquals("123.history-0123456789abcdef0123", decoded.traceDetailRef)
        assertEquals(5, decoded.traceDetailCount)
        assertEquals(1, decoded.fileEdits.size)
        assertEquals("@@ -1 +1 @@\n-old\n+new", decoded.fileEdits[0].diff)
        assertEquals(4, decoded.fileEdits[0].resolvedAdded)
        assertEquals(1, decoded.fileEdits[0].resolvedRemoved)
    }

    @Test
    fun `decodes live settings payload with object version, auto max_tokens, and object provider api`() {
        val raw = """
            {
              "version": {"current": "0.5.1", "commit": "abcdef123456"},
              "requires_restart": true,
              "restart_required_sections": ["runtime"],
              "model_presets": [
                {"name": "default", "provider": "anthropic", "model": "claude-sonnet-4", "max_tokens": "auto", "temperature": 0.7, "supports_images": true},
                {"name": "fast", "provider": "openai", "model": "gpt-5", "max_tokens": 8192, "temperature": 0.2}
              ],
              "providers": [
                {"name": "anthropic", "label": "Anthropic", "configured": true, "api": {"preferred_api": "anthropic_messages", "supported_apis": ["anthropic_messages"]}}
              ],
              "web": {"enable": true, "use_proxy": false, "search": {"max_results": 5, "timeout": 15}, "fetch": {"use_jina_reader": true}},
              "usage": {
                "total_tokens_30d": 120000,
                "total_tokens_365d": 900000,
                "current_streak_days": 7,
                "longest_streak_days": 14,
                "cache_read_rate_30d": 0.65,
                "peak_day_tokens": 30000,
                "requests_30d": 42,
                "days": [{"date": "2026-12-19", "total_tokens": 5000, "cache_read_tokens": 2000, "requests": 4}]
              }
            }
        """.trimIndent()
        val settings = ProtocolJson.decodeFromString(SettingsPayloadWire.serializer(), raw)
        assertEquals("0.5.1", settings.versionInfo?.current)
        assertEquals("v0.5.1 (abcdef1)", settings.version)
        assertTrue(settings.requiresRestart)
        assertEquals(2, settings.modelPresets.size)
        assertTrue(settings.modelPresets[0].isMaxTokensAuto)
        assertNull(settings.modelPresets[0].maxTokens)
        assertEquals(8192, settings.modelPresets[1].maxTokens)
        val providers = settings.parsedProviders()
        assertEquals(1, providers.size)
        assertEquals("anthropic_messages", providers[0].api)
        assertEquals(listOf("anthropic_messages"), providers[0].supportedApis)
        assertTrue(settings.web?.enable == true)
        assertEquals(120000L, settings.usage?.tokens30d)
        assertEquals(7, settings.usage?.activeStreakDays)
        assertEquals(0.65, settings.usage?.cacheReadRate ?: 0.0, 0.001)
        assertEquals(2000L, settings.usage?.daily?.first()?.cachedTokens)
    }

    @Test
    fun `decodes sidebar state map collapsed_groups and preserves workbench and view`() {
        val raw = """
            {
              "schema_version": 2,
              "pinned_keys": ["websocket:abc"],
              "collapsed_groups": {"project:/repo": true, "general": false},
              "workbench": {"version": 1, "tabs": {}},
              "view": {"density": "compact", "show_archived": false, "sort": "updated_desc"}
            }
        """.trimIndent()
        val state = ProtocolJson.decodeFromString(SidebarStatePayload.serializer(), raw)
        assertEquals(mapOf("project:/repo" to true, "general" to false), state.collapsedGroups)
        assertNotNull(state.workbench)
        assertNotNull(state.view)
    }

    @Test
    fun `decodes nested automation job payload, state, origin and run_history`() {
        val raw = """
            {
              "id": "job-1",
              "name": "Morning brief",
              "enabled": true,
              "protected": false,
              "schedule": {"kind": "cron", "expr": "0 8 * * *", "tz": "Asia/Shanghai"},
              "payload": {"message": "Summarize inbox", "kind": "agent_turn"},
              "state": {
                "next_run_at_ms": 1766200000000,
                "last_run_at_ms": 1766113600000,
                "last_status": "ok",
                "run_history": [{"run_at_ms": 1766113600000, "status": "ok", "duration_ms": 2400}]
              },
              "origin": {"session_key": "websocket:c1", "channel": "websocket", "chat_id": "c1"}
            }
        """.trimIndent()
        val job = ProtocolJson.decodeFromString(AutomationJobWire.serializer(), raw)
        assertEquals("Summarize inbox", job.message)
        assertEquals(1766200000000L, job.nextRunAtMs)
        assertEquals(1766113600000L, job.lastRunAtMs)
        assertEquals("ok", job.lastStatus)
        assertEquals("websocket:c1", job.sessionKey)
        assertEquals(1, job.runHistory.size)
    }

    @Test
    fun `decodes float epoch seconds run_started_at and prefers signed media_urls`() {
        val summary = ProtocolJson.decodeFromString(
            ChatSummaryWire.serializer(),
            """{"key":"websocket:abc","run_started_at":1766194210.5,"workspace_scope":{"access_mode":"restricted"}}""",
        )
        assertEquals(1766194210500L, summary.runStartedAtMs)
        assertEquals("abc", summary.resolvedChatId)
        assertFalse(summary.resolvedWorkspaceScope!!.isFullAccess)

        val msg = InboundEventParser.decode(
            """
            {
              "event": "message",
              "chat_id": "abc",
              "text": "Here is the image",
              "media": ["/tmp/server/local.png"],
              "media_urls": [{"url": "/api/media/signed-123", "name": "local.png", "kind": "image"}]
            }
            """.trimIndent(),
        ) as InboundEvent.AgentMessage
        assertEquals(listOf("/api/media/signed-123"), msg.mediaUrls)
        assertEquals("image", msg.mediaAttachments.first().kind)
    }

    @Test
    fun `validates host protocol and capability compatibility`() {
        assertEquals(
            HostCompatibilityStatus.COMPATIBLE,
            WebUIContractInfo(version = "0.5.1", minProtocol = 1, maxProtocol = 1, capabilities = listOf(CAPABILITY_CORE))
                .assessCompatibility(),
        )
        assertEquals(
            HostCompatibilityStatus.UPDATE_CLIENT,
            WebUIContractInfo(version = "0.6.0", minProtocol = 2, maxProtocol = 2, capabilities = listOf(CAPABILITY_CORE))
                .assessCompatibility(),
        )
        assertEquals(
            HostCompatibilityStatus.UPDATE_HOST,
            WebUIContractInfo(version = "0.4.0", minProtocol = 1, maxProtocol = 1, capabilities = emptyList())
                .assessCompatibility(),
        )
        assertEquals(
            HostCompatibilityStatus.UNKNOWN,
            WebUIContractInfo().assessCompatibility(),
        )
        // Verify WorkspaceScopePayload normalizes legacy strings
        assertEquals("restricted", WorkspaceScopePayload(accessMode = "workspace").normalizedAccessMode)
        assertEquals("full", WorkspaceScopePayload(accessMode = "full_access").normalizedAccessMode)
        assertEquals(JsonPrimitive("ok").content, "ok")
    }
}
