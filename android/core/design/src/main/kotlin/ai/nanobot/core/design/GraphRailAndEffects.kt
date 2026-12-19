package ai.nanobot.core.design

import androidx.compose.animation.core.*
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.roundToInt

enum class GraphNodeState { RUNNING, DONE, FAILED }

data class GraphRailRow(
    val lane: Int,
    val forks: List<Int> = emptyList(),
    val joins: List<Int> = emptyList(),
    val passes: List<Int> = emptyList(),
    val continuesAbove: Boolean,
    val continuesBelow: Boolean,
    val node: GraphNodeState,
)

/**
 * Git-style parallel tool-call trajectory rail drawn with native Jetpack Compose Canvas,
 * matching WebUI and the iOS SwiftUI `GraphRail` geometry and colors.
 */
@Composable
fun GraphRail(
    row: GraphRailRow,
    laneCount: Int,
    modifier: Modifier = Modifier,
    nodeY: Dp = 15.dp,
) {
    val colors = NanobotTheme.colors
    val infiniteTransition = rememberInfiniteTransition(label = "rail_pulse")
    val pulse by infiniteTransition.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 1350, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "pulse_phase",
    )

    val lanes = maxOf(laneCount, 1)
    val railWidth = (8 + (lanes - 1) * 15 + 8).dp

    Canvas(
        modifier = modifier
            .width(railWidth)
            .fillMaxHeight(),
    ) {
        val strokePx = 1.6.dp.toPx()
        val stroke = Stroke(width = strokePx, cap = StrokeCap.Round)
        val ny = nodeY.toPx()
        val bend = 16.dp.toPx()
        fun laneX(lane: Int): Float = (8 + lane * 15).dp.toPx()
        val trunk = laneX(0)

        val joinsHere = row.joins.isNotEmpty()
        if (row.continuesAbove || row.continuesBelow || joinsHere || row.forks.isNotEmpty()) {
            val startY = if (row.continuesAbove) 0f else ny
            val endY = when {
                row.continuesBelow -> size.height
                joinsHere -> ny + bend
                else -> ny
            }
            drawLine(
                color = colors.laneColor(0),
                start = Offset(trunk, startY),
                end = Offset(trunk, endY),
                strokeWidth = strokePx,
                cap = StrokeCap.Round,
            )
        }

        for (lane in row.passes) {
            val x = laneX(lane)
            drawLine(
                color = colors.laneColor(lane),
                start = Offset(x, 0f),
                end = Offset(x, size.height),
                strokeWidth = strokePx,
                cap = StrokeCap.Round,
            )
        }

        for (lane in row.forks) {
            val x = laneX(lane)
            val path = Path().apply {
                moveTo(trunk, ny)
                cubicTo(
                    trunk, ny + bend * 0.7f,
                    x, ny + bend * 0.3f,
                    x, ny + bend,
                )
                lineTo(x, size.height)
            }
            drawPath(path = path, color = colors.laneColor(lane), style = stroke)
        }

        for (lane in row.joins) {
            val x = laneX(lane)
            val path = Path().apply {
                moveTo(x, 0f)
                lineTo(x, ny)
                cubicTo(
                    x, ny + bend * 0.7f,
                    trunk, ny + bend * 0.3f,
                    trunk, ny + bend,
                )
            }
            drawPath(path = path, color = colors.laneColor(lane), style = stroke)
        }

        val center = Offset(laneX(row.lane), ny)
        val dotColor = if (row.node == GraphNodeState.FAILED) colors.danger else colors.laneColor(row.lane)
        val radius = 4.2.dp.toPx()

        when (row.node) {
            GraphNodeState.DONE, GraphNodeState.FAILED -> {
                drawCircle(color = dotColor, radius = radius, center = center)
            }
            GraphNodeState.RUNNING -> {
                val haloRadius = radius + 5.dp.toPx() * pulse
                drawCircle(
                    color = dotColor.copy(alpha = 0.35f * (1f - pulse)),
                    radius = haloRadius,
                    center = center,
                )
                drawCircle(color = colors.card, radius = radius, center = center)
                drawCircle(
                    color = dotColor,
                    radius = radius,
                    center = center,
                    style = Stroke(width = 1.8.dp.toPx()),
                )
            }
        }
    }
}

/** Expanding breathing status dot matching WebUI / iOS `PulseDot`. */
@Composable
fun PulseDot(
    color: Color = NanobotTheme.colors.brand,
    size: Dp = 7.dp,
    modifier: Modifier = Modifier,
) {
    val infinite = rememberInfiniteTransition(label = "pulse_dot")
    val phase by infinite.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(1400, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "pulse_dot_phase",
    )
    Canvas(modifier = modifier.size(size * 2.3f)) {
        val r = size.toPx() / 2f
        val halo = r * (1f + 1.3f * phase)
        drawCircle(color = color.copy(alpha = 0.35f * (1f - phase)), radius = halo)
        drawCircle(color = color, radius = r)
    }
}

/** Subtle light sweep shimmer over live labels like "Thinking…" / "Working…". */
fun Modifier.shimmer(active: Boolean = true): Modifier = composed {
    if (!active) return@composed this
    val transition = rememberInfiniteTransition(label = "shimmer")
    val progress by transition.animateFloat(
        initialValue = -1f,
        targetValue = 2f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = 1700, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "shimmer_offset",
    )
    val highlight = if (NanobotTheme.colors.isDark) Color.White.copy(alpha = 0.28f) else Color.White.copy(alpha = 0.55f)
    drawWithContent {
        drawContent()
        val width = size.width
        if (width > 0f) {
            val startX = progress * width
            drawRect(
                brush = Brush.linearGradient(
                    colors = listOf(Color.Transparent, highlight, Color.Transparent),
                    start = Offset(startX - width * 0.45f, 0f),
                    end = Offset(startX + width * 0.45f, size.height),
                ),
                blendMode = BlendMode.SrcAtop,
            )
        }
    }
}

/** GitHub-style 5-block diff indicator bar. */
@Composable
fun DiffBar(
    added: Int,
    deleted: Int,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val total = added + deleted
    val green = if (total == 0) 0 else ((added.toDouble() / total) * 5.0).roundToInt().coerceIn(0, 5)
    val red = if (total == 0) 0 else minOf(5 - green, ((deleted.toDouble() / total) * 5.0).roundToInt().coerceIn(0, 5))
    Row(
        horizontalArrangement = Arrangement.spacedBy(2.dp),
        modifier = modifier,
    ) {
        for (i in 0 until 5) {
            val fill = when {
                i < green -> colors.success
                i < green + red -> colors.danger
                else -> colors.hairline
            }
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(RoundedCornerShape(1.5.dp))
                    .background(fill),
            )
        }
    }
}

/** Clean syntax-tinted unified diff viewer for expanded file edits. */
@Composable
fun StackedDiffView(
    patch: String?,
    oldText: String? = null,
    newText: String? = null,
    softWrap: Boolean = true,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val lines = buildDiffLines(patch, oldText, newText)
    val scrollModifier = if (softWrap) Modifier else Modifier.horizontalScroll(rememberScrollState())

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.inset)
            .padding(vertical = 6.dp)
            .then(scrollModifier),
    ) {
        lines.take(120).forEach { line ->
            val bg = when {
                line.startsWith("+") && !line.startsWith("+++") -> colors.successContainer
                line.startsWith("-") && !line.startsWith("---") -> colors.dangerContainer
                line.startsWith("@@") -> colors.indigo.copy(alpha = 0.12f)
                else -> Color.Transparent
            }
            val fg = when {
                line.startsWith("+") && !line.startsWith("+++") -> colors.success
                line.startsWith("-") && !line.startsWith("---") -> colors.danger
                line.startsWith("@@") -> colors.indigo
                else -> colors.muted
            }
            Text(
                text = line.ifEmpty { " " },
                color = fg,
                fontFamily = FontFamily.Monospace,
                fontSize = 11.5.sp,
                lineHeight = 16.sp,
                softWrap = softWrap,
                modifier = Modifier
                    .fillMaxWidth()
                    .background(bg)
                    .padding(horizontal = 10.dp, vertical = 1.dp),
            )
        }
    }
}

private fun buildDiffLines(patch: String?, oldText: String?, newText: String?): List<String> {
    if (!patch.isNullOrBlank()) return patch.lines()
    val out = mutableListOf<String>()
    if (!oldText.isNullOrBlank()) {
        oldText.lines().forEach { out.add("-$it") }
    }
    if (!newText.isNullOrBlank()) {
        newText.lines().forEach { out.add("+$it") }
    }
    return out.ifEmpty { listOf("(no diff content)") }
}
