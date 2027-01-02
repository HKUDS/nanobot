package ai.nanobot.core.design

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.Animatable
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.LinearEasing
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateMapOf
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.drawBehind
import androidx.compose.ui.draw.scale
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInParent
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntOffset
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlin.math.roundToInt

/**
 * Hardware-accelerated Liquid Glass floating capsule/panel matching WebUI's `.liquid-glass-capsule`
 * (`0kzh/glisse`) & Apple iOS 26 `.glassEffect()`:
 * Real GPU backdrop blur + Snell's-law squircle bezel refraction + vibrancy + Fresnel specular rim.
 */
@Composable
fun GlassSurface(
    modifier: Modifier = Modifier,
    shape: Shape = CircleShape,
    cornerRadiusDp: Dp = 999.dp,
    style: LiquidGlassStyle = LiquidGlassStyle.CAPSULE,
    elevation: Dp = 8.dp,
    fillColor: Color? = null,
    onClick: (() -> Unit)? = null,
    content: @Composable BoxScope.() -> Unit,
) {
    LiquidGlassBox(
        modifier = modifier,
        shape = shape,
        cornerRadiusDp = cornerRadiusDp,
        style = style,
        elevation = elevation,
        tintOverride = fillColor,
        onClick = onClick,
        content = content,
    )
}

/**
 * Borderless calm tonal panel matching WebUI's `.settings-group` (`--radius-panel: 22dp`).
 */
@Composable
fun SurfaceGroup(
    modifier: Modifier = Modifier,
    cornerRadius: Dp = 22.dp,
    bordered: Boolean = false,
    content: @Composable ColumnScope.() -> Unit,
) {
    val colors = NanobotTheme.colors
    val shape = RoundedCornerShape(cornerRadius)
    Column(
        modifier = modifier
            .fillMaxWidth()
            .clip(shape)
            .background(colors.surface)
            .then(
                if (bordered) Modifier.border(0.5.dp, colors.hairline.copy(alpha = if (colors.isDark) 0.34f else 0.65f), shape)
                else Modifier,
            ),
        content = content,
    )
}

@Composable
fun GroupHairline(
    modifier: Modifier = Modifier,
    inset: Dp = 18.dp,
) {
    HorizontalDivider(
        modifier = modifier.padding(horizontal = inset),
        thickness = 0.5.dp,
        color = NanobotTheme.colors.hairline.copy(alpha = 0.55f),
    )
}

/**
 * Bold external section title matching WebUI Settings (`AI`, `功能`, `主题`, `风格`, `阅读`).
 */
@Composable
fun SettingsSectionTitle(
    title: String,
    modifier: Modifier = Modifier,
    trailing: (@Composable () -> Unit)? = null,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp, vertical = 2.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = title,
            color = colors.ink,
            fontSize = 14.5.sp,
            fontWeight = FontWeight.SemiBold,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (trailing != null) trailing()
    }
}

/**
 * Quiet editorial list heading matching WebUI Mission Control (`进行中`, `常规`, `内置 9`).
 */
@Composable
fun SectionHeading(
    title: String,
    modifier: Modifier = Modifier,
    trailingText: String? = null,
    trailing: (@Composable () -> Unit)? = null,
) {
    val colors = NanobotTheme.colors
    Row(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 4.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.SpaceBetween,
    ) {
        Text(
            text = title,
            color = colors.muted,
            fontSize = 12.5.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
        )
        if (trailing != null) {
            trailing()
        } else if (!trailingText.isNullOrBlank()) {
            Text(
                text = trailingText,
                color = colors.muted.copy(alpha = 0.78f),
                fontSize = 12.sp,
            )
        }
    }
}

/**
 * Subtle rounded monochrome icon container (`34×34dp`, `10dp` radius) matching WebUI Settings rows.
 */
@Composable
fun SettingsIconBox(
    icon: ImageVector,
    modifier: Modifier = Modifier,
    tint: Color = NanobotTheme.colors.ink,
    size: Dp = 34.dp,
) {
    val colors = NanobotTheme.colors
    Box(
        modifier = modifier
            .size(size)
            .clip(RoundedCornerShape(10.dp))
            .background(colors.secondary.copy(alpha = if (colors.isDark) 0.75f else 0.85f)),
        contentAlignment = Alignment.Center,
    ) {
        Icon(
            imageVector = icon,
            contentDescription = null,
            tint = tint,
            modifier = Modifier.size(18.dp),
        )
    }
}

/**
 * Pixel-accurate WebUI monochrome toggle switch (`40×23dp` pill):
 * Compact, crisp, tactile — replaces bulky default Material 3 switches everywhere.
 */
@Composable
fun WebSwitch(
    checked: Boolean,
    onCheckedChange: (Boolean) -> Unit,
    modifier: Modifier = Modifier,
    enabled: Boolean = true,
) {
    val colors = NanobotTheme.colors
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    val colorEase = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)

    val trackColor by animateColorAsState(
        targetValue = when {
            checked && colors.isDark -> Color(0xFFF4F4F6)
            checked && !colors.isDark -> Color(0xFF1E1E20)
            !checked && colors.isDark -> Color(0xFF474747)
            else -> Color(0xFFDCDCD9)
        },
        animationSpec = tween(160, easing = colorEase),
        label = "switch_track",
    )
    val thumbColor by animateColorAsState(
        targetValue = when {
            checked && colors.isDark -> Color(0xFF28282A)
            checked && !colors.isDark -> Color(0xFFFFFFFF)
            !checked && colors.isDark -> Color(0xFF2F2F31)
            else -> Color(0xFFFFFFFF)
        },
        animationSpec = tween(160, easing = colorEase),
        label = "switch_thumb",
    )
    val thumbWidth by animateDpAsState(
        targetValue = if (pressed && enabled) 20.5.dp else 18.dp,
        animationSpec = spring(dampingRatio = 0.72f, stiffness = 460f),
        label = "switch_thumb_width",
    )
    val thumbOffset by animateDpAsState(
        targetValue = if (checked) (37.5.dp - thumbWidth) else 2.5.dp,
        animationSpec = spring(dampingRatio = 0.72f, stiffness = 420f),
        label = "switch_offset",
    )
    val pressScale by animateFloatAsState(
        targetValue = if (pressed && enabled) 0.94f else 1f,
        animationSpec = tween(110, easing = FastOutSlowInEasing),
        label = "switch_press_scale",
    )
    val borderCol = if (!checked && colors.isDark) Color(0x28FFFFFF) else Color.Transparent

    Box(
        modifier = modifier
            .scale(pressScale)
            .width(40.dp)
            .height(23.dp)
            .clip(CircleShape)
            .background(trackColor.copy(alpha = if (enabled) 1f else 0.45f))
            .border(0.75.dp, borderCol, CircleShape)
            .clickable(
                enabled = enabled,
                interactionSource = interactionSource,
                indication = null,
            ) { onCheckedChange(!checked) },
        contentAlignment = Alignment.CenterStart,
    ) {
        Box(
            modifier = Modifier
                .offset(x = thumbOffset)
                .width(thumbWidth)
                .height(18.dp)
                .clip(CircleShape)
                .background(thumbColor),
        )
    }
}

/**
 * Clean flat search input matching WebUI mobile (`38dp` height, `10dp` radius, subtle hairline border).
 */
@Composable
fun WebSearchField(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val shape = RoundedCornerShape(10.dp)
    Row(
        modifier = modifier
            .fillMaxWidth()
            .height(40.dp)
            .clip(shape)
            .background(colors.inset.copy(alpha = if (colors.isDark) 0.72f else 0.88f))
            .border(0.5.dp, colors.hairline.copy(alpha = if (colors.isDark) 0.38f else 0.70f), shape)
            .padding(horizontal = 12.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Icon(
            imageVector = Icons.Rounded.Search,
            contentDescription = null,
            tint = colors.muted.copy(alpha = 0.8f),
            modifier = Modifier.size(17.dp),
        )
        Box(modifier = Modifier.weight(1f), contentAlignment = Alignment.CenterStart) {
            if (value.isEmpty()) {
                Text(
                    text = placeholder,
                    color = colors.muted.copy(alpha = 0.75f),
                    fontSize = 13.5.sp,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            BasicTextField(
                value = value,
                onValueChange = onValueChange,
                singleLine = true,
                textStyle = TextStyle(color = colors.ink, fontSize = 13.5.sp),
                cursorBrush = SolidColor(colors.ink),
                modifier = Modifier.fillMaxWidth(),
            )
        }
        if (value.isNotEmpty()) {
            Icon(
                imageVector = Icons.Rounded.Close,
                contentDescription = null,
                tint = colors.muted,
                modifier = Modifier
                    .size(16.dp)
                    .clickable { onValueChange("") },
            )
        }
    }
}

/**
 * Horizontal underlined tab strip matching WebUI's `MissionControlView` project tabs.
 */
@Composable
fun <T> UnderlinedTabStrip(
    tabs: List<Pair<T, String>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
    trailing: (@Composable () -> Unit)? = null,
) {
    val colors = NanobotTheme.colors
    Column(modifier = modifier.fillMaxWidth()) {
        Row(
            modifier = Modifier.fillMaxWidth(),
            verticalAlignment = Alignment.Bottom,
        ) {
            Row(
                modifier = Modifier
                    .weight(1f)
                    .horizontalScroll(rememberScrollState()),
                horizontalArrangement = Arrangement.spacedBy(18.dp),
                verticalAlignment = Alignment.Bottom,
            ) {
                tabs.forEach { (id, label) ->
                    val isSelected = id == selected
                    val textColor by animateColorAsState(
                        targetValue = if (isSelected) colors.ink else colors.muted.copy(alpha = 0.68f),
                        animationSpec = tween(160),
                        label = "tab_text",
                    )
                    val indicatorWidth by animateDpAsState(
                        targetValue = if (isSelected) 24.dp else 0.dp,
                        animationSpec = spring(dampingRatio = 0.76f, stiffness = 480f),
                        label = "tab_indicator",
                    )
                    Column(
                        modifier = Modifier
                            .clickable(
                                interactionSource = remember { MutableInteractionSource() },
                                indication = null,
                            ) { onSelect(id) },
                        horizontalAlignment = Alignment.CenterHorizontally,
                    ) {
                        Text(
                            text = label,
                            color = textColor,
                            fontSize = 13.5.sp,
                            fontWeight = if (isSelected) FontWeight.Medium else FontWeight.Normal,
                            maxLines = 1,
                            modifier = Modifier.padding(bottom = 9.dp),
                        )
                        Box(
                            modifier = Modifier
                                .height(1.5.dp)
                                .width(indicatorWidth)
                                .clip(CircleShape)
                                .background(if (isSelected) colors.ink else Color.Transparent),
                        )
                    }
                }
            }
            if (trailing != null) {
                Box(modifier = Modifier.padding(start = 6.dp, bottom = 3.dp)) {
                    trailing()
                }
            }
        }
        HorizontalDivider(
            thickness = 0.5.dp,
            color = colors.hairline.copy(alpha = 0.65f),
        )
    }
}

/**
 * Crisp rectangular-rounded segmented bar matching WebUI Extensions (`工具 | 技能 | 聊天平台`)
 * with spring-animated sliding active pill indicator (`spring(0.78f, 460f)`).
 */
@Composable
fun <T> SegmentedTrack(
    options: List<Pair<T, String>>,
    selected: T,
    onSelect: (T) -> Unit,
    modifier: Modifier = Modifier,
    compact: Boolean = false,
) {
    val colors = NanobotTheme.colors
    val outerShape = RoundedCornerShape(if (compact) 10.dp else 11.dp)
    val innerShape = RoundedCornerShape(8.dp)
    val pillHeight = if (compact) 28.dp else 33.dp
    val selectedIndex = options.indexOfFirst { it.first == selected }.coerceAtLeast(0)

    if (!compact && options.isNotEmpty()) {
        BoxWithConstraints(
            modifier = modifier
                .fillMaxWidth()
                .clip(outerShape)
                .background(colors.surface)
                .padding(3.dp),
        ) {
            val slotWidth = maxWidth / options.size.coerceAtLeast(1)
            val indicatorOffset by animateDpAsState(
                targetValue = slotWidth * selectedIndex,
                animationSpec = spring(dampingRatio = 0.78f, stiffness = 460f),
                label = "seg_slide",
            )
            Box(
                modifier = Modifier
                    .offset(x = indicatorOffset)
                    .width(slotWidth)
                    .height(pillHeight)
                    .clip(innerShape)
                    .background(colors.glassActivePill),
            )
            Row(
                modifier = Modifier.fillMaxWidth(),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                options.forEach { (value, label) ->
                    val isSelected = value == selected
                    val textColor by animateColorAsState(
                        targetValue = if (isSelected) colors.ink else colors.muted,
                        animationSpec = tween(160),
                        label = "seg_text",
                    )
                    val interactionSource = remember { MutableInteractionSource() }
                    val pressed by interactionSource.collectIsPressedAsState()
                    val pressScale by animateFloatAsState(
                        targetValue = if (pressed) 0.96f else 1f,
                        animationSpec = tween(100),
                        label = "seg_press",
                    )
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .height(pillHeight)
                            .scale(pressScale)
                            .clip(innerShape)
                            .clickable(
                                interactionSource = interactionSource,
                                indication = null,
                            ) { onSelect(value) }
                            .padding(horizontal = 6.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = label,
                            color = textColor,
                            fontSize = 13.sp,
                            fontWeight = if (isSelected) FontWeight.Medium else FontWeight.Normal,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    } else {
        val density = LocalDensity.current
        val bounds = remember { mutableStateMapOf<Int, Pair<Float, Float>>() }
        val activeBounds = bounds[selectedIndex]
        val indicatorX by animateFloatAsState(
            targetValue = activeBounds?.first ?: 0f,
            animationSpec = spring(dampingRatio = 0.78f, stiffness = 460f),
            label = "seg_compact_x",
        )
        val indicatorW by animateFloatAsState(
            targetValue = activeBounds?.second ?: 0f,
            animationSpec = spring(dampingRatio = 0.78f, stiffness = 460f),
            label = "seg_compact_w",
        )

        Box(
            modifier = modifier
                .clip(outerShape)
                .background(colors.surface)
                .padding(3.dp),
        ) {
            if (activeBounds != null && indicatorW > 1f) {
                Box(
                    modifier = Modifier
                        .offset { IntOffset(indicatorX.roundToInt(), 0) }
                        .width(with(density) { indicatorW.toDp() })
                        .height(pillHeight)
                        .clip(innerShape)
                        .background(colors.glassActivePill),
                )
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                options.forEachIndexed { idx, (value, label) ->
                    val isSelected = value == selected
                    val textColor by animateColorAsState(
                        targetValue = if (isSelected) colors.ink else colors.muted,
                        animationSpec = tween(160),
                        label = "seg_compact_text",
                    )
                    val interactionSource = remember { MutableInteractionSource() }
                    val pressed by interactionSource.collectIsPressedAsState()
                    val pressScale by animateFloatAsState(
                        targetValue = if (pressed) 0.95f else 1f,
                        animationSpec = tween(100),
                        label = "seg_compact_press",
                    )
                    Box(
                        modifier = Modifier
                            .padding(horizontal = 2.dp)
                            .height(pillHeight)
                            .onGloballyPositioned { coords ->
                                bounds[idx] = coords.positionInParent().x to coords.size.width.toFloat()
                            }
                            .scale(pressScale)
                            .clip(innerShape)
                            .background(if (isSelected && activeBounds == null) colors.glassActivePill else Color.Transparent)
                            .clickable(
                                interactionSource = interactionSource,
                                indication = null,
                            ) { onSelect(value) }
                            .padding(horizontal = 10.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = label,
                            color = textColor,
                            fontSize = 12.5.sp,
                            fontWeight = if (isSelected) FontWeight.Medium else FontWeight.Normal,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                        )
                    }
                }
            }
        }
    }
}

/**
 * Quiet borderless text/tonal chip matching WebUI Skills/Tools sub-filters (`全部`, `CLI Apps`, `MCP`).
 */
@Composable
fun FilterPill(
    label: String,
    selected: Boolean,
    modifier: Modifier = Modifier,
    count: Int? = null,
    onClick: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val shape = RoundedCornerShape(9.dp)
    val interactionSource = remember { MutableInteractionSource() }
    val pressed by interactionSource.collectIsPressedAsState()
    val pressScale by animateFloatAsState(
        targetValue = if (pressed) 0.95f else 1f,
        animationSpec = tween(100),
        label = "filter_pill_press",
    )
    val bgColor by animateColorAsState(
        targetValue = if (selected) colors.secondary else Color.Transparent,
        animationSpec = tween(160),
        label = "filter_pill_bg",
    )
    val textColor by animateColorAsState(
        targetValue = if (selected) colors.ink else colors.muted,
        animationSpec = tween(160),
        label = "filter_pill_fg",
    )
    Row(
        modifier = modifier
            .scale(pressScale)
            .clip(shape)
            .background(bgColor)
            .clickable(
                interactionSource = interactionSource,
                indication = null,
            ) { onClick() }
            .padding(horizontal = 11.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Text(
            text = label,
            color = textColor,
            fontSize = 13.sp,
            fontWeight = if (selected) FontWeight.Medium else FontWeight.Normal,
            maxLines = 1,
        )
        if (count != null) {
            Text(
                text = "$count",
                color = colors.muted.copy(alpha = 0.72f),
                fontSize = 12.sp,
                maxLines = 1,
            )
        }
    }
}

enum class BadgeTone { NEUTRAL, SUCCESS, WARNING, DANGER, BRAND }

@Composable
fun ToneBadge(
    label: String,
    tone: BadgeTone = BadgeTone.NEUTRAL,
    dot: Boolean = false,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val (bg, fg) = when (tone) {
        BadgeTone.NEUTRAL -> colors.secondary to colors.muted
        BadgeTone.SUCCESS -> colors.successContainer to colors.success
        BadgeTone.WARNING -> colors.warningContainer to colors.warning
        BadgeTone.DANGER -> colors.dangerContainer to colors.danger
        BadgeTone.BRAND -> colors.brand.copy(alpha = 0.14f) to colors.brand
    }
    Row(
        modifier = modifier
            .clip(CircleShape)
            .background(bg)
            .padding(horizontal = 8.dp, vertical = 3.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        if (dot) {
            Box(
                modifier = Modifier
                    .size(6.dp)
                    .clip(CircleShape)
                    .background(fg),
            )
        }
        Text(
            text = label,
            color = fg,
            fontSize = 11.5.sp,
            fontWeight = FontWeight.Medium,
            maxLines = 1,
        )
    }
}

@Composable
fun QuietEmptyState(
    title: String,
    subtitle: String? = null,
    icon: ImageVector? = null,
    modifier: Modifier = Modifier,
    action: (@Composable () -> Unit)? = null,
) {
    val colors = NanobotTheme.colors
    Column(
        modifier = modifier
            .fillMaxWidth()
            .padding(horizontal = 28.dp, vertical = 48.dp),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        if (icon != null) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = colors.muted.copy(alpha = 0.55f),
                modifier = Modifier.size(24.dp),
            )
        }
        Text(
            text = title,
            color = colors.muted,
            fontSize = 14.sp,
            fontWeight = FontWeight.Normal,
        )
        if (!subtitle.isNullOrBlank()) {
            Text(
                text = subtitle,
                color = colors.muted.copy(alpha = 0.72f),
                fontSize = 12.5.sp,
            )
        }
        if (action != null) {
            Spacer(modifier = Modifier.height(6.dp))
            action()
        }
    }
}

// ==================== Shared Toast System ====================

enum class ToastTone { INFO, SUCCESS, ERROR }

data class ToastItem(
    val id: String,
    val message: String,
    val tone: ToastTone = ToastTone.INFO,
    val actionLabel: String? = null,
    val onAction: (() -> Unit)? = null,
    val durationMs: Long = 3600L,
)

/**
 * Shared floating Liquid Glass toast host matching `webui/src/components/ui/toast.tsx`
 * (`toast.css:20,74-110`): pill-shaped (`CircleShape`) `PANEL` glass positioned cleanly below
 * the floating TopBar capsules, with `220ms cubic-bezier(0.22, 1, 0.36, 1)` spring+scale enter,
 * `toast-shadow-sweep` progress shimmer + bottom progress bar on timed toasts, and sticky
 * `PersistentToast` notices.
 */
@Composable
fun ToastHost(
    toast: ToastItem?,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
    persistentNotice: ToastItem? = null,
    onDismissPersistent: (() -> Unit)? = null,
    dismissContentDescription: String? = null,
    topOffset: Dp = 56.dp,
) {
    val enterEase = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)
    val toastEnter = fadeIn(tween(220, easing = enterEase)) +
        slideInVertically(tween(220, easing = enterEase)) { -it / 2 } +
        scaleIn(initialScale = 0.95f, animationSpec = spring(dampingRatio = 0.78f, stiffness = 420f))
    val toastExit = fadeOut(tween(160, easing = FastOutSlowInEasing)) +
        slideOutVertically(tween(160, easing = FastOutSlowInEasing)) { -it / 2 } +
        scaleOut(targetScale = 0.95f, animationSpec = tween(160, easing = FastOutSlowInEasing))

    Column(
        modifier = modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(top = topOffset, start = 16.dp, end = 16.dp)
            .animateContentSize(animationSpec = spring(dampingRatio = 0.80f, stiffness = 380f)),
        horizontalAlignment = Alignment.CenterHorizontally,
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        AnimatedVisibility(
            visible = persistentNotice != null,
            enter = toastEnter,
            exit = toastExit,
        ) {
            val current = persistentNotice ?: return@AnimatedVisibility
            PersistentToast(
                item = current,
                onDismiss = onDismissPersistent,
                dismissContentDescription = dismissContentDescription,
            )
        }

        AnimatedVisibility(
            visible = toast != null,
            enter = toastEnter,
            exit = toastExit,
        ) {
            val current = toast ?: return@AnimatedVisibility
            ToastPillSurface(
                item = current,
                isTimed = true,
                onDismiss = onDismiss,
                dismissContentDescription = dismissContentDescription,
            )
        }
    }
}

@Composable
fun PersistentToast(
    item: ToastItem,
    onDismiss: (() -> Unit)? = null,
    dismissContentDescription: String? = null,
    modifier: Modifier = Modifier,
) {
    ToastPillSurface(
        item = item,
        isTimed = false,
        onDismiss = onDismiss,
        dismissContentDescription = dismissContentDescription,
        modifier = modifier,
    )
}

@Composable
private fun ToastPillSurface(
    item: ToastItem,
    isTimed: Boolean,
    onDismiss: (() -> Unit)?,
    dismissContentDescription: String?,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val dotColor = when (item.tone) {
        ToastTone.INFO -> colors.brand
        ToastTone.SUCCESS -> colors.success
        ToastTone.ERROR -> colors.danger
    }
    val hasAction = !item.actionLabel.isNullOrBlank() && item.onAction != null

    // Exact WebUI `toast-shadow-sweep` linear progress sweep over the toast duration (`toast.css:74-97`)
    val sweepProgress = remember(item.id, isTimed) { Animatable(0f) }
    LaunchedEffect(item.id, isTimed, item.durationMs) {
        if (isTimed && item.durationMs > 0L) {
            sweepProgress.snapTo(0f)
            sweepProgress.animateTo(
                targetValue = 1f,
                animationSpec = tween(
                    durationMillis = item.durationMs.toInt().coerceIn(800, 15_000),
                    easing = LinearEasing,
                ),
            )
        }
    }

    GlassSurface(
        shape = CircleShape,
        cornerRadiusDp = 999.dp,
        style = LiquidGlassStyle.PANEL,
        elevation = 14.dp,
        onClick = if (!hasAction && onDismiss != null) onDismiss else null,
        modifier = modifier.widthIn(max = 420.dp),
    ) {
        Box(
            modifier = Modifier.drawBehind {
                if (isTimed) {
                    val p = sweepProgress.value
                    // 1. Exact WebUI translucent sweep band (`--toast-sweep-width: 2.75rem`, `0.055` ink veil)
                    val bandW = 44.dp.toPx()
                    val x = -bandW + (size.width + bandW * 2f) * p
                    drawRect(
                        brush = Brush.horizontalGradient(
                            colors = listOf(Color.Transparent, colors.ink.copy(alpha = 0.06f)),
                            startX = x,
                            endX = x + bandW,
                        ),
                        topLeft = Offset(x, 0f),
                        size = Size(bandW, size.height),
                    )
                    // 2. Whisper-thin bottom progress hairline shrinking smoothly to 0
                    val remainingW = (size.width * (1f - p)).coerceAtLeast(0f)
                    if (remainingW > 1f) {
                        val barH = 1.5.dp.toPx()
                        drawRect(
                            color = dotColor.copy(alpha = 0.42f),
                            topLeft = Offset(0f, size.height - barH),
                            size = Size(remainingW, barH),
                        )
                    }
                }
            },
        ) {
            Row(
                modifier = Modifier.padding(
                    start = 14.dp,
                    end = if (onDismiss != null) 10.dp else 14.dp,
                    top = 9.dp,
                    bottom = 9.dp,
                ),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(9.dp),
            ) {
                Box(
                    modifier = Modifier
                        .size(7.dp)
                        .clip(CircleShape)
                        .background(dotColor),
                )
                Text(
                    text = item.message,
                    color = colors.ink,
                    fontSize = 13.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 2,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (hasAction) {
                    Box(
                        modifier = Modifier
                            .clip(CircleShape)
                            .background(
                                if (item.tone == ToastTone.ERROR) colors.dangerContainer
                                else colors.secondary.copy(alpha = 0.88f),
                            )
                            .clickable {
                                item.onAction?.invoke()
                            }
                            .padding(horizontal = 10.dp, vertical = 4.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Text(
                            text = item.actionLabel.orEmpty(),
                            color = if (item.tone == ToastTone.ERROR) colors.danger else colors.ink,
                            fontSize = 12.sp,
                            fontWeight = FontWeight.SemiBold,
                            maxLines = 1,
                        )
                    }
                }
                if (onDismiss != null) {
                    Box(
                        modifier = Modifier
                            .size(24.dp)
                            .clip(CircleShape)
                            .clickable { onDismiss() },
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(
                            imageVector = Icons.Rounded.Close,
                            contentDescription = dismissContentDescription,
                            tint = colors.muted,
                            modifier = Modifier.size(14.dp),
                        )
                    }
                }
            }
        }
    }
}
