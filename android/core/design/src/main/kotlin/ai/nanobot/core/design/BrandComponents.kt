package ai.nanobot.core.design

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.aspectRatio
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.BiasAlignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.BlurredEdgeTreatment
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.blur
import androidx.compose.ui.draw.clip
import androidx.compose.ui.draw.clipToBounds
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ImageBitmap
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import java.io.File

/**
 * Canonical unclipped nanobot cat mark (`webui/public/brand/nanobot_mark.svg`)
 * with generous viewport padding so ears never clip.
 */
@Composable
fun NanobotBrandMark(
    modifier: Modifier = Modifier,
    size: Dp = 28.dp,
) {
    Image(
        painter = painterResource(id = R.drawable.ic_nanobot_mark),
        contentDescription = null,
        contentScale = ContentScale.Fit,
        modifier = modifier
            .size(width = size, height = size * (754f / 791f)),
    )
}

/**
 * Warm multi-layered radial ambient backdrop mirroring `WarmBackdrop` from the iOS SwiftUI client,
 * used on the Connect / Onboarding screen.
 */
@Composable
fun WarmBackdrop(modifier: Modifier = Modifier) {
    val isDark = NanobotTheme.colors.isDark
    Canvas(modifier = modifier.fillMaxSize()) {
        val base = if (isDark) Color(0xFF191715) else Color(0xFFFFFCF8)
        drawRect(color = base)
        drawRect(
            brush = Brush.radialGradient(
                colors = if (isDark) {
                    listOf(Color(0x554A2E15), Color(0x283A2715), Color.Transparent)
                } else {
                    listOf(Color(0xCCFBD3A0), Color(0x66FDE6C8), Color.Transparent)
                },
                center = Offset(size.width * 0.88f, size.height * 0.14f),
                radius = size.maxDimension * 0.78f,
            ),
        )
        drawRect(
            brush = Brush.radialGradient(
                colors = if (isDark) {
                    listOf(Color(0x4033241A), Color.Transparent)
                } else {
                    listOf(Color(0xAAF7D7B0), Color.Transparent)
                },
                center = Offset(size.width * 0.16f, size.height * 0.85f),
                radius = size.maxDimension * 0.65f,
            ),
        )
    }
}

@Composable
fun rememberLocalImageBitmap(path: String?, version: Long = 0L): ImageBitmap? {
    return remember(path, version) {
        if (path.isNullOrBlank()) null
        else runCatching {
            val file = File(path)
            if (!file.exists()) return@runCatching null
            BitmapFactory.decodeFile(file.absolutePath)?.asImageBitmap()
        }.getOrNull()
    }
}

/**
 * WebUI theme backdrop (`theme-styles.css`, `custom-background.css`, `HeroThemeScene.tsx`):
 * Paper 3-stop base + diagonal sunlight beam + dot-grid on top, bundled Sunset artwork
 * (aligned at 78% 70% focal point with subtle breathing sun halo on hero and soft blur/fade
 * on non-hero threads), or user-selected Custom wallpaper / light+dark texture artwork.
 */
@Composable
fun ThemeBackdrop(
    modifier: Modifier = Modifier,
    hero: Boolean = false,
) {
    val colors = NanobotTheme.colors
    val customBg = LocalCustomBackground.current
    when (colors.style) {
        ThemeStyle.PLAIN -> Unit

        ThemeStyle.CUSTOM -> {
            val activePath = customBg.activePath(colors.isDark)
            val bitmap = rememberLocalImageBitmap(activePath, customBg.version)
            if (bitmap != null) {
                Box(modifier = modifier.fillMaxSize().clipToBounds()) {
                    if (customBg.isTextureMode) {
                        val alpha = when {
                            hero -> 1.0f
                            colors.isDark -> 0.24f
                            else -> 0.30f
                        }
                        Image(
                            bitmap = bitmap,
                            contentDescription = null,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier
                                .fillMaxSize()
                                .alpha(alpha),
                        )
                        if (hero) {
                            Canvas(modifier = Modifier.fillMaxSize()) {
                                val fadeH = 136.dp.toPx()
                                drawRect(
                                    brush = Brush.verticalGradient(
                                        colors = listOf(
                                            Color.Transparent,
                                            colors.canvas.copy(alpha = 0.72f),
                                            colors.canvas,
                                        ),
                                        startY = (size.height - fadeH).coerceAtLeast(0f),
                                        endY = size.height,
                                    ),
                                )
                            }
                        }
                    } else {
                        // Full-bleed Wallpaper mode matching WebUI `--custom-background-blur` & `--custom-background-tint`
                        val blurDp = customBg.blurDp.coerceIn(0, 20).dp
                        val veilAlpha = customBg.fadePercent.coerceIn(0, 100) / 100f
                        Image(
                            bitmap = bitmap,
                            contentDescription = null,
                            contentScale = ContentScale.Crop,
                            modifier = Modifier
                                .fillMaxSize()
                                .then(
                                    if (blurDp > 0.dp) {
                                        Modifier.blur(blurDp, edgeTreatment = BlurredEdgeTreatment.Unbounded)
                                    } else {
                                        Modifier
                                    },
                                ),
                        )
                        if (veilAlpha > 0f) {
                            Box(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .background(colors.canvas.copy(alpha = veilAlpha)),
                            )
                        }
                    }
                }
            }
        }

        ThemeStyle.SUNSET -> {
            val resId = if (colors.isDark) R.drawable.bg_sunset_dark else R.drawable.bg_sunset_light
            // Exact WebUI `theme-sunset-glow-breathe` (16s ease-in-out infinite alternate):
            // scale 0.94 -> 1.07, opacity 0.56 -> 1.0. Read inside draw phase for 0-recomposition 120fps!
            val sunPhaseState = if (hero) {
                val infinite = rememberInfiniteTransition(label = "sunset_hero")
                infinite.animateFloat(
                    initialValue = 0f,
                    targetValue = 1f,
                    animationSpec = infiniteRepeatable(
                        animation = tween(durationMillis = 16_000, easing = FastOutSlowInEasing),
                        repeatMode = RepeatMode.Reverse,
                    ),
                    label = "sunset_glow_breathe",
                )
            } else null

            val artworkAlpha = when {
                hero -> 1.0f
                colors.isDark -> 0.17f
                else -> 0.30f
            }
            Box(modifier = modifier.fillMaxSize().clipToBounds()) {
                Image(
                    painter = painterResource(id = resId),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    // Exact CSS `background-position: 78% 70%` -> BiasAlignment((0.78-0.5)*2, (0.70-0.5)*2)
                    alignment = BiasAlignment(horizontalBias = 0.56f, verticalBias = 0.40f),
                    modifier = Modifier
                        .fillMaxSize()
                        .then(
                            if (!hero) {
                                Modifier.blur(1.dp, edgeTreatment = BlurredEdgeTreatment.Unbounded)
                            } else {
                                Modifier
                            },
                        )
                        .alpha(artworkAlpha),
                )
                if (hero) {
                    Canvas(modifier = Modifier.fillMaxSize()) {
                        val p = sunPhaseState?.value ?: 0.5f
                        val sunScale = 0.94f + 0.13f * p
                        val sunOpacity = 0.56f + 0.44f * p
                        // Exact `--style-sunset-glow` 3-stop sun aura centered at (76%, 69%)
                        val center = Offset(size.width * 0.76f, size.height * 0.69f)
                        val radius = (size.maxDimension * (if (colors.isDark) 0.36f else 0.34f) * sunScale).coerceAtLeast(1f)
                        drawRect(
                            brush = Brush.radialGradient(
                                0f to if (colors.isDark) {
                                    Color(0xFFFFB85E).copy(alpha = 0.30f * sunOpacity)
                                } else {
                                    Color(0xFFFFE8A8).copy(alpha = 0.36f * sunOpacity)
                                },
                                0.44f to if (colors.isDark) {
                                    Color(0xFFEB7C3A).copy(alpha = 0.12f * sunOpacity)
                                } else {
                                    Color(0xFFFFD48C).copy(alpha = 0.14f * sunOpacity)
                                },
                                0.74f to Color.Transparent,
                                center = center,
                                radius = radius,
                            ),
                        )
                        // Mobile hero bottom fade mask so workspace & access meta row stays legible
                        val fadeH = 136.dp.toPx()
                        drawRect(
                            brush = Brush.verticalGradient(
                                colors = listOf(
                                    Color.Transparent,
                                    colors.canvas.copy(alpha = 0.74f),
                                    colors.canvas,
                                ),
                                startY = (size.height - fadeH).coerceAtLeast(0f),
                                endY = size.height,
                            ),
                        )
                    }
                } else {
                    // Non-hero subtle vertical readability fade matching theme-styles.css
                    Canvas(modifier = Modifier.fillMaxSize()) {
                        drawRect(
                            brush = Brush.verticalGradient(
                                colors = listOf(
                                    Color.Transparent,
                                    colors.canvas.copy(alpha = if (colors.isDark) 0.48f else 0.38f),
                                    colors.canvas.copy(alpha = if (colors.isDark) 0.86f else 0.80f),
                                ),
                                startY = size.height * 0.25f,
                                endY = size.height,
                            ),
                        )
                    }
                }
            }
        }

        ThemeStyle.PAPER -> {
            // Exact WebUI dual hero ambient animations (`theme-styles.css:146-160, 352-380`):
            // 1) `theme-paper-beam-drift` (24s ease-in-out alternate)
            // 2) `theme-paper-glow-drift` (16s ease-in-out alternate)
            // Read inside Canvas draw phase for zero recompositions!
            val infinite = if (hero) rememberInfiniteTransition(label = "paper_hero") else null
            val beamPhaseState = infinite?.animateFloat(
                initialValue = 0f,
                targetValue = 1f,
                animationSpec = infiniteRepeatable(
                    animation = tween(durationMillis = 24_000, easing = FastOutSlowInEasing),
                    repeatMode = RepeatMode.Reverse,
                ),
                label = "paper_beam_drift",
            )
            val glowPhaseState = infinite?.animateFloat(
                initialValue = 0f,
                targetValue = 1f,
                animationSpec = infiniteRepeatable(
                    animation = tween(durationMillis = 16_000, easing = FastOutSlowInEasing),
                    repeatMode = RepeatMode.Reverse,
                ),
                label = "paper_glow_drift",
            )
            Canvas(modifier = modifier.fillMaxSize()) {
                val factor = if (hero) 1f else 0.72f
                val bp = beamPhaseState?.value ?: 0.5f
                val gp = glowPhaseState?.value ?: 0.5f
                val beamDx = (-0.045f + 0.093f * bp) * size.width
                val beamDy = (-0.022f + 0.046f * bp) * size.height
                val beamOpacity = if (hero) 0.74f + 0.26f * kotlin.math.sin(bp * Math.PI).toFloat() else 0.72f
                val glowDx = (0.032f - 0.068f * gp) * size.width
                val glowDy = (-0.020f + 0.044f * gp) * size.height
                val glowScale = if (hero) 0.97f + 0.07f * kotlin.math.sin(gp * Math.PI).toFloat() else 1f
                val glowOpacity = if (hero) 0.68f + 0.32f * kotlin.math.sin(gp * Math.PI).toFloat() else 0.72f

                // 1. Exact 3-stop base vertical gradient (`theme-styles.css:6,35`)
                drawRect(
                    brush = Brush.verticalGradient(
                        0f to if (colors.isDark) Color(0xFF24252A) else Color(0xFFF6F4EF),
                        0.55f to if (colors.isDark) Color(0xFF1E2024) else Color(0xFFFBFAF6),
                        1f to if (colors.isDark) Color(0xFF1C1D1E) else Color(0xFFF0EEE9),
                    ),
                )
                // 2. Exact `122deg` multi-band diagonal sunlight beam (`--style-paper-beam`)
                drawRect(
                    brush = Brush.linearGradient(
                        0.40f to Color.Transparent,
                        0.52f to if (colors.isDark) Color(0xFF0F1116).copy(alpha = 0.09f * beamOpacity * factor)
                        else Color(0xFF8D7968).copy(alpha = 0.08f * beamOpacity * factor),
                        0.61f to if (colors.isDark) Color(0xFFFFBE72).copy(alpha = 0.09f * beamOpacity * factor)
                        else Color(0xFFFFF6DF).copy(alpha = 0.62f * beamOpacity * factor),
                        0.68f to if (colors.isDark) Color(0xFF0F1116).copy(alpha = 0.07f * beamOpacity * factor)
                        else Color(0xFF897666).copy(alpha = 0.06f * beamOpacity * factor),
                        0.77f to if (colors.isDark) Color(0xFFFFBE72).copy(alpha = 0.12f * beamOpacity * factor)
                        else Color(0xFFFFF4D8).copy(alpha = 0.68f * beamOpacity * factor),
                        0.88f to Color.Transparent,
                        start = Offset(size.width * 0.92f + beamDx, beamDy),
                        end = Offset(size.width * 0.08f + beamDx, size.height + beamDy),
                    ),
                )
                // 3. Drifting warm corner sunlight glow (`--style-paper-glow`) & cool bounce glow
                drawRect(
                    brush = Brush.radialGradient(
                        colors = if (colors.isDark) {
                            listOf(Color(0xFFC8834B).copy(alpha = 0.22f * glowOpacity * factor), Color.Transparent)
                        } else {
                            listOf(Color(0xFFF7CF96).copy(alpha = 0.46f * glowOpacity * factor), Color.Transparent)
                        },
                        center = Offset(size.width * 0.94f + glowDx, size.height * 0.06f + glowDy),
                        radius = (size.maxDimension * 0.66f * glowScale).coerceAtLeast(1f),
                    ),
                )
                drawRect(
                    brush = Brush.radialGradient(
                        colors = if (colors.isDark) {
                            listOf(Color(0xFF83A0C1).copy(alpha = 0.16f * factor), Color.Transparent)
                        } else {
                            listOf(Color(0xFFB9C8CB).copy(alpha = 0.30f * factor), Color.Transparent)
                        },
                        center = Offset(size.width * 0.06f, size.height * 0.78f),
                        radius = size.maxDimension * 0.58f,
                    ),
                )
                // 4. Crisp 12dp / 0.65dp dot-grid painted ON TOP of gradients matching `--style-paper-base`
                val spacing = 12.dp.toPx()
                val dotR = 0.65.dp.toPx()
                val dotColor = if (colors.isDark) {
                    Color.White.copy(alpha = if (hero) 0.085f else 0.060f)
                } else {
                    Color(0xFF50320A).copy(alpha = if (hero) 0.095f else 0.065f)
                }
                var y = spacing / 2f
                while (y < size.height) {
                    var x = spacing / 2f
                    while (x < size.width) {
                        drawCircle(color = dotColor, radius = dotR, center = Offset(x, y))
                        x += spacing
                    }
                    y += spacing
                }
            }
        }
    }
}

/**
 * Pure-Kotlin offline QR code renderer (ZXing) on a clean high-contrast white plate.
 */
@Composable
fun QrCodeCard(
    content: String,
    modifier: Modifier = Modifier,
    size: Dp = 200.dp,
    contentDescription: String? = null,
) {
    val bitmap = remember(content) { generateQrBitmap(content, 512) }
    if (bitmap != null) {
        Box(
            modifier = modifier
                .size(size)
                .clip(RoundedCornerShape(18.dp))
                .background(Color.White)
                .padding(14.dp),
        ) {
            Image(
                bitmap = bitmap.asImageBitmap(),
                contentDescription = contentDescription,
                contentScale = ContentScale.Fit,
                modifier = Modifier
                    .fillMaxSize()
                    .aspectRatio(1f),
            )
        }
    }
}

private fun generateQrBitmap(content: String, px: Int): Bitmap? = runCatching {
    val hints = mapOf(EncodeHintType.MARGIN to 1)
    val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, px, px, hints)
    val bmp = Bitmap.createBitmap(px, px, Bitmap.Config.ARGB_8888)
    val pixels = IntArray(px * px)
    for (y in 0 until px) {
        val offset = y * px
        for (x in 0 until px) {
            pixels[offset + x] = if (matrix[x, y]) 0xFF18181B.toInt() else 0xFFFFFFFF.toInt()
        }
    }
    bmp.setPixels(pixels, 0, px, 0, 0, px, px)
    bmp
}.getOrNull()
