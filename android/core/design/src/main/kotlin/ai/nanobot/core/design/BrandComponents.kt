package ai.nanobot.core.design

import android.graphics.Bitmap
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
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.asImageBitmap
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter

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

/**
 * WebUI theme backdrop: Paper warm sunlight radial glow or real bundled Sunset artwork.
 */
@Composable
fun ThemeBackdrop(
    modifier: Modifier = Modifier,
    hero: Boolean = false,
) {
    val colors = NanobotTheme.colors
    when (colors.style) {
        ThemeStyle.PLAIN -> Unit
        ThemeStyle.SUNSET -> {
            val resId = if (colors.isDark) R.drawable.bg_sunset_dark else R.drawable.bg_sunset_light
            val alpha = when {
                hero && colors.isDark -> 0.58f
                hero && !colors.isDark -> 0.72f
                colors.isDark -> 0.24f
                else -> 0.30f
            }
            Box(modifier = modifier.fillMaxSize()) {
                Image(
                    painter = painterResource(id = resId),
                    contentDescription = null,
                    contentScale = ContentScale.Crop,
                    modifier = Modifier
                        .fillMaxSize()
                        .alpha(alpha),
                )
                if (hero) {
                    // Match `webui/src/styles/theme-styles.css` mobile hero bottom mask so the
                    // workspace & access meta row below the composer remains crisp over mountains.
                    Canvas(modifier = Modifier.fillMaxSize()) {
                        val fadeH = 124.dp.toPx()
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
            }
        }
        ThemeStyle.PAPER -> {
            Canvas(modifier = modifier.fillMaxSize()) {
                val factor = if (hero) 1f else 0.72f
                // Crisp subtle 14dp dot-grid matching WebUI `--style-paper-base`
                val spacing = 14.dp.toPx()
                val dotR = 0.75.dp.toPx()
                val dotColor = if (colors.isDark) Color(0x16FFFFFF) else Color(0x1650320A)
                var y = spacing / 2f
                while (y < size.height) {
                    var x = spacing / 2f
                    while (x < size.width) {
                        drawCircle(color = dotColor, radius = dotR, center = Offset(x, y))
                        x += spacing
                    }
                    y += spacing
                }
                drawRect(
                    brush = Brush.radialGradient(
                        colors = if (colors.isDark) {
                            listOf(Color(0x38C4804A).copy(alpha = 0.24f * factor), Color.Transparent)
                        } else {
                            listOf(Color(0x88F7D19D).copy(alpha = 0.48f * factor), Color.Transparent)
                        },
                        center = Offset(size.width * 0.94f, size.height * 0.06f),
                        radius = size.maxDimension * 0.68f,
                    ),
                )
                drawRect(
                    brush = Brush.radialGradient(
                        colors = if (colors.isDark) {
                            listOf(Color(0x2883A0C1).copy(alpha = 0.18f * factor), Color.Transparent)
                        } else {
                            listOf(Color(0x55B9C8CB).copy(alpha = 0.34f * factor), Color.Transparent)
                        },
                        center = Offset(size.width * 0.08f, size.height * 0.80f),
                        radius = size.maxDimension * 0.60f,
                    ),
                )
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
                contentDescription = "QR code",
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
