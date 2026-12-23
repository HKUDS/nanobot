package ai.nanobot.core.design

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

class StreamingRevealTest {

    @Test
    fun `fromPref defaults to LETTER matching WebUI and parses word and phrase`() {
        assertEquals(StreamRevealMode.LETTER, StreamRevealMode.fromPref(null))
        assertEquals(StreamRevealMode.LETTER, StreamRevealMode.fromPref(""))
        assertEquals(StreamRevealMode.LETTER, StreamRevealMode.fromPref("letter"))
        assertEquals(StreamRevealMode.WORD, StreamRevealMode.fromPref("word"))
        assertEquals(StreamRevealMode.PHRASE, StreamRevealMode.fromPref("phrase"))
    }

    @Test
    fun `splitRevealUnits handles CJK closing punctuation and phrase boundaries`() {
        val sample = "你好，世界！Hello world."
        val words = splitRevealUnits(sample, StreamRevealMode.WORD)
        assertEquals("你", words[0].text)
        assertEquals("好，", words[1].text)
        assertEquals("世", words[2].text)
        assertEquals("界！", words[3].text)
        assertEquals("Hello ", words[4].text)
        assertEquals("world.", words[5].text)

        val phrases = splitRevealUnits(sample, StreamRevealMode.PHRASE)
        assertEquals(3, phrases.size)
        assertEquals("你好，", phrases[0].text)
        assertEquals("世界！", phrases[1].text)
        assertEquals("Hello world.", phrases[2].text)
        assertTrue(phrases.all { it.complete })
    }

    @Test
    fun `stepPaceState holds incomplete phrase while streaming and flushes on finish`() {
        val state = PaceState(revealed = 0)
        val partial = "第一句完成，第二句还在输入"
        val step1 = stepPaceState(state, partial, streaming = true, mode = StreamRevealMode.PHRASE, dtSec = 0.25)
        assertEquals("第一句完成，".length, step1.revealed)
        assertFalse(step1.settled)

        val step2 = stepPaceState(state, partial, streaming = false, mode = StreamRevealMode.PHRASE, dtSec = 0.5)
        assertEquals(partial.length, step2.revealed)
        assertTrue(step2.settled)
    }

    @Test
    fun `stabilizeStreamingMarkdown hides incomplete opening fence and trailing markers`() {
        assertEquals("Hello", stabilizeStreamingMarkdown("Hello\n```kotlin", streaming = true))
        assertEquals("Hello\n```kotlin\nval x = 1", stabilizeStreamingMarkdown("Hello\n```kotlin\nval x = 1", streaming = true))
        assertEquals("Hello ", stabilizeStreamingMarkdown("Hello **", streaming = true))
        assertEquals("Hello **", stabilizeStreamingMarkdown("Hello **", streaming = false))
        assertEquals("Hello **done**", stabilizeStreamingMarkdown("Hello **done**", streaming = true))
        assertEquals("Math ", stabilizeStreamingMarkdown("Math $$", streaming = true))
        assertEquals("Strike ", stabilizeStreamingMarkdown("Strike ~~", streaming = true))
        assertEquals("Open (", stabilizeStreamingMarkdown("Open (***", streaming = true))
        assertEquals("Formula ", stabilizeStreamingMarkdown("Formula \\(", streaming = true))
        assertEquals("Line ", stabilizeStreamingMarkdown("Line \\", streaming = true))
    }

    @Test
    fun `buildBlurAnnotatedString preserves inline styles and links while clearing blur at 60 percent`() {
        val linkColor = Color(0xFF207781)
        val codeColor = Color(0xFFAD450B)
        val source = buildAnnotatedString {
            append("Read ")
            pushStyle(SpanStyle(fontWeight = FontWeight.SemiBold))
            append("bold")
            pop()
            append(" ")
            pushStyle(SpanStyle(fontFamily = FontFamily.Monospace, color = codeColor))
            append("code")
            pop()
            append(" ")
            withLink(LinkAnnotation.Url("https://example.com")) {
                pushStyle(SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline))
                append("docs")
                pop()
            }
        }
        val batch = StreamingBlurBatch(start = 5, end = source.length, birthMs = 1000L)

        // At 100ms (25% of 400ms): blur shadow active, bold + monospace + link preserved
        val mid = buildBlurAnnotatedString(
            source = source,
            revealedLen = source.length,
            settledEnd = 5,
            batches = listOf(batch),
            nowMs = 1100L,
            baseColor = Color(0xFF1E1E20),
        )
        assertEquals(source.text, mid.text)
        assertTrue(mid.spanStyles.any { it.item.fontWeight == FontWeight.SemiBold })
        assertTrue(mid.spanStyles.any { it.item.fontFamily == FontFamily.Monospace })
        assertTrue(mid.getLinkAnnotations(0, mid.length).isNotEmpty())
        assertTrue(mid.spanStyles.any { it.item.shadow != null })

        // At 260ms (65% >= 60%): blur shadow cleared while alpha continues settling
        val late = buildBlurAnnotatedString(
            source = source,
            revealedLen = source.length,
            settledEnd = 5,
            batches = listOf(batch),
            nowMs = 1260L,
            baseColor = Color(0xFF1E1E20),
        )
        assertTrue(late.spanStyles.none { it.item.shadow != null })

        // Reduced motion never attaches blur shadows
        val reduced = buildBlurAnnotatedString(
            source = source,
            revealedLen = source.length,
            settledEnd = 5,
            batches = listOf(batch),
            nowMs = 1050L,
            baseColor = Color(0xFF1E1E20),
            reducedMotion = true,
        )
        assertTrue(reduced.spanStyles.none { it.item.shadow != null })
    }

    @Test
    fun `parseMarkdownBlocks parses GFM tables, task lists, nested bullets, images, and tilde fences`() {
        val md = """
            ##### Deep Heading
            - [x] Done task
              - [ ] Nested todo
            - Top item
              + Sub item
            | Name | Score |
            | :--- | ---: |
            | Alice | 99 |
            ![Diagram](/api/media/abc/diag.png)
            ~~~py
            print("hi")
            ~~~
        """.trimIndent()

        val blocks = parseMarkdownBlocks(md)
        val heading = blocks.filterIsInstance<MdBlock.Heading>().single()
        assertEquals(5, heading.level)
        assertEquals("Deep Heading", heading.text)

        val tasks = blocks.filterIsInstance<MdBlock.TaskItem>()
        assertEquals(2, tasks.size)
        assertTrue(tasks[0].checked)
        assertEquals(0, tasks[0].indentLevel)
        assertFalse(tasks[1].checked)
        assertEquals(1, tasks[1].indentLevel)

        val bullets = blocks.filterIsInstance<MdBlock.BulletItem>()
        assertEquals(2, bullets.size)
        assertEquals(0, bullets[0].indentLevel)
        assertEquals(1, bullets[1].indentLevel)

        val table = blocks.filterIsInstance<MdBlock.Table>().single()
        assertEquals(listOf("Name", "Score"), table.headers)
        assertEquals(listOf(TextAlign.Start, TextAlign.End), table.alignments)
        assertEquals(listOf(listOf("Alice", "99")), table.rows)

        val img = blocks.filterIsInstance<MdBlock.ImageBlock>().single()
        assertEquals("Diagram", img.alt)
        assertEquals("/api/media/abc/diag.png", img.url)

        val fence = blocks.filterIsInstance<MdBlock.CodeFence>().single()
        assertEquals("py", fence.lang)
        assertEquals("""print("hi")""", fence.code)
    }

    @Test
    fun `parseUnifiedDiffLines strips headers tracks dual line numbers and emits hunk gaps`() {
        val patch = """
            diff --git a/foo.kt b/foo.kt
            --- a/foo.kt
            +++ b/foo.kt
            @@ -10,3 +10,3 @@ fun alpha()
             val a = 1
            -val b = 2
            +val b = 3
            @@ -30,2 +30,2 @@ fun beta()
             val c = 4
            +val d = 5
        """.trimIndent()

        val parsed = parseUnifiedDiffLines(patch)
        assertTrue(parsed.none { it.text.startsWith("---") || it.text.startsWith("+++") })

        assertEquals(DiffLineKind.CONTEXT, parsed[0].kind)
        assertEquals(10, parsed[0].oldLine)
        assertEquals(10, parsed[0].newLine)

        assertEquals(DiffLineKind.REMOVED, parsed[1].kind)
        assertEquals(11, parsed[1].oldLine)
        assertNull(parsed[1].newLine)

        assertEquals(DiffLineKind.ADDED, parsed[2].kind)
        assertNull(parsed[2].oldLine)
        assertEquals(11, parsed[2].newLine)

        val gap = parsed.firstOrNull { it.kind == DiffLineKind.HUNK_GAP }
        assertNotNull(gap)
        assertTrue(gap!!.hiddenCount > 0)
    }

    @Test
    fun `evaluateTrajectoryPulse matches WebUI 3-stage keyframe curve and breathing rest`() {
        val (s0, a0) = evaluateTrajectoryPulse(0f)
        assertEquals(0.88f, s0, 0.001f)
        assertEquals(0f, a0, 0.001f)

        val (s16, a16) = evaluateTrajectoryPulse(0.16f)
        assertEquals(1.02f, s16, 0.01f)
        assertEquals(0.56f, a16, 0.01f)

        val (s50, a50) = evaluateTrajectoryPulse(0.50f)
        assertTrue(s50 > 1.02f && s50 < 1.90f)
        assertTrue(a50 > 0f && a50 < 0.56f)

        val (s80, a80) = evaluateTrajectoryPulse(0.80f)
        assertEquals(1.90f, s80, 0.01f)
        assertEquals(0f, a80, 0.001f)

        val (s95, a95) = evaluateTrajectoryPulse(0.95f)
        assertEquals(1.90f, s95, 0.001f)
        assertEquals(0f, a95, 0.001f)
    }

    @Test
    fun `evaluateCometOpacity peaks at 16 percent holds through 54 percent and fades to zero`() {
        assertEquals(0f, evaluateCometOpacity(0f, 0.86f), 0.001f)
        assertEquals(0.86f, evaluateCometOpacity(0.16f, 0.86f), 0.01f)
        assertEquals(0.86f * 0.85f, evaluateCometOpacity(0.54f, 0.86f), 0.01f)
        assertEquals(0f, evaluateCometOpacity(1.0f, 0.86f), 0.001f)
    }
}
