package ai.nanobot.core.design

import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.selection.DisableSelection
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
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalUriHandler
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.LinkInteractionListener
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.text.withLink
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import kotlinx.coroutines.delay

internal sealed interface MdBlock {
    data class Heading(val level: Int, val text: String) : MdBlock
    data class Paragraph(val text: String) : MdBlock
    data class CodeFence(val lang: String, val code: String) : MdBlock
    data class BulletItem(val marker: String, val text: String, val indentLevel: Int = 0) : MdBlock
    data class TaskItem(val checked: Boolean, val text: String, val indentLevel: Int = 0) : MdBlock
    data class Quote(val text: String) : MdBlock
    data class Table(
        val headers: List<String>,
        val alignments: List<TextAlign>,
        val rows: List<List<String>>,
    ) : MdBlock
    data class ImageBlock(val alt: String, val url: String) : MdBlock
    data object Rule : MdBlock
}

/**
 * Full-parity native Jetpack Compose Markdown renderer matching WebUI (`MarkdownTextRenderer.tsx` + `CodeBlock.tsx`):
 * - Headings H1–H6, paragraphs, nested bullet/numbered lists, GFM task lists (`- [x]` / `- [ ]`),
 *   stretching multi-line blockquotes, horizontal rules, horizontally scrollable GFM tables,
 *   inline & standalone images (`![alt](url)`), clickable links & bare URLs, clickable workspace
 *   file-path chips, syntax-highlighted fenced code blocks with optional line numbers & copy pill.
 * - Preserves full inline formatting (`**bold**`, `*italic*`, `` `code` ``, `~~strike~~`, clickable links)
 *   DURING `StreamingBlurAnnotatedText` reveal and settles smoothly without snapping on stream end.
 */
@Composable
fun RichMarkdown(
    markdown: String,
    codeWrap: Boolean = true,
    streaming: Boolean = false,
    streamMode: StreamRevealMode = StreamRevealMode.LETTER,
    modifier: Modifier = Modifier,
    onOpenFile: ((String) -> Unit)? = null,
    onOpenImage: ((url: String, alt: String) -> Unit)? = null,
    resolveMediaUrl: ((String) -> String)? = null,
    codeCopyLabel: String = "",
    codeCopiedLabel: String = "",
    codeCopyAria: String = "",
    codeFallbackLanguage: String = "",
    selectable: Boolean = true,
    baseFontSize: TextUnit? = null,
    baseTextColor: Color? = null,
) {
    val colors = NanobotTheme.colors
    val bodySp = baseFontSize ?: colors.readingSp
    val bodyColor = baseTextColor ?: colors.ink
    val uriHandler = LocalUriHandler.current
    val safeOpenUrl: (String) -> Unit = remember(uriHandler) {
        { url ->
            val trimmed = url.trim()
            if (trimmed.isNotEmpty()) {
                runCatching { uriHandler.openUri(trimmed) }
            }
        }
    }

    var settling by remember { mutableStateOf(false) }
    var streamBlockIdx by remember { mutableIntStateOf(-1) }
    val initialBlockCount = remember { if (streaming) 0 else Int.MAX_VALUE }

    val effectiveMarkdown = remember(markdown, streaming) {
        if (streaming) stabilizeStreamingMarkdown(markdown, streaming = true) else markdown
    }
    val blocks = remember(effectiveMarkdown) { parseMarkdownBlocks(effectiveMarkdown) }

    SideEffect {
        if (streaming) {
            settling = true
            streamBlockIdx = blocks.lastIndex
        }
    }
    LaunchedEffect(streaming) {
        if (!streaming && settling) {
            delay(850L)
            settling = false
        }
    }

    val content: @Composable () -> Unit = {
        Column(
            modifier = modifier.fillMaxWidth(),
            verticalArrangement = Arrangement.spacedBy(8.dp),
        ) {
            blocks.forEachIndexed { idx, block ->
                val isTrailingStreamBlock = (streaming && idx == blocks.lastIndex) ||
                    (!streaming && settling && idx == streamBlockIdx && idx == blocks.lastIndex)
                val revealFromZero = streaming && idx >= initialBlockCount
                when (block) {
                    is MdBlock.Heading -> {
                        val sp = when (block.level) {
                            1 -> (bodySp.value + 5f).sp
                            2 -> (bodySp.value + 3f).sp
                            3 -> (bodySp.value + 1.5f).sp
                            4 -> (bodySp.value + 0.5f).sp
                            else -> bodySp
                        }
                        val annotated = remember(block.text, colors, onOpenFile) {
                            parseMarkdownInline(block.text, colors, safeOpenUrl, onOpenFile)
                        }
                        if (isTrailingStreamBlock) {
                            StreamingBlurAnnotatedText(
                                text = annotated,
                                streaming = streaming,
                                mode = streamMode,
                                color = bodyColor,
                                fontSize = sp,
                                fontWeight = FontWeight.SemiBold,
                                lineHeight = (sp.value * 1.32f).sp,
                                resetKey = idx,
                                startRevealedZero = revealFromZero,
                                onFullySettled = { settling = false },
                                modifier = Modifier.padding(top = 4.dp),
                            )
                        } else {
                            Text(
                                text = annotated,
                                color = bodyColor,
                                fontSize = sp,
                                fontWeight = FontWeight.SemiBold,
                                lineHeight = (sp.value * 1.32f).sp,
                                modifier = Modifier.padding(top = 4.dp),
                            )
                        }
                    }

                    is MdBlock.Paragraph -> {
                        val annotated = remember(block.text, colors, onOpenFile) {
                            parseMarkdownInline(block.text, colors, safeOpenUrl, onOpenFile)
                        }
                        if (isTrailingStreamBlock) {
                            StreamingBlurAnnotatedText(
                                text = annotated,
                                streaming = streaming,
                                mode = streamMode,
                                color = bodyColor,
                                fontSize = bodySp,
                                lineHeight = (bodySp.value * 1.54f).sp,
                                resetKey = idx,
                                startRevealedZero = revealFromZero,
                                onFullySettled = { settling = false },
                            )
                        } else {
                            Text(
                                text = annotated,
                                color = bodyColor,
                                fontSize = bodySp,
                                lineHeight = (bodySp.value * 1.54f).sp,
                            )
                        }
                    }

                    is MdBlock.BulletItem -> {
                        val indentDp = (block.indentLevel.coerceIn(0, 4) * 16).dp
                        val annotated = remember(block.text, colors, onOpenFile) {
                            parseMarkdownInline(block.text, colors, safeOpenUrl, onOpenFile)
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = indentDp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                        ) {
                            Text(
                                text = block.marker,
                                color = colors.muted,
                                fontSize = bodySp,
                                fontWeight = FontWeight.Medium,
                                modifier = Modifier.padding(start = 4.dp),
                            )
                            if (isTrailingStreamBlock) {
                                StreamingBlurAnnotatedText(
                                    text = annotated,
                                    streaming = streaming,
                                    mode = streamMode,
                                    color = bodyColor,
                                    fontSize = bodySp,
                                    lineHeight = (bodySp.value * 1.52f).sp,
                                    resetKey = idx,
                                    startRevealedZero = revealFromZero,
                                    onFullySettled = { settling = false },
                                    modifier = Modifier.weight(1f),
                                )
                            } else {
                                Text(
                                    text = annotated,
                                    color = bodyColor,
                                    fontSize = bodySp,
                                    lineHeight = (bodySp.value * 1.52f).sp,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }

                    is MdBlock.TaskItem -> {
                        val indentDp = (block.indentLevel.coerceIn(0, 4) * 16).dp
                        val annotated = remember(block.text, colors, onOpenFile) {
                            parseMarkdownInline(block.text, colors, safeOpenUrl, onOpenFile)
                        }
                        val itemColor = if (block.checked) colors.muted else bodyColor
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .padding(start = indentDp + 2.dp),
                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                            verticalAlignment = Alignment.Top,
                        ) {
                            DisableSelection {
                                Box(
                                    modifier = Modifier
                                        .padding(top = 3.dp)
                                        .size(16.dp)
                                        .clip(CircleShape)
                                        .then(
                                            if (block.checked) {
                                                Modifier.background(colors.success.copy(alpha = 0.18f))
                                            } else {
                                                Modifier.border(1.2.dp, colors.muted.copy(alpha = 0.55f), CircleShape)
                                            },
                                        ),
                                    contentAlignment = Alignment.Center,
                                ) {
                                    if (block.checked) {
                                        Icon(
                                            imageVector = Icons.Rounded.Check,
                                            contentDescription = null,
                                            tint = colors.success,
                                            modifier = Modifier.size(11.dp),
                                        )
                                    }
                                }
                            }
                            if (isTrailingStreamBlock) {
                                StreamingBlurAnnotatedText(
                                    text = annotated,
                                    streaming = streaming,
                                    mode = streamMode,
                                    color = itemColor,
                                    fontSize = bodySp,
                                    lineHeight = (bodySp.value * 1.52f).sp,
                                    resetKey = idx,
                                    startRevealedZero = revealFromZero,
                                    onFullySettled = { settling = false },
                                    modifier = Modifier.weight(1f),
                                )
                            } else {
                                Text(
                                    text = annotated,
                                    color = itemColor,
                                    fontSize = bodySp,
                                    lineHeight = (bodySp.value * 1.52f).sp,
                                    textDecoration = if (block.checked) TextDecoration.LineThrough else null,
                                    modifier = Modifier.weight(1f),
                                )
                            }
                        }
                    }

                    is MdBlock.Quote -> {
                        val annotated = remember(block.text, colors, onOpenFile) {
                            parseMarkdownInline(block.text, colors, safeOpenUrl, onOpenFile)
                        }
                        Row(
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(IntrinsicSize.Min)
                                .padding(vertical = 2.dp),
                        ) {
                            Box(
                                modifier = Modifier
                                    .width(3.dp)
                                    .fillMaxHeight()
                                    .clip(RoundedCornerShape(2.dp))
                                    .background(colors.hairline),
                            )
                            if (isTrailingStreamBlock) {
                                StreamingBlurAnnotatedText(
                                    text = annotated,
                                    streaming = streaming,
                                    mode = streamMode,
                                    color = colors.muted,
                                    fontSize = (bodySp.value - 0.5f).sp,
                                    lineHeight = (bodySp.value * 1.46f).sp,
                                    resetKey = idx,
                                    startRevealedZero = revealFromZero,
                                    onFullySettled = { settling = false },
                                    modifier = Modifier
                                        .weight(1f)
                                        .padding(start = 12.dp, top = 1.dp, bottom = 1.dp),
                                )
                            } else {
                                Text(
                                    text = annotated,
                                    color = colors.muted,
                                    fontSize = (bodySp.value - 0.5f).sp,
                                    lineHeight = (bodySp.value * 1.46f).sp,
                                    modifier = Modifier
                                        .weight(1f)
                                        .padding(start = 12.dp, top = 1.dp, bottom = 1.dp),
                                )
                            }
                        }
                    }

                    is MdBlock.Table -> {
                        MarkdownTableBlock(
                            table = block,
                            onOpenUrl = safeOpenUrl,
                            onOpenFile = onOpenFile,
                        )
                    }

                    is MdBlock.ImageBlock -> {
                        val resolvedUrl = resolveMediaUrl?.invoke(block.url) ?: block.url
                        DisableSelection {
                            Box(
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .heightIn(min = 80.dp, max = 280.dp)
                                    .clip(RoundedCornerShape(14.dp))
                                    .background(colors.inset)
                                    .border(0.5.dp, colors.hairline.copy(alpha = 0.5f), RoundedCornerShape(14.dp))
                                    .clickable {
                                        if (onOpenImage != null) {
                                            onOpenImage(resolvedUrl, block.alt)
                                        } else {
                                            safeOpenUrl(resolvedUrl)
                                        }
                                    },
                                contentAlignment = Alignment.Center,
                            ) {
                                AsyncImage(
                                    model = resolvedUrl,
                                    contentDescription = block.alt.ifBlank { null },
                                    contentScale = ContentScale.Fit,
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .heightIn(max = 280.dp),
                                )
                            }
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
                        val lineCount = remember(block.code) { block.code.count { it == '\n' } + 1 }
                        NanobotCodeBlock(
                            lang = block.lang,
                            code = block.code,
                            softWrap = codeWrap,
                            showLineNumbers = lineCount >= 4 && !isTrailingStreamBlock,
                            streaming = isTrailingStreamBlock && streaming,
                            streamMode = streamMode,
                            copyLabel = codeCopyLabel,
                            copiedLabel = codeCopiedLabel,
                            copyAria = codeCopyAria,
                            fallbackLanguage = codeFallbackLanguage,
                        )
                    }
                }
            }
        }
    }

    if (selectable) {
        SelectionContainer(content = content)
    } else {
        content()
    }
}

@Composable
private fun MarkdownTableBlock(
    table: MdBlock.Table,
    onOpenUrl: (String) -> Unit,
    onOpenFile: ((String) -> Unit)?,
) {
    val colors = NanobotTheme.colors
    val colCount = maxOf(table.headers.size, table.rows.maxOfOrNull { it.size } ?: 0).coerceAtLeast(1)
    val cellFontSp = (colors.readingSp.value - 1.5f).coerceAtLeast(12.5f).sp
    val cellLineHeight = (cellFontSp.value * 1.42f).sp

    val colWeights = remember(table) {
        List(colCount) { col ->
            val maxChars = maxOf(
                table.headers.getOrNull(col)?.length ?: 0,
                table.rows.maxOfOrNull { it.getOrNull(col)?.length ?: 0 } ?: 0,
            )
            maxChars.coerceIn(10, 34).toFloat()
        }
    }
    val naturalWidths = remember(table) {
        List(colCount) { col ->
            val maxChars = maxOf(
                table.headers.getOrNull(col)?.length ?: 0,
                table.rows.maxOfOrNull { it.getOrNull(col)?.length ?: 0 } ?: 0,
            )
            (maxChars * 7.2f + 22f).coerceIn(88f, 196f).dp
        }
    }

    BoxWithConstraints(modifier = Modifier.fillMaxWidth()) {
        val fitToViewport = colCount <= 3 && maxWidth >= (76.dp * colCount)
        val totalWeight = colWeights.fold(0f) { acc, w -> acc + w }.coerceAtLeast(1f)
        val resolvedWidths = if (fitToViewport) {
            val usableWidth = maxWidth - 1.dp
            val minCol = 80.dp
            val raw = colWeights.map { (usableWidth * (it / totalWeight)).coerceAtLeast(minCol) }
            val sumRaw = raw.fold(0.dp) { acc, w -> acc + w }
            if (sumRaw > usableWidth && sumRaw > 0.dp) {
                val scale = usableWidth / sumRaw
                raw.map { it * scale }
            } else raw
        } else {
            naturalWidths
        }

        Box(
            modifier = Modifier
                .fillMaxWidth()
                .clip(RoundedCornerShape(12.dp))
                .border(0.5.dp, colors.hairline, RoundedCornerShape(12.dp))
                .then(if (fitToViewport) Modifier else Modifier.horizontalScroll(rememberScrollState())),
        ) {
            Column(modifier = if (fitToViewport) Modifier.fillMaxWidth() else Modifier.width(IntrinsicSize.Max)) {
                // Header row
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .background(colors.surface),
                ) {
                    for (c in 0 until colCount) {
                        val raw = table.headers.getOrNull(c).orEmpty()
                        val align = table.alignments.getOrNull(c) ?: TextAlign.Start
                        val annotated = remember(raw, colors, onOpenFile) {
                            parseMarkdownInline(raw, colors, onOpenUrl, onOpenFile)
                        }
                        Text(
                            text = annotated,
                            color = colors.ink,
                            fontSize = cellFontSp,
                            lineHeight = cellLineHeight,
                            fontWeight = FontWeight.SemiBold,
                            textAlign = align,
                            modifier = Modifier
                                .width(resolvedWidths[c])
                                .padding(horizontal = 10.dp, vertical = 8.dp),
                        )
                    }
                }
                HorizontalDivider(thickness = 0.75.dp, color = colors.hairline)

                // Body rows
                table.rows.forEachIndexed { rowIdx, rowCells ->
                    val rowBg = if (rowIdx % 2 == 1) colors.surface.copy(alpha = 0.42f) else Color.Transparent
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(rowBg),
                    ) {
                        for (c in 0 until colCount) {
                            val raw = rowCells.getOrNull(c).orEmpty()
                            val align = table.alignments.getOrNull(c) ?: TextAlign.Start
                            val annotated = remember(raw, colors, onOpenFile) {
                                parseMarkdownInline(raw, colors, onOpenUrl, onOpenFile)
                            }
                            Text(
                                text = annotated,
                                color = colors.ink.copy(alpha = 0.92f),
                                fontSize = cellFontSp,
                                lineHeight = cellLineHeight,
                                textAlign = align,
                                modifier = Modifier
                                    .width(resolvedWidths[c])
                                    .padding(horizontal = 10.dp, vertical = 7.dp),
                            )
                        }
                    }
                    if (rowIdx < table.rows.lastIndex) {
                        HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.55f))
                    }
                }
            }
        }
    }
}

@Composable
fun NanobotCodeBlock(
    lang: String,
    code: String,
    softWrap: Boolean,
    showCopyButton: Boolean = true,
    modifier: Modifier = Modifier,
    showLineNumbers: Boolean = false,
    streaming: Boolean = false,
    streamMode: StreamRevealMode = StreamRevealMode.LETTER,
    copyLabel: String = "",
    copiedLabel: String = "",
    copyAria: String = "",
    fallbackLanguage: String = "",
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

    val displayLang = lang.trim().ifBlank { fallbackLanguage }
    val highlighted = remember(code, lang, colors) { highlightCode(code, lang, colors) }
    val codeLineHeight = (colors.codeSp.value * 1.48f).sp
    val lines = remember(code, showLineNumbers) {
        if (showLineNumbers && !streaming) code.replace("\r\n", "\n").split('\n') else emptyList()
    }
    val renderPerLineNumbers = showLineNumbers && !streaming && lines.size in 2..500

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(14.dp))
            .background(colors.inset)
            .border(0.5.dp, colors.hairline.copy(alpha = 0.45f), RoundedCornerShape(14.dp)),
    ) {
        if (displayLang.isNotBlank() || showCopyButton) {
            DisableSelection {
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(start = 12.dp, end = 8.dp, top = 6.dp, bottom = 5.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.SpaceBetween,
                ) {
                    Text(
                        text = displayLang,
                        color = colors.muted,
                        fontSize = 11.5.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    if (showCopyButton) {
                        val badgeLabel = if (copied) copiedLabel else copyLabel
                        Row(
                            modifier = Modifier
                                .clip(CircleShape)
                                .background(
                                    if (copied) colors.successContainer
                                    else colors.secondary.copy(alpha = 0.65f),
                                )
                                .clickable {
                                    clipboard.setText(AnnotatedString(code))
                                    copied = true
                                }
                                .padding(horizontal = 8.dp, vertical = 3.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Icon(
                                imageVector = if (copied) Icons.Rounded.Check else Icons.Rounded.ContentCopy,
                                contentDescription = copyAria.ifBlank { null },
                                tint = if (copied) colors.success else colors.muted,
                                modifier = Modifier.size(13.dp),
                            )
                            if (badgeLabel.isNotBlank()) {
                                Text(
                                    text = badgeLabel,
                                    color = if (copied) colors.success else colors.muted,
                                    fontSize = 11.sp,
                                    fontWeight = FontWeight.Medium,
                                )
                            }
                        }
                    }
                }
            }
            HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.4f))
        }

        val scrollMod = if (softWrap) Modifier else Modifier.horizontalScroll(rememberScrollState())
        if (renderPerLineNumbers) {
            val gutterWidth = when {
                lines.size >= 1000 -> 38.dp
                lines.size >= 100 -> 30.dp
                else -> 24.dp
            }
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .then(scrollMod)
                    .padding(horizontal = 10.dp, vertical = 10.dp),
                verticalArrangement = Arrangement.spacedBy(0.dp),
            ) {
                lines.forEachIndexed { lineIdx, rawLine ->
                    val styledLine = remember(rawLine, lang, colors) {
                        highlightCodeLine(rawLine, lang, colors)
                    }
                    Row(
                        modifier = if (softWrap) Modifier.fillMaxWidth() else Modifier,
                        verticalAlignment = Alignment.Top,
                    ) {
                        DisableSelection {
                            Text(
                                text = "${lineIdx + 1}",
                                color = colors.muted.copy(alpha = 0.48f),
                                fontFamily = FontFamily.Monospace,
                                fontSize = (colors.codeSp.value - 1.5f).coerceAtLeast(10.5f).sp,
                                lineHeight = codeLineHeight,
                                textAlign = TextAlign.End,
                                modifier = Modifier
                                    .width(gutterWidth)
                                    .padding(end = 10.dp),
                            )
                        }
                        Text(
                            text = if (styledLine.isEmpty()) AnnotatedString(" ") else styledLine,
                            color = colors.ink,
                            fontFamily = FontFamily.Monospace,
                            fontSize = colors.codeSp,
                            lineHeight = codeLineHeight,
                            softWrap = softWrap,
                            modifier = if (softWrap) Modifier.weight(1f) else Modifier,
                        )
                    }
                }
            }
        } else if (streaming) {
            StreamingBlurAnnotatedText(
                text = highlighted,
                streaming = true,
                mode = streamMode,
                color = colors.ink,
                fontFamily = FontFamily.Monospace,
                fontSize = colors.codeSp,
                lineHeight = codeLineHeight,
                softWrap = softWrap,
                modifier = Modifier
                    .fillMaxWidth()
                    .then(scrollMod)
                    .padding(12.dp),
            )
        } else {
            Text(
                text = highlighted,
                color = colors.ink,
                fontFamily = FontFamily.Monospace,
                fontSize = colors.codeSp,
                lineHeight = codeLineHeight,
                softWrap = softWrap,
                modifier = Modifier
                    .fillMaxWidth()
                    .then(scrollMod)
                    .padding(12.dp),
            )
        }
    }
}

private val STANDALONE_IMAGE_REGEX = Regex("""^!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)$""")
private val INLINE_IMAGE_REGEX = Regex("""!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)""")
private val HEADING_REGEX = Regex("""^(#{1,6})\s+(.+)$""")
private val RULE_REGEX = Regex("""^([-*_])(?:\s*\1){2,}$""")
private val TASK_REGEX = Regex("""^([-*+])\s+\[([ xX])\]\s+(.+)$""")
private val BULLET_REGEX = Regex("""^([-*+•])\s+(.+)$""")
private val ORDERED_REGEX = Regex("""^(\d+\.)\s+(.+)$""")
private val TABLE_ALIGN_SEP_REGEX = Regex("""^\s*\|?(?:\s*:?-{2,}:?\s*\|)+\s*:?-{2,}:?\s*\|?\s*$""")
private val FENCE_START_REGEX = Regex("""^(`{3,}|~{3,})(.*)$""")

internal fun parseMarkdownBlocks(raw: String): List<MdBlock> {
    val lines = raw.replace("\r\n", "\n").lines()
    val blocks = mutableListOf<MdBlock>()
    val para = mutableListOf<String>()

    fun flushPara() {
        if (para.isEmpty()) return
        val joined = para.joinToString("\n")
        para.clear()
        // Extract any inline ![alt](url) images so they render as real visual images
        val matches = INLINE_IMAGE_REGEX.findAll(joined).toList()
        if (matches.isEmpty()) {
            blocks.add(MdBlock.Paragraph(joined))
            return
        }
        var cursor = 0
        for (m in matches) {
            val before = joined.substring(cursor, m.range.first).trim()
            if (before.isNotEmpty()) blocks.add(MdBlock.Paragraph(before))
            blocks.add(MdBlock.ImageBlock(alt = m.groupValues[1], url = m.groupValues[2]))
            cursor = m.range.last + 1
        }
        val tail = joined.substring(cursor).trim()
        if (tail.isNotEmpty()) blocks.add(MdBlock.Paragraph(tail))
    }

    var i = 0
    while (i < lines.size) {
        val line = lines[i]
        val trimmed = line.trim()

        // Code fence (``` or ~~~)
        val fenceMatch = FENCE_START_REGEX.matchEntire(trimmed)
        if (fenceMatch != null) {
            val fenceChars = fenceMatch.groupValues[1]
            val rest = fenceMatch.groupValues[2]
            if (!(fenceChars[0] == '`' && rest.contains('`'))) {
                flushPara()
                val lang = rest.trim().substringBefore(' ')
                val codeLines = mutableListOf<String>()
                i++
                while (i < lines.size) {
                    val closeTrim = lines[i].trim()
                    if (closeTrim.length >= fenceChars.length && closeTrim.all { it == fenceChars[0] }) {
                        i++
                        break
                    }
                    codeLines.add(lines[i])
                    i++
                }
                blocks.add(MdBlock.CodeFence(lang, codeLines.joinToString("\n")))
                continue
            }
        }

        if (trimmed.isEmpty()) {
            flushPara()
            i++
            continue
        }

        if (RULE_REGEX.matches(trimmed)) {
            flushPara()
            blocks.add(MdBlock.Rule)
            i++
            continue
        }

        // GFM Table: header line with `|` followed by alignment separator row
        if (trimmed.contains('|') && i + 1 < lines.size && TABLE_ALIGN_SEP_REGEX.matches(lines[i + 1])) {
            flushPara()
            val headers = splitTableRow(trimmed)
            val alignments = splitTableRow(lines[i + 1]).map { cell ->
                val c = cell.trim()
                when {
                    c.startsWith(':') && c.endsWith(':') -> TextAlign.Center
                    c.endsWith(':') -> TextAlign.End
                    else -> TextAlign.Start
                }
            }
            val tableRows = mutableListOf<List<String>>()
            i += 2
            while (i < lines.size) {
                val r = lines[i].trim()
                if (r.isEmpty() || !r.contains('|')) break
                tableRows.add(splitTableRow(r))
                i++
            }
            blocks.add(MdBlock.Table(headers = headers, alignments = alignments, rows = tableRows))
            continue
        }

        // Standalone image block
        val imgMatch = STANDALONE_IMAGE_REGEX.matchEntire(trimmed)
        if (imgMatch != null) {
            flushPara()
            blocks.add(MdBlock.ImageBlock(alt = imgMatch.groupValues[1], url = imgMatch.groupValues[2]))
            i++
            continue
        }

        // Headings H1–H6
        val headingMatch = HEADING_REGEX.matchEntire(trimmed)
        if (headingMatch != null) {
            flushPara()
            blocks.add(MdBlock.Heading(headingMatch.groupValues[1].length, headingMatch.groupValues[2]))
            i++
            continue
        }

        // Blockquotes (`>` with or without space)
        if (trimmed.startsWith(">")) {
            flushPara()
            val quoteLines = mutableListOf<String>()
            while (i < lines.size && lines[i].trim().startsWith(">")) {
                quoteLines.add(lines[i].trim().removePrefix(">").trimStart())
                i++
            }
            blocks.add(MdBlock.Quote(quoteLines.joinToString("\n")))
            continue
        }

        // Compute leading indentation for nested lists/tasks
        val leadingSpaces = line.takeWhile { it == ' ' || it == '\t' }.fold(0) { acc, ch -> acc + if (ch == '\t') 4 else 1 }
        val indentLevel = (leadingSpaces / 2).coerceIn(0, 4)

        val taskMatch = TASK_REGEX.matchEntire(trimmed)
        if (taskMatch != null) {
            flushPara()
            val checked = taskMatch.groupValues[2].equals("x", ignoreCase = true)
            blocks.add(MdBlock.TaskItem(checked = checked, text = taskMatch.groupValues[3], indentLevel = indentLevel))
            i++
            continue
        }

        val bulletMatch = BULLET_REGEX.matchEntire(trimmed)
        if (bulletMatch != null) {
            flushPara()
            val bulletGlyph = when (indentLevel % 3) {
                0 -> "•"
                1 -> "◦"
                else -> "▪"
            }
            blocks.add(MdBlock.BulletItem(marker = bulletGlyph, text = bulletMatch.groupValues[2], indentLevel = indentLevel))
            i++
            continue
        }

        val numMatch = ORDERED_REGEX.matchEntire(trimmed)
        if (numMatch != null) {
            flushPara()
            blocks.add(MdBlock.BulletItem(marker = numMatch.groupValues[1], text = numMatch.groupValues[2], indentLevel = indentLevel))
            i++
            continue
        }

        para.add(line)
        i++
    }
    flushPara()
    return blocks
}

private fun splitTableRow(row: String): List<String> {
    var s = row.trim()
    if (s.startsWith('|')) s = s.drop(1)
    if (s.endsWith('|') && !s.endsWith("\\|")) s = s.dropLast(1)
    val cells = mutableListOf<String>()
    val buf = StringBuilder()
    var i = 0
    while (i < s.length) {
        if (s[i] == '\\' && i + 1 < s.length && s[i + 1] == '|') {
            buf.append('|')
            i += 2
        } else if (s[i] == '|') {
            cells.add(buf.toString().trim())
            buf.clear()
            i++
        } else {
            buf.append(s[i])
            i++
        }
    }
    cells.add(buf.toString().trim())
    return cells
}

private val FILE_PATH_CODE_REGEX = Regex(
    """^(?:\./|\.\./|/)?[A-Za-z0-9_.\-/]+\.(?:kt|kts|java|py|ts|tsx|js|jsx|mjs|cjs|json|md|mdx|css|scss|html|xml|yml|yaml|toml|sh|bash|zsh|rs|go|c|h|cpp|hpp|swift|rb|php|sql|gradle|properties|txt|env|lock|cfg|ini|csv)$""",
    RegexOption.IGNORE_CASE,
)

private val BARE_URL_REGEX = Regex("""https?://[^\s<>()\[\]]+""")

/**
 * Recursive inline Markdown parser producing a rich `AnnotatedString` with:
 * - Multi-backtick & single-backtick inline code (plus clickable workspace file-path chips)
 * - Clickable `[label](url)` links (supporting nested formatting inside `label`) and bare `https://` URLs
 * - `***bold italic***`, `**bold**`, `__bold__`, `*italic*`, `_italic_` (snake_case safe), `~~strike~~`
 * - Backslash escapes and `<br>` line breaks
 */
fun parseMarkdownInline(
    text: String,
    colors: NanobotColors,
    onOpenUrl: ((String) -> Unit)? = null,
    onOpenFile: ((String) -> Unit)? = null,
): AnnotatedString = buildAnnotatedString {
    appendInlineRange(
        builder = this,
        text = text.replace(Regex("<br\\s*/?>", RegexOption.IGNORE_CASE), "\n"),
        colors = colors,
        onOpenUrl = onOpenUrl,
        onOpenFile = onOpenFile,
        depth = 0,
    )
}

private fun appendInlineRange(
    builder: AnnotatedString.Builder,
    text: String,
    colors: NanobotColors,
    onOpenUrl: ((String) -> Unit)?,
    onOpenFile: ((String) -> Unit)?,
    depth: Int,
) {
    if (text.isEmpty()) return
    if (depth > 6) {
        builder.append(text)
        return
    }
    val linkStyles = TextLinkStyles(
        style = SpanStyle(color = colors.teal, textDecoration = TextDecoration.Underline),
    )

    var i = 0
    val n = text.length
    while (i < n) {
        val ch = text[i]

        // Backslash escape
        if (ch == '\\' && i + 1 < n && text[i + 1] in "\\`*_{}[]()#+-.!~|") {
            builder.append(text[i + 1])
            i += 2
            continue
        }

        // Inline code (supports `code` and ``code with ` tick``)
        if (ch == '`') {
            var tickLen = 1
            while (i + tickLen < n && text[i + tickLen] == '`') tickLen++
            val closer = "`".repeat(tickLen)
            val end = text.indexOf(closer, startIndex = i + tickLen)
            if (end > i + tickLen) {
                val rawCode = text.substring(i + tickLen, end).let { s ->
                    if (s.length >= 2 && s.startsWith(' ') && s.endsWith(' ') && s.any { it != ' ' }) {
                        s.drop(1).dropLast(1)
                    } else s
                }
                val isFileRef = onOpenFile != null && rawCode.contains('/') && FILE_PATH_CODE_REGEX.matches(rawCode)
                val codeStyle = SpanStyle(
                    fontFamily = FontFamily.Monospace,
                    color = if (isFileRef) colors.teal else colors.inlineCode,
                    background = colors.inset,
                    fontSize = colors.codeSp,
                    textDecoration = if (isFileRef) TextDecoration.Underline else null,
                )
                if (isFileRef && onOpenFile != null) {
                    builder.withLink(
                        LinkAnnotation.Clickable(
                            tag = "file",
                            styles = TextLinkStyles(style = codeStyle),
                            linkInteractionListener = LinkInteractionListener { _ -> onOpenFile(rawCode) },
                        ),
                    ) {
                        append(" $rawCode ")
                    }
                } else {
                    builder.pushStyle(codeStyle)
                    builder.append(" $rawCode ")
                    builder.pop()
                }
                i = end + tickLen
                continue
            }
        }

        // Markdown link [label](url)
        if (ch == '[') {
            val closeBracket = findMatchingBracket(text, i)
            if (closeBracket > i && closeBracket + 1 < n && text[closeBracket + 1] == '(') {
                val closeParen = findMatchingParen(text, closeBracket + 1)
                if (closeParen > closeBracket + 1) {
                    val label = text.substring(i + 1, closeBracket)
                    val urlRaw = text.substring(closeBracket + 2, closeParen).trim()
                    val url = urlRaw.substringBefore(' ').trim('<', '>')
                    if (url.isNotEmpty()) {
                        val linkAnn = if (onOpenUrl != null) {
                            LinkAnnotation.Clickable(
                                tag = "url",
                                styles = linkStyles,
                                linkInteractionListener = LinkInteractionListener { _ -> onOpenUrl(url) },
                            )
                        } else {
                            LinkAnnotation.Url(url = url, styles = linkStyles)
                        }
                        builder.withLink(linkAnn) {
                            appendInlineRange(builder, label, colors, onOpenUrl = null, onOpenFile = null, depth = depth + 1)
                        }
                        i = closeParen + 1
                        continue
                    }
                }
            }
        }

        // Bold + Italic ***text***
        if (text.startsWith("***", i)) {
            val end = text.indexOf("***", startIndex = i + 3)
            if (end > i + 3) {
                builder.pushStyle(SpanStyle(fontWeight = FontWeight.SemiBold, fontStyle = FontStyle.Italic))
                appendInlineRange(builder, text.substring(i + 3, end), colors, onOpenUrl, onOpenFile, depth + 1)
                builder.pop()
                i = end + 3
                continue
            }
        }

        // Bold **text** or __text__
        if (text.startsWith("**", i)) {
            val end = text.indexOf("**", startIndex = i + 2)
            if (end > i + 2) {
                builder.pushStyle(SpanStyle(fontWeight = FontWeight.SemiBold))
                appendInlineRange(builder, text.substring(i + 2, end), colors, onOpenUrl, onOpenFile, depth + 1)
                builder.pop()
                i = end + 2
                continue
            }
        }
        if (text.startsWith("__", i) && isWordStartBoundary(text, i)) {
            val end = text.indexOf("__", startIndex = i + 2)
            if (end > i + 2 && isWordEndBoundary(text, end + 2)) {
                builder.pushStyle(SpanStyle(fontWeight = FontWeight.SemiBold))
                appendInlineRange(builder, text.substring(i + 2, end), colors, onOpenUrl, onOpenFile, depth + 1)
                builder.pop()
                i = end + 2
                continue
            }
        }

        // Strikethrough ~~text~~
        if (text.startsWith("~~", i)) {
            val end = text.indexOf("~~", startIndex = i + 2)
            if (end > i + 2) {
                builder.pushStyle(SpanStyle(textDecoration = TextDecoration.LineThrough, color = colors.muted))
                appendInlineRange(builder, text.substring(i + 2, end), colors, onOpenUrl, onOpenFile, depth + 1)
                builder.pop()
                i = end + 2
                continue
            }
        }

        // Italic *text* or _text_ (snake_case safe)
        if (ch == '*' && i + 1 < n && !text[i + 1].isWhitespace()) {
            val end = findSingleDelimiterEnd(text, i + 1, '*')
            if (end > i + 1) {
                builder.pushStyle(SpanStyle(fontStyle = FontStyle.Italic))
                appendInlineRange(builder, text.substring(i + 1, end), colors, onOpenUrl, onOpenFile, depth + 1)
                builder.pop()
                i = end + 1
                continue
            }
        }
        if (ch == '_' && isWordStartBoundary(text, i) && i + 1 < n && !text[i + 1].isWhitespace()) {
            val end = findSingleDelimiterEnd(text, i + 1, '_')
            if (end > i + 1 && isWordEndBoundary(text, end + 1)) {
                builder.pushStyle(SpanStyle(fontStyle = FontStyle.Italic))
                appendInlineRange(builder, text.substring(i + 1, end), colors, onOpenUrl, onOpenFile, depth + 1)
                builder.pop()
                i = end + 1
                continue
            }
        }

        // Bare URL autolink (http:// or https://)
        if (ch == 'h' && (text.startsWith("https://", i) || text.startsWith("http://", i))) {
            val m = BARE_URL_REGEX.find(text, startIndex = i)
            if (m != null && m.range.first == i) {
                var url = m.value
                while (url.isNotEmpty() && url.last() in ".,;:!?") {
                    url = url.dropLast(1)
                }
                if (url.length > 8) {
                    val linkAnn = if (onOpenUrl != null) {
                        LinkAnnotation.Clickable(
                            tag = "url",
                            styles = linkStyles,
                            linkInteractionListener = LinkInteractionListener { _ -> onOpenUrl(url) },
                        )
                    } else {
                        LinkAnnotation.Url(url = url, styles = linkStyles)
                    }
                    builder.withLink(linkAnn) { append(url) }
                    i += url.length
                    continue
                }
            }
        }

        builder.append(ch)
        i++
    }
}

private fun isWordStartBoundary(text: String, idx: Int): Boolean =
    idx == 0 || !text[idx - 1].isLetterOrDigit()

private fun isWordEndBoundary(text: String, afterIdx: Int): Boolean =
    afterIdx >= text.length || !text[afterIdx].isLetterOrDigit()

private fun findMatchingBracket(text: String, openIdx: Int): Int {
    var depth = 0
    var i = openIdx
    while (i < text.length) {
        if (text[i] == '\\') {
            i += 2
            continue
        }
        if (text[i] == '[') depth++
        else if (text[i] == ']') {
            depth--
            if (depth == 0) return i
        }
        i++
    }
    return -1
}

private fun findMatchingParen(text: String, openIdx: Int): Int {
    var depth = 0
    var i = openIdx
    while (i < text.length) {
        if (text[i] == '\\') {
            i += 2
            continue
        }
        if (text[i] == '(') depth++
        else if (text[i] == ')') {
            depth--
            if (depth == 0) return i
        }
        i++
    }
    return -1
}

private fun findSingleDelimiterEnd(text: String, start: Int, delim: Char): Int {
    var i = start
    while (i < text.length) {
        if (text[i] == '\\') {
            i += 2
            continue
        }
        if (text[i] == delim && !text[i - 1].isWhitespace()) {
            // Avoid matching double delimiter (e.g. **) as single delimiter
            if (i + 1 < text.length && text[i + 1] == delim) {
                i += 2
                continue
            }
            return i
        }
        i++
    }
    return -1
}

// ==================== Lightweight Multi-Language Syntax Highlighter ====================

private val ANSI_ESCAPE_REGEX = Regex("""\u001B\[[0-9;]*[A-Za-z]""")

private val COMMON_KEYWORDS = setOf(
    // Kotlin / Java / Swift / Rust / Go / TS / JS / Python / SQL / Shell
    "fun", "val", "var", "class", "object", "interface", "sealed", "data", "enum", "override", "private", "public",
    "internal", "protected", "suspend", "inline", "companion", "import", "package", "return", "if", "else", "when",
    "for", "while", "do", "try", "catch", "finally", "throw", "as", "is", "in", "by", "out", "lateinit", "const",
    "function", "export", "default", "from", "async", "await", "type", "extends", "implements", "new", "typeof",
    "keyof", "readonly", "let", "switch", "case", "break", "continue", "yield", "def", "elif", "lambda", "pass",
    "with", "raise", "except", "assert", "global", "nonlocal", "and", "or", "not", "fn", "pub", "mut", "struct",
    "impl", "trait", "match", "use", "mod", "crate", "ref", "move", "func", "chan", "defer", "go", "select",
    "SELECT", "FROM", "WHERE", "JOIN", "LEFT", "RIGHT", "INNER", "GROUP", "ORDER", "LIMIT", "INSERT", "INTO",
    "UPDATE", "SET", "DELETE", "CREATE", "TABLE", "INDEX", "VALUES", "AND", "OR", "NOT", "AS",
    "echo", "export", "fi", "then", "elif", "done", "esac", "local", "sudo", "cd", "git", "npm", "pnpm", "uv",
)

private val LITERAL_TOKENS = setOf("true", "false", "null", "undefined", "None", "True", "False", "nil", "self", "this", "super")

private val NUMBER_TOKEN_REGEX = Regex("""^(?:0x[0-9a-fA-F_]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?[fFdDlLuU]?)""")

internal fun highlightCode(rawCode: String, lang: String, colors: NanobotColors): AnnotatedString {
    val clean = ANSI_ESCAPE_REGEX.replace(rawCode, "")
    val lines = clean.replace("\r\n", "\n").split('\n')
    if (lines.size > 600) {
        return AnnotatedString(clean)
    }
    return buildAnnotatedString {
        lines.forEachIndexed { idx, line ->
            append(highlightCodeLine(line, lang, colors))
            if (idx < lines.lastIndex) append('\n')
        }
    }
}

internal fun highlightCodeLine(rawLine: String, lang: String, colors: NanobotColors): AnnotatedString {
    val line = ANSI_ESCAPE_REGEX.replace(rawLine, "")
    if (line.isEmpty()) return AnnotatedString("")

    val langLower = lang.lowercase()
    val hashComments = langLower in setOf("py", "python", "sh", "bash", "zsh", "shell", "yaml", "yml", "toml", "ruby", "rb", "dockerfile", "ini", "r")
    val slashComments = !hashComments || langLower in setOf("kt", "kotlin", "java", "ts", "tsx", "js", "jsx", "rs", "rust", "go", "c", "cpp", "swift", "css", "scss", "jsonc")
    val isJson = langLower == "json" || langLower == "jsonc"

    val commentStyle = SpanStyle(color = colors.muted.copy(alpha = 0.78f), fontStyle = FontStyle.Italic)
    val stringStyle = SpanStyle(color = colors.success)
    val keywordStyle = SpanStyle(color = colors.indigo, fontWeight = FontWeight.Medium)
    val numberStyle = SpanStyle(color = colors.brand)
    val typeStyle = SpanStyle(color = colors.teal)

    return buildAnnotatedString {
        var i = 0
        val n = line.length
        while (i < n) {
            val ch = line[i]

            // Line comments
            if (slashComments && ch == '/' && i + 1 < n && line[i + 1] == '/') {
                pushStyle(commentStyle)
                append(line.substring(i))
                pop()
                break
            }
            if (hashComments && ch == '#') {
                pushStyle(commentStyle)
                append(line.substring(i))
                pop()
                break
            }
            if (langLower == "sql" && ch == '-' && i + 1 < n && line[i + 1] == '-') {
                pushStyle(commentStyle)
                append(line.substring(i))
                pop()
                break
            }

            // Inline block comment /* ... */
            if (ch == '/' && i + 1 < n && line[i + 1] == '*') {
                val end = line.indexOf("*/", i + 2)
                val stop = if (end >= 0) end + 2 else n
                pushStyle(commentStyle)
                append(line.substring(i, stop))
                pop()
                i = stop
                continue
            }

            // Strings ("...", '...', `...`)
            if (ch == '"' || ch == '\'' || ch == '`') {
                var j = i + 1
                while (j < n) {
                    if (line[j] == '\\') {
                        j += 2
                        continue
                    }
                    if (line[j] == ch) {
                        j++
                        break
                    }
                    j++
                }
                val token = line.substring(i, j.coerceAtMost(n))
                val isJsonKey = isJson && ch == '"' && line.substring(j.coerceAtMost(n)).trimStart().startsWith(':')
                pushStyle(if (isJsonKey) typeStyle else stringStyle)
                append(token)
                pop()
                i = j.coerceAtMost(n)
                continue
            }

            // Annotations / decorators (@Name)
            if (ch == '@' && i + 1 < n && (line[i + 1].isLetter() || line[i + 1] == '_')) {
                var j = i + 1
                while (j < n && (line[j].isLetterOrDigit() || line[j] == '_')) j++
                pushStyle(typeStyle)
                append(line.substring(i, j))
                pop()
                i = j
                continue
            }

            // Numbers
            if (ch.isDigit() && (i == 0 || !line[i - 1].isLetterOrDigit() && line[i - 1] != '_')) {
                val m = NUMBER_TOKEN_REGEX.find(line.substring(i))
                if (m != null) {
                    pushStyle(numberStyle)
                    append(m.value)
                    pop()
                    i += m.value.length
                    continue
                }
            }

            // Identifiers & keywords
            if (ch.isLetter() || ch == '_') {
                var j = i + 1
                while (j < n && (line[j].isLetterOrDigit() || line[j] == '_')) j++
                val word = line.substring(i, j)
                when {
                    word in LITERAL_TOKENS -> {
                        pushStyle(numberStyle)
                        append(word)
                        pop()
                    }
                    word in COMMON_KEYWORDS -> {
                        pushStyle(keywordStyle)
                        append(word)
                        pop()
                    }
                    word.length >= 2 && word[0].isUpperCase() && word.any { it.isLowerCase() } -> {
                        pushStyle(typeStyle)
                        append(word)
                        pop()
                    }
                    else -> append(word)
                }
                i = j
                continue
            }

            append(ch)
            i++
        }
    }
}
