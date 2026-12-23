package ai.nanobot.android.ui.scanner

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.core.design.GlassSurface
import ai.nanobot.core.design.LiquidGlassStyle
import ai.nanobot.core.design.NanobotTheme
import android.Manifest
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.PhotoLibrary
import androidx.compose.material.icons.outlined.PhotoCamera
import androidx.compose.material.icons.outlined.Settings
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.FlashOff
import androidx.compose.material.icons.rounded.FlashOn
import androidx.compose.material3.Button
import androidx.compose.material3.ButtonDefaults
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.geometry.CornerRadius
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LocalLifecycleOwner
import com.google.zxing.*
import com.google.zxing.common.GlobalHistogramBinarizer
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Real-time CameraX + ZXing QR viewfinder overlay (works offline with zero Play Services dependency).
 * Supports torch toggle, gallery pick shortcut, dark-theme inverted QR fallback, Y-stride/rotation
 * normalization, proper CameraX/Executor teardown, and camera-permission denied recovery.
 */
@Composable
fun QrScannerOverlay(
    onCodeScanned: (String) -> Unit,
    onClose: () -> Unit,
    onPickFromGallery: (() -> Unit)? = null,
) {
    val context = LocalContext.current
    val lifecycleOwner = LocalLifecycleOwner.current
    val strings = LocalStrings.current
    val colors = NanobotTheme.colors

    var hasPermission by remember {
        mutableStateOf(
            ContextCompat.checkSelfPermission(context, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED,
        )
    }
    var permissionRequested by remember { mutableStateOf(false) }

    val permLauncher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        hasPermission = granted
        permissionRequested = true
    }

    LaunchedEffect(Unit) {
        if (!hasPermission) {
            permLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    val handled = remember { AtomicBoolean(false) }
    val analysisExecutor = remember { Executors.newSingleThreadExecutor() }
    var cameraProvider by remember { mutableStateOf<ProcessCameraProvider?>(null) }
    var boundCamera by remember { mutableStateOf<Camera?>(null) }
    var torchEnabled by remember { mutableStateOf(false) }
    val hasFlash = boundCamera?.cameraInfo?.hasFlashUnit() == true

    DisposableEffect(Unit) {
        onDispose {
            runCatching { boundCamera?.cameraControl?.enableTorch(false) }
            runCatching { cameraProvider?.unbindAll() }
            runCatching { analysisExecutor.shutdownNow() }
        }
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(Color.Black),
    ) {
        if (hasPermission) {
            AndroidView(
                factory = { ctx ->
                    val previewView = PreviewView(ctx).apply {
                        scaleType = PreviewView.ScaleType.FILL_CENTER
                    }
                    val cameraProviderFuture = ProcessCameraProvider.getInstance(ctx)
                    cameraProviderFuture.addListener(
                        {
                            runCatching {
                                val provider = cameraProviderFuture.get()
                                cameraProvider = provider
                                val preview = Preview.Builder().build().also {
                                    it.surfaceProvider = previewView.surfaceProvider
                                }
                                val analysis = ImageAnalysis.Builder()
                                    .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                                    .build()
                                    .also { ia ->
                                        ia.setAnalyzer(analysisExecutor) { proxy ->
                                            val decoded = try {
                                                decodeImageProxyQr(proxy)
                                            } finally {
                                                proxy.close()
                                            }
                                            if (decoded != null && handled.compareAndSet(false, true)) {
                                                previewView.post { onCodeScanned(decoded) }
                                            }
                                        }
                                    }
                                provider.unbindAll()
                                boundCamera = provider.bindToLifecycle(
                                    lifecycleOwner,
                                    CameraSelector.DEFAULT_BACK_CAMERA,
                                    preview,
                                    analysis,
                                )
                            }
                        },
                        ContextCompat.getMainExecutor(ctx),
                    )
                    previewView
                },
                modifier = Modifier.fillMaxSize(),
            )

            // Crisp reticle frame
            Canvas(modifier = Modifier.fillMaxSize()) {
                val frameSize = minOf(size.width, size.height) * 0.66f
                val left = (size.width - frameSize) / 2f
                val top = (size.height - frameSize) / 2f
                drawRoundRect(
                    color = colors.brand,
                    topLeft = Offset(left, top),
                    size = Size(frameSize, frameSize),
                    cornerRadius = CornerRadius(24.dp.toPx(), 24.dp.toPx()),
                    style = Stroke(width = 2.5.dp.toPx()),
                )
            }
        } else if (permissionRequested) {
            // Permission-denied rationale + retry / app settings / gallery fallback
            Column(
                modifier = Modifier
                    .align(Alignment.Center)
                    .padding(horizontal = 28.dp)
                    .clip(RoundedCornerShape(22.dp))
                    .background(colors.card)
                    .padding(22.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Icon(
                    imageVector = Icons.Outlined.PhotoCamera,
                    contentDescription = null,
                    tint = colors.muted,
                    modifier = Modifier.size(32.dp),
                )
                Text(
                    text = strings.openCameraScan,
                    color = colors.ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = strings.qrGuide,
                    color = colors.muted,
                    fontSize = 13.5.sp,
                    lineHeight = 19.sp,
                    textAlign = TextAlign.Center,
                )
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    OutlinedButton(
                        onClick = { permLauncher.launch(Manifest.permission.CAMERA) },
                        shape = CircleShape,
                        modifier = Modifier.weight(1f),
                    ) {
                        Text(strings.retry, color = colors.ink, fontSize = 13.sp)
                    }
                    Button(
                        onClick = {
                            runCatching {
                                val intent = Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS).apply {
                                    data = Uri.fromParts("package", context.packageName, null)
                                    addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                                }
                                context.startActivity(intent)
                            }
                        },
                        shape = CircleShape,
                        colors = ButtonDefaults.buttonColors(
                            containerColor = colors.primaryButton,
                            contentColor = colors.onPrimaryButton,
                        ),
                        modifier = Modifier.weight(1f),
                    ) {
                        Icon(Icons.Outlined.Settings, contentDescription = null, modifier = Modifier.size(15.dp))
                        Spacer(Modifier.width(5.dp))
                        Text(strings.settingsTitle, fontSize = 13.sp)
                    }
                }
                if (onPickFromGallery != null) {
                    OutlinedButton(
                        onClick = {
                            onClose()
                            onPickFromGallery()
                        },
                        shape = CircleShape,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.Outlined.PhotoLibrary, contentDescription = null, tint = colors.ink, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(strings.pickQrImage, color = colors.ink, fontSize = 13.sp)
                    }
                }
            }
        }

        // Top overlay controls: Torch + Close
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .statusBarsPadding()
                .padding(16.dp),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            if (hasPermission && hasFlash) {
                GlassSurface(
                    shape = CircleShape,
                    style = LiquidGlassStyle.CAPSULE,
                    onClick = {
                        val next = !torchEnabled
                        torchEnabled = next
                        runCatching { boundCamera?.cameraControl?.enableTorch(next) }
                    },
                    modifier = Modifier.size(42.dp),
                ) {
                    Icon(
                        imageVector = if (torchEnabled) Icons.Rounded.FlashOn else Icons.Rounded.FlashOff,
                        contentDescription = null,
                        tint = if (torchEnabled) colors.brand else Color.White,
                        modifier = Modifier.size(20.dp),
                    )
                }
            } else {
                Spacer(modifier = Modifier.size(42.dp))
            }

            GlassSurface(
                shape = CircleShape,
                style = LiquidGlassStyle.CAPSULE,
                onClick = onClose,
                modifier = Modifier.size(42.dp),
            ) {
                Icon(
                    imageVector = Icons.Rounded.Close,
                    contentDescription = strings.close,
                    tint = Color.White,
                    modifier = Modifier.size(20.dp),
                )
            }
        }

        // Bottom hint + Pick from gallery shortcut
        if (hasPermission) {
            Column(
                modifier = Modifier
                    .align(Alignment.BottomCenter)
                    .navigationBarsPadding()
                    .padding(horizontal = 24.dp, vertical = 34.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                GlassSurface(shape = CircleShape, style = LiquidGlassStyle.CAPSULE) {
                    Text(
                        text = strings.scanQrHint,
                        color = Color.White,
                        fontSize = 13.sp,
                        textAlign = TextAlign.Center,
                        modifier = Modifier.padding(horizontal = 18.dp, vertical = 10.dp),
                    )
                }
                if (onPickFromGallery != null) {
                    GlassSurface(
                        shape = CircleShape,
                        style = LiquidGlassStyle.CAPSULE,
                        onClick = {
                            onClose()
                            onPickFromGallery()
                        },
                    ) {
                        Row(
                            modifier = Modifier.padding(horizontal = 16.dp, vertical = 9.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(7.dp),
                        ) {
                            Icon(
                                imageVector = Icons.Outlined.PhotoLibrary,
                                contentDescription = null,
                                tint = Color.White,
                                modifier = Modifier.size(16.dp),
                            )
                            Text(
                                text = strings.pickQrImage,
                                color = Color.White,
                                fontSize = 13.sp,
                                fontWeight = FontWeight.Medium,
                            )
                        }
                    }
                }
            }
        }
    }
}

private const val MAX_GALLERY_QR_DIMENSION = 1600

/**
 * Safely downsamples gallery images (`inSampleSize` + `ARGB_8888`, avoiding OOM and HARDWARE bitmaps)
 * and decodes both light-theme and inverted dark-theme terminal QR screenshots.
 */
fun decodeQrFromImageUri(context: Context, uri: Uri): String? = runCatching {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    context.contentResolver.openInputStream(uri)?.use { stream ->
        BitmapFactory.decodeStream(stream, null, bounds)
    }
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

    val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
    var sample = 1
    while (maxDim / sample > MAX_GALLERY_QR_DIMENSION) {
        sample *= 2
    }

    val decodeOpts = BitmapFactory.Options().apply {
        inSampleSize = sample
        inPreferredConfig = Bitmap.Config.ARGB_8888
    }
    val bmp = context.contentResolver.openInputStream(uri)?.use { stream ->
        BitmapFactory.decodeStream(stream, null, decodeOpts)
    } ?: return null

    try {
        decodeQrBitmap(bmp)
    } finally {
        bmp.recycle()
    }
}.getOrNull()

private fun decodeQrBitmap(bitmap: Bitmap): String? {
    val w = bitmap.width
    val h = bitmap.height
    if (w <= 0 || h <= 0) return null
    val pixels = IntArray(w * h)
    bitmap.getPixels(pixels, 0, w, 0, 0, w, h)
    val source = RGBLuminanceSource(w, h, pixels)
    return decodeLuminanceSource(source)
}

/**
 * Extracts tightly packed Y-plane respecting `rowStride` and `pixelStride`, rotates according to
 * `proxy.imageInfo.rotationDegrees`, and runs ZXing with normal + inverted binarizers.
 */
private fun decodeImageProxyQr(proxy: ImageProxy): String? {
    val plane = proxy.planes.firstOrNull() ?: return null
    val width = proxy.width
    val height = proxy.height
    if (width <= 0 || height <= 0) return null

    val buffer = plane.buffer
    val rowStride = plane.rowStride
    val pixelStride = plane.pixelStride
    val yData = ByteArray(width * height)

    if (pixelStride == 1 && rowStride == width) {
        val len = minOf(buffer.remaining(), yData.size)
        buffer.get(yData, 0, len)
    } else {
        val rowBuf = ByteArray(rowStride)
        val totalRemaining = buffer.remaining()
        var consumed = 0
        for (y in 0 until height) {
            val toRead = minOf(rowStride, totalRemaining - consumed)
            if (toRead <= 0) break
            buffer.get(rowBuf, 0, toRead)
            consumed += toRead
            if (pixelStride == 1) {
                System.arraycopy(rowBuf, 0, yData, y * width, minOf(width, toRead))
            } else {
                var dst = y * width
                var src = 0
                for (x in 0 until width) {
                    if (src < toRead) yData[dst] = rowBuf[src]
                    dst++
                    src += pixelStride
                }
            }
        }
    }

    val (rotated, outW, outH) = rotateLuminance(yData, width, height, proxy.imageInfo.rotationDegrees)
    val source = PlanarYUVLuminanceSource(
        rotated,
        outW,
        outH,
        0,
        0,
        outW,
        outH,
        false,
    )
    return decodeLuminanceSource(source)
}

private fun rotateLuminance(
    data: ByteArray,
    width: Int,
    height: Int,
    rotationDegrees: Int,
): Triple<ByteArray, Int, Int> {
    val norm = ((rotationDegrees % 360) + 360) % 360
    if (norm == 0) return Triple(data, width, height)
    val out = ByteArray(data.size)
    return when (norm) {
        90 -> {
            for (y in 0 until height) {
                for (x in 0 until width) {
                    out[x * height + (height - 1 - y)] = data[y * width + x]
                }
            }
            Triple(out, height, width)
        }
        180 -> {
            for (y in 0 until height) {
                for (x in 0 until width) {
                    out[(height - 1 - y) * width + (width - 1 - x)] = data[y * width + x]
                }
            }
            Triple(out, width, height)
        }
        270 -> {
            for (y in 0 until height) {
                for (x in 0 until width) {
                    out[(width - 1 - x) * height + y] = data[y * width + x]
                }
            }
            Triple(out, height, width)
        }
        else -> Triple(data, width, height)
    }
}

private fun decodeLuminanceSource(source: LuminanceSource): String? {
    val hints = mapOf(
        DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
        DecodeHintType.TRY_HARDER to true,
    )
    val reader = MultiFormatReader()
    val candidates = listOf(
        BinaryBitmap(HybridBinarizer(source)),
        BinaryBitmap(GlobalHistogramBinarizer(source)),
        BinaryBitmap(HybridBinarizer(source.invert())),
        BinaryBitmap(GlobalHistogramBinarizer(source.invert())),
    )
    for (bitmap in candidates) {
        val result = runCatching { reader.decode(bitmap, hints).text }.getOrNull()
        reader.reset()
        if (!result.isNullOrBlank()) return result
    }
    return null
}
