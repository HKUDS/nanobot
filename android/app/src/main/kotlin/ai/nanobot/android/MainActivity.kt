package ai.nanobot.android

import ai.nanobot.android.i18n.ProvideStrings
import ai.nanobot.android.state.AppUiState
import ai.nanobot.android.state.AppViewModel
import ai.nanobot.android.state.OverlaySurface
import ai.nanobot.android.state.RootTab
import ai.nanobot.android.ui.apps.AppsHubScreen
import ai.nanobot.android.ui.automations.AutomationsScreen
import ai.nanobot.android.ui.chat.ChatScreen
import ai.nanobot.android.ui.chrome.GlobalSearchSheet
import ai.nanobot.android.ui.connect.ConnectScreen
import ai.nanobot.android.ui.settings.SettingsScreen
import ai.nanobot.android.ui.topics.TopicsScreen
import ai.nanobot.core.design.*
import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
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
import androidx.compose.material3.Text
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
        if (granted) sendLocalTestNotification()
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        ensureNotificationChannel()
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
                else -> ThemeStyle.PLAIN
            }
            val readingSize = when (prefs.readingSize) {
                "small" -> ReadingSize.SMALL
                "large" -> ReadingSize.LARGE
                else -> ReadingSize.STANDARD
            }

            ProvideStrings(localePref = prefs.locale) {
                NanobotTheme(mode = themeMode, style = themeStyle, readingSize = readingSize) {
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

    private fun handleIntentDeepLink(intent: Intent?) {
        val uri = intent?.data ?: return
        if (uri.scheme.equals("nanobot", ignoreCase = true) && uri.host.equals("pair", ignoreCase = true)) {
            vm.handleIncomingDeepLink(uri.toString())
        }
    }

    private fun ensureNotificationChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "nanobot alerts",
                NotificationManager.IMPORTANCE_DEFAULT,
            )
            getSystemService(NotificationManager::class.java)?.createNotificationChannel(channel)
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
        val builder = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(android.R.drawable.ic_dialog_info)
            .setContentTitle("nanobot")
            .setContentText("Connected to ${vm.state.value.activeProfile?.name ?: "gateway"}")
            .setAutoCancel(true)
        runCatching {
            NotificationManagerCompat.from(this).notify(1001, builder.build())
            vm.showToast("Notification sent", ToastTone.SUCCESS)
        }.onFailure {
            vm.showToast("Enable notifications in Android Settings", ToastTone.INFO)
        }
    }

    companion object {
        private const val CHANNEL_ID = "nanobot_alerts"
    }
}

@Composable
private fun NanobotRootShell(
    uiState: AppUiState,
    vm: AppViewModel,
    onSendTestNotification: () -> Unit,
) {
    val colors = NanobotTheme.colors

    val canInterceptBack = uiState.searchSheetOpen ||
        (uiState.showGatewayManager && uiState.profiles.isNotEmpty()) ||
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
                    Text("nanobot", color = colors.ink, fontSize = 18.sp, fontWeight = FontWeight.SemiBold)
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

        ToastHost(
            toast = uiState.toast,
            onDismiss = { vm.dismissToast() },
            modifier = Modifier.align(Alignment.TopCenter),
        )
    }
}
