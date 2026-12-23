package ai.nanobot.core.design

import android.graphics.RenderEffect
import android.graphics.RuntimeShader
import android.graphics.Shader
import android.os.Build
import android.util.Log
import androidx.annotation.RequiresApi
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.CubicBezierEasing
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.spring
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.BoxScope
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.draw.drawWithContent
import androidx.compose.ui.draw.shadow
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.Shape
import androidx.compose.ui.graphics.TransformOrigin
import androidx.compose.ui.graphics.asComposeRenderEffect
import androidx.compose.ui.graphics.drawscope.translate
import androidx.compose.ui.graphics.layer.GraphicsLayer
import androidx.compose.ui.graphics.layer.drawLayer
import androidx.compose.ui.graphics.rememberGraphicsLayer
import androidx.compose.ui.layout.onGloballyPositioned
import androidx.compose.ui.layout.positionInRoot
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.IntSize
import androidx.compose.ui.unit.dp
import kotlin.math.ceil

/**
 * Optical tier matching WebUI's `liquid-glass.css` & `0kzh/glisse` (`liquid-glass.ts`)
 * and Apple iOS 26 `.glassEffect()`:
 * - [CAPSULE]: Crystal-clear refractive glass (`3.5–4.5dp` optical blur + Snell's-law
 *   curved bezel lens + `ALONG` Fresnel rim & glow) for floating topbar capsules & orbs.
 * - [PANEL]: Crisp refractive popover glass (`4.0–6.0dp` optical blur + `DIAGONAL` specular rim)
 *   for floating menus (`···`, surface switcher, inline palettes) and toasts.
 * - [SURFACE]: Frosted optical glass (`12–14dp` blur + `DIAGONAL` specular rim, NO wavy bezel
 *   distortion) for the floating bottom composer and automation input bar.
 * - [MODAL]: Deep frosted glass (`22–24dp` blur + `DIAGONAL` specular rim, NO bezel distortion)
 *   for floating modal overlays and sheets.
 */
enum class LiquidGlassStyle { CAPSULE, PANEL, SURFACE, MODAL }

@Stable
class LiquidBackdropState(
    val layer: GraphicsLayer,
) {
    var rootOrigin by mutableStateOf(Offset.Zero)
    var sourceSize by mutableStateOf(IntSize.Zero)
}

@Composable
fun rememberLiquidBackdropState(): LiquidBackdropState {
    val layer = rememberGraphicsLayer()
    return remember(layer) { LiquidBackdropState(layer) }
}

val LocalLiquidBackdrop = staticCompositionLocalOf<LiquidBackdropState?> { null }

/**
 * Full-bleed backdrop + floating glass overlay host.
 * Everything inside [backdrop] (wallpaper + scrollable list/canvas) is recorded live into a single
 * GPU [GraphicsLayer], while siblings inside [overlay] (floating topbar capsules, floating composer,
 * and in-window refractive popovers) sample, blur, saturate, and Snell's-law refract the live scene
 * directly beneath them at 120fps without recursion.
 */
@Composable
fun LiquidBackdropHost(
    modifier: Modifier = Modifier,
    backdrop: @Composable BoxScope.() -> Unit,
    overlay: @Composable BoxScope.() -> Unit,
) {
    val state = rememberLiquidBackdropState()
    CompositionLocalProvider(LocalLiquidBackdrop provides state) {
        Box(modifier = modifier) {
            LiquidBackdropSource(
                state = state,
                modifier = Modifier.fillMaxSize(),
                content = backdrop,
            )
            overlay()
        }
    }
}

@Composable
fun LiquidBackdropSource(
    state: LiquidBackdropState,
    modifier: Modifier = Modifier,
    content: @Composable BoxScope.() -> Unit,
) {
    val canvasColor = NanobotTheme.colors.canvas
    Box(
        modifier = modifier
            .onGloballyPositioned { coords ->
                state.rootOrigin = coords.positionInRoot()
                state.sourceSize = coords.size
            }
            .drawWithContent {
                if (size.width > 0f && size.height > 0f) {
                    state.layer.record {
                        // Always paint opaque theme canvas inside the recorded layer so semi-transparent
                        // backdrops (Sunset hero, Paper dots, or Plain empty margins) never sample
                        // premultiplied transparent black (0,0,0,0) behind light Liquid Glass!
                        drawRect(color = canvasColor)
                        this@drawWithContent.drawContent()
                    }
                    drawLayer(state.layer)
                } else {
                    drawContent()
                }
            },
        content = {
            // Prevent any nested GlassSurface inside the backdrop from recursively sampling its own layer.
            CompositionLocalProvider(LocalLiquidBackdrop provides null) {
                content()
            }
        },
    )
}

/**
 * Hardware-accelerated Android 13+ AGSL GPU Liquid Glass surface implementing WebUI's
 * `0kzh/glisse` optical engine (`liquid-glass.ts` + `liquid-glass.css`) + iOS 26 `.glassEffect()`:
 * - Padded GPU backdrop capture (`padPx`) so Gaussian blur and curved bezel refraction sample
 *   real pixels beyond the element boundary with zero edge-clamp artifacts.
 * - Exact Snell's-law squircle bezel refraction (`n = 1.5`, `bezelDepth = min(min(w,h)*0.34, 28dp)`)
 *   with subtle prismatic RGB dispersion right along the curved perimeter bevel.
 * - Perceptual vibrancy saturation boost (`1.65x`–`1.95x`) + optical brightness gain (`1.02x`–`1.06x`).
 * - Exact `0kzh/glisse` Fresnel specular rim (`1.22dp` rim + `7dp` soft inner glow + `0.5dp` hairline).
 */
@Composable
fun LiquidGlassBox(
    modifier: Modifier = Modifier,
    shape: Shape,
    cornerRadiusDp: Dp,
    style: LiquidGlassStyle = LiquidGlassStyle.CAPSULE,
    elevation: Dp = when (style) {
        LiquidGlassStyle.CAPSULE -> 8.dp
        LiquidGlassStyle.PANEL -> 16.dp
        LiquidGlassStyle.SURFACE -> 10.dp
        LiquidGlassStyle.MODAL -> 20.dp
    },
    tintOverride: Color? = null,
    onClick: (() -> Unit)? = null,
    contentAlignment: Alignment = Alignment.Center,
    content: @Composable BoxScope.() -> Unit,
) {
    val colors = NanobotTheme.colors
    val customBg = LocalCustomBackground.current
    val backdrop = LocalLiquidBackdrop.current
    val density = LocalDensity.current

    var myOrigin by remember { mutableStateOf(Offset.Zero) }
    var mySize by remember { mutableStateOf(IntSize.Zero) }
    val sliceLayer = rememberGraphicsLayer()

    val isCustomWallpaper = colors.style == ThemeStyle.CUSTOM &&
        customBg.isWallpaperMode &&
        !customBg.wallpaperPath.isNullOrBlank()
    val isThemeStyle = colors.style == ThemeStyle.PAPER ||
        colors.style == ThemeStyle.SUNSET ||
        (colors.style == ThemeStyle.CUSTOM && customBg.isTextureMode)

    // Exact optical constants mapped from webui/src/styles/liquid-glass.css & theme-styles.css
    val blurDp = when (style) {
        LiquidGlassStyle.CAPSULE -> if (colors.isDark) 4.5.dp else 3.5.dp
        LiquidGlassStyle.PANEL -> if (colors.isDark) 6.0.dp else 4.0.dp
        LiquidGlassStyle.SURFACE -> if (colors.isDark) 14.0.dp else 12.0.dp
        LiquidGlassStyle.MODAL -> if (colors.isDark) 24.0.dp else 22.0.dp
    }
    val saturation = when (style) {
        LiquidGlassStyle.CAPSULE -> if (colors.isDark) 1.75f else 1.95f
        LiquidGlassStyle.PANEL, LiquidGlassStyle.SURFACE, LiquidGlassStyle.MODAL ->
            if (colors.isDark) 1.65f else 1.85f
    }
    val gain = when (style) {
        LiquidGlassStyle.CAPSULE -> if (colors.isDark) 1.06f else 1.02f
        LiquidGlassStyle.PANEL, LiquidGlassStyle.SURFACE, LiquidGlassStyle.MODAL ->
            if (colors.isDark) 1.04f else 1.02f
    }
    val tint = tintOverride ?: resolveLiquidGlassTint(
        style = style,
        isDark = colors.isDark,
        isCustomWallpaper = isCustomWallpaper,
        isThemeStyle = isThemeStyle,
    )
    val rimShine = when (style) {
        LiquidGlassStyle.CAPSULE -> if (colors.isDark) 0.22f else 0.62f
        LiquidGlassStyle.PANEL -> if (colors.isDark) 0.12f else 0.48f
        LiquidGlassStyle.SURFACE -> if (colors.isDark) 0.12f else 0.44f
        LiquidGlassStyle.MODAL -> if (colors.isDark) 0.10f else 0.40f
    }
    val edgeColor = if (colors.isDark) {
        // Zero outer white wire on dark glass — pure bezel refraction + soft corner Fresnel defines the surface
        Color.Transparent
    } else {
        // Ultra-whisper contact edge only on light panels/surfaces; capsules have zero edge stroke like WebUI alongRim
        Color(0xFF0F172A).copy(alpha = if (style == LiquidGlassStyle.CAPSULE) 0.0f else 0.032f)
    }
    val rimMode = if (style == LiquidGlassStyle.CAPSULE) 0f else 1f
    // Match WebUI liquid-glass.ts: Snell bezel refraction + chromatic dispersion apply ONLY to
    // CAPSULE & PANEL (and only below MAX_REFRACT_AREA = 80_000 dp²); SURFACE/MODAL stay crisp frosted glass.
    val allowsRefraction = style == LiquidGlassStyle.CAPSULE || style == LiquidGlassStyle.PANEL
    val refractMultiplier = when (style) {
        LiquidGlassStyle.CAPSULE -> 1.35f
        LiquidGlassStyle.PANEL -> 1.05f
        LiquidGlassStyle.SURFACE, LiquidGlassStyle.MODAL -> 0f
    }

    val clickMod = if (onClick != null) Modifier.clickable(onClick = onClick) else Modifier
    val canUseAgsl = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && backdrop != null

    // Each LiquidGlassBox owns its own RuntimeShader instance so concurrent uniforms never collide.
    val shaderHolder = remember {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            runCatching { RuntimeShader(LIQUID_GLASS_AGSL) }
                .onFailure { Log.e("LiquidGlass", "AGSL compile failed", it) }
                .getOrNull()
        } else null
    }

    Box(
        modifier = modifier
            .shadow(
                elevation = elevation,
                shape = shape,
                ambientColor = Color.Black.copy(alpha = if (colors.isDark) 0.44f else 0.16f),
                spotColor = Color.Black.copy(alpha = if (colors.isDark) 0.48f else 0.18f),
            )
            .clip(shape)
            .onGloballyPositioned { coords ->
                myOrigin = coords.positionInRoot()
                mySize = coords.size
            }
            .then(
                if (canUseAgsl && shaderHolder != null) {
                    Modifier.drawWithContent {
                        val w = size.width
                        val h = size.height
                        if (w > 1f && h > 1f && backdrop.sourceSize.width > 0 && backdrop.sourceSize.height > 0) {
                            val relX = myOrigin.x - backdrop.rootOrigin.x
                            val relY = myOrigin.y - backdrop.rootOrigin.y

                            val blurPx = with(density) { blurDp.toPx() }.coerceAtLeast(1f)
                            val radiusPx = with(density) { cornerRadiusDp.toPx() }.coerceAtMost(minOf(w, h) * 0.5f)
                            val maxBezelPx = with(density) { 28.dp.toPx() }
                            val bezelPx = minOf(minOf(w, h) * 0.34f, maxBezelPx).coerceAtLeast(2f)
                            val areaDp2 = (w / density.density) * (h / density.density)
                            val effectiveRefractPx = if (allowsRefraction && areaDp2 <= 80_000f) {
                                bezelPx * 0.92f * refractMultiplier
                            } else {
                                0f
                            }
                            // Extra bleed margin around slice so blur + refraction read real pixels outside the element!
                            val padPx = ceil(blurPx * 2.0f + effectiveRefractPx * 0.65f).coerceAtLeast(4f)
                            val sliceW = ceil(w + padPx * 2f).toInt().coerceAtLeast(1)
                            val sliceH = ceil(h + padPx * 2f).toInt().coerceAtLeast(1)

                            sliceLayer.renderEffect = buildLiquidGlassRenderEffect(
                                shader = shaderHolder,
                                width = w,
                                height = h,
                                padPx = padPx,
                                cornerRadius = radiusPx,
                                blurPx = blurPx,
                                rimStyle = rimMode,
                                refractStrength = effectiveRefractPx,
                                bezelWidth = bezelPx,
                                saturation = saturation,
                                gain = gain,
                                tint = tint,
                                rimShine = rimShine,
                                edgeColor = edgeColor,
                                densityPx = density.density,
                            ).asComposeRenderEffect()

                            sliceLayer.record(size = IntSize(sliceW, sliceH)) {
                                translate(left = padPx - relX, top = padPx - relY) {
                                    drawLayer(backdrop.layer)
                                }
                            }
                            translate(left = -padPx, top = -padPx) {
                                drawLayer(sliceLayer)
                            }
                        } else {
                            drawRect(color = tint)
                        }
                        drawContent()
                    }
                } else {
                    // Clean optical fallback for Android 8–12 or overlays outside a LiquidBackdropHost
                    val fallbackAlpha = when (style) {
                        LiquidGlassStyle.CAPSULE -> if (colors.isDark) 0.90f else 0.94f
                        LiquidGlassStyle.PANEL -> if (colors.isDark) 0.94f else 0.96f
                        LiquidGlassStyle.SURFACE -> if (colors.isDark) 0.94f else 0.96f
                        LiquidGlassStyle.MODAL -> if (colors.isDark) 0.96f else 0.98f
                    }
                    val fallbackBg = tintOverride ?: when (style) {
                        LiquidGlassStyle.CAPSULE -> colors.glassFill.copy(alpha = fallbackAlpha)
                        LiquidGlassStyle.PANEL, LiquidGlassStyle.MODAL -> colors.glassPopover.copy(alpha = fallbackAlpha)
                        LiquidGlassStyle.SURFACE -> colors.card.copy(alpha = fallbackAlpha)
                    }
                    Modifier
                        .background(fallbackBg)
                        .border(
                            width = 0.85.dp,
                            brush = Brush.linearGradient(
                                colors = if (colors.isDark) {
                                    listOf(
                                        Color.White.copy(alpha = 0.16f),
                                        Color.White.copy(alpha = 0.04f),
                                        Color.White.copy(alpha = 0.10f),
                                    )
                                } else {
                                    listOf(
                                        Color.White.copy(alpha = 0.88f),
                                        Color(0xFF0F172A).copy(alpha = 0.08f),
                                        Color.White.copy(alpha = 0.70f),
                                    )
                                },
                            ),
                            shape = shape,
                        )
                },
            )
            .then(clickMod),
        contentAlignment = contentAlignment,
        content = {
            // Prevent any nested GlassSurface inside the backdrop from recursively sampling its own layer.
            CompositionLocalProvider(LocalLiquidBackdrop provides null) {
                content()
            }
        },
    )
}

/**
 * In-window Liquid Glass popover anchored inside [LiquidBackdropHost]'s overlay layer.
 * Unlike Compose [androidx.compose.material3.DropdownMenu] (which opens an isolated PopupWindow
 * unable to sample the live backdrop GraphicsLayer), this renders directly in the main window
 * so open menus genuinely blur, saturate, and Snell's-law refract the page behind them!
 */
@Composable
fun LiquidGlassPopoverOverlay(
    expanded: Boolean,
    onDismiss: () -> Unit,
    alignment: Alignment,
    topPadding: Dp,
    horizontalPadding: Dp = 12.dp,
    width: Dp = 224.dp,
    modifier: Modifier = Modifier,
    content: @Composable ColumnScope.() -> Unit,
) {
    val pivotX = when (alignment) {
        Alignment.TopEnd -> 0.92f
        Alignment.TopStart -> 0.08f
        else -> 0.5f
    }
    Box(modifier = modifier.fillMaxSize()) {
        if (expanded) {
            Box(
                modifier = Modifier
                    .fillMaxSize()
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = onDismiss,
                    ),
            )
        }
        val popoverEase = CubicBezierEasing(0.22f, 1f, 0.36f, 1f)
        AnimatedVisibility(
            visible = expanded,
            enter = fadeIn(tween(160, easing = popoverEase)) + scaleIn(
                initialScale = 0.94f,
                transformOrigin = TransformOrigin(pivotX, 0f),
                animationSpec = spring(dampingRatio = 0.78f, stiffness = 520f),
            ),
            exit = fadeOut(tween(120, easing = FastOutSlowInEasing)) + scaleOut(
                targetScale = 0.95f,
                transformOrigin = TransformOrigin(pivotX, 0f),
                animationSpec = tween(120, easing = FastOutSlowInEasing),
            ),
            modifier = Modifier
                .align(alignment)
                .padding(top = topPadding, start = horizontalPadding, end = horizontalPadding),
        ) {
            LiquidGlassBox(
                shape = RoundedCornerShape(18.dp),
                cornerRadiusDp = 18.dp,
                style = LiquidGlassStyle.PANEL,
                elevation = 18.dp,
                modifier = Modifier
                    .width(width)
                    .clickable(
                        interactionSource = remember { MutableInteractionSource() },
                        indication = null,
                        onClick = {},
                    ),
                contentAlignment = Alignment.TopStart,
            ) {
                Column(
                    modifier = Modifier
                        .animateContentSize(animationSpec = tween(200, easing = popoverEase))
                        .padding(vertical = 6.dp),
                    content = content,
                )
            }
        }
    }
}

@RequiresApi(Build.VERSION_CODES.TIRAMISU)
private fun buildLiquidGlassRenderEffect(
    shader: RuntimeShader,
    width: Float,
    height: Float,
    padPx: Float,
    cornerRadius: Float,
    blurPx: Float,
    rimStyle: Float,
    refractStrength: Float,
    bezelWidth: Float,
    saturation: Float,
    gain: Float,
    tint: Color,
    rimShine: Float,
    edgeColor: Color,
    densityPx: Float,
): RenderEffect {
    shader.setFloatUniform("size", width, height)
    shader.setFloatUniform("pad", padPx, padPx)
    shader.setFloatUniform("cornerRadius", cornerRadius)
    shader.setFloatUniform("rimStyle", rimStyle)
    shader.setFloatUniform("refractStrength", refractStrength)
    shader.setFloatUniform("bezelWidth", bezelWidth)
    shader.setFloatUniform("saturation", saturation)
    shader.setFloatUniform("gain", gain)
    shader.setFloatUniform("tintColor", tint.red, tint.green, tint.blue, tint.alpha)
    shader.setFloatUniform("rimShine", rimShine)
    shader.setFloatUniform("edgeColor", edgeColor.red, edgeColor.green, edgeColor.blue, edgeColor.alpha)
    shader.setFloatUniform("density", densityPx)

    val blurEffect = RenderEffect.createBlurEffect(blurPx, blurPx, Shader.TileMode.CLAMP)
    val glassEffect = RenderEffect.createRuntimeShaderEffect(shader, "backdrop")
    return RenderEffect.createChainEffect(glassEffect, blurEffect)
}

/**
 * AGSL GPU shader implementing exact WebUI `0kzh/glisse` + Apple iOS 26 Liquid Glass optics:
 * 1. Exact rounded-rect / capsule signed distance field & outward unit normal in local pill coordinates.
 * 2. Exact Snell's-law squircle bezel refraction (index n = 1.5, matching `BEZEL_SAMPLES` in
 *    `webui/src/lib/liquid-glass.ts`) sampling the padded blurred backdrop so outside pixels bend
 *    smoothly into the curved rim, plus subtle prismatic RGB chromatic dispersion along the bevel.
 * 3. Perceptual vibrancy saturation boost + optical brightness gain (`brightness(gain) saturate(sat)`).
 * 4. Exact `0kzh/glisse` directional Fresnel specular rim (`ALONG` for capsules / `DIAGONAL` for panels)
 *    + soft inner glass rim glow + `0.5dp` perimeter hairline.
 */
private const val LIQUID_GLASS_AGSL = """
uniform shader backdrop;
uniform float2 size;
uniform float2 pad;
uniform float cornerRadius;
uniform float rimStyle;
uniform float refractStrength;
uniform float bezelWidth;
uniform float saturation;
uniform float gain;
uniform float4 tintColor;
uniform float rimShine;
uniform float4 edgeColor;
uniform float density;

half4 main(float2 fragCoord) {
    float2 local = fragCoord - pad;
    float2 halfSize = size * 0.5;
    float r = clamp(cornerRadius, 0.0, min(halfSize.x, halfSize.y));
    float2 p = local - halfSize;
    float2 q = abs(p) - halfSize + float2(r);

    float sx = p.x >= 0.0 ? 1.0 : -1.0;
    float sy = p.y >= 0.0 ? 1.0 : -1.0;

    float dist;
    float2 n;
    if (q.x > 0.0 && q.y > 0.0) {
        float len = max(length(q), 0.0001);
        dist = len - r;
        n = (q / len) * float2(sx, sy);
    } else if (q.x > q.y) {
        dist = q.x - r;
        n = float2(sx, 0.0);
    } else {
        dist = q.y - r;
        n = float2(0.0, sy);
    }

    float depth = max(0.0, -dist);

    // Exact 0kzh/glisse Snell's-law squircle bezel profile (refractive index n = 1.5),
    // active only when refractStrength > 0.01 (CAPSULE / PANEL), skipped on SURFACE / MODAL.
    float2 sliceMax = size + pad * 2.0 - float2(0.5);
    float amount = 0.0;
    float3 bg;
    if (refractStrength > 0.01) {
        float bw = max(bezelWidth, 1.0);
        if (depth < bw) {
            float t = clamp(depth / bw, 0.004, 1.0);
            float u = 1.0 - t;
            float surf = pow(max(0.0002, 1.0 - pow(u, 4.0)), 0.25);
            float incident = atan(pow(u, 3.0) / max(0.001, pow(surf, 3.0)));
            float refracted = asin(clamp(sin(incident) / 1.5, -1.0, 1.0));
            float rawBezel = tan(incident - refracted) * (0.6 + surf);
            amount = clamp(rawBezel / 0.975, 0.0, 1.0);
        }
        float2 disp = -n * (amount * refractStrength);
        // Subtle optical RGB chromatic dispersion along the curved bezel only (iOS 26 jewel rim)
        float2 uvR = clamp(fragCoord + disp * 0.93, float2(0.5), sliceMax);
        float2 uvG = clamp(fragCoord + disp, float2(0.5), sliceMax);
        float2 uvB = clamp(fragCoord + disp * 1.08, float2(0.5), sliceMax);
        bg = float3(
            backdrop.eval(uvR).r,
            backdrop.eval(uvG).g,
            backdrop.eval(uvB).b
        );
    } else {
        bg = backdrop.eval(clamp(fragCoord, float2(0.5), sliceMax)).rgb;
    }

    // Perceptual vibrancy saturation boost + brightness gain
    float luma = dot(bg, float3(0.2126, 0.7152, 0.0722));
    bg = mix(float3(luma), bg, saturation) * gain;

    // Optical internal bevel lensing across the curved bezel (3D glass thickness via refraction & caustic sheen,
    // NOT an outer drawn line!): subtle caustic lift on lit diagonal bevel, faint shadow depth on opposite bevel.
    float diagBias = -(n.x + n.y) * 0.7071; // +1 at top-left corner, -1 at bottom-right, 0 at opposing corners
    float bevelCurve = amount * amount;
    float bevelCaustic = bevelCurve * (0.045 + 0.045 * max(0.0, diagBias)) * (0.65 + rimShine);
    float bevelDepthShade = bevelCurve * 0.035 * max(0.0, -diagBias);
    float3 col = mix(bg, tintColor.rgb, tintColor.a) + float3(bevelCaustic) - float3(bevelDepthShade);

    // Soft diffused Fresnel catch-light (ZERO hard drawn perimeter wire!)
    float softFall = 2.4 * density;
    float glowReach = 8.0 * density;
    float edgeW = 0.35 * density;

    float softSheen = depth < glowReach
        ? (exp(-depth / softFall) * (1.0 - depth / glowReach))
        : 0.0;
    // Ultra-delicate inner specular core that dissolves smoothly over 1.6dp instead of a razor border stroke
    float innerCore = depth < (1.6 * density)
        ? (1.0 - smoothstep(0.0, 1.6 * density, depth)) * 0.42
        : 0.0;
    float opticalBand = max(softSheen * 0.62, innerCore);

    float lightAlpha = 0.0;
    if (rimStyle < 0.5) {
        // Capsule ALONG rim: exact WebUI alongRim facing (|ny|^3) — luminous soft top/bottom bevel,
        // fading completely to zero on left & right curved ends!
        float alongFacing = pow(abs(n.y), 3.0);
        lightAlpha = clamp(rimShine * alongFacing * opticalBand, 0.0, 0.58);
    } else {
        // Panel / Composer diagonal corner Fresnel: exact WebUI |nx + ny| peaks ONLY on the curved
        // top-left and bottom-right corners (1.414) and vanishes smoothly to ZERO at top-right & bottom-left,
        // raised to a higher power so straight edges stay whisper-soft and never look like a drawn outline box!
        float diagFacing = clamp(abs(n.x + n.y) * 0.7071, 0.0, 1.0);
        float cornerSpec = pow(diagFacing, 3.2);
        lightAlpha = clamp(rimShine * cornerSpec * opticalBand, 0.0, 0.44);
    }

    float edgeAlpha = (edgeColor.a > 0.001 && depth < edgeW)
        ? edgeColor.a * (1.0 - depth / edgeW) * (1.0 - lightAlpha)
        : 0.0;
    col = mix(col, edgeColor.rgb, edgeAlpha);
    col = mix(col, float3(1.0), lightAlpha);

    return half4(clamp(col, 0.0, 1.0), 1.0);
}
"""

private fun resolveLiquidGlassTint(
    style: LiquidGlassStyle,
    isDark: Boolean,
    isCustomWallpaper: Boolean,
    isThemeStyle: Boolean,
): Color {
    // 3-tier tint matrix matching webui/src/styles/liquid-glass.css & theme-styles.css:
    // 1. Custom Wallpaper (`data-custom-background="true"`): lower tint alpha so image breathes
    // 2. Theme Styles (`paper` / `sunset` / `custom` texture): elevated SURFACE readability (0.80 / 0.83)
    // 3. Plain: canonical light/dark frosted quartz
    if (isCustomWallpaper) {
        return when (style) {
            LiquidGlassStyle.CAPSULE -> if (isDark) Color(0xFF404040).copy(alpha = 0.42f) else Color.White.copy(alpha = 0.42f)
            LiquidGlassStyle.PANEL -> if (isDark) Color(0xFF383838).copy(alpha = 0.52f) else Color.White.copy(alpha = 0.50f)
            LiquidGlassStyle.SURFACE -> if (isDark) Color(0xFF363636).copy(alpha = 0.58f) else Color.White.copy(alpha = 0.56f)
            LiquidGlassStyle.MODAL -> if (isDark) Color(0xFF303030).copy(alpha = 0.74f) else Color.White.copy(alpha = 0.72f)
        }
    }
    if (isThemeStyle && style == LiquidGlassStyle.SURFACE) {
        return if (isDark) Color(0xFF313133).copy(alpha = 0.83f) else Color.White.copy(alpha = 0.80f)
    }
    return when (style) {
        LiquidGlassStyle.CAPSULE -> if (isDark) Color(0xFF484848).copy(alpha = 0.46f) else Color.White.copy(alpha = 0.50f)
        LiquidGlassStyle.PANEL -> if (isDark) Color(0xFF3E3E3E).copy(alpha = 0.58f) else Color.White.copy(alpha = 0.56f)
        LiquidGlassStyle.SURFACE -> if (isDark) Color(0xFF3C3C3C).copy(alpha = 0.66f) else Color.White.copy(alpha = 0.62f)
        LiquidGlassStyle.MODAL -> if (isDark) Color(0xFF363636).copy(alpha = 0.80f) else Color.White.copy(alpha = 0.78f)
    }
}

/**
 * Live frosted backdrop dock matching `webui/src/styles/thread-composer.css` (`.thread-composer-meta::before`):
 * Renders a GPU-blurred (`14dp`) backdrop slice with a smooth vertical alpha mask (`transparent 0% -> opaque 36%`)
 * and translucent veil (`transparent -> surfaceBg 42% -> modalBg 100%`) behind the composer meta dock so
 * scrolling messages dissolve cleanly into frosted mist.
 */
@Composable
fun LiquidGlassMetaDockScrim(
    modifier: Modifier = Modifier,
    content: @Composable BoxScope.() -> Unit,
) {
    val colors = NanobotTheme.colors
    val customBg = LocalCustomBackground.current
    val backdrop = LocalLiquidBackdrop.current
    val density = LocalDensity.current

    val isCustomWallpaper = colors.style == ThemeStyle.CUSTOM &&
        customBg.isWallpaperMode &&
        !customBg.wallpaperPath.isNullOrBlank()
    val isThemeStyle = colors.style == ThemeStyle.PAPER ||
        colors.style == ThemeStyle.SUNSET ||
        (colors.style == ThemeStyle.CUSTOM && customBg.isTextureMode)

    val surfaceTint = resolveLiquidGlassTint(LiquidGlassStyle.SURFACE, colors.isDark, isCustomWallpaper, isThemeStyle)
    val modalTint = resolveLiquidGlassTint(LiquidGlassStyle.MODAL, colors.isDark, isCustomWallpaper, isThemeStyle)

    var myOrigin by remember { mutableStateOf(Offset.Zero) }
    val sliceLayer = rememberGraphicsLayer()
    val canUseAgsl = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU && backdrop != null
    val shaderHolder = remember {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            runCatching { RuntimeShader(META_DOCK_AGSL) }
                .onFailure { Log.e("LiquidGlass", "Meta dock AGSL compile failed", it) }
                .getOrNull()
        } else null
    }

    Box(
        modifier = modifier
            .clipToBounds()
            .onGloballyPositioned { coords ->
                myOrigin = coords.positionInRoot()
            }
            .then(
                if (canUseAgsl && shaderHolder != null) {
                    Modifier.drawWithContent {
                        val w = size.width
                        val h = size.height
                        if (w > 1f && h > 1f && backdrop.sourceSize.width > 0 && backdrop.sourceSize.height > 0) {
                            val relX = myOrigin.x - backdrop.rootOrigin.x
                            val relY = myOrigin.y - backdrop.rootOrigin.y
                            val blurPx = with(density) { 14.dp.toPx() }.coerceAtLeast(1f)
                            val padPx = ceil(blurPx * 2.0f).coerceAtLeast(4f)
                            val sliceW = ceil(w + padPx * 2f).toInt().coerceAtLeast(1)
                            val sliceH = ceil(h + padPx * 2f).toInt().coerceAtLeast(1)

                            sliceLayer.renderEffect = buildMetaDockRenderEffect(
                                shader = shaderHolder,
                                width = w,
                                height = h,
                                padPx = padPx,
                                blurPx = blurPx,
                                surfaceTint = surfaceTint,
                                modalTint = modalTint,
                            ).asComposeRenderEffect()

                            sliceLayer.record(size = IntSize(sliceW, sliceH)) {
                                translate(left = padPx - relX, top = padPx - relY) {
                                    drawLayer(backdrop.layer)
                                }
                            }
                            translate(left = -padPx, top = -padPx) {
                                drawLayer(sliceLayer)
                            }
                        } else {
                            drawRect(
                                brush = Brush.verticalGradient(
                                    0f to Color.Transparent,
                                    0.42f to surfaceTint,
                                    1f to modalTint,
                                ),
                            )
                        }
                        drawContent()
                    }
                } else {
                    Modifier.background(
                        Brush.verticalGradient(
                            0f to Color.Transparent,
                            0.38f to colors.canvas.copy(alpha = if (colors.style == ThemeStyle.PLAIN) 0.72f else 0.62f),
                            0.78f to colors.canvas.copy(alpha = if (colors.style == ThemeStyle.PLAIN) 0.92f else 0.86f),
                            1f to colors.canvas.copy(alpha = if (colors.style == ThemeStyle.PLAIN) 0.98f else 0.94f),
                        ),
                    )
                },
            ),
        content = content,
    )
}

@RequiresApi(Build.VERSION_CODES.TIRAMISU)
private fun buildMetaDockRenderEffect(
    shader: RuntimeShader,
    width: Float,
    height: Float,
    padPx: Float,
    blurPx: Float,
    surfaceTint: Color,
    modalTint: Color,
): RenderEffect {
    shader.setFloatUniform("size", width, height)
    shader.setFloatUniform("pad", padPx, padPx)
    shader.setFloatUniform("tintSurface", surfaceTint.red, surfaceTint.green, surfaceTint.blue, surfaceTint.alpha)
    shader.setFloatUniform("tintModal", modalTint.red, modalTint.green, modalTint.blue, modalTint.alpha)
    val blurEffect = RenderEffect.createBlurEffect(blurPx, blurPx, Shader.TileMode.CLAMP)
    val dockEffect = RenderEffect.createRuntimeShaderEffect(shader, "backdrop")
    return RenderEffect.createChainEffect(dockEffect, blurEffect)
}

private const val META_DOCK_AGSL = """
uniform shader backdrop;
uniform float2 size;
uniform float2 pad;
uniform float4 tintSurface;
uniform float4 tintModal;

half4 main(float2 fragCoord) {
    float2 local = fragCoord - pad;
    float t = clamp(local.y / max(size.y, 1.0), 0.0, 1.0);
    float maskAlpha = smoothstep(0.0, 0.36, t);
    float2 sliceMax = size + pad * 2.0 - float2(0.5);
    float3 bg = backdrop.eval(clamp(fragCoord, float2(0.5), sliceMax)).rgb;
    float4 veil = t < 0.42
        ? mix(float4(tintSurface.rgb, 0.0), tintSurface, t / 0.42)
        : mix(tintSurface, tintModal, (t - 0.42) / 0.58);
    float3 col = mix(bg, veil.rgb, veil.a);
    return half4(clamp(col, 0.0, 1.0) * maskAlpha, maskAlpha);
}
"""
