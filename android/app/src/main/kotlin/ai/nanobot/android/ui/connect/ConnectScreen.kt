package ai.nanobot.android.ui.connect

import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.ui.scanner.QrScannerOverlay
import ai.nanobot.android.ui.scanner.decodeQrFromImageUri
import ai.nanobot.core.design.*
import ai.nanobot.core.protocol.GatewayProfile
import ai.nanobot.core.protocol.PairingCodec
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.platform.LocalClipboardManager
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.input.PasswordVisualTransformation
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Calm, WebUI-aligned LAN QR Pairing & Gateway Switcher screen:
 * Pure neutral `#303030` dark / `#FFFFFF` light canvas, crisp centered nanobot cat mark,
 * clean `22dp` grouped surface cards, high-contrast neutral primary CTA.
 */
@Composable
fun ConnectScreen(
    uiState: AppUiState,
    vm: AppViewModel,
    allowClose: Boolean,
    onClose: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    val context = LocalContext.current
    val clipboard = LocalClipboardManager.current
    val scope = rememberCoroutineScope()

    var mode by remember { mutableStateOf("qr") } // qr | manual
    var pairingInput by remember(uiState.pendingDeepLinkCode) { mutableStateOf(uiState.pendingDeepLinkCode.orEmpty()) }
    var hostOverride by remember { mutableStateOf("") }
    var showAdvancedOverride by remember { mutableStateOf(false) }

    var manualUrl by remember { mutableStateOf("") }
    var manualSecret by remember { mutableStateOf("") }
    var manualName by remember { mutableStateOf("") }
    var showSecret by remember { mutableStateOf(false) }

    var busy by remember { mutableStateOf(false) }
    var errorText by remember { mutableStateOf<String?>(null) }
    var showCameraScanner by remember { mutableStateOf(false) }

    val parsedPreview = remember(pairingInput) {
        if (pairingInput.isBlank()) null else PairingCodec.decode(pairingInput).getOrNull()
    }

    val galleryLauncher = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) {
            scope.launch {
                val decoded = withContext(Dispatchers.IO) { decodeQrFromImageUri(context, uri) }
                if (decoded != null) {
                    pairingInput = decoded
                    errorText = null
                    busy = true
                    vm.pairWithCode(decoded, hostOverride.ifBlank { null }) { err ->
                        errorText = err
                        busy = false
                    }
                } else {
                    errorText = if (strings.isZh) "未在图片中识别到有效二维码" else "No QR code found in image"
                }
            }
        }
    }

    LiquidBackdropHost(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.canvas),
        backdrop = {
            ThemeBackdrop(hero = false)

            Column(
                modifier = Modifier
                    .fillMaxSize()
                    .statusBarsPadding()
                    .navigationBarsPadding()
                    .imePadding()
                    .verticalScroll(rememberScrollState())
                    .padding(horizontal = 20.dp, vertical = 14.dp),
                verticalArrangement = Arrangement.spacedBy(18.dp),
            ) {
                Spacer(modifier = Modifier.height(if (allowClose) 42.dp else 16.dp))

            // Quiet centered brand hero
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(vertical = 6.dp),
                horizontalAlignment = Alignment.CenterHorizontally,
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                NanobotBrandMark(size = 50.dp)
                Text(
                    text = strings.connectTitle,
                    color = colors.ink,
                    fontSize = 20.sp,
                    fontWeight = FontWeight.SemiBold,
                    textAlign = TextAlign.Center,
                )
                Text(
                    text = strings.connectSubtitle,
                    color = colors.muted,
                    fontSize = 13.5.sp,
                    lineHeight = 19.sp,
                    textAlign = TextAlign.Center,
                    modifier = Modifier.padding(horizontal = 8.dp),
                )
            }

            SegmentedTrack(
                options = listOf("qr" to strings.scanQrTab, "manual" to strings.manualTab),
                selected = mode,
                onSelect = {
                    mode = it
                    errorText = null
                },
            )

            if (mode == "qr") {
                SurfaceGroup(cornerRadius = 22.dp, bordered = true) {
                    Column(
                        modifier = Modifier.padding(18.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        // Primary monochrome WebUI CTA
                        Button(
                            onClick = { showCameraScanner = true },
                            enabled = !busy,
                            shape = CircleShape,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.primaryButton,
                                contentColor = colors.onPrimaryButton,
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(46.dp),
                        ) {
                            Icon(Icons.Rounded.QrCodeScanner, null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(8.dp))
                            Text(strings.openCameraScan, fontSize = 14.5.sp, fontWeight = FontWeight.Medium)
                        }

                        Row(
                            modifier = Modifier.fillMaxWidth(),
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                        ) {
                            SecondaryActionTile(
                                icon = Icons.Outlined.PhotoLibrary,
                                label = strings.pickQrImage,
                                onClick = { galleryLauncher.launch("image/*") },
                                modifier = Modifier.weight(1f),
                            )
                            SecondaryActionTile(
                                icon = Icons.Outlined.ContentPaste,
                                label = strings.pasteCode,
                                onClick = {
                                    val clip = clipboard.getText()?.text?.trim().orEmpty()
                                    if (clip.isNotEmpty()) {
                                        pairingInput = clip
                                        errorText = null
                                    }
                                },
                                modifier = Modifier.weight(1f),
                            )
                        }

                        OutlinedTextField(
                            value = pairingInput,
                            onValueChange = {
                                pairingInput = it
                                errorText = null
                            },
                            placeholder = {
                                Text("nbmp1.…  /  nanobot://pair?code=…", color = colors.muted.copy(alpha = 0.7f), fontSize = 12.5.sp)
                            },
                            textStyle = LocalTextStyle.current.copy(
                                fontFamily = FontFamily.Monospace,
                                fontSize = 12.5.sp,
                                color = colors.ink,
                            ),
                            maxLines = 3,
                            shape = RoundedCornerShape(12.dp),
                            colors = OutlinedTextFieldDefaults.colors(
                                unfocusedBorderColor = colors.hairline,
                                focusedBorderColor = colors.ink.copy(alpha = 0.6f),
                            ),
                            modifier = Modifier.fillMaxWidth(),
                        )

                        AnimatedVisibility(visible = parsedPreview != null) {
                            parsedPreview?.let { p ->
                                Row(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(colors.secondary)
                                        .padding(horizontal = 12.dp, vertical = 10.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                                ) {
                                    Box(
                                        modifier = Modifier
                                            .size(7.dp)
                                            .clip(CircleShape)
                                            .background(colors.success),
                                    )
                                    Column(modifier = Modifier.weight(1f)) {
                                        Text(p.gatewayName.ifBlank { "nanobot" }, color = colors.ink, fontSize = 13.5.sp, fontWeight = FontWeight.Medium)
                                        Text(
                                            p.urls.firstOrNull().orEmpty(),
                                            color = colors.muted,
                                            fontSize = 12.sp,
                                            fontFamily = FontFamily.Monospace,
                                            maxLines = 1,
                                            overflow = TextOverflow.Ellipsis,
                                        )
                                    }
                                }
                            }
                        }

                        Row(
                            modifier = Modifier
                                .clip(RoundedCornerShape(8.dp))
                                .clickable { showAdvancedOverride = !showAdvancedOverride }
                                .padding(vertical = 2.dp),
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(4.dp),
                        ) {
                            Text(strings.lanOverrideHint, color = colors.muted, fontSize = 12.5.sp)
                            Icon(
                                imageVector = if (showAdvancedOverride) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                                contentDescription = null,
                                tint = colors.muted,
                                modifier = Modifier.size(16.dp),
                            )
                        }

                        AnimatedVisibility(visible = showAdvancedOverride) {
                            OutlinedTextField(
                                value = hostOverride,
                                onValueChange = { hostOverride = it },
                                placeholder = { Text("192.168.1.5:18790", color = colors.muted.copy(alpha = 0.7f), fontSize = 13.sp) },
                                singleLine = true,
                                shape = RoundedCornerShape(12.dp),
                                colors = OutlinedTextFieldDefaults.colors(
                                    unfocusedBorderColor = colors.hairline,
                                    focusedBorderColor = colors.ink.copy(alpha = 0.6f),
                                ),
                                modifier = Modifier.fillMaxWidth(),
                            )
                        }

                        if (!errorText.isNullOrBlank()) {
                            Text(errorText.orEmpty(), color = colors.danger, fontSize = 12.5.sp)
                        }

                        if (pairingInput.isNotBlank()) {
                            Button(
                                onClick = {
                                    busy = true
                                    errorText = null
                                    vm.pairWithCode(pairingInput, hostOverride.ifBlank { null }) { err ->
                                        errorText = err
                                        busy = false
                                    }
                                },
                                enabled = !busy,
                                shape = CircleShape,
                                colors = ButtonDefaults.buttonColors(
                                    containerColor = colors.primaryButton,
                                    contentColor = colors.onPrimaryButton,
                                ),
                                modifier = Modifier
                                    .fillMaxWidth()
                                    .height(44.dp),
                            ) {
                                if (busy) {
                                    CircularProgressIndicator(strokeWidth = 2.dp, color = colors.onPrimaryButton, modifier = Modifier.size(16.dp))
                                    Spacer(Modifier.width(8.dp))
                                }
                                Text(strings.pairAndConnect, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                            }
                        }

                        Text(
                            text = strings.qrGuide,
                            color = colors.muted.copy(alpha = 0.8f),
                            fontSize = 12.sp,
                            lineHeight = 17.sp,
                        )
                    }
                }
            } else {
                SurfaceGroup(cornerRadius = 22.dp, bordered = true) {
                    Column(
                        modifier = Modifier.padding(18.dp),
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                    ) {
                        OutlinedTextField(
                            value = manualUrl,
                            onValueChange = {
                                manualUrl = it
                                errorText = null
                            },
                            label = { Text(strings.gatewayAddress, fontSize = 12.5.sp) },
                            singleLine = true,
                            keyboardOptions = KeyboardOptions(keyboardType = KeyboardType.Uri),
                            shape = RoundedCornerShape(12.dp),
                            colors = OutlinedTextFieldDefaults.colors(
                                unfocusedBorderColor = colors.hairline,
                                focusedBorderColor = colors.ink.copy(alpha = 0.6f),
                            ),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        OutlinedTextField(
                            value = manualSecret,
                            onValueChange = {
                                manualSecret = it
                                errorText = null
                            },
                            label = { Text(strings.gatewayPassword, fontSize = 12.5.sp) },
                            singleLine = true,
                            visualTransformation = if (showSecret) VisualTransformation.None else PasswordVisualTransformation(),
                            trailingIcon = {
                                IconButton(onClick = { showSecret = !showSecret }) {
                                    Icon(
                                        if (showSecret) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                        contentDescription = null,
                                        tint = colors.muted,
                                        modifier = Modifier.size(18.dp),
                                    )
                                }
                            },
                            shape = RoundedCornerShape(12.dp),
                            colors = OutlinedTextFieldDefaults.colors(
                                unfocusedBorderColor = colors.hairline,
                                focusedBorderColor = colors.ink.copy(alpha = 0.6f),
                            ),
                            modifier = Modifier.fillMaxWidth(),
                        )
                        OutlinedTextField(
                            value = manualName,
                            onValueChange = { manualName = it },
                            label = { Text(strings.gatewayNameOptional, fontSize = 12.5.sp) },
                            singleLine = true,
                            shape = RoundedCornerShape(12.dp),
                            colors = OutlinedTextFieldDefaults.colors(
                                unfocusedBorderColor = colors.hairline,
                                focusedBorderColor = colors.ink.copy(alpha = 0.6f),
                            ),
                            modifier = Modifier.fillMaxWidth(),
                        )

                        if (!errorText.isNullOrBlank()) {
                            Text(errorText.orEmpty(), color = colors.danger, fontSize = 12.5.sp)
                        }

                        Button(
                            onClick = {
                                busy = true
                                errorText = null
                                vm.connectManual(manualUrl, manualSecret, manualName.ifBlank { null }) { err ->
                                    errorText = err
                                    busy = false
                                }
                            },
                            enabled = !busy && manualUrl.isNotBlank(),
                            shape = CircleShape,
                            colors = ButtonDefaults.buttonColors(
                                containerColor = colors.primaryButton,
                                contentColor = colors.onPrimaryButton,
                            ),
                            modifier = Modifier
                                .fillMaxWidth()
                                .height(46.dp),
                        ) {
                            if (busy) {
                                CircularProgressIndicator(strokeWidth = 2.dp, color = colors.onPrimaryButton, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(8.dp))
                            }
                            Text(strings.pairAndConnect, fontSize = 14.5.sp, fontWeight = FontWeight.Medium)
                        }

                        Text(
                            text = strings.manualGuide,
                            color = colors.muted.copy(alpha = 0.8f),
                            fontSize = 12.sp,
                            lineHeight = 17.sp,
                        )
                    }
                }
            }

            // Saved gateways list
            if (uiState.profiles.isNotEmpty()) {
                SettingsSectionTitle(title = strings.savedGateways)
                SurfaceGroup(cornerRadius = 22.dp) {
                    uiState.profiles.forEachIndexed { idx, profile ->
                        if (idx > 0) GroupHairline()
                        SavedGatewayRow(
                            profile = profile,
                            isActive = profile.id == uiState.activeProfileId,
                            onSelect = { vm.connectToProfile(profile) },
                            onDelete = { vm.removeProfile(profile.id) },
                        )
                    }
                }
            }

            Spacer(modifier = Modifier.height(16.dp))
            }
        },
        overlay = {
            if (allowClose) {
                GlassSurface(
                    shape = CircleShape,
                    cornerRadiusDp = 19.dp,
                    style = LiquidGlassStyle.CAPSULE,
                    elevation = 8.dp,
                    onClick = onClose,
                    modifier = Modifier
                        .align(Alignment.TopEnd)
                        .statusBarsPadding()
                        .padding(horizontal = 16.dp, vertical = 10.dp)
                        .size(38.dp),
                ) {
                    Icon(Icons.Rounded.Close, contentDescription = null, tint = colors.ink, modifier = Modifier.size(18.dp))
                }
            }
        },
    )

    if (showCameraScanner) {
        QrScannerOverlay(
            onClose = { showCameraScanner = false },
            onCodeScanned = { raw ->
                showCameraScanner = false
                pairingInput = raw
                errorText = null
                busy = true
                vm.pairWithCode(raw, hostOverride.ifBlank { null }) { err ->
                    errorText = err
                    busy = false
                }
            },
        )
    }
}

@Composable
private fun SecondaryActionTile(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val shape = RoundedCornerShape(12.dp)
    Row(
        modifier = modifier
            .height(42.dp)
            .clip(shape)
            .background(colors.secondary)
            .border(0.5.dp, colors.hairline.copy(alpha = 0.5f), shape)
            .clickable(onClick = onClick)
            .padding(horizontal = 10.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.Center,
    ) {
        Icon(icon, contentDescription = null, tint = colors.ink.copy(alpha = 0.85f), modifier = Modifier.size(16.dp))
        Spacer(Modifier.width(6.dp))
        Text(label, color = colors.ink, fontSize = 13.sp, maxLines = 1, overflow = TextOverflow.Ellipsis)
    }
}

@Composable
private fun SavedGatewayRow(
    profile: GatewayProfile,
    isActive: Boolean,
    onSelect: () -> Unit,
    onDelete: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current
    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onSelect)
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SettingsIconBox(icon = Icons.Outlined.Dns)
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
                Text(profile.name, color = colors.ink, fontSize = 14.5.sp, fontWeight = FontWeight.Medium)
                if (isActive) {
                    ToneBadge(label = strings.currentBadge, tone = BadgeTone.SUCCESS, dot = true)
                }
            }
            Text(
                profile.baseUrl,
                color = colors.muted,
                fontSize = 12.sp,
                fontFamily = FontFamily.Monospace,
                maxLines = 1,
                overflow = TextOverflow.Ellipsis,
            )
        }
        IconButton(onClick = onDelete, modifier = Modifier.size(34.dp)) {
            Icon(Icons.Outlined.Delete, contentDescription = strings.delete, tint = colors.muted, modifier = Modifier.size(18.dp))
        }
    }
}
