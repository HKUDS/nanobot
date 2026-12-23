package ai.nanobot.core.design

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.*
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.composed
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.*
import androidx.compose.ui.graphics.drawscope.DrawScope
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlin.math.PI
import kotlin.math.cos
import kotlin.math.roundToInt
import kotlin.math.sin

// Exact WebUI motion curves from TrajectoryGraphRail.tsx, activity-shell.css, LatestActivityWheel.tsx
val TrajectoryGrowthEasing = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)
val TrajectoryPulseEasing = CubicBezierEasing(0.16f, 1f, 0.3f, 1f)
val TrajectoryShimmerEasing = CubicBezierEasing(0.33f, 1f, 0.68f, 1f)
val TrajectoryWheelEasing = CubicBezierEasing(0.22f, 0.7f, 0.26f, 1f)

object TrajectoryMotionDefaults {
    const val PULSE_DURATION_MS = 2050
    const val SHIMMER_DURATION_MS = 1850
    const val FORK_DURATION_MS = 380
    const val MERGE_DURATION_MS = 360
    const val SYNC_DURATION_MS = 340
    const val TRUNK_DURATION_MS = 300
    const val NODE_BLOOM_DURATION_MS = 220
    const val NODE_COLOR_TRANSITION_MS = 260
    const val EDGE_OPACITY_TRANSITION_MS = 280
    const val SHIMMER_FADE_MS = 320
    const val FORK_LANE_STAGGER_MS = 50
    const val MERGE_LANE_STAGGER_MS = 55
    const val CLOCK_SWEEP_MS = 1800
    const val CLOCK_WAIT_SWEEP_MS = 4000
    const val CLOCK_PROGRESS_MS = 450
    const val WHEEL_SLOW_MS = 240
    const val WHEEL_FAST_MS = 120
    const val WHEEL_RAPID_THRESHOLD_MS = 280L
}

/**
 * Exact WebUI `@keyframes trajectory-pulse` (`activity-shell.css:298-315`):
 * `0% (scale 0.88, opacity 0)` -> `16% (scale 1.02, opacity 0.56)`
 * -> `80% (scale 1.90, opacity 0)` -> `100% (rest at scale 1.90, opacity 0)`.
 * Returns `(scale, alpha)`.
 */
fun evaluateTrajectoryPulse(phase: Float): Pair<Float, Float> {
    val p = phase.coerceIn(0f, 1f)
    return when {
        p <= 0.16f -> {
            val t = TrajectoryPulseEasing.transform((p / 0.16f).coerceIn(0f, 1f))
            val scale = 0.88f + (1.02f - 0.88f) * t
            val alpha = 0.56f * t
            scale to alpha
        }
        p <= 0.80f -> {
            val t = TrajectoryPulseEasing.transform(((p - 0.16f) / 0.64f).coerceIn(0f, 1f))
            val scale = 1.02f + (1.90f - 1.02f) * t
            val alpha = 0.56f * (1f - t)
            scale to alpha
        }
        else -> 1.90f to 0f
    }
}

/**
 * Exact WebUI `GrowingPath` comet opacity envelope (`TrajectoryGraphRail.tsx:748`):
 * `0% -> 0`, `16% -> peak`, `54% -> peak * 0.85`, `100% -> 0`.
 */
fun evaluateCometOpacity(progress: Float, peak: Float = 0.86f): Float {
    val p = progress.coerceIn(0f, 1f)
    return when {
        p <= 0.16f -> peak * (p / 0.16f)
        p <= 0.54f -> {
            val t = (p - 0.16f) / 0.38f
            peak * (1f - 0.15f * t)
        }
        else -> {
            val t = (p - 0.54f) / 0.46f
            peak * 0.85f * (1f - t)
        }
    }.coerceIn(0f, 1f)
}

enum class GraphNodeState { RUNNING, DONE, FAILED, STOPPED }

enum class GraphNodeShape {
    REASONING,
    FILE_EDIT,
    INSPECT,
    MERGE,
    COMMAND,
    CLOCK,
    WEB,
}

data class GraphBranchEdge(
    val lane: Int,
    val colorIndex: Int = (lane - 1).coerceAtLeast(0) % 3,
    val dashed: Boolean = false,
    val stopped: Boolean = false,
    val failed: Boolean = false,
)

data class GraphRailRow(
    val lane: Int,
    val forks: List<Int> = emptyList(),
    val joins: List<Int> = emptyList(),
    val passes: List<Int> = emptyList(),
    val continuesAbove: Boolean,
    val continuesBelow: Boolean,
    val node: GraphNodeState,
    val shape: GraphNodeShape = GraphNodeShape.COMMAND,
    val colorIndex: Int = (lane - 1).coerceAtLeast(0) % 3,
    val forkEdges: List<GraphBranchEdge> = emptyList(),
    val joinEdges: List<GraphBranchEdge> = emptyList(),
    val passEdges: List<GraphBranchEdge> = emptyList(),
    val syncToEdge: GraphBranchEdge? = null,
    val inheritedFromTop: Boolean = false,
    val stoppedBar: Boolean = false,
    val hasBodyBelow: Boolean = false,
) {
    val effectiveForkEdges: List<GraphBranchEdge>
        get() = forkEdges.ifEmpty { forks.map { GraphBranchEdge(it) } }
    val effectiveJoinEdges: List<GraphBranchEdge>
        get() = joinEdges.ifEmpty { joins.map { GraphBranchEdge(it) } }
    val effectivePassEdges: List<GraphBranchEdge>
        get() = passEdges.ifEmpty { passes.map { GraphBranchEdge(it) } }
}

/**
 * Exact WebUI `TrajectoryMiniGraph` (`webui/src/components/thread/activity/TrajectoryMiniGraph.tsx`):
 * - 26×16dp branched arc or 22×16dp linear trunk with amber edit diamond / vertical stop bar
 * - Exact `1850ms` `cubic-bezier(0.22, 1, 0.36, 1)` horizontal liquid shimmer wave
 * - Exact `2050ms` 3-stage `trajectory-pulse` ring on active endpoints (`0% -> 16% -> 80% -> 100%`)
 * - Smooth `260ms` color transitions on status changes & full reduced-motion compliance.
 */
@Composable
fun TrajectoryMiniGraph(
    active: Boolean,
    errored: Boolean = false,
    hasBranches: Boolean = false,
    hasEdits: Boolean = false,
    modifier: Modifier = Modifier,
    stopped: Boolean = false,
) {
    val colors = NanobotTheme.colors
    val reducedMotion = rememberReducedMotionEnabled()
    val runLiveMotion = active && !reducedMotion

    val infinite = rememberInfiniteTransition(label = "mini_graph")
    val shimmer by infinite.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(TrajectoryMotionDefaults.SHIMMER_DURATION_MS, easing = TrajectoryGrowthEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "mini_shimmer",
    )
    val pulsePhase by infinite.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(TrajectoryMotionDefaults.PULSE_DURATION_MS, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "mini_pulse",
    )

    val shimmerAlpha by animateFloatAsState(
        targetValue = if (runLiveMotion) 1f else 0f,
        animationSpec = tween(TrajectoryMotionDefaults.SHIMMER_FADE_MS, easing = TrajectoryGrowthEasing),
        label = "mini_shimmer_alpha",
    )
    val targetTrunkColor = when {
        errored -> colors.danger
        stopped -> colors.warning.copy(alpha = 0.85f)
        else -> colors.muted.copy(alpha = if (colors.isDark) 0.72f else 0.65f)
    }
    val targetBranchColor = when {
        errored -> colors.danger
        stopped -> colors.warning
        else -> colors.brand
    }
    val trunkColor by animateColorAsState(
        targetValue = targetTrunkColor,
        animationSpec = tween(TrajectoryMotionDefaults.NODE_COLOR_TRANSITION_MS, easing = TrajectoryGrowthEasing),
        label = "mini_trunk_color",
    )
    val branchColor by animateColorAsState(
        targetValue = targetBranchColor,
        animationSpec = tween(TrajectoryMotionDefaults.NODE_COLOR_TRANSITION_MS, easing = TrajectoryGrowthEasing),
        label = "mini_branch_color",
    )
    val highlightColor = if (colors.isDark) Color(0xFFFFF3DF) else Color(0xFFFBCB89)
    val editColor = if (colors.isDark) colors.brand else Color(0xFFC6681B)

    val w = if (hasBranches) 26.dp else 22.dp
    Canvas(modifier = modifier.size(width = w, height = 16.dp)) {
        val sx = size.width / if (hasBranches) 26f else 22f
        val sy = size.height / 16f
        fun pt(x: Float, y: Float) = Offset(x * sx, y * sy)
        val stroke135 = Stroke(width = 1.35.dp.toPx(), cap = StrokeCap.Round)
        val (pulseScale, pulseAlpha) = evaluateTrajectoryPulse(pulsePhase)

        if (hasBranches) {
            drawLine(
                color = trunkColor.copy(alpha = if (active) 0.55f else 0.45f),
                start = pt(2.5f, 10.5f),
                end = pt(if (stopped && !active) 21.5f else 23f, 10.5f),
                strokeWidth = 1.4.dp.toPx(),
                cap = StrokeCap.Round,
            )
            val arc = Path().apply {
                moveTo(5.5f * sx, 10.5f * sy)
                cubicTo(7.5f * sx, 10.5f * sy, 8f * sx, 4.5f * sy, 10.5f * sx, 4.5f * sy)
                lineTo(15f * sx, 4.5f * sy)
                cubicTo(17.5f * sx, 4.5f * sy, 18f * sx, 10.5f * sy, 20f * sx, 10.5f * sy)
            }
            drawPath(arc, color = branchColor.copy(alpha = if (active) 0.85f else 0.70f), style = stroke135)
            if (shimmerAlpha > 0.01f) {
                val cx = (shimmer * 30f) * sx
                val span = 7f * sx
                drawPath(
                    path = arc,
                    brush = Brush.horizontalGradient(
                        0f to Color.Transparent,
                        0.3f to branchColor.copy(alpha = 0.85f * shimmerAlpha),
                        0.5f to highlightColor.copy(alpha = shimmerAlpha),
                        0.7f to branchColor.copy(alpha = 0.85f * shimmerAlpha),
                        1f to Color.Transparent,
                        startX = cx - span,
                        endX = cx + span,
                    ),
                    style = Stroke(width = 1.55.dp.toPx(), cap = StrokeCap.Round),
                )
            }
            drawCircle(color = colors.canvas, radius = 2.0f * sx, center = pt(5.5f, 10.5f))
            drawCircle(color = trunkColor, radius = 2.0f * sx, center = pt(5.5f, 10.5f), style = Stroke(width = 1.3.dp.toPx()))
            drawCircle(color = branchColor, radius = 2.0f * sx, center = pt(12.75f, 4.5f))
            if (stopped && !active) {
                drawLine(
                    color = colors.warning,
                    start = pt(22f, 7.25f),
                    end = pt(22f, 13.75f),
                    strokeWidth = 1.6.dp.toPx(),
                    cap = StrokeCap.Round,
                )
            } else {
                if (runLiveMotion && pulseAlpha > 0.01f) {
                    drawCircle(
                        color = branchColor.copy(alpha = pulseAlpha),
                        radius = (2.4f * pulseScale) * sx,
                        center = pt(20.5f, 10.5f),
                        style = Stroke(width = 1.2.dp.toPx()),
                    )
                }
                drawCircle(color = colors.canvas, radius = 2.2f * sx, center = pt(20.5f, 10.5f))
                drawCircle(color = branchColor, radius = 2.2f * sx, center = pt(20.5f, 10.5f), style = Stroke(width = 1.35.dp.toPx()))
                drawCircle(color = branchColor, radius = 1.05f * sx, center = pt(20.5f, 10.5f))
            }
        } else {
            drawLine(
                color = trunkColor.copy(alpha = if (active) 0.55f else 0.45f),
                start = pt(3f, 8f),
                end = pt(if (stopped && !active) 18f else 19f, 8f),
                strokeWidth = 1.4.dp.toPx(),
                cap = StrokeCap.Round,
            )
            if (shimmerAlpha > 0.01f) {
                val cx = (-2f + shimmer * 28f) * sx
                val span = 6f * sx
                drawLine(
                    brush = Brush.horizontalGradient(
                        0f to Color.Transparent,
                        0.3f to branchColor.copy(alpha = 0.85f * shimmerAlpha),
                        0.5f to highlightColor.copy(alpha = shimmerAlpha),
                        0.7f to branchColor.copy(alpha = 0.85f * shimmerAlpha),
                        1f to Color.Transparent,
                        startX = cx - span,
                        endX = cx + span,
                    ),
                    start = pt(3f, 8f),
                    end = pt(19f, 8f),
                    strokeWidth = 1.55.dp.toPx(),
                    cap = StrokeCap.Round,
                )
            }
            drawCircle(color = colors.canvas, radius = 2.0f * sx, center = pt(4.5f, 8f))
            drawCircle(color = trunkColor, radius = 2.0f * sx, center = pt(4.5f, 8f), style = Stroke(width = 1.3.dp.toPx()))
            if (hasEdits) {
                val diamond = Path().apply {
                    moveTo(11.5f * sx, 4.9f * sy)
                    lineTo(14.6f * sx, 8f * sy)
                    lineTo(11.5f * sx, 11.1f * sy)
                    lineTo(8.4f * sx, 8f * sy)
                    close()
                }
                drawPath(diamond, color = editColor)
            } else {
                drawCircle(color = trunkColor.copy(alpha = 0.75f), radius = 1.7f * sx, center = pt(11.5f, 8f))
            }
            if (stopped && !active) {
                drawLine(
                    color = colors.warning,
                    start = pt(18.5f, 4.75f),
                    end = pt(18.5f, 11.25f),
                    strokeWidth = 1.6.dp.toPx(),
                    cap = StrokeCap.Round,
                )
            } else {
                if (runLiveMotion && pulseAlpha > 0.01f) {
                    drawCircle(
                        color = branchColor.copy(alpha = pulseAlpha),
                        radius = (2.2f * pulseScale) * sx,
                        center = pt(18f, 8f),
                        style = Stroke(width = 1.2.dp.toPx()),
                    )
                }
                drawCircle(color = branchColor, radius = 2.1f * sx, center = pt(18f, 8f))
            }
        }
    }
}

private fun DrawScope.drawGrowingPathWithComet(
    fullPath: Path,
    progress: Float,
    strokeColor: Color,
    strokeWidthPx: Float,
    dashedEffect: PathEffect?,
    cometColor: Color,
    cometHighlight: Color,
    cometOpacity: Float,
    pathMeasure: PathMeasure,
    drawnScratch: Path,
    bloomScratch: Path,
    coreScratch: Path,
) {
    val p = progress.coerceIn(0f, 1f)
    if (p <= 0.001f) return
    val baseStyle = Stroke(
        width = strokeWidthPx,
        cap = StrokeCap.Round,
        join = StrokeJoin.Round,
        pathEffect = dashedEffect,
    )
    if (p >= 0.999f) {
        drawPath(path = fullPath, color = strokeColor, style = baseStyle)
        return
    }
    pathMeasure.setPath(fullPath, false)
    val totalLen = pathMeasure.length
    if (totalLen <= 0.5f) {
        drawPath(path = fullPath, color = strokeColor, style = baseStyle)
        return
    }
    val head = (p * totalLen).coerceIn(0f, totalLen)
    drawnScratch.reset()
    pathMeasure.getSegment(0f, head, drawnScratch, true)
    drawPath(path = drawnScratch, color = strokeColor, style = baseStyle)

    val env = evaluateCometOpacity(p, cometOpacity)
    if (env > 0.01f && dashedEffect == null) {
        val bloomTail = minOf(totalLen, maxOf(9.dp.toPx(), totalLen * 0.44f))
        bloomScratch.reset()
        pathMeasure.getSegment((head - bloomTail).coerceAtLeast(0f), head, bloomScratch, true)
        drawPath(
            path = bloomScratch,
            color = cometColor.copy(alpha = (env * 0.54f).coerceIn(0f, 1f)),
            style = Stroke(width = 3.2.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
        val coreTail = minOf(totalLen, maxOf(4.dp.toPx(), totalLen * 0.22f))
        coreScratch.reset()
        pathMeasure.getSegment((head - coreTail).coerceAtLeast(0f), head, coreScratch, true)
        drawPath(
            path = coreScratch,
            color = cometHighlight.copy(alpha = (env * 0.94f).coerceIn(0f, 1f)),
            style = Stroke(width = 1.65.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
        )
    }
}

private fun DrawScope.drawDualLayerLiquidShimmer(
    path: Path,
    yStart: Float,
    yEnd: Float,
    phase: Float,
    laneOffset: Float,
    color: Color,
    highlight: Color,
    alphaScale: Float,
) {
    if (alphaScale <= 0.01f || yEnd <= yStart + 1f) return
    val bandHalf = 20.dp.toPx()
    val fromY = yStart - bandHalf + 2.dp.toPx()
    val toY = yEnd + bandHalf - 2.dp.toPx()
    val shifted = (phase + laneOffset) % 1f
    val eased = TrajectoryShimmerEasing.transform(shifted)
    val waveY = fromY + (toY - fromY) * eased
    val coreHalf = bandHalf * 0.85f

    // Outer glow sweep (3.4dp, 0% -> 32% @0.42 -> 50% @0.78 -> 68% @0.42 -> 100%)
    drawPath(
        path = path,
        brush = Brush.verticalGradient(
            0f to Color.Transparent,
            0.32f to color.copy(alpha = 0.42f * alphaScale),
            0.50f to color.copy(alpha = 0.78f * alphaScale),
            0.68f to color.copy(alpha = 0.42f * alphaScale),
            1f to Color.Transparent,
            startY = waveY - bandHalf,
            endY = waveY + bandHalf,
        ),
        style = Stroke(width = 3.4.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
    )
    // Bright specular core sweep (1.55dp, 0% -> 28% @0.88 -> 50% highlight@1.0 -> 72% @0.88 -> 100%)
    drawPath(
        path = path,
        brush = Brush.verticalGradient(
            0f to Color.Transparent,
            0.28f to color.copy(alpha = 0.88f * alphaScale),
            0.50f to highlight.copy(alpha = alphaScale),
            0.72f to color.copy(alpha = 0.88f * alphaScale),
            1f to Color.Transparent,
            startY = waveY - coreHalf,
            endY = waveY + coreHalf,
        ),
        style = Stroke(width = 1.55.dp.toPx(), cap = StrokeCap.Round, join = StrokeJoin.Round),
    )
}

/**
 * 100% frame-for-frame native Jetpack Compose port of WebUI's Git-Graph `TrajectoryGraphRail`
 * (`webui/src/components/thread/activity/TrajectoryGraphRail.tsx` & `activity-shell.css`):
 * - Comet draw-on (`GrowingPath` via `PathMeasure`, `cubic-bezier(0.22, 1, 0.36, 1)`, 340–380ms)
 *   with lane-staggered fork (`50ms/lane`) & merge (`55ms/lane`) delays + dual bloom/core comet head
 * - Node bloom (`scale 0.5 -> 1.0`, `alpha 0 -> 1`, `220ms`) & stopped-bar bloom
 * - Exact `2050ms` 3-stage `trajectory-pulse` breathing ring (`0% -> 16% -> 80% -> 100%`)
 * - Exact dual-layer spline liquid shimmer (`1850ms`, `cubic-bezier(0.33, 1, 0.68, 1)`) with `320ms` fade
 * - Smooth `260ms` node color & `280ms` edge opacity transitions on `RUNNING -> DONE/FAILED/STOPPED`
 */
@Composable
fun GraphRail(
    row: GraphRailRow,
    laneCount: Int,
    modifier: Modifier = Modifier,
    nodeY: Dp = 12.dp,
    activeRun: Boolean = false,
    animateEntrance: Boolean = activeRun,
    rowIndex: Int = 0,
) {
    val colors = NanobotTheme.colors
    val reducedMotion = rememberReducedMotionEnabled()

    val forkEdges = row.effectiveForkEdges
    val joinEdges = row.effectiveJoinEdges
    val passEdges = row.effectivePassEdges

    // Latch whether this row entered during a live turn so historical threads render settled immediately
    val animateOnMount = remember { animateEntrance && !reducedMotion }

    val trunkProgress = remember { Animatable(if (animateOnMount) 0f else 1f) }
    val forkClockMs = remember { Animatable(if (animateOnMount && forkEdges.isNotEmpty()) 0f else 2000f) }
    val joinClockMs = remember { Animatable(if (animateOnMount && joinEdges.isNotEmpty()) 0f else 2000f) }
    val syncProgress = remember { Animatable(if (animateOnMount && row.syncToEdge != null) 0f else 1f) }
    val nodeBloom = remember { Animatable(if (animateOnMount) 0f else 1f) }
    val stopBarBloom = remember {
        Animatable(if ((row.stoppedBar || row.node == GraphNodeState.STOPPED) && !animateOnMount) 1f else 0f)
    }

    // Entrance draw-on & node bloom when a live row mounts
    LaunchedEffect(Unit) {
        if (!animateOnMount) return@LaunchedEffect
        launch {
            trunkProgress.animateTo(
                1f,
                tween(TrajectoryMotionDefaults.TRUNK_DURATION_MS, easing = TrajectoryGrowthEasing),
            )
        }
        launch {
            val nodeDelayMs = when {
                row.syncToEdge != null -> 145L
                joinEdges.isNotEmpty() -> 155L
                row.lane > 0 -> 115L + (row.lane - 1).coerceAtLeast(0) * 45L
                else -> 40L
            }
            if (nodeDelayMs > 0L) delay(nodeDelayMs)
            nodeBloom.animateTo(
                1f,
                tween(TrajectoryMotionDefaults.NODE_BLOOM_DURATION_MS, easing = TrajectoryGrowthEasing),
            )
        }
    }

    // Animate parallel/async forks with exact WebUI 50ms per-lane stagger
    val forkKey = remember(forkEdges) { forkEdges.joinToString(",") { "${it.lane}:${it.colorIndex}" } }
    var seenForkKey by remember { mutableStateOf(if (animateOnMount) "" else forkKey) }
    LaunchedEffect(forkKey) {
        if (forkKey.isEmpty() || forkKey == seenForkKey) return@LaunchedEffect
        val shouldPlay = !reducedMotion && (activeRun || animateOnMount)
        seenForkKey = forkKey
        if (!shouldPlay) {
            forkClockMs.snapTo(2000f)
        } else {
            val maxStagger = forkEdges.maxOfOrNull { (it.lane - 1).coerceAtLeast(0) * TrajectoryMotionDefaults.FORK_LANE_STAGGER_MS } ?: 0
            val totalMs = (TrajectoryMotionDefaults.FORK_DURATION_MS + maxStagger).coerceAtLeast(1)
            forkClockMs.snapTo(0f)
            forkClockMs.animateTo(totalMs.toFloat(), tween(totalMs, easing = LinearEasing))
        }
    }

    // Animate merges back to trunk with exact WebUI 55ms reverse-lane stagger (also triggers live open -> merged!)
    val joinKey = remember(joinEdges) { joinEdges.joinToString(",") { "${it.lane}:${it.colorIndex}" } }
    var seenJoinKey by remember { mutableStateOf(if (animateOnMount) "" else joinKey) }
    LaunchedEffect(joinKey) {
        if (joinKey.isEmpty() || joinKey == seenJoinKey) return@LaunchedEffect
        val shouldPlay = !reducedMotion && (activeRun || animateOnMount || seenJoinKey.isEmpty())
        seenJoinKey = joinKey
        if (!shouldPlay) {
            joinClockMs.snapTo(2000f)
        } else {
            val maxLane = joinEdges.maxOfOrNull { it.lane } ?: 1
            val maxStagger = joinEdges.maxOfOrNull { (maxLane - it.lane).coerceAtLeast(0) * TrajectoryMotionDefaults.MERGE_LANE_STAGGER_MS } ?: 0
            val totalMs = (TrajectoryMotionDefaults.MERGE_DURATION_MS + maxStagger).coerceAtLeast(1)
            joinClockMs.snapTo(0f)
            joinClockMs.animateTo(totalMs.toFloat(), tween(totalMs, easing = LinearEasing))
        }
    }

    // Animate sync-to-branch connector (340ms, 20ms delay)
    val syncLane = row.syncToEdge?.lane
    var seenSyncLane by remember { mutableStateOf(if (animateOnMount) null else syncLane) }
    LaunchedEffect(syncLane) {
        if (syncLane == null || syncLane == seenSyncLane) return@LaunchedEffect
        seenSyncLane = syncLane
        if (reducedMotion || (!activeRun && !animateOnMount)) {
            syncProgress.snapTo(1f)
        } else {
            syncProgress.snapTo(0f)
            delay(20L)
            syncProgress.animateTo(1f, tween(TrajectoryMotionDefaults.SYNC_DURATION_MS, easing = TrajectoryGrowthEasing))
        }
    }

    // Animate horizontal orange stop bar bloom when cancelled/stopped
    val showStopBar = row.stoppedBar || row.node == GraphNodeState.STOPPED
    LaunchedEffect(showStopBar) {
        if (!showStopBar) {
            stopBarBloom.snapTo(0f)
        } else if (reducedMotion) {
            stopBarBloom.snapTo(1f)
        } else {
            stopBarBloom.animateTo(1f, tween(TrajectoryMotionDefaults.NODE_BLOOM_DURATION_MS, easing = TrajectoryGrowthEasing))
        }
    }

    val isRunning = row.node == GraphNodeState.RUNNING
    val isError = row.node == GraphNodeState.FAILED
    val isStopped = row.node == GraphNodeState.STOPPED

    val liveShimmerAlpha by animateFloatAsState(
        targetValue = if (activeRun && !reducedMotion) 1f else 0f,
        animationSpec = tween(
            durationMillis = if (reducedMotion) 0 else TrajectoryMotionDefaults.SHIMMER_FADE_MS,
            easing = TrajectoryGrowthEasing,
        ),
        label = "shimmer_alpha",
    )

    // Only drive infinite 60fps clocks when this rail row is actually active/pulsing/fading out
    val runLiveClocks = !reducedMotion && (activeRun || isRunning || liveShimmerAlpha > 0.001f)
    val pulsePhase: Float
    val shimmerPhase: Float
    if (runLiveClocks) {
        val infiniteTransition = rememberInfiniteTransition(label = "rail_live")
        pulsePhase = infiniteTransition.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = TrajectoryMotionDefaults.PULSE_DURATION_MS, easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "pulse_phase",
        ).value
        shimmerPhase = infiniteTransition.animateFloat(
            initialValue = 0f,
            targetValue = 1f,
            animationSpec = infiniteRepeatable(
                animation = tween(durationMillis = TrajectoryMotionDefaults.SHIMMER_DURATION_MS, easing = LinearEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "rail_shimmer",
        ).value
    } else {
        pulsePhase = 0f
        shimmerPhase = 0f
    }

    val lanes = maxOf(laneCount, 1)
    val railWidth = maxOf(20, 9 + (lanes - 1) * 14 + 9).dp

    fun colorForIndex(idx: Int, failed: Boolean = false, stopped: Boolean = false): Color = when {
        failed -> colors.danger
        stopped -> colors.warning
        idx.coerceAtLeast(0) % 3 == 0 -> colors.brand
        idx.coerceAtLeast(0) % 3 == 1 -> colors.teal
        else -> colors.indigo
    }

    fun highlightForIndex(idx: Int): Color = when (idx.coerceAtLeast(0) % 3) {
        0 -> if (colors.isDark) Color(0xFFFFF3DF) else Color(0xFFFBCB89)
        1 -> if (colors.isDark) Color(0xFFEEFAF9) else Color(0xFFD9EBE9)
        else -> if (colors.isDark) Color(0xFFF2F3FB) else Color(0xFFE8E8F3)
    }

    val trunkColor = colors.muted.copy(alpha = if (colors.isDark) 0.42f else 0.34f)
    val editColor = if (colors.isDark) colors.brand else Color(0xFFC6681B)

    val laneTint = if (row.lane > 0) colorForIndex(row.colorIndex, isError, isStopped) else null
    val targetNodeColor = when {
        isError -> colors.danger
        isStopped -> colors.warning
        row.shape == GraphNodeShape.FILE_EDIT -> editColor
        laneTint != null -> laneTint
        isRunning -> colors.brand
        row.shape == GraphNodeShape.INSPECT -> colors.muted.copy(alpha = 0.78f)
        row.shape == GraphNodeShape.REASONING -> colors.muted
        row.shape == GraphNodeShape.WEB -> colors.teal
        row.shape == GraphNodeShape.CLOCK -> colors.muted
        else -> colors.ink.copy(alpha = 0.82f)
    }

    val animatedNodeColor by animateColorAsState(
        targetValue = targetNodeColor,
        animationSpec = tween(
            durationMillis = if (reducedMotion) 0 else TrajectoryMotionDefaults.NODE_COLOR_TRANSITION_MS,
            easing = TrajectoryGrowthEasing,
        ),
        label = "node_color",
    )
    val edgeBaseOpacity by animateFloatAsState(
        targetValue = if (activeRun && isRunning) 0.58f else if (isError) 0.82f else 0.78f,
        animationSpec = tween(
            durationMillis = if (reducedMotion) 0 else TrajectoryMotionDefaults.EDGE_OPACITY_TRANSITION_MS,
            easing = TrajectoryGrowthEasing,
        ),
        label = "edge_opacity",
    )

    // Reusable scratch path objects to keep 120fps canvas draws allocation-free
    val pathMeasure = remember { PathMeasure() }
    val drawnScratch = remember { Path() }
    val bloomScratch = remember { Path() }
    val coreScratch = remember { Path() }
    val edgeScratch = remember { Path() }

    Canvas(
        modifier = modifier
            .width(railWidth)
            .fillMaxHeight(),
    ) {
        val strokePx = 1.5.dp.toPx()
        val dashedEffect = PathEffect.dashPathEffect(floatArrayOf(3.dp.toPx(), 3.dp.toPx()), 0f)
        val ny = nodeY.toPx().coerceIn(4.dp.toPx(), (size.height - 4.dp.toPx()).coerceAtLeast(4.dp.toPx()))
        val forkDy = 12.dp.toPx()
        val joinDy = 14.dp.toPx()
        fun laneX(lane: Int): Float = (9 + lane * 14).dp.toPx()
        val trunk = laneX(0)

        val joinsHere = joinEdges.isNotEmpty()
        val hasTrunkSegment = row.continuesAbove || row.continuesBelow || joinsHere || forkEdges.isNotEmpty() || row.syncToEdge != null || row.hasBodyBelow
        if (hasTrunkSegment) {
            val startY = if (row.continuesAbove) 0f else (ny - 9.dp.toPx()).coerceAtLeast(1.dp.toPx())
            val fullEndY = when {
                row.continuesBelow -> size.height
                row.hasBodyBelow -> size.height
                row.stoppedBar && row.lane == 0 -> minOf(size.height - 2.dp.toPx(), ny + 8.5.dp.toPx())
                joinsHere -> minOf(size.height, ny + joinDy)
                else -> minOf(size.height, ny + 9.dp.toPx())
            }
            val tTrunk = trunkProgress.value.coerceIn(0f, 1f)
            val endY = startY + (fullEndY - startY) * tTrunk
            val topAlpha = if (row.continuesAbove) 1f else 0.25f
            val botAlpha = when {
                row.continuesBelow -> 1f
                row.hasBodyBelow -> 0.0f
                showStopBar -> 1f
                else -> 0.30f
            }
            if (endY > startY + 0.5f) {
                drawLine(
                    brush = Brush.verticalGradient(
                        0f to trunkColor.copy(alpha = trunkColor.alpha * topAlpha),
                        0.16f to trunkColor,
                        0.84f to trunkColor,
                        1f to trunkColor.copy(alpha = trunkColor.alpha * botAlpha),
                        startY = startY,
                        endY = endY,
                    ),
                    start = Offset(trunk, startY),
                    end = Offset(trunk, endY),
                    strokeWidth = strokePx,
                    cap = StrokeCap.Round,
                )
                // Trunk comet head while drawing on
                if (tTrunk in 0.01f..0.99f) {
                    val cEnv = evaluateCometOpacity(tTrunk, if (activeRun) 0.68f else 0.34f)
                    val tailY = (endY - maxOf(8.dp.toPx(), (fullEndY - startY) * 0.32f)).coerceAtLeast(startY)
                    drawLine(
                        color = colors.brand.copy(alpha = cEnv * 0.5f),
                        start = Offset(trunk, tailY),
                        end = Offset(trunk, endY),
                        strokeWidth = 3.0.dp.toPx(),
                        cap = StrokeCap.Round,
                    )
                    drawLine(
                        color = highlightForIndex(0).copy(alpha = cEnv * 0.9f),
                        start = Offset(trunk, (endY - 5.dp.toPx()).coerceAtLeast(startY)),
                        end = Offset(trunk, endY),
                        strokeWidth = 1.65.dp.toPx(),
                        cap = StrokeCap.Round,
                    )
                }
                // Live dual-layer liquid shimmer down active main trunk
                if (liveShimmerAlpha > 0.01f && isRunning && row.lane == 0) {
                    edgeScratch.reset()
                    edgeScratch.moveTo(trunk, startY)
                    edgeScratch.lineTo(trunk, endY)
                    drawDualLayerLiquidShimmer(
                        path = edgeScratch,
                        yStart = startY,
                        yEnd = endY,
                        phase = shimmerPhase,
                        laneOffset = (rowIndex % 4) * 0.14f,
                        color = colors.brand,
                        highlight = highlightForIndex(0),
                        alphaScale = liveShimmerAlpha,
                    )
                }
            }
        }

        // Passing parallel / async side lanes
        for (edge in passEdges) {
            val x = laneX(edge.lane)
            val col = colorForIndex(edge.colorIndex, edge.failed, edge.stopped)
            val strokeCol = col.copy(alpha = if (edge.failed) 0.82f else edgeBaseOpacity)
            edgeScratch.reset()
            edgeScratch.moveTo(x, 0f)
            edgeScratch.lineTo(x, size.height)
            drawGrowingPathWithComet(
                fullPath = edgeScratch,
                progress = trunkProgress.value,
                strokeColor = strokeCol,
                strokeWidthPx = strokePx,
                dashedEffect = if (edge.dashed) dashedEffect else null,
                cometColor = col,
                cometHighlight = highlightForIndex(edge.colorIndex),
                cometOpacity = 0.84f,
                pathMeasure = pathMeasure,
                drawnScratch = drawnScratch,
                bloomScratch = bloomScratch,
                coreScratch = coreScratch,
            )
            if (liveShimmerAlpha > 0.01f && !edge.dashed && !edge.failed && !edge.stopped) {
                drawDualLayerLiquidShimmer(
                    path = edgeScratch,
                    yStart = 0f,
                    yEnd = size.height,
                    phase = shimmerPhase,
                    laneOffset = (edge.lane - 1).coerceAtLeast(0) * 0.28f,
                    color = col,
                    highlight = highlightForIndex(edge.colorIndex),
                    alphaScale = liveShimmerAlpha,
                )
            }
        }

        // Smooth cubic-Bézier forks (exact 0.55 tension + staggered 50ms/lane comet draw-on)
        val curForkMs = forkClockMs.value
        for (edge in forkEdges) {
            val x = laneX(edge.lane)
            val forkStart = (ny - forkDy).coerceAtLeast(1.dp.toPx())
            val dy = (ny - forkStart).coerceAtLeast(1f)
            edgeScratch.reset()
            edgeScratch.moveTo(trunk, forkStart)
            edgeScratch.cubicTo(
                trunk, forkStart + dy * 0.55f,
                x, ny - dy * 0.55f,
                x, ny,
            )
            edgeScratch.lineTo(x, size.height)
            val stagger = (edge.lane - 1).coerceAtLeast(0) * TrajectoryMotionDefaults.FORK_LANE_STAGGER_MS
            val rawFork = ((curForkMs - stagger) / TrajectoryMotionDefaults.FORK_DURATION_MS.toFloat()).coerceIn(0f, 1f)
            val easedFork = TrajectoryGrowthEasing.transform(rawFork)
            val col = colorForIndex(edge.colorIndex, edge.failed, edge.stopped)
            drawGrowingPathWithComet(
                fullPath = edgeScratch,
                progress = easedFork,
                strokeColor = col.copy(alpha = if (edge.failed) 0.82f else edgeBaseOpacity),
                strokeWidthPx = strokePx,
                dashedEffect = if (edge.dashed) dashedEffect else null,
                cometColor = col,
                cometHighlight = highlightForIndex(edge.colorIndex),
                cometOpacity = 0.86f,
                pathMeasure = pathMeasure,
                drawnScratch = drawnScratch,
                bloomScratch = bloomScratch,
                coreScratch = coreScratch,
            )
            if (liveShimmerAlpha > 0.01f && easedFork >= 0.98f && !edge.dashed && !edge.failed && !edge.stopped) {
                drawDualLayerLiquidShimmer(
                    path = edgeScratch,
                    yStart = forkStart,
                    yEnd = size.height,
                    phase = shimmerPhase,
                    laneOffset = (edge.lane - 1).coerceAtLeast(0) * 0.28f,
                    color = col,
                    highlight = highlightForIndex(edge.colorIndex),
                    alphaScale = liveShimmerAlpha,
                )
            }
        }

        // Sync-to-branch connector (`subagent(send)` -> open side lane, 340ms comet draw-on)
        row.syncToEdge?.let { edge ->
            val x = laneX(edge.lane)
            val syncEndY = minOf(size.height - 2.dp.toPx(), ny + 10.dp.toPx())
            val dy = (syncEndY - ny).coerceAtLeast(1f)
            edgeScratch.reset()
            edgeScratch.moveTo(trunk, ny)
            edgeScratch.cubicTo(
                trunk, ny + dy * 0.55f,
                x, syncEndY - dy * 0.55f,
                x, syncEndY,
            )
            val col = colorForIndex(edge.colorIndex, edge.failed, edge.stopped)
            val sProg = syncProgress.value
            drawGrowingPathWithComet(
                fullPath = edgeScratch,
                progress = sProg,
                strokeColor = col.copy(alpha = 0.82f),
                strokeWidthPx = strokePx,
                dashedEffect = null,
                cometColor = col,
                cometHighlight = highlightForIndex(edge.colorIndex),
                cometOpacity = 0.82f,
                pathMeasure = pathMeasure,
                drawnScratch = drawnScratch,
                bloomScratch = bloomScratch,
                coreScratch = coreScratch,
            )
            if (sProg > 0.82f) {
                val dotT = ((sProg - 0.82f) / 0.18f).coerceIn(0f, 1f)
                drawCircle(
                    color = col.copy(alpha = dotT),
                    radius = (2.1.dp.toPx()) * (0.5f + 0.5f * dotT),
                    center = Offset(x, syncEndY),
                )
            }
        }

        // Smooth cubic-Bézier merges back into main trunk (exact 0.55 tension + reverse-lane 55ms comet stagger)
        val curJoinMs = joinClockMs.value
        val maxJoinLane = joinEdges.maxOfOrNull { it.lane } ?: 1
        for (edge in joinEdges) {
            val x = laneX(edge.lane)
            val joinEnd = minOf(size.height - 1.dp.toPx(), ny + joinDy).coerceAtLeast(ny + 1f)
            val dy = (joinEnd - ny).coerceAtLeast(1f)
            edgeScratch.reset()
            edgeScratch.moveTo(x, 0f)
            edgeScratch.lineTo(x, ny)
            edgeScratch.cubicTo(
                x, ny + dy * 0.55f,
                trunk, joinEnd - dy * 0.55f,
                trunk, joinEnd,
            )
            val stagger = (maxJoinLane - edge.lane).coerceAtLeast(0) * TrajectoryMotionDefaults.MERGE_LANE_STAGGER_MS
            val rawJoin = ((curJoinMs - stagger) / TrajectoryMotionDefaults.MERGE_DURATION_MS.toFloat()).coerceIn(0f, 1f)
            val easedJoin = TrajectoryGrowthEasing.transform(rawJoin)
            val col = colorForIndex(edge.colorIndex, edge.failed, edge.stopped)
            drawGrowingPathWithComet(
                fullPath = edgeScratch,
                progress = if (edge.dashed || row.inheritedFromTop) 1f else easedJoin,
                strokeColor = col.copy(alpha = if (edge.failed) 0.82f else 0.80f),
                strokeWidthPx = strokePx,
                dashedEffect = if (edge.dashed || row.inheritedFromTop) dashedEffect else null,
                cometColor = col,
                cometHighlight = highlightForIndex(edge.colorIndex),
                cometOpacity = 0.86f,
                pathMeasure = pathMeasure,
                drawnScratch = drawnScratch,
                bloomScratch = bloomScratch,
                coreScratch = coreScratch,
            )
        }

        // Typed commit node with exact WebUI node-bloom (`scale 0.5 -> 1.0`, `alpha 0 -> 1`, `220ms`)
        val center = Offset(laneX(row.lane), ny)
        val bloomT = nodeBloom.value.coerceIn(0f, 1f)
        val nodeScale = 0.5f + 0.5f * bloomT
        val nodeColor = animatedNodeColor.copy(alpha = animatedNodeColor.alpha * bloomT)

        // Exact WebUI 2050ms 3-stage `trajectory-pulse` ring on running nodes
        if (isRunning && !reducedMotion && bloomT > 0.6f) {
            val (pScale, pAlpha) = evaluateTrajectoryPulse(pulsePhase)
            if (pAlpha > 0.01f) {
                val basePulseR = when (row.shape) {
                    GraphNodeShape.FILE_EDIT -> 4.5.dp.toPx()
                    GraphNodeShape.REASONING -> 3.8.dp.toPx()
                    GraphNodeShape.INSPECT, GraphNodeShape.WEB -> (if (row.lane > 0) 4.2.dp else 3.8.dp).toPx()
                    GraphNodeShape.CLOCK -> 4.6.dp.toPx()
                    else -> 4.2.dp.toPx()
                }
                val pulseStroke = if (row.shape == GraphNodeShape.FILE_EDIT) 1.2.dp.toPx() else 1.28.dp.toPx()
                drawCircle(
                    color = animatedNodeColor.copy(alpha = pAlpha),
                    radius = basePulseR * pScale,
                    center = center,
                    style = Stroke(width = pulseStroke),
                )
            }
        }

        if (bloomT > 0.01f) {
            when (row.shape) {
                GraphNodeShape.FILE_EDIT -> {
                    val r = 4.1.dp.toPx() * nodeScale
                    val diamond = Path().apply {
                        moveTo(center.x, center.y - r)
                        lineTo(center.x + r, center.y)
                        lineTo(center.x, center.y + r)
                        lineTo(center.x - r, center.y)
                        close()
                    }
                    drawPath(diamond, color = nodeColor)
                }
                GraphNodeShape.MERGE -> {
                    val outerR = 3.8.dp.toPx() * nodeScale
                    val coreR = 1.65.dp.toPx() * nodeScale
                    drawCircle(color = colors.canvas.copy(alpha = bloomT), radius = outerR, center = center)
                    drawCircle(color = nodeColor, radius = outerR, center = center, style = Stroke(width = 1.5.dp.toPx()))
                    drawCircle(color = nodeColor, radius = coreR, center = center)
                }
                GraphNodeShape.REASONING -> {
                    val r = 3.1.dp.toPx() * nodeScale
                    drawCircle(color = colors.canvas.copy(alpha = bloomT), radius = r, center = center)
                    drawCircle(color = nodeColor, radius = r, center = center, style = Stroke(width = 1.45.dp.toPx()))
                }
                GraphNodeShape.CLOCK -> {
                    val r = 3.6.dp.toPx() * nodeScale
                    drawCircle(color = colors.canvas.copy(alpha = bloomT), radius = r, center = center)
                    drawCircle(color = nodeColor, radius = r, center = center, style = Stroke(width = 1.35.dp.toPx()))
                    drawLine(
                        color = nodeColor,
                        start = center,
                        end = Offset(center.x, center.y - r * 0.55f),
                        strokeWidth = 1.1.dp.toPx(),
                        cap = StrokeCap.Round,
                    )
                    drawLine(
                        color = nodeColor,
                        start = center,
                        end = Offset(center.x + r * 0.45f, center.y + r * 0.15f),
                        strokeWidth = 1.1.dp.toPx(),
                        cap = StrokeCap.Round,
                    )
                }
                GraphNodeShape.WEB -> {
                    val r = 3.0.dp.toPx() * nodeScale
                    drawCircle(color = nodeColor.copy(alpha = 0.22f * bloomT), radius = r + 1.6.dp.toPx(), center = center)
                    drawCircle(color = nodeColor, radius = r, center = center)
                }
                GraphNodeShape.INSPECT -> {
                    val r = (if (row.lane > 0) 3.0.dp else 2.6.dp).toPx() * nodeScale
                    drawCircle(color = colors.canvas.copy(alpha = bloomT), radius = r + 0.8.dp.toPx(), center = center)
                    drawCircle(color = nodeColor, radius = r, center = center)
                }
                GraphNodeShape.COMMAND -> {
                    val r = 3.3.dp.toPx() * nodeScale
                    drawCircle(color = colors.canvas.copy(alpha = bloomT), radius = r + 0.8.dp.toPx(), center = center)
                    drawCircle(color = nodeColor, radius = r, center = center)
                }
            }
        }

        // Exact WebUI horizontal orange stop bar (`x0 ± 4.5dp`) with bloom animation
        val sbT = stopBarBloom.value.coerceIn(0f, 1f)
        if (sbT > 0.01f) {
            val barY = minOf(size.height - 2.dp.toPx(), ny + 8.5.dp.toPx())
            val halfW = 4.5.dp.toPx() * (0.5f + 0.5f * sbT)
            drawLine(
                color = colors.warning.copy(alpha = sbT),
                start = Offset(center.x - halfW, barY),
                end = Offset(center.x + halfW, barY),
                strokeWidth = 1.85.dp.toPx(),
                cap = StrokeCap.Round,
            )
        }
    }
}

/**
 * 1:1 native Jetpack Compose port of WebUI `ClockActivityIcon`
 * (`webui/src/components/thread/activity/ClockActivityIcon.tsx` & `activity-shell.css:257-276`):
 * - `1800ms` linear 360° sweep for active execution / `4000ms` linear 360° sweep for waiting
 * - `450ms` smooth linear progress arc (`stroke-dashoffset`) on wait countdowns
 * - Stopwatch crown when `isWait == true`, exclamation mark on error, static hands when done.
 */
@Composable
fun ClockActivityIcon(
    isWait: Boolean = false,
    active: Boolean = false,
    error: Boolean = false,
    interrupted: Boolean = false,
    progress: Float? = null,
    modifier: Modifier = Modifier,
    size: Dp = 14.dp,
) {
    val colors = NanobotTheme.colors
    val reducedMotion = rememberReducedMotionEnabled()

    val sweepDuration = if (isWait) TrajectoryMotionDefaults.CLOCK_WAIT_SWEEP_MS else TrajectoryMotionDefaults.CLOCK_SWEEP_MS
    val infinite = rememberInfiniteTransition(label = "clock_activity")
    val sweepAngle by infinite.animateFloat(
        initialValue = 0f,
        targetValue = 360f,
        animationSpec = infiniteRepeatable(
            animation = tween(durationMillis = sweepDuration, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "clock_sweep",
    )

    val targetProgress = (progress ?: if (active) 0.18f else 1f).coerceIn(0f, 1f)
    val animatedProgress by animateFloatAsState(
        targetValue = targetProgress,
        animationSpec = tween(
            durationMillis = if (reducedMotion) 0 else TrajectoryMotionDefaults.CLOCK_PROGRESS_MS,
            easing = LinearEasing,
        ),
        label = "clock_progress",
    )

    val baseTint = when {
        error -> colors.danger
        active -> colors.brand
        interrupted -> colors.warning
        else -> colors.muted
    }
    val accent by animateColorAsState(
        targetValue = baseTint,
        animationSpec = tween(TrajectoryMotionDefaults.NODE_COLOR_TRANSITION_MS, easing = TrajectoryGrowthEasing),
        label = "clock_accent",
    )

    Canvas(modifier = modifier.size(size)) {
        val sx = this.size.width / 16f
        val sy = this.size.height / 16f
        val cy = (if (isWait) 9.05f else 8f) * sy
        val cx = 8f * sx
        val r = (if (isWait) 6.1f else 6.2f) * sx
        val sw = 1.25.dp.toPx()

        // Top stopwatch crown or 12-o'clock tick
        if (isWait) {
            val crownAlpha = if (active || error) 0.9f else 0.72f
            drawLine(
                color = accent.copy(alpha = crownAlpha),
                start = Offset(6.45f * sx, 1.1f * sy),
                end = Offset(9.55f * sx, 1.1f * sy),
                strokeWidth = sw,
                cap = StrokeCap.Round,
            )
            drawLine(
                color = accent.copy(alpha = crownAlpha),
                start = Offset(8f * sx, 1.1f * sy),
                end = Offset(8f * sx, 2.85f * sy),
                strokeWidth = sw,
                cap = StrokeCap.Round,
            )
        } else {
            drawLine(
                color = accent.copy(alpha = 0.4f),
                start = Offset(8f * sx, 2.75f * sy),
                end = Offset(8f * sx, 3.5f * sy),
                strokeWidth = 1.1.dp.toPx(),
                cap = StrokeCap.Round,
            )
        }

        // Subtle face fill + outline ring
        drawCircle(color = accent.copy(alpha = 0.06f), radius = r, center = Offset(cx, cy))
        val ringAlpha = when {
            error -> 0.85f
            isWait && (active || interrupted) -> 0.24f
            active -> 0.92f
            else -> 0.78f
        }
        drawCircle(
            color = accent.copy(alpha = ringAlpha),
            radius = r,
            center = Offset(cx, cy),
            style = Stroke(width = sw),
        )

        // Smooth animated wait progress arc (-90 deg start)
        if (isWait && !error && (active || interrupted)) {
            drawArc(
                color = accent,
                startAngle = -90f,
                sweepAngle = 360f * animatedProgress,
                useCenter = false,
                topLeft = Offset(cx - r, cy - r),
                size = Size(r * 2f, r * 2f),
                style = Stroke(width = 1.35.dp.toPx(), cap = StrokeCap.Round),
            )
        }

        when {
            error -> {
                drawLine(
                    color = accent,
                    start = Offset(cx, cy - 2.75f * sy),
                    end = Offset(cx, cy + 0.55f * sy),
                    strokeWidth = sw,
                    cap = StrokeCap.Round,
                )
                drawCircle(color = accent, radius = 0.72f * sx, center = Offset(cx, cy + 2.6f * sy))
            }
            active -> {
                if (!isWait) {
                    drawLine(
                        color = accent.copy(alpha = 0.55f),
                        start = Offset(cx, cy),
                        end = Offset(10.1f * sx, 9.3f * sy),
                        strokeWidth = sw,
                        cap = StrokeCap.Round,
                    )
                }
                val angleDeg = if (reducedMotion) 45f else sweepAngle
                val rad = (angleDeg - 90f) * (PI / 180.0)
                val handLen = 3.7f * sx
                drawLine(
                    color = accent,
                    start = Offset(cx, cy),
                    end = Offset(cx + (cos(rad) * handLen).toFloat(), cy + (sin(rad) * handLen).toFloat()),
                    strokeWidth = sw,
                    cap = StrokeCap.Round,
                )
                drawCircle(color = accent, radius = 0.85f * sx, center = Offset(cx, cy))
            }
            else -> {
                // Completed static hour (300 deg) and minute (60 deg) hands
                val hRad = (300.0 - 90.0) * (PI / 180.0)
                val mRad = (60.0 - 90.0) * (PI / 180.0)
                drawLine(
                    color = accent,
                    start = Offset(cx, cy),
                    end = Offset(cx + (cos(hRad) * 2.7f * sx).toFloat(), cy + (sin(hRad) * 2.7f * sy).toFloat()),
                    strokeWidth = sw,
                    cap = StrokeCap.Round,
                )
                drawLine(
                    color = accent,
                    start = Offset(cx, cy),
                    end = Offset(cx + (cos(mRad) * 3.85f * sx).toFloat(), cy + (sin(mRad) * 3.85f * sy).toFloat()),
                    strokeWidth = 1.2.dp.toPx(),
                    cap = StrokeCap.Round,
                )
                drawCircle(color = accent, radius = 0.8f * sx, center = Offset(cx, cy))
            }
        }
    }
}

/**
 * Exact WebUI `LatestActivityWheel` (`webui/src/components/thread/activity/LatestActivityWheel.tsx`):
 * Adaptive mechanical-odometer vertical wheel (`240ms` slow / `120ms` fast when updates arrive
 * `< 280ms` apart, `cubic-bezier(0.22, 0.7, 0.26, 1)`), rolling upward 100% height cleanly.
 */
@Composable
fun LatestActivityWheel(
    text: String,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val reducedMotion = rememberReducedMotionEnabled()

    var lastChangeMs by remember { mutableLongStateOf(0L) }
    var durationMs by remember { mutableIntStateOf(TrajectoryMotionDefaults.WHEEL_SLOW_MS) }

    LaunchedEffect(text) {
        val now = System.nanoTime() / 1_000_000L
        durationMs = if (lastChangeMs > 0L && (now - lastChangeMs) < TrajectoryMotionDefaults.WHEEL_RAPID_THRESHOLD_MS) {
            TrajectoryMotionDefaults.WHEEL_FAST_MS
        } else {
            TrajectoryMotionDefaults.WHEEL_SLOW_MS
        }
        lastChangeMs = now
    }

    if (reducedMotion) {
        Text(
            text = text,
            color = colors.muted.copy(alpha = 0.78f),
            fontSize = 12.sp,
            lineHeight = 20.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = modifier.padding(vertical = 2.dp),
        )
        return
    }

    AnimatedContent(
        targetState = text,
        transitionSpec = {
            val dur = durationMs
            val outDur = (dur * 0.78f).roundToInt().coerceAtLeast(90)
            (slideInVertically(tween(dur, easing = TrajectoryWheelEasing)) { it } + fadeIn(tween(dur, easing = TrajectoryWheelEasing)))
                .togetherWith(slideOutVertically(tween(outDur, easing = TrajectoryWheelEasing)) { -it } + fadeOut(tween(outDur)))
        },
        label = "latest_activity_wheel",
        modifier = modifier
            .heightIn(min = 24.dp)
            .clip(RoundedCornerShape(4.dp)),
    ) { current ->
        Text(
            text = current,
            color = colors.muted.copy(alpha = 0.78f),
            fontSize = 12.sp,
            lineHeight = 20.sp,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(vertical = 2.dp),
        )
    }
}

/**
 * Exact WebUI `DiffPair` (`webui/src/components/thread/activity/DiffPair.tsx`):
 * Compact tabular `+N` / `-M` diff counters.
 */
@Composable
fun DiffPair(
    added: Int,
    deleted: Int,
    modifier: Modifier = Modifier,
) {
    if (added <= 0 && deleted <= 0) return
    val colors = NanobotTheme.colors
    Row(
        modifier = modifier,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        if (added > 0) {
            Text(
                text = "+$added",
                color = colors.success,
                fontSize = 11.5.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Medium,
            )
        }
        if (deleted > 0) {
            Text(
                text = "-$deleted",
                color = colors.danger,
                fontSize = 11.5.sp,
                fontFamily = FontFamily.Monospace,
                fontWeight = FontWeight.Medium,
            )
        }
    }
}

/** Expanding breathing status dot matching WebUI's exact `2050ms` 3-stage `trajectory-pulse` curve. */
@Composable
fun PulseDot(
    color: Color = NanobotTheme.colors.brand,
    size: Dp = 7.dp,
    modifier: Modifier = Modifier,
) {
    val reducedMotion = rememberReducedMotionEnabled()
    val infinite = rememberInfiniteTransition(label = "pulse_dot")
    val phase by infinite.animateFloat(
        initialValue = 0f,
        targetValue = 1f,
        animationSpec = infiniteRepeatable(
            animation = tween(TrajectoryMotionDefaults.PULSE_DURATION_MS, easing = LinearEasing),
            repeatMode = RepeatMode.Restart,
        ),
        label = "pulse_dot_phase",
    )
    Canvas(modifier = modifier.size(size * 2.3f)) {
        val r = size.toPx() / 2f
        if (!reducedMotion) {
            val (scale, alpha) = evaluateTrajectoryPulse(phase)
            if (alpha > 0.01f) {
                drawCircle(color = color.copy(alpha = alpha * 0.72f), radius = r * scale)
            }
        }
        drawCircle(color = color, radius = r)
    }
}

/** Subtle light sweep shimmer over live labels like "Thinking…" / "Working…". */
fun Modifier.shimmer(active: Boolean = true): Modifier = composed {
    val reducedMotion = rememberReducedMotionEnabled()
    if (!active || reducedMotion) return@composed this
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
    val highlight = if (NanobotTheme.colors.isDark) Color.White.copy(alpha = 0.55f) else Color.White.copy(alpha = 0.75f)
    this
        .graphicsLayer(compositingStrategy = CompositingStrategy.Offscreen)
        .drawWithContent {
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

/** GitHub-style 5-block diff indicator bar (retained for backwards compatibility). */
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

enum class DiffLineKind { CONTEXT, ADDED, REMOVED, HUNK_GAP }

data class ParsedDiffLine(
    val kind: DiffLineKind,
    val oldLine: Int? = null,
    val newLine: Int? = null,
    val text: String = "",
    val hiddenCount: Int = 0,
)

private val HUNK_HEADER_REGEX = Regex("""^@@\s*-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?\s*@@(.*)$""")

/**
 * Parses unified diff patches (or oldText/newText fallbacks) into dual line-numbered rows,
 * stripping noisy `diff --git` / `---` / `+++` headers and inserting clean hunk gap separators.
 */
fun parseUnifiedDiffLines(
    patch: String?,
    oldText: String? = null,
    newText: String? = null,
): List<ParsedDiffLine> {
    if (!patch.isNullOrBlank()) {
        val out = mutableListOf<ParsedDiffLine>()
        var oldNo = 1
        var newNo = 1
        var seenHunk = false
        var prevOldEnd = 0
        for (raw in patch.replace("\r\n", "\n").lines()) {
            if (raw.startsWith("diff --git") || raw.startsWith("index ") ||
                raw.startsWith("--- ") || raw.startsWith("+++ ") ||
                raw.startsWith("\\ No newline")
            ) {
                continue
            }
            val hunk = HUNK_HEADER_REGEX.matchEntire(raw)
            if (hunk != null) {
                val nextOld = hunk.groupValues[1].toIntOrNull() ?: 1
                val nextNew = hunk.groupValues[2].toIntOrNull() ?: 1
                if (seenHunk && nextOld > prevOldEnd) {
                    out.add(
                        ParsedDiffLine(
                            kind = DiffLineKind.HUNK_GAP,
                            text = hunk.groupValues[3].trim(),
                            hiddenCount = (nextOld - prevOldEnd).coerceAtLeast(1),
                        ),
                    )
                }
                oldNo = nextOld
                newNo = nextNew
                prevOldEnd = nextOld
                seenHunk = true
                continue
            }
            when {
                raw.startsWith("+") -> {
                    out.add(ParsedDiffLine(DiffLineKind.ADDED, oldLine = null, newLine = newNo++, text = raw.drop(1)))
                }
                raw.startsWith("-") -> {
                    out.add(ParsedDiffLine(DiffLineKind.REMOVED, oldLine = oldNo++, newLine = null, text = raw.drop(1)))
                    prevOldEnd = oldNo
                }
                raw.startsWith(" ") -> {
                    out.add(ParsedDiffLine(DiffLineKind.CONTEXT, oldLine = oldNo++, newLine = newNo++, text = raw.drop(1)))
                    prevOldEnd = oldNo
                }
                raw.isNotEmpty() -> {
                    out.add(ParsedDiffLine(DiffLineKind.CONTEXT, oldLine = oldNo++, newLine = newNo++, text = raw))
                    prevOldEnd = oldNo
                }
            }
        }
        return out
    }
    val out = mutableListOf<ParsedDiffLine>()
    var o = 1
    var n = 1
    if (!oldText.isNullOrBlank()) {
        oldText.replace("\r\n", "\n").lines().forEach {
            out.add(ParsedDiffLine(DiffLineKind.REMOVED, oldLine = o++, newLine = null, text = it))
        }
    }
    if (!newText.isNullOrBlank()) {
        newText.replace("\r\n", "\n").lines().forEach {
            out.add(ParsedDiffLine(DiffLineKind.ADDED, oldLine = null, newLine = n++, text = it))
        }
    }
    return out
}

/**
 * WebUI-faithful dual line-numbered, syntax-tinted unified diff viewer (`PierreFileDiff` + `FileDiffDisclosure`).
 */
@Composable
fun StackedDiffView(
    patch: String?,
    oldText: String? = null,
    newText: String? = null,
    softWrap: Boolean = true,
    modifier: Modifier = Modifier,
    initialMaxLines: Int = 160,
    truncated: Boolean = false,
    filePath: String? = null,
    unavailableLabel: String = "",
    truncatedLabel: String = "",
    openFileLabel: String = "",
    showMoreLabel: ((Int) -> String)? = null,
    showFewerLabel: String = "",
    unchangedLinesLabel: ((Int) -> String)? = null,
    onOpenFile: (() -> Unit)? = null,
) {
    val colors = NanobotTheme.colors
    val parsed = remember(patch, oldText, newText) { parseUnifiedDiffLines(patch, oldText, newText) }
    val lang = remember(filePath) { filePath?.substringAfterLast('.', "").orEmpty() }
    var showAll by remember(patch, oldText, newText) { mutableStateOf(false) }

    val scrollModifier = if (softWrap) Modifier else Modifier.horizontalScroll(rememberScrollState())

    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(RoundedCornerShape(12.dp))
            .background(colors.inset),
    ) {
        if (parsed.isEmpty()) {
            if (unavailableLabel.isNotBlank()) {
                Text(
                    text = unavailableLabel,
                    color = colors.muted,
                    fontSize = 11.5.sp,
                    modifier = Modifier.padding(horizontal = 12.dp, vertical = 10.dp),
                )
            }
            return@Column
        }

        val visibleLines = if (showAll || parsed.size <= initialMaxLines) parsed else parsed.take(initialMaxLines)
        val hiddenLinesCount = (parsed.size - visibleLines.size).coerceAtLeast(0)
        val maxLineNum = remember(parsed) {
            maxOf(
                parsed.maxOfOrNull { it.oldLine ?: 0 } ?: 0,
                parsed.maxOfOrNull { it.newLine ?: 0 } ?: 0,
            )
        }
        val numWidth = when {
            maxLineNum >= 1000 -> 32.dp
            maxLineNum >= 100 -> 26.dp
            else -> 20.dp
        }

        Column(
            modifier = Modifier
                .fillMaxWidth()
                .padding(vertical = 6.dp)
                .then(scrollModifier),
        ) {
            visibleLines.forEach { line ->
                if (line.kind == DiffLineKind.HUNK_GAP) {
                    val gapText = unchangedLinesLabel?.invoke(line.hiddenCount)
                        ?: if (line.text.isNotBlank()) "··· ${line.text}" else "···"
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .background(colors.indigo.copy(alpha = 0.08f))
                            .padding(horizontal = 10.dp, vertical = 3.dp),
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = gapText,
                            color = colors.indigo.copy(alpha = 0.85f),
                            fontSize = 10.5.sp,
                            fontFamily = FontFamily.Monospace,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                } else {
                    val rowBg = when (line.kind) {
                        DiffLineKind.ADDED -> colors.successContainer
                        DiffLineKind.REMOVED -> colors.dangerContainer
                        else -> Color.Transparent
                    }
                    val signChar = when (line.kind) {
                        DiffLineKind.ADDED -> "+"
                        DiffLineKind.REMOVED -> "-"
                        else -> " "
                    }
                    val signColor = when (line.kind) {
                        DiffLineKind.ADDED -> colors.success
                        DiffLineKind.REMOVED -> colors.danger
                        else -> colors.muted.copy(alpha = 0.45f)
                    }
                    val styledCode = remember(line.text, lang, colors) {
                        highlightCodeLine(line.text, lang, colors)
                    }
                    Row(
                        modifier = (if (softWrap) Modifier.fillMaxWidth() else Modifier)
                            .background(rowBg)
                            .padding(horizontal = 8.dp, vertical = 1.dp),
                        verticalAlignment = Alignment.Top,
                    ) {
                        Text(
                            text = line.oldLine?.toString().orEmpty(),
                            color = colors.muted.copy(alpha = 0.46f),
                            fontFamily = FontFamily.Monospace,
                            fontSize = 10.5.sp,
                            lineHeight = 16.sp,
                            textAlign = TextAlign.End,
                            modifier = Modifier.width(numWidth),
                        )
                        Spacer(Modifier.width(4.dp))
                        Text(
                            text = line.newLine?.toString().orEmpty(),
                            color = colors.muted.copy(alpha = 0.46f),
                            fontFamily = FontFamily.Monospace,
                            fontSize = 10.5.sp,
                            lineHeight = 16.sp,
                            textAlign = TextAlign.End,
                            modifier = Modifier.width(numWidth),
                        )
                        Spacer(Modifier.width(6.dp))
                        Text(
                            text = signChar,
                            color = signColor,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.5.sp,
                            lineHeight = 16.sp,
                            fontWeight = FontWeight.SemiBold,
                            modifier = Modifier.width(10.dp),
                        )
                        Text(
                            text = if (styledCode.isEmpty()) AnnotatedString(" ") else styledCode,
                            color = if (line.kind == DiffLineKind.CONTEXT) colors.ink.copy(alpha = 0.85f) else colors.ink,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.5.sp,
                            lineHeight = 16.sp,
                            softWrap = softWrap,
                            modifier = if (softWrap) Modifier.weight(1f) else Modifier,
                        )
                    }
                }
            }
        }

        if (parsed.size > initialMaxLines) {
            HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))
            val toggleText = if (hiddenLinesCount > 0) {
                showMoreLabel?.invoke(hiddenLinesCount) ?: "+$hiddenLinesCount"
            } else {
                showFewerLabel.ifBlank { "−" }
            }
            Box(
                modifier = Modifier
                    .fillMaxWidth()
                    .clickable { showAll = !showAll }
                    .padding(horizontal = 12.dp, vertical = 7.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = toggleText,
                    color = colors.teal,
                    fontSize = 11.5.sp,
                    fontWeight = FontWeight.Medium,
                )
            }
        }

        if (truncated && (truncatedLabel.isNotBlank() || (onOpenFile != null && openFileLabel.isNotBlank()))) {
            HorizontalDivider(thickness = 0.5.dp, color = colors.hairline.copy(alpha = 0.45f))
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .background(colors.warningContainer.copy(alpha = 0.5f))
                    .padding(horizontal = 12.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.SpaceBetween,
            ) {
                if (truncatedLabel.isNotBlank()) {
                    Text(
                        text = truncatedLabel,
                        color = colors.warning,
                        fontSize = 11.sp,
                        modifier = Modifier.weight(1f),
                    )
                }
                if (onOpenFile != null && openFileLabel.isNotBlank()) {
                    Text(
                        text = openFileLabel,
                        color = colors.teal,
                        fontSize = 11.5.sp,
                        fontWeight = FontWeight.Medium,
                        modifier = Modifier
                            .padding(start = 10.dp)
                            .clickable(onClick = onOpenFile),
                    )
                }
            }
        }
    }
}
