package ai.nanobot.android.ui.connect

import ai.nanobot.android.i18n.AppStrings
import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.ui.chrome.PopoverActionRow
import ai.nanobot.android.ui.scanner.QrScannerOverlay
import ai.nanobot.android.ui.scanner.decodeQrFromImageUri
import ai.nanobot.core.design.*
import ai.nanobot.core.model.ConnectionStatus
import ai.nanobot.core.protocol.GatewayProfile
import ai.nanobot.core.protocol.PairingCodec
import ai.nanobot.core.protocol.PairingCodecException
import ai.nanobot.core.protocol.PairingErrorCode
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
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * Calm, WebUI-aligned LAN QR Pairing & Multi-Gateway Manager screen:
 * - Drives busy state from `uiState.pairingBusy` (eliminating stuck-busy & deep-link double-redeem).
 * - Displays all candidate LAN URLs & live expiry countdown in pairing code preview.
 * - Provides localized password-help disclosure matching `AuthForm.tsx`.
 * - Full Saved Gateways manager: search (>5 hosts), per-profile status badge, rename, edit/re-pair,
 *   disconnect active gateway, and confirmed forget/remove.
 */
@OptIn(ExperimentalMaterial3Api::class)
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
    var showPasswordHelp by remember { mutableStateOf(false) }

    var errorText by remember { mutableStateOf<String?>(null) }
    var showCameraScanner by remember { mutableStateOf(false) }
    var gatewaySearch by remember { mutableStateOf("") }

    var actionProfile by remember { mutableStateOf<GatewayProfile?>(null) }
    var renameTarget by remember { mutableStateOf<GatewayProfile?>(null) }
    var forgetTarget by remember { mutableStateOf<GatewayProfile?>(null) }

    val busy = uiState.pairingBusy

    val decodeResult = remember(pairingInput) {
        if (pairingInput.isBlank()) null else PairingCodec.decode(pairingInput)
    }
    val parsedPreview = decodeResult?.getOrNull()
    val decodeErrorCode = (decodeResult?.exceptionOrNull() as? PairingCodecException)?.code

    // 1-second ticker while a pairing payload with expiry is visible
    var nowEpochSec by remember { mutableLongStateOf(System.currentTimeMillis() / 1000L) }
    LaunchedEffect(parsedPreview?.expiresAt) {
        if (parsedPreview != null && parsedPreview.expiresAt > 0L) {
            while (true) {
                nowEpochSec = System.currentTimeMillis() / 1000L
                if (parsedPreview.isExpired(nowEpochSec)) break
                delay(1000L)
            }
        }
    }

    val previewExpired = parsedPreview?.isExpired(nowEpochSec) == true
    val previewCandidates = remember(parsedPreview, hostOverride) {
        parsedPreview?.let { PairingCodec.candidateUrls(it, hostOverride.ifBlank { null }) }.orEmpty()
    }

    fun submitPairing(raw: String) {
        if (busy) return
        val check = PairingCodec.decode(raw)
        val payload = check.getOrNull()
        if (payload == null) {
            val code = (check.exceptionOrNull() as? PairingCodecException)?.code ?: PairingErrorCode.UNRECOGNIZED_FORMAT
            errorText = strings.pairingErrorMessage(code)
            return
        }
        if (payload.isExpired()) {
            errorText = strings.pairingErrorMessage(PairingErrorCode.EXPIRED)
            return
        }
        errorText = null
        vm.pairWithCode(
            rawCodeOrUri = raw,
            overrideHost = hostOverride.ifBlank { null },
            onSuccess = {
                errorText = null
                pairingInput = ""
            },
            onError = { err ->
                errorText = normalizeAuthError(err, strings)
            },
        )
    }

    val galleryLauncher = rememberLauncherForActivityResult(ActivityResultContracts.GetContent()) { uri ->
        if (uri != null) {
            scope.launch {
                val decoded = withContext(Dispatchers.IO) { decodeQrFromImageUri(context, uri) }
                if (decoded != null) {
                    pairingInput = decoded
                    submitPairing(decoded)
                } else {
                    errorText = strings.noQrFoundInImage
                }
            }
        }
    }

    val filteredProfiles = remember(uiState.profiles, gatewaySearch) {
        val q = gatewaySearch.trim().lowercase()
        if (q.isEmpty()) uiState.profiles
        else uiState.profiles.filter {
            it.name.lowercase().contains(q) || it.baseUrl.lowercase().contains(q)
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

                // Revoked device alert when returning from a revoked connection
                if (uiState.connectionStatus == ConnectionStatus.REVOKED) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .clip(RoundedCornerShape(14.dp))
                            .background(colors.dangerContainer)
                            .padding(horizontal = 14.dp, vertical = 11.dp),
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                    ) {
                        Icon(
                            imageVector = Icons.Outlined.ErrorOutline,
                            contentDescription = null,
                            tint = colors.danger,
                            modifier = Modifier.size(18.dp),
                        )
                        Text(
                            text = strings.revokedNotice,
                            color = colors.danger,
                            fontSize = 13.sp,
                            lineHeight = 18.sp,
                        )
                    }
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
                    SurfaceGroup(cornerRadius = 22.dp) {
                        Column(
                            modifier = Modifier.padding(18.dp),
                            verticalArrangement = Arrangement.spacedBy(12.dp),
                        ) {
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
                                    enabled = !busy,
                                    onClick = { galleryLauncher.launch("image/*") },
                                    modifier = Modifier.weight(1f),
                                )
                                SecondaryActionTile(
                                    icon = Icons.Outlined.ContentPaste,
                                    label = strings.pasteCode,
                                    enabled = !busy,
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
                                    if (uiState.pendingDeepLinkCode != null) vm.clearPendingDeepLink()
                                },
                                enabled = !busy,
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

                            // Parsed pairing preview: gateway name, ALL candidate LAN URLs, live expiry countdown
                            AnimatedVisibility(visible = parsedPreview != null) {
                                parsedPreview?.let { p ->
                                    Column(
                                        modifier = Modifier
                                            .fillMaxWidth()
                                            .clip(RoundedCornerShape(12.dp))
                                            .background(if (previewExpired) colors.dangerContainer else colors.secondary)
                                            .padding(horizontal = 12.dp, vertical = 10.dp),
                                        verticalArrangement = Arrangement.spacedBy(6.dp),
                                    ) {
                                        Row(
                                            modifier = Modifier.fillMaxWidth(),
                                            verticalAlignment = Alignment.CenterVertically,
                                            horizontalArrangement = Arrangement.spacedBy(8.dp),
                                        ) {
                                            Box(
                                                modifier = Modifier
                                                    .size(7.dp)
                                                    .clip(CircleShape)
                                                    .background(if (previewExpired) colors.danger else colors.success),
                                            )
                                            Text(
                                                text = p.gatewayName.ifBlank { strings.appName },
                                                color = colors.ink,
                                                fontSize = 13.5.sp,
                                                fontWeight = FontWeight.Medium,
                                                modifier = Modifier.weight(1f),
                                            )
                                            if (p.expiresAt > 0L) {
                                                val rem = p.remainingSeconds(nowEpochSec)
                                                val expiryLabel = if (previewExpired) {
                                                    strings.rawText("app.pairing.codeExpired")
                                                } else {
                                                    val dur = if (rem >= 60L) {
                                                        strings.rawText("app.pairing.expiresMinutes", "count" to "${(rem + 59L) / 60L}")
                                                    } else {
                                                        strings.rawText("app.pairing.expiresSeconds", "count" to "$rem")
                                                    }
                                                    strings.rawText("app.pairing.expiresInline", "expires" to dur)
                                                }
                                                Text(
                                                    text = expiryLabel,
                                                    color = if (previewExpired) colors.danger else colors.muted,
                                                    fontSize = 11.5.sp,
                                                    maxLines = 1,
                                                )
                                            }
                                        }
                                        if (previewCandidates.isNotEmpty()) {
                                            Text(
                                                text = strings.rawText("mobileDevices.lanUrls"),
                                                color = colors.muted,
                                                fontSize = 11.sp,
                                            )
                                            previewCandidates.forEach { candidateUrl ->
                                                Text(
                                                    text = candidateUrl,
                                                    color = colors.ink.copy(alpha = 0.85f),
                                                    fontSize = 12.sp,
                                                    fontFamily = FontFamily.Monospace,
                                                    maxLines = 1,
                                                    overflow = TextOverflow.Ellipsis,
                                                )
                                            }
                                        }
                                    }
                                }
                            }

                            // Inline format hint when code is non-blank and invalid
                            if (parsedPreview == null && decodeErrorCode != null && pairingInput.trim().length >= 6 && errorText == null) {
                                Text(
                                    text = strings.pairingErrorMessage(decodeErrorCode),
                                    color = colors.warning,
                                    fontSize = 12.sp,
                                )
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
                                    enabled = !busy,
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

                            if (pairingInput.isNotBlank() || busy) {
                                Button(
                                    onClick = { submitPairing(pairingInput) },
                                    enabled = !busy && pairingInput.isNotBlank() && !previewExpired,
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
                                        Text(strings.connecting, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                                    } else {
                                        Text(strings.pairAndConnect, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                                    }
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
                    SurfaceGroup(cornerRadius = 22.dp) {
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
                                enabled = !busy,
                                label = { Text(strings.gatewayAddress, fontSize = 12.5.sp) },
                                placeholder = { Text("192.168.1.5:18790", color = colors.muted.copy(alpha = 0.65f), fontSize = 13.sp) },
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
                                enabled = !busy,
                                label = { Text(strings.gatewayPassword, fontSize = 12.5.sp) },
                                singleLine = true,
                                visualTransformation = if (showSecret) VisualTransformation.None else PasswordVisualTransformation(),
                                trailingIcon = {
                                    IconButton(onClick = { showSecret = !showSecret }) {
                                        Icon(
                                            imageVector = if (showSecret) Icons.Outlined.VisibilityOff else Icons.Outlined.Visibility,
                                            contentDescription = if (showSecret) strings.rawText("app.auth.hidePassword") else strings.rawText("app.auth.showPassword"),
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
                                enabled = !busy,
                                label = { Text(strings.gatewayNameOptional, fontSize = 12.5.sp) },
                                singleLine = true,
                                shape = RoundedCornerShape(12.dp),
                                colors = OutlinedTextFieldDefaults.colors(
                                    unfocusedBorderColor = colors.hairline,
                                    focusedBorderColor = colors.ink.copy(alpha = 0.6f),
                                ),
                                modifier = Modifier.fillMaxWidth(),
                            )

                            // Localized "Where can I find the password?" disclosure matching AuthForm.tsx
                            Row(
                                modifier = Modifier
                                    .clip(RoundedCornerShape(8.dp))
                                    .clickable { showPasswordHelp = !showPasswordHelp }
                                    .padding(vertical = 2.dp),
                                verticalAlignment = Alignment.CenterVertically,
                                horizontalArrangement = Arrangement.spacedBy(4.dp),
                            ) {
                                Icon(Icons.Outlined.HelpOutline, contentDescription = null, tint = colors.muted, modifier = Modifier.size(15.dp))
                                Text(strings.rawText("app.auth.helpTitle"), color = colors.muted, fontSize = 12.5.sp)
                                Icon(
                                    imageVector = if (showPasswordHelp) Icons.Rounded.ExpandLess else Icons.Rounded.ExpandMore,
                                    contentDescription = null,
                                    tint = colors.muted,
                                    modifier = Modifier.size(16.dp),
                                )
                            }

                            AnimatedVisibility(visible = showPasswordHelp) {
                                Column(
                                    modifier = Modifier
                                        .fillMaxWidth()
                                        .clip(RoundedCornerShape(12.dp))
                                        .background(colors.secondary)
                                        .padding(12.dp),
                                    verticalArrangement = Arrangement.spacedBy(6.dp),
                                ) {
                                    Text(
                                        text = strings.rawText("app.auth.helpLoginLink"),
                                        color = colors.muted,
                                        fontSize = 12.sp,
                                        lineHeight = 17.sp,
                                    )
                                    Text(
                                        text = "nanobot webui --no-open",
                                        color = colors.ink,
                                        fontSize = 12.sp,
                                        fontFamily = FontFamily.Monospace,
                                    )
                                    Text(
                                        text = stripCodeTags(strings.rawText("app.auth.helpConfig")),
                                        color = colors.muted,
                                        fontSize = 12.sp,
                                        lineHeight = 17.sp,
                                    )
                                    Text(
                                        text = "channels.websocket.tokenIssueSecret",
                                        color = colors.ink,
                                        fontSize = 12.sp,
                                        fontFamily = FontFamily.Monospace,
                                    )
                                    Text(
                                        text = stripCodeTags(strings.rawText("app.auth.helpFallback")),
                                        color = colors.muted,
                                        fontSize = 12.sp,
                                        lineHeight = 17.sp,
                                    )
                                }
                            }

                            if (!errorText.isNullOrBlank()) {
                                Text(errorText.orEmpty(), color = colors.danger, fontSize = 12.5.sp)
                            }

                            Button(
                                onClick = {
                                    errorText = null
                                    vm.connectManual(
                                        url = manualUrl,
                                        secret = manualSecret,
                                        name = manualName.ifBlank { null },
                                        onSuccess = {
                                            errorText = null
                                            manualSecret = ""
                                        },
                                        onError = { err ->
                                            errorText = normalizeAuthError(err, strings)
                                        },
                                    )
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
                                    Text(strings.connecting, fontSize = 14.5.sp, fontWeight = FontWeight.Medium)
                                } else {
                                    Text(strings.pairAndConnect, fontSize = 14.5.sp, fontWeight = FontWeight.Medium)
                                }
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

                // Saved gateways list with search (>5 hosts), status badges, rename, edit/re-pair, disconnect & confirmed forget
                if (uiState.profiles.isNotEmpty()) {
                    SettingsSectionTitle(title = strings.savedGateways)
                    if (uiState.profiles.size > 5) {
                        WebSearchField(
                            value = gatewaySearch,
                            onValueChange = { gatewaySearch = it },
                            placeholder = strings.rawText("remote.searchHosts"),
                        )
                    }
                    SurfaceGroup(cornerRadius = 22.dp) {
                        if (filteredProfiles.isEmpty()) {
                            QuietEmptyState(title = strings.noMatches)
                        } else {
                            filteredProfiles.forEachIndexed { idx, profile ->
                                if (idx > 0) GroupHairline()
                                SavedGatewayRow(
                                    profile = profile,
                                    isActive = profile.id == uiState.activeProfileId,
                                    connectionStatus = uiState.connectionStatus,
                                    onSelect = { vm.connectToProfile(profile) },
                                    onMore = { actionProfile = profile },
                                )
                            }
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
                    Icon(Icons.Rounded.Close, contentDescription = strings.close, tint = colors.ink, modifier = Modifier.size(18.dp))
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
                submitPairing(raw)
            },
            onPickFromGallery = { galleryLauncher.launch("image/*") },
        )
    }

    // Per-gateway actions sheet (Rename / Edit or Re-pair / Disconnect / Forget)
    actionProfile?.let { profile ->
        val isActive = profile.id == uiState.activeProfileId
        ModalBottomSheet(
            onDismissRequest = { actionProfile = null },
            containerColor = colors.card,
            shape = RoundedCornerShape(topStart = 24.dp, topEnd = 24.dp),
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 16.dp)
                    .padding(bottom = 28.dp),
                verticalArrangement = Arrangement.spacedBy(2.dp),
            ) {
                Column(modifier = Modifier.padding(horizontal = 12.dp, vertical = 8.dp)) {
                    Text(
                        text = profile.name,
                        color = colors.ink,
                        fontSize = 15.5.sp,
                        fontWeight = FontWeight.SemiBold,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                    Text(
                        text = profile.baseUrl,
                        color = colors.muted,
                        fontSize = 12.sp,
                        fontFamily = FontFamily.Monospace,
                        maxLines = 1,
                        overflow = TextOverflow.Ellipsis,
                    )
                }
                PopoverActionRow(
                    icon = Icons.Outlined.Edit,
                    label = strings.renameHost,
                    onClick = {
                        renameTarget = profile
                        actionProfile = null
                    },
                )
                PopoverActionRow(
                    icon = if (profile.authKind == GatewayProfile.AuthKind.DEVICE) Icons.Rounded.QrCodeScanner else Icons.Outlined.Tune,
                    label = if (profile.authKind == GatewayProfile.AuthKind.DEVICE) strings.scanQrTab else strings.rawText("remote.edit"),
                    onClick = {
                        if (profile.authKind == GatewayProfile.AuthKind.DEVICE) {
                            mode = "qr"
                            hostOverride = profile.baseUrl
                            showAdvancedOverride = true
                        } else {
                            mode = "manual"
                            manualUrl = profile.baseUrl
                            manualName = profile.name
                            manualSecret = profile.secret.orEmpty()
                        }
                        errorText = null
                        actionProfile = null
                    },
                )
                if (isActive && uiState.connectionStatus != ConnectionStatus.IDLE) {
                    PopoverActionRow(
                        icon = Icons.Outlined.LinkOff,
                        label = strings.disconnectHost,
                        onClick = {
                            vm.disconnectActiveGateway()
                            actionProfile = null
                        },
                    )
                }
                HorizontalDivider(modifier = Modifier.padding(vertical = 4.dp), thickness = 0.5.dp, color = colors.hairline)
                Row(
                    modifier = Modifier
                        .fillMaxWidth()
                        .clip(RoundedCornerShape(10.dp))
                        .clickable {
                            forgetTarget = profile
                            actionProfile = null
                        }
                        .padding(horizontal = 12.dp, vertical = 11.dp),
                    verticalAlignment = Alignment.CenterVertically,
                    horizontalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    Icon(Icons.Outlined.Delete, null, tint = colors.danger, modifier = Modifier.size(18.dp))
                    Text(strings.forgetHost, color = colors.danger, fontSize = 14.sp, fontWeight = FontWeight.Medium)
                }
            }
        }
    }

    // Rename gateway dialog
    renameTarget?.let { profile ->
        var newName by remember(profile.id) { mutableStateOf(profile.name) }
        AlertDialog(
            onDismissRequest = { renameTarget = null },
            containerColor = colors.card,
            title = {
                Text(strings.rawText("remote.rename.title"), color = colors.ink, fontSize = 16.sp, fontWeight = FontWeight.SemiBold)
            },
            text = {
                Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                    Text(strings.rawText("remote.rename.hint"), color = colors.muted, fontSize = 13.sp)
                    OutlinedTextField(
                        value = newName,
                        onValueChange = { newName = it },
                        label = { Text(strings.rawText("remote.rename.name")) },
                        singleLine = true,
                        shape = RoundedCornerShape(12.dp),
                        modifier = Modifier.fillMaxWidth(),
                    )
                }
            },
            confirmButton = {
                TextButton(
                    enabled = newName.isNotBlank(),
                    onClick = {
                        vm.renameProfile(profile.id, newName)
                        renameTarget = null
                    },
                ) {
                    Text(strings.save, color = colors.ink)
                }
            },
            dismissButton = {
                TextButton(onClick = { renameTarget = null }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }

    // Forget / Delete gateway confirmation dialog
    forgetTarget?.let { profile ->
        AlertDialog(
            onDismissRequest = { forgetTarget = null },
            containerColor = colors.card,
            title = {
                Text(
                    text = strings.rawText("remote.forgetTitle", "name" to profile.name),
                    color = colors.ink,
                    fontSize = 16.sp,
                    fontWeight = FontWeight.SemiBold,
                )
            },
            text = {
                Text(
                    text = strings.rawText("remote.forgetDescription"),
                    color = colors.muted,
                    fontSize = 13.5.sp,
                    lineHeight = 19.sp,
                )
            },
            confirmButton = {
                TextButton(onClick = {
                    vm.removeProfile(profile.id)
                    forgetTarget = null
                }) {
                    Text(strings.forgetHost, color = colors.danger)
                }
            },
            dismissButton = {
                TextButton(onClick = { forgetTarget = null }) {
                    Text(strings.cancel, color = colors.muted)
                }
            },
        )
    }
}

private fun normalizeAuthError(raw: String, strings: AppStrings): String {
    val lower = raw.lowercase()
    return when {
        lower.contains("401") || lower.contains("unauthorized") || lower.contains("invalid password") ->
            strings.rawText("app.auth.invalid")
        lower.contains("localhost-only") || lower.contains("auth required") || lower.contains("token") ->
            strings.authRequiredError
        else -> raw
    }
}

private fun stripCodeTags(raw: String): String =
    raw.replace("<code>", "").replace("</code>", "")

@Composable
private fun SecondaryActionTile(
    icon: androidx.compose.ui.graphics.vector.ImageVector,
    label: String,
    enabled: Boolean = true,
    onClick: () -> Unit,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val shape = RoundedCornerShape(12.dp)
    Row(
        modifier = modifier
            .height(42.dp)
            .clip(shape)
            .background(colors.secondary.copy(alpha = if (enabled) 1f else 0.5f))
            .border(0.5.dp, colors.hairline.copy(alpha = 0.5f), shape)
            .clickable(enabled = enabled, onClick = onClick)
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
    connectionStatus: ConnectionStatus,
    onSelect: () -> Unit,
    onMore: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current

    val (badgeLabel, badgeTone) = when {
        !isActive -> null to BadgeTone.NEUTRAL
        connectionStatus == ConnectionStatus.OPEN -> strings.connected to BadgeTone.SUCCESS
        connectionStatus == ConnectionStatus.CONNECTING || connectionStatus == ConnectionStatus.RECONNECTING ->
            strings.reconnecting to BadgeTone.WARNING
        connectionStatus == ConnectionStatus.REVOKED -> strings.revoked to BadgeTone.DANGER
        connectionStatus == ConnectionStatus.OFFLINE -> strings.offline to BadgeTone.DANGER
        else -> strings.currentBadge to BadgeTone.NEUTRAL
    }

    Row(
        modifier = Modifier
            .fillMaxWidth()
            .clickable(onClick = onSelect)
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalAlignment = Alignment.CenterVertically,
        horizontalArrangement = Arrangement.spacedBy(12.dp),
    ) {
        SettingsIconBox(icon = Icons.Outlined.Dns)
        Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(3.dp)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = profile.name,
                    color = colors.ink,
                    fontSize = 14.5.sp,
                    fontWeight = FontWeight.Medium,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (badgeLabel != null) {
                    ToneBadge(label = badgeLabel, tone = badgeTone, dot = true)
                }
            }
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(6.dp)) {
                Text(
                    text = profile.baseUrl,
                    color = colors.muted,
                    fontSize = 12.sp,
                    fontFamily = FontFamily.Monospace,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.weight(1f, fill = false),
                )
                if (profile.authKind == GatewayProfile.AuthKind.DEVICE) {
                    Text(
                        text = strings.lanBadge,
                        color = colors.muted.copy(alpha = 0.72f),
                        fontSize = 10.5.sp,
                        fontWeight = FontWeight.Medium,
                    )
                }
            }
        }
        IconButton(onClick = onMore, modifier = Modifier.size(34.dp)) {
            Icon(Icons.Rounded.MoreVert, contentDescription = strings.moreActions, tint = colors.muted, modifier = Modifier.size(18.dp))
        }
    }
}
