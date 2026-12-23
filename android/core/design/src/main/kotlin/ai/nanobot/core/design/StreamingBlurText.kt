package ai.nanobot.core.design

import android.provider.Settings
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Modifier
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shadow
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.TextUnit
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

/**
 * 1:1 native Kotlin/Compose port of WebUI's streaming reveal & blur-in engine:
 * - `webui/src/lib/streaming-reveal.ts` (adaptive pacing, CJK-aware letter/word/phrase segmentation,
 *   and in-progress Markdown stabilization)
 * - `webui/src/hooks/useStreamingBuffer.ts` (native Choreographer `withFrameNanos` 120fps pacer)
 * - `webui/src/components/StreamingBlurText.tsx` & `markdown-content.css`
 *   (batched 400ms blur+fade-in reveal preserving full inline Markdown `AnnotatedString` spans)
 */
enum class StreamRevealMode(val prefValue: String) {
    LETTER("letter"),
    WORD("word"),
    PHRASE("phrase");

    companion object {
        fun fromPref(raw: String?): StreamRevealMode = when (raw?.trim()?.lowercase()) {
            "word" -> WORD
            "phrase" -> PHRASE
            else -> LETTER
        }
    }
}

object StreamRevealDefaults {
    const val SPEED_CPS = 110.0
    const val BACKLOG_WINDOW_SEC = 0.4
    const val MIN_SPEED_FACTOR = 0.4
    const val RATE_SMOOTHING = 5.0
    const val FINISH_WINDOW_SEC = 0.3
    const val BLUR_IN_DURATION_MS = 400L
    const val REDUCED_MOTION_DURATION_MS = 150L
    const val BLUR_CLEAR_FRACTION = 0.60f
    const val INITIAL_BLUR_MAX_CHARS = 80
}

private val WebUiRevealEasing = CubicBezierEasing(0f, 0f, 0.2f, 1f)

data class RevealUnit(
    val start: Int,
    val end: Int,
    val text: String,
    val complete: Boolean,
)

class PaceState(
    var revealed: Int,
    var rate: Double = StreamRevealDefaults.SPEED_CPS,
    var carry: Double = 0.0,
    var finishRate: Double? = null,
)

data class StreamingBlurBatch(
    val start: Int,
    val end: Int,
    val birthMs: Long,
)

private fun isCjkCodePoint(cp: Int): Boolean =
    (cp in 0x4E00..0x9FFF) ||
        (cp in 0x3400..0x4DBF) ||
        (cp in 0x3040..0x309F) ||
        (cp in 0x30A0..0x30FF) ||
        (cp in 0xAC00..0xD7AF) ||
        (cp in 0x3000..0x303F) ||
        (cp in 0xFF00..0xFFEF)

private fun isClosingPunct(ch: Char): Boolean =
    ch in "。，、；：！？）】》」』”’…—.,;:!?)]}\"'·•"

private fun isCjkPhraseEnd(ch: Char): Boolean = ch in "，。、；：！？"
private fun isAsciiPhraseEnd(ch: Char): Boolean = ch in ",.;:!?"
private fun isClosingWrap(ch: Char): Boolean = ch in "”’\"'）)】》」』)]}"
private fun isHorizontalSpace(ch: Char): Boolean = ch == ' ' || ch == '\t'
private fun isMarkerBoundaryChar(ch: Char): Boolean =
    ch.isWhitespace() || ch in "([{-—–（【《「『"

private data class CharUnit(val start: Int, val end: Int)

private fun splitCodePoints(text: String): List<CharUnit> {
    if (text.isEmpty()) return emptyList()
    val out = ArrayList<CharUnit>(text.length)
    var i = 0
    while (i < text.length) {
        val cp = text.codePointAt(i)
        val count = Character.charCount(cp)
        if (text[i] == '\r' && i + 1 < text.length && text[i + 1] == '\n') {
            out.add(CharUnit(i, i + 2))
            i += 2
        } else {
            out.add(CharUnit(i, i + count))
            i += count
        }
    }
    return out
}

fun splitRevealUnits(text: String, mode: StreamRevealMode): List<RevealUnit> {
    if (text.isEmpty()) return emptyList()
    val chars = splitCodePoints(text)
    if (mode == StreamRevealMode.LETTER) {
        return chars.map { c -> RevealUnit(c.start, c.end, text.substring(c.start, c.end), complete = true) }
    }

    val words = ArrayList<RevealUnit>()
    var i = 0
    while (i < chars.size) {
        val g = chars[i]
        val start = g.start
        var end = g.end
        val seg = text.substring(g.start, g.end)
        i += 1

        if (seg == "\n" || seg == "\r\n") {
            words.add(RevealUnit(start, end, seg, complete = true))
            continue
        }
        if (seg.length == 1 && isHorizontalSpace(seg[0])) {
            while (i < chars.size && text.substring(chars[i].start, chars[i].end).let { it.length == 1 && isHorizontalSpace(it[0]) }) {
                end = chars[i].end
                i += 1
            }
            words.add(RevealUnit(start, end, text.substring(start, end), complete = true))
            continue
        }
        if (isCjkCodePoint(text.codePointAt(start))) {
            while (i < chars.size && text[chars[i].start].let(::isClosingPunct)) {
                end = chars[i].end
                i += 1
            }
            while (i < chars.size && isHorizontalSpace(text[chars[i].start])) {
                end = chars[i].end
                i += 1
            }
            words.add(RevealUnit(start, end, text.substring(start, end), complete = true))
            continue
        }

        while (i < chars.size) {
            val s = text.substring(chars[i].start, chars[i].end)
            if (s == "\n" || s == "\r\n" || (s.length == 1 && isHorizontalSpace(s[0])) || isCjkCodePoint(text.codePointAt(chars[i].start))) {
                break
            }
            end = chars[i].end
            i += 1
        }
        val wordCoreEnd = end
        while (i < chars.size && isHorizontalSpace(text[chars[i].start])) {
            end = chars[i].end
            i += 1
        }
        val wordText = text.substring(start, end)
        val lastCh = wordText.lastOrNull()
        val complete = end > wordCoreEnd ||
            i < chars.size ||
            (lastCh != null && lastCh in ",.;:!?)}\\]'\"`") ||
            wordText.length > 24
        words.add(RevealUnit(start, end, wordText, complete))
    }

    if (mode == StreamRevealMode.WORD) return words

    val phrases = ArrayList<RevealUnit>()
    var phraseStart = 0
    var w = 0
    while (w < words.size) {
        val word = words[w]
        if (isPhraseEndingWord(text, word)) {
            var end = word.end
            while (w + 1 < words.size) {
                val next = words[w + 1]
                if (next.text == "\n" || next.text == "\r\n") break
                val trimmed = next.text.trim()
                if (trimmed.isNotEmpty() && !trimmed.all(::isClosingWrap)) break
                w += 1
                end = words[w].end
            }
            phrases.add(RevealUnit(phraseStart, end, text.substring(phraseStart, end), complete = true))
            phraseStart = end
        }
        w += 1
    }
    if (phraseStart < text.length) {
        phrases.add(RevealUnit(phraseStart, text.length, text.substring(phraseStart), complete = false))
    }
    return phrases
}

private fun isPhraseEndingWord(fullText: String, word: RevealUnit): Boolean {
    val raw = word.text
    if (raw == "\n" || raw == "\r\n") return true
    val trimmed = raw.trimEnd()
    if (trimmed.isEmpty()) return false
    var cursor = trimmed.length - 1
    while (cursor > 0 && isClosingWrap(trimmed[cursor])) cursor -= 1
    val ch = trimmed[cursor]
    if (isCjkPhraseEnd(ch)) return true
    if (!isAsciiPhraseEnd(ch)) return false
    val globalIdx = word.start + cursor
    val nextChar = if (globalIdx + 1 < fullText.length) fullText[globalIdx + 1] else null
    if (ch == ':' && fullText.startsWith("//", globalIdx + 1)) return false
    if (nextChar != null && (nextChar.isLetterOrDigit() || nextChar == '_' || nextChar == '/')) return false
    if (nextChar == null && (ch == '.' || ch == ',' || ch == ':')) {
        val prevChar = if (globalIdx > 0) fullText[globalIdx - 1] else null
        if (prevChar != null && prevChar.isDigit()) return false
    }
    return true
}

data class PaceStepResult(
    val revealed: Int,
    val settled: Boolean,
    val hasPendingBacklog: Boolean,
)

fun stepPaceState(
    state: PaceState,
    source: String,
    streaming: Boolean,
    mode: StreamRevealMode,
    dtSec: Double,
    speedCps: Double = StreamRevealDefaults.SPEED_CPS,
): PaceStepResult {
    val totalLength = source.length
    if (state.revealed > totalLength) {
        state.revealed = totalLength
        state.carry = 0.0
    }
    if (state.revealed >= totalLength) {
        if (!streaming) {
            state.finishRate = null
            state.carry = 0.0
        }
        return PaceStepResult(totalLength, settled = !streaming, hasPendingBacklog = false)
    }

    val remaining = totalLength - state.revealed
    val estimatedRate = if (streaming) {
        max(state.rate, remaining / StreamRevealDefaults.BACKLOG_WINDOW_SEC)
    } else {
        max(state.rate, remaining / StreamRevealDefaults.FINISH_WINDOW_SEC)
    }
    val estimatedStep = ceil(estimatedRate * dtSec + state.carry).toInt() + 16

    var sliceLen = remaining
    var revealableEnd = totalLength
    if (mode == StreamRevealMode.LETTER) {
        sliceLen = min(remaining, max(64, estimatedStep * 2))
    } else if (mode == StreamRevealMode.WORD) {
        sliceLen = min(remaining, max(128, estimatedStep * 2 + 48))
        if (streaming && sliceLen < remaining) {
            val tailEnd = source.substring(max(state.revealed, totalLength - 32))
            val endWords = splitRevealUnits(tailEnd, StreamRevealMode.WORD)
            val lastWord = endWords.lastOrNull()
            if (lastWord != null && !lastWord.complete) {
                revealableEnd = totalLength - lastWord.text.length
            }
        }
    }

    val tailUnits = splitRevealUnits(source.substring(state.revealed, state.revealed + sliceLen), mode)
    if (sliceLen == remaining) {
        revealableEnd = state.revealed
        for (item in tailUnits) {
            if (streaming && (mode == StreamRevealMode.PHRASE || mode == StreamRevealMode.WORD) && !item.complete) break
            revealableEnd = state.revealed + item.end
        }
    }

    val backlog = max(0, revealableEnd - state.revealed)
    if (streaming) {
        state.finishRate = null
        if (backlog == 0) {
            return PaceStepResult(state.revealed, settled = false, hasPendingBacklog = false)
        }
        val target = max(
            StreamRevealDefaults.MIN_SPEED_FACTOR * speedCps,
            backlog / StreamRevealDefaults.BACKLOG_WINDOW_SEC,
        )
        state.rate += (target - state.rate) * min(1.0, dtSec * StreamRevealDefaults.RATE_SMOOTHING)
        state.carry += state.rate * dtSec
    } else {
        if (state.finishRate == null) {
            state.finishRate = max(state.rate, remaining / StreamRevealDefaults.FINISH_WINDOW_SEC)
        }
        state.rate = state.finishRate!!
        state.carry += state.rate * dtSec
    }

    val startRevealed = state.revealed
    val maxUnitCost = max(1.0, speedCps * if (mode == StreamRevealMode.PHRASE) 0.12 else 0.35)
    for (item in tailUnits) {
        if (streaming && (mode == StreamRevealMode.PHRASE || mode == StreamRevealMode.WORD) && !item.complete) break
        if (startRevealed + item.end > revealableEnd) break
        val unitLen = item.end - item.start
        val cost = min(unitLen.toDouble(), maxUnitCost)
        if (state.carry >= cost) {
            state.carry -= cost
            state.revealed += unitLen
        } else {
            break
        }
    }

    if (state.revealed >= revealableEnd) {
        state.carry = min(state.carry, 1.0)
    }

    val settled = !streaming && state.revealed >= totalLength
    if (settled) {
        state.finishRate = null
        state.carry = 0.0
    }
    val hasPendingBacklog = if (streaming) state.revealed < revealableEnd else state.revealed < totalLength
    return PaceStepResult(state.revealed, settled, hasPendingBacklog)
}

private val FENCE_OPEN_REGEX = Regex("""^[ \t]{0,3}(`{3,}|~{3,})([^\n]*)$""")
private val TABLE_ROW_REGEX = Regex("""^[ \t]*\|.*\|[ \t]*$""")
private val TABLE_SEP_REGEX = Regex("""^[ \t]*\|?([ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-{3,}:?[ \t]*\|?[ \t]*$""")

private fun hasOddUnescaped(text: String, marker: String): Boolean {
    if (marker.isEmpty()) return false
    var count = 0
    var idx = 0
    while (idx <= text.length - marker.length) {
        if (text.startsWith(marker, idx)) {
            var bs = 0
            var j = idx - 1
            while (j >= 0 && text[j] == '\\') {
                bs++
                j--
            }
            if (bs % 2 == 0) {
                count++
                idx += marker.length
                continue
            }
        }
        idx++
    }
    return count % 2 == 1
}

/**
 * Exact WebUI `stabilizeStreamingMarkdown`: hides unclosed opening code fences, partial table
 * headers, and trailing incomplete inline markers (`***`, `` ``` ``, `**`, `__`, `~~`, `$$`,
 * `\(`, `\[`, `` ` ``, `*`, `_`, `\`) while streaming so raw syntax never flashes.
 */
fun stabilizeStreamingMarkdown(source: String, streaming: Boolean): String {
    if (!streaming || source.isEmpty()) return source
    val lines = source.split('\n')
    var openFenceChar: Char? = null
    var openFenceLen = 0
    var openFenceLine = -1

    for (i in lines.indices) {
        val line = lines[i]
        if (openFenceChar == null) {
            val m = FENCE_OPEN_REGEX.find(line)
            if (m != null) {
                val marker = m.groupValues[1]
                val rest = m.groupValues[2]
                if (!(marker[0] == '`' && rest.contains('`'))) {
                    openFenceChar = marker[0]
                    openFenceLen = marker.length
                    openFenceLine = i
                }
            }
        } else {
            val trimmed = line.trim()
            if (trimmed.length >= openFenceLen && trimmed.all { it == openFenceChar }) {
                openFenceChar = null
                openFenceLine = -1
            }
        }
    }

    if (openFenceChar != null && openFenceLine >= 0) {
        val body = lines.drop(openFenceLine + 1).joinToString("\n")
        if (lines.size < openFenceLine + 2 || body.isBlank()) {
            return lines.take(openFenceLine).joinToString("\n").trimEnd()
        }
        return source
    }

    val lastIdx = lines.lastIndex
    val lastLine = lines[lastIdx]
    val prevLine = if (lastIdx >= 1) lines[lastIdx - 1] else ""
    val prevPrevLine = if (lastIdx >= 2) lines[lastIdx - 2] else ""
    if (lastLine.trimStart().startsWith("|") && !TABLE_ROW_REGEX.matches(prevLine) && !TABLE_SEP_REGEX.matches(prevLine)) {
        return lines.take(lastIdx).joinToString("\n").trimEnd()
    }
    if (TABLE_ROW_REGEX.matches(prevLine) && !TABLE_ROW_REGEX.matches(prevPrevLine) && !TABLE_SEP_REGEX.matches(prevPrevLine) &&
        lastLine.all { it == '|' || it == '-' || it == ':' || it.isWhitespace() }
    ) {
        return lines.take(lastIdx - 1).joinToString("\n").trimEnd()
    }

    // Strip trailing unmatched opening inline markers (3-char, 2-char, 1-char)
    val tripleMarkers = arrayOf("***", "```")
    for (m in tripleMarkers) {
        if (source.endsWith(m) && hasOddUnescaped(source, m)) {
            val before = source.dropLast(3)
            if (before.isEmpty() || isMarkerBoundaryChar(before.last())) return before
        }
    }
    if (source.endsWith("\\(") || source.endsWith("\\[")) {
        val before = source.dropLast(2)
        if (before.isEmpty() || isMarkerBoundaryChar(before.last())) return before
    }
    val doubleMarkers = arrayOf("**", "~~", "$$", "__")
    for (m in doubleMarkers) {
        if (source.endsWith(m) && hasOddUnescaped(source, m)) {
            val before = source.dropLast(2)
            if (before.isEmpty() || isMarkerBoundaryChar(before.last())) return before
        }
    }
    if (source.endsWith("\\") && !source.endsWith("\\\\")) {
        val before = source.dropLast(1)
        if (before.isEmpty() || isMarkerBoundaryChar(before.last())) return before
    }
    val singleMarkers = arrayOf("`", "*", "_")
    for (m in singleMarkers) {
        if (source.endsWith(m) && hasOddUnescaped(source, m)) {
            val before = source.dropLast(1)
            if (before.isEmpty() || isMarkerBoundaryChar(before.last())) return before
        }
    }
    return source
}

/**
 * Pure helper that slices [source] to [revealedLen] while preserving EVERY existing inline
 * `SpanStyle` (bold, italic, inline code, links, strikethrough) and `LinkAnnotation`, overlaying
 * WebUI's 400ms `cubic-bezier(0, 0, 0.2, 1)` alpha + optical blur-in (clearing blur at 60%)
 * onto active [batches].
 */
fun buildBlurAnnotatedString(
    source: AnnotatedString,
    revealedLen: Int,
    settledEnd: Int,
    batches: List<StreamingBlurBatch>,
    nowMs: Long,
    baseColor: Color,
    durationMs: Long = StreamRevealDefaults.BLUR_IN_DURATION_MS,
    reducedMotion: Boolean = false,
): AnnotatedString {
    val clampedLen = revealedLen.coerceIn(0, source.length)
    val visible = if (clampedLen >= source.length) source else source.subSequence(0, clampedLen)
    if (batches.isEmpty() || visible.isEmpty()) return visible

    val safeSettled = settledEnd.coerceIn(0, visible.length)
    val effectiveDuration = if (reducedMotion) {
        StreamRevealDefaults.REDUCED_MOTION_DURATION_MS.toFloat()
    } else {
        durationMs.coerceAtLeast(1L).toFloat()
    }

    return buildAnnotatedString {
        append(visible)
        for (batch in batches) {
            val s = batch.start.coerceIn(safeSettled, visible.length)
            val e = batch.end.coerceIn(s, visible.length)
            if (e <= s) continue

            val rawT = ((nowMs - batch.birthMs).toFloat() / effectiveDuration).coerceIn(0f, 1f)
            val alpha = WebUiRevealEasing.transform(rawT).coerceIn(0f, 1f)
            val blurProgress = (rawT / StreamRevealDefaults.BLUR_CLEAR_FRACTION).coerceIn(0f, 1f)
            val blurFactor = if (reducedMotion) 0f else (1f - WebUiRevealEasing.transform(blurProgress))
            val blurRadius = blurFactor * 8.5f

            // Split [s, e) along inner span boundaries so custom link / inline-code colors keep their exact hue.
            val cuts = sortedSetOf(s, e)
            for (range in visible.spanStyles) {
                if (range.end <= s || range.start >= e) continue
                if (range.item.color != Color.Unspecified || range.item.background != Color.Unspecified) {
                    cuts.add(range.start.coerceIn(s, e))
                    cuts.add(range.end.coerceIn(s, e))
                }
            }
            val pts = cuts.toList()
            for (k in 0 until pts.size - 1) {
                val subS = pts[k]
                val subE = pts[k + 1]
                if (subE <= subS) continue

                var fg = baseColor
                var bg = Color.Unspecified
                for (range in visible.spanStyles) {
                    if (range.start <= subS && range.end >= subE) {
                        if (range.item.color != Color.Unspecified) fg = range.item.color
                        if (range.item.background != Color.Unspecified) bg = range.item.background
                    }
                }
                val fadedFg = fg.copy(alpha = (fg.alpha * alpha).coerceIn(0f, 1f))
                val fadedBg = if (bg != Color.Unspecified) bg.copy(alpha = (bg.alpha * alpha).coerceIn(0f, 1f)) else Color.Unspecified
                val shadow = if (blurRadius > 0.35f) {
                    Shadow(
                        color = fg.copy(alpha = (fg.alpha * blurFactor * 0.38f).coerceIn(0f, 1f)),
                        offset = Offset.Zero,
                        blurRadius = blurRadius,
                    )
                } else null
                addStyle(
                    SpanStyle(
                        color = fadedFg,
                        background = fadedBg,
                        shadow = shadow,
                    ),
                    subS,
                    subE,
                )
            }
        }
    }
}

@Composable
internal fun rememberReducedMotionEnabled(): Boolean {
    val context = LocalContext.current
    return remember(context) {
        runCatching {
            Settings.Global.getFloat(context.contentResolver, Settings.Global.ANIMATOR_DURATION_SCALE, 1f) == 0f
        }.getOrDefault(false)
    }
}

/**
 * Native 120fps Compose Streaming Blur-In text component for plain strings
 * (backwards-compatible with `SettingsScreen` reading preview & `renderAs == "text"`).
 */
@Composable
fun StreamingBlurText(
    text: String,
    streaming: Boolean,
    mode: StreamRevealMode,
    color: Color,
    fontSize: TextUnit,
    lineHeight: TextUnit,
    modifier: Modifier = Modifier,
    fontFamily: FontFamily? = null,
    resetKey: Any? = Unit,
) {
    val annotated = remember(text) { AnnotatedString(text) }
    StreamingBlurAnnotatedText(
        text = annotated,
        streaming = streaming,
        mode = mode,
        color = color,
        fontSize = fontSize,
        lineHeight = lineHeight,
        modifier = modifier,
        fontFamily = fontFamily,
        resetKey = resetKey,
    )
}

/**
 * Native 120fps Compose Streaming Blur-In component preserving full `AnnotatedString` inline
 * Markdown styles (**bold**, *italic*, `code`, ~~strike~~, clickable links) during streaming
 * AND draining cleanly through WebUI's 300ms finish window + 400ms blur settle tail.
 */
@Composable
fun StreamingBlurAnnotatedText(
    text: AnnotatedString,
    streaming: Boolean,
    mode: StreamRevealMode,
    color: Color,
    fontSize: TextUnit,
    lineHeight: TextUnit,
    modifier: Modifier = Modifier,
    fontFamily: FontFamily? = null,
    fontWeight: FontWeight? = null,
    softWrap: Boolean = true,
    resetKey: Any? = Unit,
    startRevealedZero: Boolean = false,
    onFullySettled: (() -> Unit)? = null,
) {
    val reducedMotion = rememberReducedMotionEnabled()
    val blurDurationMs = if (reducedMotion) {
        StreamRevealDefaults.REDUCED_MOTION_DURATION_MS
    } else {
        StreamRevealDefaults.BLUR_IN_DURATION_MS
    }

    val paceRef = remember(resetKey) {
        val initialReveal = if (streaming && (startRevealedZero || text.length <= StreamRevealDefaults.INITIAL_BLUR_MAX_CHARS)) {
            0
        } else {
            text.length
        }
        PaceState(revealed = initialReveal)
    }
    var revealedLen by remember(resetKey) { mutableIntStateOf(paceRef.revealed) }
    val batches = remember(resetKey) { mutableStateListOf<StreamingBlurBatch>() }
    var settledEnd by remember(resetKey) { mutableIntStateOf(paceRef.revealed) }
    var prevDisplayLen by remember(resetKey) { mutableIntStateOf(paceRef.revealed) }
    var nowMs by remember(resetKey) { mutableLongStateOf(System.nanoTime() / 1_000_000L) }

    val latestRawText by rememberUpdatedState(text.text)
    val latestStreaming by rememberUpdatedState(streaming)
    val latestMode by rememberUpdatedState(mode)
    val latestOnSettled by rememberUpdatedState(onFullySettled)

    // When inline Markdown markers (** / * / [link](url)) close mid-stream, rendered length
    // can dip by a few chars; clamp active batches instead of clearing them so blur stays silky.
    if (text.length < revealedLen) {
        val shrinkDelta = revealedLen - text.length
        paceRef.revealed = text.length
        paceRef.carry = 0.0
        revealedLen = text.length
        prevDisplayLen = text.length
        settledEnd = minOf(settledEnd, text.length)
        if (text.isEmpty() || shrinkDelta > 16) {
            batches.clear()
            settledEnd = text.length
        } else {
            var bIdx = batches.lastIndex
            while (bIdx >= 0) {
                val b = batches[bIdx]
                if (b.start >= text.length) {
                    batches.removeAt(bIdx)
                } else if (b.end > text.length) {
                    batches[bIdx] = b.copy(end = text.length)
                }
                bIdx--
            }
        }
    }

    val needsLoop = streaming || revealedLen < text.length || batches.isNotEmpty()
    LaunchedEffect(needsLoop, resetKey, blurDurationMs) {
        if (!needsLoop) {
            if (!latestStreaming) latestOnSettled?.invoke()
            return@LaunchedEffect
        }
        var lastFrameNs = 0L
        while (true) {
            withFrameNanos { frameNs ->
                val dtSec = if (lastFrameNs == 0L) 0.016 else ((frameNs - lastFrameNs) / 1_000_000_000.0).coerceIn(0.001, 0.08)
                lastFrameNs = frameNs
                val curMs = frameNs / 1_000_000L
                nowMs = curMs

                val step = stepPaceState(
                    state = paceRef,
                    source = latestRawText,
                    streaming = latestStreaming,
                    mode = latestMode,
                    dtSec = dtSec,
                )
                if (step.revealed != revealedLen) {
                    if (step.revealed > prevDisplayLen) {
                        val lastBatch = batches.lastOrNull()
                        // Coalesce ultra-rapid chunks (<24ms apart) to keep active runs O(1) at 120fps
                        if (lastBatch != null && curMs - lastBatch.birthMs < 24L && lastBatch.end == prevDisplayLen) {
                            batches[batches.lastIndex] = lastBatch.copy(end = step.revealed)
                        } else {
                            batches.add(StreamingBlurBatch(prevDisplayLen, step.revealed, curMs))
                        }
                    } else {
                        batches.clear()
                        settledEnd = step.revealed
                    }
                    prevDisplayLen = step.revealed
                    revealedLen = step.revealed
                }
                while (batches.isNotEmpty() && curMs - batches.first().birthMs >= blurDurationMs) {
                    settledEnd = batches.first().end
                    batches.removeAt(0)
                }
            }
            if (!latestStreaming && revealedLen >= latestRawText.length && batches.isEmpty()) {
                latestOnSettled?.invoke()
                break
            }
        }
    }

    val styled = buildBlurAnnotatedString(
        source = text,
        revealedLen = revealedLen,
        settledEnd = settledEnd,
        batches = batches,
        nowMs = nowMs,
        baseColor = color,
        durationMs = blurDurationMs,
        reducedMotion = reducedMotion,
    )

    Text(
        text = styled,
        color = color,
        fontSize = fontSize,
        lineHeight = lineHeight,
        fontFamily = fontFamily,
        fontWeight = fontWeight,
        softWrap = softWrap,
        modifier = modifier,
    )
}
