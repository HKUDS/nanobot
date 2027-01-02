package ai.nanobot.android

import ai.nanobot.android.i18n.AppStrings
import ai.nanobot.android.i18n.LocalStrings
import ai.nanobot.android.i18n.ProvideStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.state.OverlaySurface
import ai.nanobot.android.state.RootTab
import ai.nanobot.android.state.ToastMessage
import ai.nanobot.android.state.TurnNotificationSignal
import ai.nanobot.android.ui.apps.AppsHubScreen
import ai.nanobot.android.ui.automations.AutomationsScreen
import ai.nanobot.android.ui.chat.ChatScreen
import ai.nanobot.android.ui.chrome.ActiveDialoguesSheet
import ai.nanobot.android.ui.chrome.GlobalSearchSheet
import ai.nanobot.android.ui.connect.ConnectScreen
import ai.nanobot.android.ui.settings.SettingsScreen
import ai.nanobot.android.ui.topics.TopicsScreen
import ai.nanobot.core.design.*
import ai.nanobot.core.protocol.HostCompatibilityStatus
import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.BackHandler
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.activity.viewModels
import androidx.compose.animation.Crossfade
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.*
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle

class MainActivity : ComponentActivity() {
    private val vm: AppViewModel by viewModels()

    private val notifyPermissionLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission(),
    ) { granted ->
        if (granted) {
            sendLocalTestNotification()
        } else {
            val strings = currentStrings()
            vm.showToast(strings.notifyOpenSettings, ToastTone.INFO)
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        ensureNotificationChannels()
        handleIntentDeepLink(intent)

        setContent {
            val uiState by vm.state.collectAsStateWithLifecycle()
            val prefs = uiState.preferences

            val themeMode = when (prefs.themeMode) {
                "light" -> ThemeMode.LIGHT
                "dark" -> ThemeMode.DARK
                else -> ThemeMode.SYSTEM
            }
            val themeStyle = when (prefs.themeStyle) {
                "paper" -> ThemeStyle.PAPER
                "sunset" -> ThemeStyle.SUNSET
                "custom" -> ThemeStyle.CUSTOM
                else -> ThemeStyle.PLAIN
            }
            val customBg = remember(
                prefs.customBackgroundMode,
                prefs.customWallpaperPath,
                prefs.customTextureLightPath,
                prefs.customTextureDarkPath,
                prefs.customWallpaperBlur,
                prefs.customWallpaperFade,
                prefs.customBackgroundVersion,
            ) {
                CustomBackgroundConfig(
                    mode = prefs.customBackgroundMode,
                    wallpaperPath = prefs.customWallpaperPath,
                    textureLightPath = prefs.customTextureLightPath,
                    textureDarkPath = prefs.customTextureDarkPath,
                    blurDp = prefs.customWallpaperBlur,
                    fadePercent = prefs.customWallpaperFade,
                    version = prefs.customBackgroundVersion,
                )
            }
            val readingSize = when (prefs.readingSize) {
                "small" -> ReadingSize.SMALL
                "large" -> ReadingSize.LARGE
                "custom" -> ReadingSize.CUSTOM
                else -> ReadingSize.STANDARD
            }

            // Observe turn-completion / recovery notification signals from AppViewModel
            LaunchedEffect(vm) {
                vm.notificationSignals.collect { signal ->
                    postTurnNotification(signal)
                }
            }

            ProvideStrings(localePref = prefs.locale) {
                NanobotTheme(
                    mode = themeMode,
                    style = themeStyle,
                    readingSize = readingSize,
                    customBackground = customBg,
                    customReadingSp = prefs.customReadingTextSize,
                    brandLogos = prefs.brandLogos,
                ) {
                    val isDark = NanobotTheme.colors.isDark
                    LaunchedEffect(isDark) {
                        enableEdgeToEdge(
                            statusBarStyle = if (isDark) {
                                SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
                            } else {
                                SystemBarStyle.light(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT)
                            },
                            navigationBarStyle = if (isDark) {
                                SystemBarStyle.dark(android.graphics.Color.TRANSPARENT)
                            } else {
                                SystemBarStyle.light(android.graphics.Color.TRANSPARENT, android.graphics.Color.TRANSPARENT)
                            },
                        )
                    }

                    NanobotRootShell(
                        uiState = uiState,
                        vm = vm,
                        onSendTestNotification = { triggerTestNotification() },
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        handleIntentDeepLink(intent)
    }

    override fun onStart() {
        super.onStart()
        vm.onAppForeground()
    }

    override fun onStop() {
        super.onStop()
        vm.onAppBackground()
    }

    private fun currentStrings(): AppStrings =
        AppStrings.forContext(this, vm.state.value.preferences.locale)

    private fun handleIntentDeepLink(intent: Intent?) {
        val chatIdExtra = intent?.getStringExtra(EXTRA_CHAT_ID)?.takeIf { it.isNotBlank() }
        if (chatIdExtra != null) {
            vm.openTopicById(chatIdExtra)
            return
        }
        val uri = intent?.data ?: return
        if (uri.scheme.equals("nanobot", ignoreCase = true) && uri.host.equals("pair", ignoreCase = true)) {
            vm.handleIncomingDeepLink(uri.toString())
        }
    }

    private fun ensureNotificationChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val strings = currentStrings()
            val mgr = getSystemService(NotificationManager::class.java) ?: return
            val soundChannel = NotificationChannel(
                CHANNEL_ID_SOUND,
                strings.notifyEnable,
                NotificationManager.IMPORTANCE_DEFAULT,
            )
            val silentChannel = NotificationChannel(
                CHANNEL_ID_SILENT,
                "${strings.notifyEnable} (${strings.disabled})",
                NotificationManager.IMPORTANCE_LOW,
            ).apply {
                setSound(null, null)
            }
            mgr.createNotificationChannel(soundChannel)
            mgr.createNotificationChannel(silentChannel)
        }
    }

    private fun canPostNotifications(): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            return false
        }
        return NotificationManagerCompat.from(this).areNotificationsEnabled()
    }

    private fun postTurnNotification(signal: TurnNotificationSignal) {
        if (!canPostNotifications()) return
        ensureNotificationChannels()
        val channelId = if (signal.playSound) CHANNEL_ID_SOUND else CHANNEL_ID_SILENT
        val launchIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_CHAT_ID, signal.chatId)
        }
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M) PendingIntent.FLAG_IMMUTABLE else 0
        val pendingIntent = PendingIntent.getActivity(this, signal.chatId.hashCode(), launchIntent, flags)

        val builder = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(signal.title)
            .setContentText(signal.body)
            .setContentIntent(pendingIntent)
            .setAutoCancel(true)
            .setSilent(!signal.playSound)

        try {
            NotificationManagerCompat.from(this).notify(signal.chatId.hashCode(), builder.build())
        } catch (_: SecurityException) {
            return
        }
    }

    private fun triggerTestNotification() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            notifyPermissionLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            return
        }
        sendLocalTestNotification()
    }

    private fun sendLocalTestNotification() {
        val strings = currentStrings()
        ensureNotificationChannels()
        val playSound = vm.state.value.preferences.notificationSound
        val channelId = if (playSound) CHANNEL_ID_SOUND else CHANNEL_ID_SILENT
        val builder = NotificationCompat.Builder(this, channelId)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle(strings.appName)
            .setContentText(strings.notifyTestBody)
            .setAutoCancel(true)
            .setSilent(!playSound)
        try {
            NotificationManagerCompat.from(this).notify(1001, builder.build())
            vm.showToast(strings.notifyTest, ToastTone.SUCCESS)
        } catch (_: SecurityException) {
            vm.showToast(strings.notifyOpenSettings, ToastTone.INFO)
        }
    }

    companion object {
        private const val CHANNEL_ID_SOUND = "nanobot_alerts"
        private const val CHANNEL_ID_SILENT = "nanobot_alerts_silent"
        private const val EXTRA_CHAT_ID = "ai.nanobot.extra.CHAT_ID"
    }
}

private fun ToastMessage.toDesignToastItem(): ToastItem = ToastItem(
    id = id,
    message = message,
    tone = tone,
    actionLabel = actionLabel,
    onAction = onAction,
)

@Composable
private fun NanobotRootShell(
    uiState: AppUiState,
    vm: AppViewModel,
    onSendTestNotification: () -> Unit,
) {
    val colors = NanobotTheme.colors
    val strings = LocalStrings.current

    val compatKey = remember(uiState.bootstrap, uiState.hostCompatibility) {
        if (uiState.bootstrap != null && uiState.hostCompatibility != HostCompatibilityStatus.COMPATIBLE) {
            "${uiState.bootstrap.terminal?.gatewayId.orEmpty()}:${uiState.hostCompatibility.name}"
        } else null
    }
    var dismissedCompatKey by remember { mutableStateOf<String?>(null) }

    val canInterceptBack = uiState.activeDialoguesSheetOpen ||
        uiState.searchSheetOpen ||
        (uiState.showGatewayManager && uiState.profiles.isNotEmpty()) ||
        uiState.chat.activeSubagentThread != null ||
        uiState.chat.filePreview != null ||
        uiState.overlay != OverlaySurface.NONE ||
        uiState.rootTab != RootTab.TOPICS

    BackHandler(enabled = canInterceptBack) {
        vm.handleSystemBack()
    }

    Box(
        modifier = Modifier
            .fillMaxSize()
            .background(colors.canvas),
    ) {
        when {
            !uiState.initialized -> {
                Column(
                    modifier = Modifier.align(Alignment.Center),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.spacedBy(12.dp),
                ) {
                    NanobotBrandMark(size = 52.dp)
                    Text(strings.appName, color = colors.ink, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
                }
            }

            uiState.showConnectScreen -> {
                ConnectScreen(
                    uiState = uiState,
                    vm = vm,
                    allowClose = uiState.profiles.isNotEmpty(),
                    onClose = { vm.openGatewayManager(false) },
                )
            }

            else -> {
                val surfaceKey = when {
                    uiState.overlay == OverlaySurface.CHAT -> "chat"
                    uiState.overlay == OverlaySurface.SETTINGS -> "settings"
                    uiState.rootTab == RootTab.APPS -> "apps"
                    uiState.rootTab == RootTab.AUTOMATIONS -> "automations"
                    else -> "topics"
                }

                Crossfade(targetState = surfaceKey, label = "nanobot_surface") { key ->
                    when (key) {
                        "chat" -> ChatScreen(uiState = uiState, vm = vm)
                        "settings" -> SettingsScreen(
                            uiState = uiState,
                            vm = vm,
                            onSendTestNotification = onSendTestNotification,
                        )
                        "apps" -> AppsHubScreen(uiState = uiState, vm = vm)
                        "automations" -> AutomationsScreen(uiState = uiState, vm = vm)
                        else -> TopicsScreen(uiState = uiState, vm = vm)
                    }
                }
            }
        }

        if (uiState.searchSheetOpen) {
            GlobalSearchSheet(uiState = uiState, vm = vm)
        }

        if (uiState.activeDialoguesSheetOpen) {
            ActiveDialoguesSheet(uiState = uiState, vm = vm)
        }

        // Dismissible host protocol compatibility notice (never blocks connection solely on version)
        if (compatKey != null && compatKey != dismissedCompatKey && !uiState.showConnectScreen) {
            val status = uiState.hostCompatibility
            AlertDialog(
                onDismissRequest = { dismissedCompatKey = compatKey },
                containerColor = colors.card,
                title = {
                    Text(
                        text = strings.compatibilityTitle(status),
                        color = colors.ink,
                        fontSize = 16.sp,
                        fontWeight = FontWeight.SemiBold,
                    )
                },
                text = {
                    Text(
                        text = strings.compatibilityHint(status),
                        color = colors.muted,
                        fontSize = 14.sp,
                        lineHeight = 20.sp,
                    )
                },
                confirmButton = {
                    TextButton(onClick = { dismissedCompatKey = compatKey }) {
                        Text(strings.dismiss, color = colors.ink, fontWeight = FontWeight.SemiBold)
                    }
                },
                dismissButton = {
                    TextButton(
                        onClick = {
                            dismissedCompatKey = compatKey
                            vm.openGatewayManager(true)
                        },
                    ) {
                        Text(strings.switchHost, color = colors.brand)
                    }
                },
            )
        }

        val activeToast = uiState.toastMessage?.toDesignToastItem() ?: uiState.toast
        val activePersistent = uiState.persistentNotice?.toDesignToastItem()
        ToastHost(
            toast = activeToast,
            onDismiss = { vm.dismissToast() },
            persistentNotice = activePersistent,
            onDismissPersistent = { vm.dismissPersistentNotice() },
            dismissContentDescription = strings.dismiss,
            modifier = Modifier.align(Alignment.TopCenter),
        )
    }
}
