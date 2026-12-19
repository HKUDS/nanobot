package ai.nanobot.core.protocol

import kotlinx.serialization.json.jsonArray
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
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
    fun `decodes pairing uri and raw nbmp1 payload`() {
        val jsonPayload = """{"v":1,"t":"tok-abc","u":["http://192.168.1.5:18765"],"g":"gw-1","n":"MacBook","e":1800000000}"""
        val b64 = Base64.getUrlEncoder().withoutPadding().encodeToString(jsonPayload.toByteArray(StandardCharsets.UTF_8))
        val rawCode = "nbmp1.$b64"
        val uri = "nanobot://pair?code=$rawCode"

        val fromRaw = PairingCodec.decode(rawCode).getOrThrow()
        val fromUri = PairingCodec.decode(uri).getOrThrow()

        assertEquals("tok-abc", fromRaw.pairToken)
        assertEquals("MacBook", fromRaw.gatewayName)
        assertEquals("gw-1", fromRaw.gatewayId)
        assertEquals(fromRaw, fromUri)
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
    fun `decodes parallel tool_events with batch_id and file edits`() {
        val frame = """
            {
              "event": "message",
              "chat_id": "c1",
              "kind": "tool_hint",
              "turn_id": "t1",
              "turn_seq": 4,
              "tool_events": [
                {"phase": "start", "call_id": "call-1", "batch_id": "b1", "name": "read_file"},
                {"phase": "end", "call_id": "call-2", "batch_id": "b1", "name": "grep", "result": "ok"}
              ]
            }
        """.trimIndent()
        val decoded = InboundEventParser.decode(frame) as InboundEvent.AgentMessage
        assertTrue(decoded.isActivity)
        assertEquals(TurnPosition("t1", 4), decoded.position)
        assertEquals(2, decoded.toolEvents.size)
        assertEquals("b1", decoded.toolEvents[0].batchId)
        assertEquals("call-2", decoded.toolEvents[1].resolvedCallId)
    }
}
