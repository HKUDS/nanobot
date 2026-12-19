package ai.nanobot.core.design

import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInVertically
import androidx.compose.animation.slideOutVertically
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.interaction.MutableInteractionSource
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
import androidx.compose.runtime.getValue
import androidx.compose.runtime.remember
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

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
                if (bordered) Modifier.border(0.75.dp, colors.hairline.copy(alpha = 0.75f), shape)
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
    val trackColor by animateColorAsState(
        targetValue = when {
            checked && colors.isDark -> Color(0xFFF4F4F6)
            checked && !colors.isDark -> Color(0xFF1E1E20)
            !checked && colors.isDark -> Color(0xFF474747)
            else -> Color(0xFFDCDCD9)
        },
        animationSpec = tween(160),
        label = "switch_track",
    )
    val thumbColor by animateColorAsState(
        targetValue = when {
            checked && colors.isDark -> Color(0xFF28282A)
            checked && !colors.isDark -> Color(0xFFFFFFFF)
            !checked && colors.isDark -> Color(0xFF2F2F31)
            else -> Color(0xFFFFFFFF)
        },
        animationSpec = tween(160),
        label = "switch_thumb",
    )
    val thumbOffset by animateDpAsState(
        targetValue = if (checked) 18.dp else 2.5.dp,
        animationSpec = tween(160),
        label = "switch_offset",
    )
    val borderCol = if (!checked && colors.isDark) Color(0x28FFFFFF) else Color.Transparent

    Box(
        modifier = modifier
            .width(40.dp)
            .height(23.dp)
            .clip(CircleShape)
            .background(trackColor.copy(alpha = if (enabled) 1f else 0.45f))
            .border(0.75.dp, borderCol, CircleShape)
            .clickable(
                enabled = enabled,
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
            ) { onCheckedChange(!checked) },
        contentAlignment = Alignment.CenterStart,
    ) {
        Box(
            modifier = Modifier
                .offset(x = thumbOffset)
                .size(18.dp)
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
            .background(colors.inset.copy(alpha = if (colors.isDark) 0.7f else 0.85f))
            .border(0.75.dp, colors.hairline.copy(alpha = 0.85f), shape)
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
                            color = if (isSelected) colors.ink else colors.muted.copy(alpha = 0.68f),
                            fontSize = 13.5.sp,
                            fontWeight = if (isSelected) FontWeight.Medium else FontWeight.Normal,
                            maxLines = 1,
                            modifier = Modifier.padding(bottom = 9.dp),
                        )
                        Box(
                            modifier = Modifier
                                .height(1.5.dp)
                                .width(if (isSelected) 24.dp else 0.dp)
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
 * Crisp rectangular-rounded segmented bar matching WebUI Extensions (`工具 | 技能 | 聊天平台`).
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
    val innerShape = RoundedCornerShape(if (compact) 8.dp else 8.dp)
    Row(
        modifier = modifier
            .then(if (compact) Modifier else Modifier.fillMaxWidth())
            .clip(outerShape)
            .background(colors.surface)
            .padding(3.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        options.forEach { (value, label) ->
            val isSelected = value == selected
            Box(
                modifier = Modifier
                    .then(if (compact) Modifier.padding(horizontal = 2.dp) else Modifier.weight(1f))
                    .height(if (compact) 28.dp else 33.dp)
                    .clip(innerShape)
                    .background(if (isSelected) colors.glassActivePill else Color.Transparent)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                    ) { onSelect(value) }
                    .padding(horizontal = if (compact) 10.dp else 6.dp),
                contentAlignment = Alignment.Center,
            ) {
                Text(
                    text = label,
                    color = if (isSelected) colors.ink else colors.muted,
                    fontSize = if (compact) 12.5.sp else 13.sp,
                    fontWeight = if (isSelected) FontWeight.Medium else FontWeight.Normal,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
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
    Row(
        modifier = modifier
            .clip(shape)
            .background(if (selected) colors.secondary else Color.Transparent)
            .clickable(
                interactionSource = remember { MutableInteractionSource() },
                indication = null,
            ) { onClick() }
            .padding(horizontal = 11.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(5.dp),
    ) {
        Text(
            text = label,
            color = if (selected) colors.ink else colors.muted,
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
)

@Composable
fun ToastHost(
    toast: ToastItem?,
    onDismiss: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    Box(
        modifier = modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(horizontal = 16.dp, vertical = 10.dp),
        contentAlignment = Alignment.TopCenter,
    ) {
        AnimatedVisibility(
            visible = toast != null,
            enter = fadeIn() + slideInVertically { -it / 2 },
            exit = fadeOut() + slideOutVertically { -it / 2 },
        ) {
            val current = toast ?: return@AnimatedVisibility
            val dotColor = when (current.tone) {
                ToastTone.INFO -> colors.ink
                ToastTone.SUCCESS -> colors.success
                ToastTone.ERROR -> colors.danger
            }
            GlassSurface(
                shape = RoundedCornerShape(16.dp),
                cornerRadiusDp = 16.dp,
                style = LiquidGlassStyle.PANEL,
                elevation = 12.dp,
                onClick = onDismiss,
            ) {
                Row(
                    modifier = Modifier.padding(horizontal = 14.dp, vertical = 10.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    Box(
                        modifier = Modifier
                            .size(7.dp)
                            .clip(CircleShape)
                            .background(dotColor),
                    )
                    Text(
                        text = current.message,
                        color = colors.ink,
                        fontSize = 13.sp,
                        fontWeight = FontWeight.Medium,
                        maxLines = 2,
                        overflow = TextOverflow.Ellipsis,
                        modifier = Modifier.weight(1f, fill = false),
                    )
                    Icon(
                        imageVector = Icons.Rounded.Close,
                        contentDescription = "Dismiss",
                        tint = colors.muted,
                        modifier = Modifier.size(15.dp),
                    )
                }
            }
        }
    }
}
