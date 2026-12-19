package ai.nanobot.core.design

import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.SelectionContainer
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay

private sealed interface MdBlock {
    data class Heading(val level: Int, val text: String) : MdBlock
    data class Paragraph(val text: String) : MdBlock
    data class CodeFence(val lang: String, val code: String) : MdBlock
    data class BulletItem(val marker: String, val text: String) : MdBlock
    data class Quote(val text: String) : MdBlock
    data object Rule : MdBlock
}

/**
 * Clean native Jetpack Compose Markdown renderer with WebUI typography:
 * headings, inline bold/italic/code (`#AD450B`/`#F6C17D`), fenced code blocks with copy button,
 * bullet & numbered lists, blockquotes, and rules.
 */
@Composable
fun RichMarkdown(
    markdown: String,
    codeWrap: Boolean = true,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val blocks = remember(markdown) { parseMarkdownBlocks(markdown) }

    SelectionContainer {
        Column(
            modifier = modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            blocks.forEach { block ->
                when (block) {
                    is MdBlock.Heading -> {
                        val sp = when (block.level) {
                            1 -> (colors.readingSp.value + 5f).sp
                            2 -> (colors.readingSp.value + 3f).sp
                            else -> (colors.readingSp.value + 1.5f).sp
                        }
                        Text(
                            text = parseInline(block.text, colors),
                            color = colors.ink,
                            fontSize = sp,
                            fontWeight = FontWeight.SemiBold,
                            lineHeight = (sp.value * 1.32f).sp,
                            modifier = Modifier.padding(top = 4.dp),
                        )
                    }

                    is MdBlock.Paragraph -> {
                        Text(
                            text = parseInline(block.text, colors),
                            color = colors.ink,
                            fontSize = colors.readingSp,
                            lineHeight = (colors.readingSp.value * 1.52f).sp,
                        )
                    }

                    is MdBlock.BulletItem -> {
                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = block.marker,
                                color = colors.muted,
                                fontSize = colors.readingSp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.padding(start = 4.dp),
                            )
                            Text(
                                text = parseInline(block.text, colors),
                                color = colors.ink,
                                fontSize = colors.readingSp,
                                lineHeight = (colors.readingSp.value * 1.5f).sp,
                                modifier = Modifier.weight(1f),
                            )
                        }
                    }

                    is MdBlock.Quote -> {
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(vertical = 2.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .width(3.dp)
                                    .heightIn(min = 22.dp)
                                    .clip(RoundedCornerShape(2.dp))
                                    .background(colors.hairline),
                            )
                            Text(
                                text = parseInline(block.text, colors),
                                color = colors.muted,
                                fontSize = (colors.readingSp.value - 0.5f).sp,
                                lineHeight = (colors.readingSp.value * 1.45f).sp,
                                modifier = Modifier.padding(start = 12.dp),
                            )
                        }
                    }

                    MdBlock.Rule -> {
                        HorizontalDivider(
                            thickness = 0.5.dp,
                            color = colors.hairline,
                            modifier = Modifier.padding(vertical = 4.dp),
                        )
                    }

                    is MdBlock.CodeFence -> {
                        CodeBlockCard(lang = block.lang, code = block.code, softWrap = codeWrap)
                    }
                }
            }
        }
    }
}

@Composable
private fun CodeBlockCard(
    lang: String,
    code: String,
    softWrap: Boolean,
) {
    val colors = NanobotTheme.colors
    val clipboard = LocalClipboardManager.current
    var copied by remember { mutableStateOf(false) }

    LaunchedEffect(copied) {
        if (copied) {
            delay(1500)
            copied = false
        }
    }

    Column(
        modifier = Modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(colors.inset),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 12.dp, vertical = 7.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.SpaceBetween,
        ) {
            Text(
                text = lang.ifBlank { "code" },
                color = colors.muted,
                fontSize = 11.5.sp,
                fontFamily = FontFamily.Monospace,
            )
            Row(
                modifier = Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .clickable {
                        clipboard.setText(AnnotatedString(code))
                        copied = true
                    }
                    .padding(horizontal = 6.dp, vertical = 2.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Icon(
                    imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                    contentDescription = "Copy code",
                    tint = if (copied) colors.success else colors.muted,
                    modifier = Modifier.size(13.dp),
                )
                Text(
                    text = if (copied) "Copied" else "Copy",
                    color = if (copied) colors.success else colors.muted,
                    fontSize = 11.sp,
                )
            }
        }
        HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.6f))
        val scrollMod = if (softWrap) Modifier else Modifier.horizontalScroll(rememberScrollState())
        Text(
            text = code,
            color = colors.ink,
            fontFamily = FontFamily.Monospace,
            fontSize = colors.codeSp,
            lineHeight = (colors.codeSp.value * 1.48f).sp,
            softWrap = softWrap,
            modifier = Modifier
                .fillMaxWidth()
                .then(scrollMod)
                .padding(12.dp),
        )
    }
}

private fun parseMarkdownBlocks(raw: String): List<MdBlock> {
    val lines = raw.replace("\r\n", "\n").lines()
    val blocks = mutableListOf<MdBlock>()
    val para = mutableListOf<String>()

    fun flushPara() {
        if (para.isNotEmpty()) {
            blocks.add(MdBlock.Paragraph(para.joinToString("\n")))
            para.clear()
        }
    }

    var i = 0
    while (i < lines.size) {
        val line = lines[i]
        val trimmed = line.trim()

        if (trimmed.startsWith("```")) {
            flushPara()
            val lang = trimmed.removePrefix("```").trim()
            val codeLines = mutableListOf<String>()
            i++
            while (i < lines.size && !lines[i].trim().startsWith("```")) {
                codeLines.add(lines[i])
                i++
            }
            blocks.add(MdBlock.CodeFence(lang, codeLines.joinToString("\n")))
            i++
            continue
        }

        if (trimmed.isEmpty()) {
            flushPara()
            i++
            continue
        }

        if (trimmed == "---" || trimmed == "***" || trimmed == "___") {
            flushPara()
            blocks.add(MdBlock.Rule)
            i++
            continue
        }

        val headingMatch = Regex("^(#{1,4})\\s+(.+)$").matchEntire(trimmed)
        if (headingMatch != null) {
            flushPara()
            blocks.add(MdBlock.Heading(headingMatch.groupValues[1].length, headingMatch.groupValues[2]))
            i++
            continue
        }

        if (trimmed.startsWith("> ")) {
            flushPara()
            val quoteLines = mutableListOf<String>()
            while (i < lines.size && lines[i].trim().startsWith(">")) {
                quoteLines.add(lines[i].trim().removePrefix(">").trimStart())
                i++
            }
            blocks.add(MdBlock.Quote(quoteLines.joinToString("\n")))
            continue
        }

        val bulletMatch = Regex("^([-*•])\\s+(.+)$").matchEntire(trimmed)
        if (bulletMatch != null) {
            flushPara()
            blocks.add(MdBlock.BulletItem("•", bulletMatch.groupValues[2]))
            i++
            continue
        }

        val numMatch = Regex("^(\\d+\\.)\\s+(.+)$").matchEntire(trimmed)
        if (numMatch != null) {
            flushPara()
            blocks.add(MdBlock.BulletItem(numMatch.groupValues[1], numMatch.groupValues[2]))
            i++
            continue
        }

        para.add(line)
        i++
    }
    flushPara()
    return blocks
}

private fun parseInline(text: String, colors: NanobotColors): AnnotatedString = buildAnnotatedString {
    val tokenRegex = Regex("(`[^`]+`|\\*\\*[^*]+\\*\\*|~~[^~]+~~|\\*[^*]+\\*|\\[[^\\]]+\\]\\([^)]+\\))")
    var cursor = 0
    for (m in tokenRegex.findAll(text)) {
        if (m.range.first > cursor) {
            append(text.substring(cursor, m.range.first))
        }
        val tok = m.value
        when {
            tok.startsWith("`") && tok.endsWith("`") -> {
                pushStyle(
                    SpanStyle(
                        fontFamily = FontFamily.Monospace,
                        color = colors.inlineCode,
                        background = colors.inset,
                        fontSize = colors.codeSp,
                    ),
                )
                append(" ${tok.drop(1).dropLast(1)} ")
                pop()
            }
            tok.startsWith("**") && tok.endsWith("**") -> {
                pushStyle(SpanStyle(fontWeight = FontWeight.SemiBold))
                append(tok.drop(2).dropLast(2))
                pop()
            }
            tok.startsWith("~~") && tok.endsWith("~~") -> {
                pushStyle(SpanStyle(textDecoration = TextDecoration.LineThrough, color = colors.muted))
                append(tok.drop(2).dropLast(2))
                pop()
            }
            tok.startsWith("*") && tok.endsWith("*") -> {
                pushStyle(SpanStyle(fontStyle = FontStyle.Italic))
                append(tok.drop(1).dropLast(1))
                pop()
            }
            tok.startsWith("[") -> {
                val label = tok.substringAfter('[').substringBefore(']')
                pushStyle(SpanStyle(color = colors.teal, textDecoration = TextDecoration.Underline))
                append(label)
                pop()
            }
            else -> append(tok)
        }
        cursor = m.range.last + 1
    }
    if (cursor < text.length) {
        append(text.substring(cursor))
    }
}
