package ai.nanobot.android.i18n

import ai.nanobot.core.model.ActivitySummaryStats
import ai.nanobot.core.model.AttachmentValidationError
import ai.nanobot.core.model.ElapsedDurationParts
import ai.nanobot.core.model.RelativeTimeParts
import ai.nanobot.core.model.RelativeTimeUnit
import ai.nanobot.core.model.ToolCallState
import ai.nanobot.core.protocol.HostCompatibilityStatus
import ai.nanobot.core.protocol.PairingErrorCode
import ai.nanobot.core.protocol.ProtocolJson
import android.content.Context
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.remember
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalLayoutDirection
import androidx.compose.ui.unit.LayoutDirection
import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull
import java.util.Locale
import java.util.concurrent.ConcurrentHashMap

/**
 * Exact 12 locales supported by nanobot WebUI (`webui/src/i18n/config.ts`).
 */
data class SupportedLocaleInfo(
    val code: String,
    val nativeLabel: String,
    val isRtl: Boolean = false,
)

val SupportedWebUiLocales: List<SupportedLocaleInfo> = listOf(
    SupportedLocaleInfo("en", "English"),
    SupportedLocaleInfo("es", "Español"),
    SupportedLocaleInfo("fr", "Français"),
    SupportedLocaleInfo("he", "עברית", isRtl = true),
    SupportedLocaleInfo("id", "Bahasa Indonesia"),
    SupportedLocaleInfo("ja", "日本語"),
    SupportedLocaleInfo("ko", "한국어"),
    SupportedLocaleInfo("pt-BR", "Português (Brasil)"),
    SupportedLocaleInfo("ru", "Русский"),
    SupportedLocaleInfo("vi", "Tiếng Việt"),
    SupportedLocaleInfo("zh-CN", "简体中文"),
    SupportedLocaleInfo("zh-TW", "繁體中文"),
)

fun normalizeWebUiLocale(pref: String, systemLocale: Locale = Locale.getDefault()): SupportedLocaleInfo {
    val raw = if (pref == "system" || pref.isBlank()) systemLocale.toLanguageTag() else pref
    val lower = raw.replace('_', '-').lowercase(Locale.ROOT)
    val exact = SupportedWebUiLocales.firstOrNull { it.code.lowercase(Locale.ROOT) == lower }
    if (exact != null) return exact
    return when {
        lower.startsWith("zh-tw") || lower.startsWith("zh-hk") || lower.startsWith("zh-mo") || lower.startsWith("zh-hant") ->
            SupportedWebUiLocales.first { it.code == "zh-TW" }
        lower.startsWith("zh") -> SupportedWebUiLocales.first { it.code == "zh-CN" }
        lower.startsWith("pt") -> SupportedWebUiLocales.first { it.code == "pt-BR" }
        lower.startsWith("he") || lower.startsWith("iw") -> SupportedWebUiLocales.first { it.code == "he" }
        lower.startsWith("id") || lower.startsWith("in") -> SupportedWebUiLocales.first { it.code == "id" }
        lower.startsWith("ja") -> SupportedWebUiLocales.first { it.code == "ja" }
        lower.startsWith("ko") -> SupportedWebUiLocales.first { it.code == "ko" }
        lower.startsWith("fr") -> SupportedWebUiLocales.first { it.code == "fr" }
        lower.startsWith("es") -> SupportedWebUiLocales.first { it.code == "es" }
        lower.startsWith("ru") -> SupportedWebUiLocales.first { it.code == "ru" }
        lower.startsWith("vi") -> SupportedWebUiLocales.first { it.code == "vi" }
        else -> SupportedWebUiLocales.first { it.code == "en" }
    }
}

private object WebUiLocaleCache {
    private val commonCache = ConcurrentHashMap<String, Map<String, String>>()
    private val channelCache = ConcurrentHashMap<String, Map<String, String>>()

    fun loadCommon(context: Context, localeCode: String): Map<String, String> =
        commonCache.getOrPut(localeCode) {
            loadAssetMap(context, "webui_locales/$localeCode/common.json")
        }

    fun loadChannel(context: Context, channel: String, localeCode: String): Map<String, String> {
        val cleanChannel = channel.trim().lowercase(Locale.ROOT)
        if (cleanChannel.isEmpty()) return emptyMap()
        val cacheKey = "$cleanChannel/$localeCode"
        return channelCache.getOrPut(cacheKey) {
            loadAssetMap(context, "channel_locales/$cleanChannel/$localeCode.json")
        }
    }

    private fun loadAssetMap(context: Context, assetPath: String): Map<String, String> =
        runCatching {
            val raw = context.assets.open(assetPath).bufferedReader().use { it.readText() }
            val root = ProtocolJson.parseToJsonElement(raw) as? JsonObject ?: return@runCatching emptyMap()
            val flat = HashMap<String, String>(256)
            flatten("", root, flat)
            flat
        }.getOrDefault(emptyMap())

    private fun flatten(prefix: String, el: JsonElement, out: MutableMap<String, String>) {
        when (el) {
            is JsonObject -> {
                for ((k, v) in el) {
                    val nextKey = if (prefix.isEmpty()) k else "$prefix.$k"
                    flatten(nextKey, v, out)
                }
            }
            is JsonPrimitive -> {
                el.contentOrNull?.let { out[prefix] = it }
            }
            else -> Unit
        }
    }
}

/**
 * Concise Android-only strings for concepts absent from desktop WebUI (camera QR, local mobile copy,
 * compact relative time units). Chinese feature names strictly target 2-4 chars and descriptions <= 20 chars.
 * Every shared product label comes directly from `webui/src/i18n/locales/<locale>/common.json`.
 */
private object AndroidOnlyStrings {
    private val table: Map<String, Map<String, String>> = mapOf(
        "scanQr" to mapOf(
            "en" to "Scan QR Code", "zh-CN" to "相机扫码", "zh-TW" to "相機掃碼", "ja" to "QRコードをスキャン",
            "ko" to "QR 코드 스캔", "fr" to "Scanner un QR", "es" to "Escanear QR", "pt-BR" to "Ler QR Code",
            "vi" to "Quét mã QR", "id" to "Pindai kode QR", "he" to "סריקת קוד QR", "ru" to "Сканировать QR",
        ),
        "pickQrImage" to mapOf(
            "en" to "From Gallery", "zh-CN" to "相册扫码", "zh-TW" to "相簿掃碼", "ja" to "アルバムから選択",
            "ko" to "앨범에서 선택", "fr" to "Depuis la galerie", "es" to "Desde la galería", "pt-BR" to "Da galeria",
            "vi" to "Chọn từ thư viện", "id" to "Dari galeri", "he" to "מהגלריה", "ru" to "Из галереи",
        ),
        "pasteCode" to mapOf(
            "en" to "Paste Code", "zh-CN" to "粘贴配对", "zh-TW" to "貼上配對", "ja" to "コードを貼り付け",
            "ko" to "코드 붙여넣기", "fr" to "Coller le code", "es" to "Pegar código", "pt-BR" to "Colar código",
            "vi" to "Dán mã", "id" to "Tempel kode", "he" to "הדבק קוד", "ru" to "Вставить код",
        ),
        "manualTab" to mapOf(
            "en" to "Manual", "zh-CN" to "手动连接", "zh-TW" to "手動連線", "ja" to "手動接続",
            "ko" to "수동 연결", "fr" to "Manuel", "es" to "Manual", "pt-BR" to "Manual",
            "vi" to "Thủ công", "id" to "Manual", "he" to "ידני", "ru" to "Вручную",
        ),
        "savedGateways" to mapOf(
            "en" to "Saved Gateways", "zh-CN" to "常用网关", "zh-TW" to "常用閘道", "ja" to "保存済みゲートウェイ",
            "ko" to "저장된 게이트웨이", "fr" to "Passerelles enregistrées", "es" to "Gateways guardados", "pt-BR" to "Gateways salvos",
            "vi" to "Gateway đã lưu", "id" to "Gateway tersimpan", "he" to "שערים שמורים", "ru" to "Сохранённые шлюзы",
        ),
        "connectSubtitleMobile" to mapOf(
            "en" to "Scan the QR code from desktop WebUI or enter your gateway address.",
            "zh-CN" to "扫描桌面端二维码，或输入网关地址连接。",
            "zh-TW" to "掃描桌面端 QR 碼，或輸入閘道位址連線。",
            "ja" to "デスクトップWebUIのQRコードを読み取るかアドレスを入力します。",
            "ko" to "데스크톱 WebUI의 QR 코드를 스캔하거나 주소를 입력하세요.",
            "fr" to "Scannez le code QR depuis l'interface bureau ou saisissez l'adresse.",
            "es" to "Escanea el código QR desde WebUI o ingresa la dirección del gateway.",
            "pt-BR" to "Leia o QR Code no WebUI ou informe o endereço do gateway.",
            "vi" to "Quét mã QR từ WebUI trên máy tính hoặc nhập địa chỉ gateway.",
            "id" to "Pindai kode QR dari WebUI desktop atau masukkan alamat gateway.",
            "he" to "סרוק את קוד ה-QR מהמחשב או הזן את כתובת השער.",
            "ru" to "Отсканируйте QR-код из WebUI или введите адрес шлюза.",
        ),
        "qrCameraHint" to mapOf(
            "en" to "Point camera at the QR code shown in desktop WebUI.",
            "zh-CN" to "将相机对准桌面端显示的二维码。",
            "zh-TW" to "將相機對準桌面端顯示的 QR 碼。",
            "ja" to "デスクトップWebUIに表示されたQRコードにカメラを向けてください。",
            "ko" to "데스크톱 WebUI에 표시된 QR 코드에 카메라를 맞추세요.",
            "fr" to "Pointez la caméra vers le code QR affiché dans WebUI.",
            "es" to "Apunta la cámara al código QR mostrado en WebUI.",
            "pt-BR" to "Aponte a câmera para o QR Code exibido no WebUI.",
            "vi" to "Hướng camera vào mã QR hiển thị trên WebUI.",
            "id" to "Arahkan kamera ke kode QR yang tampil di WebUI.",
            "he" to "כוון את המצלמה אל קוד ה-QR שמוצג ב-WebUI.",
            "ru" to "Наведите камеру на QR-код в WebUI.",
        ),
        "manualGuideMobile" to mapOf(
            "en" to "Make sure nanobot gateway is running and reachable on your network.",
            "zh-CN" to "请确认网关已启动，且当前网络可访问。",
            "zh-TW" to "請確認閘道已啟動，且目前網路可連線。",
            "ja" to "nanobot gatewayが起動しており、ネットワークから到達可能であることを確認してください。",
            "ko" to "nanobot gateway가 실행 중이고 네트워크에서 연결 가능한지 확인하세요.",
            "fr" to "Vérifiez que nanobot gateway est démarré et accessible sur le réseau.",
            "es" to "Asegúrate de que nanobot gateway esté activo y accesible en tu red.",
            "pt-BR" to "Verifique se o nanobot gateway está ativo e acessível na rede.",
            "vi" to "Đảm bảo nanobot gateway đang chạy và truy cập được trong mạng.",
            "id" to "Pastikan nanobot gateway berjalan dan dapat dijangkau di jaringan.",
            "he" to "ודא ש-nanobot gateway פועל ונגיש ברשת שלך.",
            "ru" to "Убедитесь, что nanobot gateway запущен и доступен в сети.",
        ),
        "noQrInImage" to mapOf(
            "en" to "No QR code found in image", "zh-CN" to "未识别到有效二维码", "zh-TW" to "未辨識到有效 QR 碼",
            "ja" to "画像からQRコードが見つかりません", "ko" to "이미지에서 QR 코드를 찾을 수 없습니다",
            "fr" to "Aucun code QR détecté dans l'image", "es" to "No se encontró un código QR",
            "pt-BR" to "Nenhum QR code encontrado", "vi" to "Không tìm thấy mã QR trong ảnh",
            "id" to "Kode QR tidak ditemukan di gambar", "he" to "לא נמצא קוד QR בתמונה", "ru" to "QR-код на изображении не найден",
        ),
        "lanOverride" to mapOf(
            "en" to "Override LAN host (optional)", "zh-CN" to "覆盖局域网地址（可选）", "zh-TW" to "覆寫區網位址（選填）",
            "ja" to "LANホストを手動指定（任意）", "ko" to "LAN 주소 수동 지정(선택)",
            "fr" to "Remplacer l'hôte LAN (optionnel)", "es" to "Anular host LAN (opcional)",
            "pt-BR" to "Substituir host LAN (opcional)", "vi" to "Ghi đè địa chỉ LAN (tùy chọn)",
            "id" to "Ganti alamat LAN (opsional)", "he" to "עקיפת כתובת LAN (אופציונלי)", "ru" to "Указать адрес LAN (необязательно)",
        ),
        "gatewayAddress" to mapOf(
            "en" to "Gateway URL", "zh-CN" to "网关地址", "zh-TW" to "閘道位址",
            "ja" to "ゲートウェイURL", "ko" to "게이트웨이 주소", "fr" to "Adresse de la passerelle",
            "es" to "Dirección del gateway", "pt-BR" to "Endereço do gateway",
            "vi" to "Địa chỉ gateway", "id" to "Alamat gateway", "he" to "כתובת שער", "ru" to "Адрес шлюза",
        ),
        "revokedNotice" to mapOf(
            "en" to "This device was revoked. Pair again to reconnect.",
            "zh-CN" to "设备授权已吊销，请重新扫码配对。",
            "zh-TW" to "裝置授權已撤銷，請重新掃碼配對。",
            "ja" to "この端末の認証は取り消されました。再ペアリングしてください。",
            "ko" to "이 기기의 권한이 해제되었습니다. 다시 페어링하세요.",
            "fr" to "Cet appareil a été révoqué. Associez-le à nouveau.",
            "es" to "Este dispositivo fue revocado. Vuelve a emparejarlo.",
            "pt-BR" to "Este dispositivo foi revogado. Pareie novamente.",
            "vi" to "Thiết bị này đã bị thu hồi. Hãy ghép nối lại.",
            "id" to "Perangkat ini telah dicabut. Pasangkan kembali.",
            "he" to "מכשיר זה בוטל. בצע צימוד מחדש.",
            "ru" to "Доступ устройства отозван. Выполните сопряжение снова.",
        ),
        "generalScope" to mapOf(
            "en" to "General", "zh-CN" to "通用", "zh-TW" to "一般", "ja" to "一般", "ko" to "일반",
            "fr" to "Général", "es" to "General", "pt-BR" to "Geral", "vi" to "Chung",
            "id" to "Umum", "he" to "כללי", "ru" to "Общее",
        ),
        "approve" to mapOf(
            "en" to "Approve", "zh-CN" to "批准", "zh-TW" to "核准", "ja" to "承認", "ko" to "승인",
            "fr" to "Approuver", "es" to "Aprobar", "pt-BR" to "Aprovar", "vi" to "Phê duyệt",
            "id" to "Setujui", "he" to "אשר", "ru" to "Одобрить",
        ),
        "quoteVerb" to mapOf(
            "en" to "Quote", "zh-CN" to "引用", "zh-TW" to "引用", "ja" to "引用", "ko" to "인용",
            "fr" to "Citer", "es" to "Citar", "pt-BR" to "Citar", "vi" to "Trích dẫn",
            "id" to "Kutip", "he" to "צטט", "ru" to "Цитировать",
        ),
        "notificationsTitle" to mapOf(
            "en" to "Notifications", "zh-CN" to "消息通知", "zh-TW" to "訊息通知", "ja" to "通知", "ko" to "알림",
            "fr" to "Notifications", "es" to "Notificaciones", "pt-BR" to "Notificações", "vi" to "Thông báo",
            "id" to "Notifikasi", "he" to "התראות", "ru" to "Уведомления",
        ),
        "customStyleHelpMobile" to mapOf(
            "en" to "Fades into the margins during chats. Saved on this device.",
            "zh-CN" to "聊天时淡入两侧，仅保存在本机。",
            "zh-TW" to "聊天時淡入兩側，僅儲存在本機。",
            "ja" to "チャット中は余白に馴染みます。この端末に保存されます。",
            "ko" to "채팅 중 가장자리로 부드럽게 어우러지며 이 기기에 저장됩니다.",
            "fr" to "S'estompe dans les marges pendant le chat. Enregistré sur cet appareil.",
            "es" to "Se difumina en los márgenes durante el chat. Guardado en este dispositivo.",
            "pt-BR" to "Suaviza nas margens durante o chat. Salvo neste dispositivo.",
            "vi" to "Mờ dần vào lề khi trò chuyện. Lưu trên thiết bị này.",
            "id" to "Memudar di tepi saat obrolan. Tersimpan di perangkat ini.",
            "he" to "מתמזג בשוליים בזמן צ'אט. נשמר במכשיר זה.",
            "ru" to "Растворяется по краям в чате. Сохраняется на этом устройстве.",
        ),
        "noConfigFields" to mapOf(
            "en" to "No additional settings required", "zh-CN" to "无需额外配置", "zh-TW" to "無需額外設定",
            "ja" to "追加設定は不要です", "ko" to "추가 설정이 필요 없습니다", "fr" to "Aucun paramètre supplémentaire",
            "es" to "No requiere configuración adicional", "pt-BR" to "Sem configurações adicionais",
            "vi" to "Không cần cấu hình thêm", "id" to "Tidak perlu pengaturan tambahan",
            "he" to "אין צורך בהגדרות נוספות", "ru" to "Дополнительные настройки не требуются",
        ),
        "lanBadge" to mapOf(
            "en" to "LAN", "zh-CN" to "局域网", "zh-TW" to "區網", "ja" to "LAN", "ko" to "LAN",
            "fr" to "LAN", "es" to "LAN", "pt-BR" to "LAN", "vi" to "LAN", "id" to "LAN", "he" to "LAN", "ru" to "LAN",
        ),
        "noOutput" to mapOf(
            "en" to "No output", "zh-CN" to "暂无输出", "zh-TW" to "暫無輸出", "ja" to "出力なし", "ko" to "출력 없음",
            "fr" to "Aucune sortie", "es" to "Sin salida", "pt-BR" to "Sem saída", "vi" to "Không có đầu ra",
            "id" to "Tidak ada keluaran", "he" to "אין פלט", "ru" to "Нет вывода",
        ),
        "triggered" to mapOf(
            "en" to "Triggered", "zh-CN" to "已触发", "zh-TW" to "已觸發", "ja" to "実行しました", "ko" to "실행됨",
            "fr" to "Déclenché", "es" to "Ejecutado", "pt-BR" to "Disparado", "vi" to "Đã chạy",
            "id" to "Dijalankan", "he" to "הופעל", "ru" to "Запущено",
        ),
        "actionFailed" to mapOf(
            "en" to "Action failed", "zh-CN" to "操作失败", "zh-TW" to "操作失敗", "ja" to "操作に失敗しました", "ko" to "작업 실패",
            "fr" to "Échec de l'action", "es" to "Error en la acción", "pt-BR" to "Falha na ação", "vi" to "Thao tác thất bại",
            "id" to "Tindakan gagal", "he" to "הפעולה נכשלה", "ru" to "Ошибка действия",
        ),
        "connectedTo" to mapOf(
            "en" to "Connected to {{name}}", "zh-CN" to "已连接 {{name}}", "zh-TW" to "已連線 {{name}}",
            "ja" to "{{name}}に接続しました", "ko" to "{{name}}에 연결됨", "fr" to "Connecté à {{name}}",
            "es" to "Conectado a {{name}}", "pt-BR" to "Conectado a {{name}}", "vi" to "Đã kết nối {{name}}",
            "id" to "Terhubung ke {{name}}", "he" to "מחובר אל {{name}}", "ru" to "Подключено к {{name}}",
        ),
        "relNow" to mapOf(
            "en" to "now", "zh-CN" to "刚刚", "zh-TW" to "剛剛", "ja" to "今", "ko" to "방금",
            "fr" to "à l'instant", "es" to "ahora", "pt-BR" to "agora", "vi" to "vừa xong",
            "id" to "baru saja", "he" to "עכשיו", "ru" to "сейчас",
        ),
        "relMin" to mapOf(
            "en" to "{{n}}m", "zh-CN" to "{{n}}分钟", "zh-TW" to "{{n}}分鐘", "ja" to "{{n}}分", "ko" to "{{n}}분",
            "fr" to "{{n}} min", "es" to "{{n}} min", "pt-BR" to "{{n}}m", "vi" to "{{n}}p",
            "id" to "{{n}}m", "he" to "{{n}} דק׳", "ru" to "{{n}} мин",
        ),
        "relHour" to mapOf(
            "en" to "{{n}}h", "zh-CN" to "{{n}}小时", "zh-TW" to "{{n}}小時", "ja" to "{{n}}時間", "ko" to "{{n}}시간",
            "fr" to "{{n}} h", "es" to "{{n}} h", "pt-BR" to "{{n}}h", "vi" to "{{n}}g",
            "id" to "{{n}}j", "he" to "{{n}} שע׳", "ru" to "{{n}} ч",
        ),
        "relDay" to mapOf(
            "en" to "{{n}}d", "zh-CN" to "{{n}}天", "zh-TW" to "{{n}}天", "ja" to "{{n}}日", "ko" to "{{n}}일",
            "fr" to "{{n}} j", "es" to "{{n}} d", "pt-BR" to "{{n}}d", "vi" to "{{n}}ng",
            "id" to "{{n}}h", "he" to "{{n}} ימים", "ru" to "{{n}} д",
        ),
        "relWeek" to mapOf(
            "en" to "{{n}}w", "zh-CN" to "{{n}}周", "zh-TW" to "{{n}}週", "ja" to "{{n}}週", "ko" to "{{n}}주",
            "fr" to "{{n}} sem", "es" to "{{n}} sem", "pt-BR" to "{{n}}sem", "vi" to "{{n}} tuần",
            "id" to "{{n}}mg", "he" to "{{n}} שב׳", "ru" to "{{n}} нед",
        ),
        "relMonth" to mapOf(
            "en" to "{{n}}mo", "zh-CN" to "{{n}}个月", "zh-TW" to "{{n}}個月", "ja" to "{{n}}か月", "ko" to "{{n}}개월",
            "fr" to "{{n}} mois", "es" to "{{n}} mes", "pt-BR" to "{{n}}mês", "vi" to "{{n}} tháng",
            "id" to "{{n}}bln", "he" to "{{n}} חודשים", "ru" to "{{n}} мес",
        ),
        "enableNotificationsInSettings" to mapOf(
            "en" to "Enable notifications in Android Settings.",
            "zh-CN" to "请在系统设置中开启通知权限。",
            "zh-TW" to "請在系統設定中開啟通知權限。",
            "ja" to "Androidの設定で通知を有効にしてください。",
            "ko" to "Android 설정에서 알림 권한을 허용하세요.",
            "fr" to "Activez les notifications dans les paramètres Android.",
            "es" to "Activa las notificaciones en los ajustes de Android.",
            "pt-BR" to "Ative as notificações nas configurações do Android.",
            "vi" to "Bật thông báo trong Cài đặt Android.",
            "id" to "Aktifkan notifikasi di Setelan Android.",
            "he" to "אפשר התראות בהגדרות Android.",
            "ru" to "Включите уведомления в настройках Android.",
        ),
        "pairingExpired" to mapOf(
            "en" to "This pairing code has expired. Generate a new QR code on your gateway.",
            "zh-CN" to "配对码已过期，请在网关重新生成。",
            "zh-TW" to "配對碼已過期，請在閘道重新產生。",
            "ja" to "このペアリングコードは期限切れです。ゲートウェイで再発行してください。",
            "ko" to "페어링 코드가 만료되었습니다. 게이트웨이에서 새로 생성하세요.",
            "fr" to "Ce code d'association a expiré. Générez un nouveau QR.",
            "es" to "Este código de emparejamiento expiró. Genera uno nuevo.",
            "pt-BR" to "Este código de pareamento expirou. Gere um novo QR.",
            "vi" to "Mã ghép nối đã hết hạn. Hãy tạo mã mới trên gateway.",
            "id" to "Kode pemasangan sudah kedaluwarsa. Buat QR baru di gateway.",
            "he" to "קוד הצימוד פג תוקף. צור קוד QR חדש בשער.",
            "ru" to "Срок действия кода истёк. Создайте новый QR-код.",
        ),
        "pairingInvalidFormat" to mapOf(
            "en" to "Invalid pairing code format.",
            "zh-CN" to "配对码格式无效。",
            "zh-TW" to "配對碼格式無效。",
            "ja" to "ペアリングコードの形式が無効です。",
            "ko" to "잘못된 페어링 코드 형식입니다.",
            "fr" to "Format de code d'association invalide.",
            "es" to "Formato de código de emparejamiento inválido.",
            "pt-BR" to "Formato de código de pareamento inválido.",
            "vi" to "Định dạng mã ghép nối không hợp lệ.",
            "id" to "Format kode pemasangan tidak valid.",
            "he" to "פורמט קוד הצימוד אינו תקין.",
            "ru" to "Неверный формат кода сопряжения.",
        ),
        "pairingNoUrls" to mapOf(
            "en" to "No reachable gateway address found. Enter a LAN host.",
            "zh-CN" to "未找到可用网关地址，请手动填写。",
            "zh-TW" to "找不到可用閘道位址，請手動填寫。",
            "ja" to "接続可能なゲートウェイURLがありません。LANホストを入力してください。",
            "ko" to "연결 가능한 게이트웨이 주소가 없습니다. LAN 호스트를 입력하세요.",
            "fr" to "Aucune adresse de passerelle joignable. Saisissez un hôte LAN.",
            "es" to "No hay dirección de gateway alcanzable. Ingresa un host LAN.",
            "pt-BR" to "Nenhum endereço alcançável. Informe um host LAN.",
            "vi" to "Không có địa chỉ gateway khả dụng. Hãy nhập địa chỉ LAN.",
            "id" to "Alamat gateway tidak ditemukan. Masukkan host LAN.",
            "he" to "לא נמצאה כתובת שער זמינה. הזן כתובת LAN.",
            "ru" to "Нет доступного адреса шлюза. Укажите хост LAN.",
        ),
    )

    fun get(key: String, localeCode: String, vararg args: Pair<String, String>): String {
        val map = table[key] ?: return key
        var result = map[localeCode] ?: map["en"] ?: key
        for ((k, v) in args) {
            result = result.replace("{{$k}}", v)
        }
        return result
    }
}

@Immutable
class AppStrings(
    val locale: SupportedLocaleInfo,
    private val primary: Map<String, String>,
    private val fallback: Map<String, String>,
    private val appContext: Context? = null,
) {
    val isZh: Boolean get() = locale.code == "zh-CN" || locale.code == "zh-TW"
    val localeCode: String get() = locale.code
    val localeNativeLabel: String get() = locale.nativeLabel

    private fun t(key: String, vararg args: Pair<String, String>): String {
        var result = primary[key] ?: fallback[key] ?: key
        for ((k, v) in args) {
            result = result.replace("{{$k}}", v)
        }
        return result
    }

    /** Public lookup for any WebUI `common.json` key (used by runtime config fields, search index, etc.). */
    fun rawText(key: String, vararg args: Pair<String, String>): String = t(key, *args)

    /** Returns the English copy for dual-language search indexing (active locale + English fallback). */
    fun rawEnglish(key: String): String = fallback[key].orEmpty()

    /** Checks whether a key exists in `common.json`. */
    fun hasKey(key: String): Boolean = primary.containsKey(key) || fallback.containsKey(key)

    /**
     * Reads channel-owned translations synced from `nanobot/channels/<channel>/webui/locales/<locale>.json`.
     */
    fun channelText(channel: String, key: String, fallbackText: String = ""): String {
        val ctx = appContext ?: return fallbackText
        val primaryMap = WebUiLocaleCache.loadChannel(ctx, channel, locale.code)
        primaryMap[key]?.takeIf { it.isNotBlank() }?.let { return it }
        if (locale.code != "en") {
            val enMap = WebUiLocaleCache.loadChannel(ctx, channel, "en")
            enMap[key]?.takeIf { it.isNotBlank() }?.let { return it }
        }
        return fallbackText
    }

    fun channelFieldLabel(channel: String, fieldKey: String, fallbackLabel: String): String =
        channelText(channel, "setup.fields.$fieldKey.label", fallbackLabel)

    fun channelFieldPlaceholder(channel: String, fieldKey: String, fallbackPlaceholder: String = ""): String =
        channelText(channel, "setup.fields.$fieldKey.placeholder", fallbackPlaceholder)

    fun channelFieldChoice(channel: String, fieldKey: String, choice: String): String =
        channelText(channel, "setup.fields.$fieldKey.choices.$choice", choice)

    private fun mobile(key: String, vararg args: Pair<String, String>): String =
        AndroidOnlyStrings.get(key, locale.code, *args)

    // ==================== Common & Navigation ====================

    val appName: String get() = t("app.brand")
    val back: String get() = t("common.back")
    val close: String get() = t("common.close")
    val more: String get() = t("common.more")
    val moreActions: String get() = t("common.moreActions")
    val dismiss: String get() = t("common.dismiss")
    val retry: String get() = t("common.retry")
    val refresh: String get() = t("common.refresh")
    val cancel: String get() = t("common.cancel")
    val save: String get() = t("settings.actions.save")
    val saving: String get() = t("settings.actions.saving")
    val edit: String get() = t("settings.actions.edit")
    val confirm: String get() = t("workspace.picker.select")
    val loading: String get() = t("chat.loading")
    val noMatches: String get() = t("common.noMatches")
    val empty: String get() = t("common.noMatches")
    val clear: String get() = t("common.clear")
    val clearSearch: String get() = t("common.clearSearch")
    val clearSelection: String get() = t("common.clearSelection")
    val undo: String get() = t("toast.undo")
    val actionFailed: String get() = mobile("actionFailed")

    // ==================== Connect, Pairing & Compatibility ====================

    val connectTitle: String get() = t("app.auth.title")
    val connectSubtitle: String get() = mobile("connectSubtitleMobile")
    val scanQrTab: String get() = t("mobileDevices.dialogTitle")
    val manualTab: String get() = mobile("manualTab")
    val openCameraScan: String get() = mobile("scanQr")
    val pickQrImage: String get() = mobile("pickQrImage")
    val pasteCode: String get() = mobile("pasteCode")
    val pairAndConnect: String get() = t("app.auth.submit")
    val connecting: String get() = t("connection.connecting")
    val connected: String get() = t("connection.open")
    val reconnecting: String get() = t("connection.reconnecting")
    val offline: String get() = t("connection.closed")
    val offlineBannerTitle: String get() = t("connection.offlineBannerTitle")
    val retryNow: String get() = t("connection.retryNow")
    val revokedNotice: String get() = mobile("revokedNotice")
    val gatewayAddress: String get() = mobile("gatewayAddress")
    val gatewayPassword: String get() = t("app.auth.label")
    val gatewayNameOptional: String get() = t("remote.name")
    val lanOverrideHint: String get() = mobile("lanOverride")
    val savedGateways: String get() = mobile("savedGateways")
    val currentBadge: String get() = t("remote.current")
    val switchHost: String get() = t("remote.switchHost")
    val disconnectHost: String get() = t("remote.disconnect")
    val renameHost: String get() = t("remote.rename.action")
    val forgetHost: String get() = t("remote.forget")
    val scanQrHint: String get() = mobile("connectSubtitleMobile")
    val qrGuide: String get() = mobile("qrCameraHint")
    val manualGuide: String get() = mobile("manualGuideMobile")
    val noQrFoundInImage: String get() = mobile("noQrInImage")
    val qrCodeAlt: String get() = t("mobileDevices.qrAlt")
    val lanBadge: String get() = mobile("lanBadge")
    val localBadge: String get() = t("remote.localShort")
    val authRequiredError: String get() = t("remote.errors.webui_auth_required")
    val unreachableError: String get() = t("remote.errors.unknown")

    fun connectedTo(name: String): String = mobile("connectedTo", "name" to name)

    fun pairingErrorMessage(code: PairingErrorCode): String = when (code) {
        PairingErrorCode.EXPIRED -> mobile("pairingExpired")
        PairingErrorCode.NO_REACHABLE_URLS -> mobile("pairingNoUrls")
        else -> mobile("pairingInvalidFormat")
    }

    fun compatibilityTitle(status: HostCompatibilityStatus): String = when (status) {
        HostCompatibilityStatus.COMPATIBLE -> t("remote.compatibility.compatible")
        HostCompatibilityStatus.UPDATE_HOST -> t("remote.compatibility.update_host")
        HostCompatibilityStatus.UPDATE_CLIENT -> t("remote.compatibility.update_client")
        HostCompatibilityStatus.UNKNOWN -> t("remote.compatibility.unknown")
    }

    fun compatibilityHint(status: HostCompatibilityStatus): String = when (status) {
        HostCompatibilityStatus.COMPATIBLE -> t("remote.compatibility.compatibleHint")
        HostCompatibilityStatus.UPDATE_HOST -> t("remote.compatibility.update_hostHint")
        HostCompatibilityStatus.UPDATE_CLIENT -> t("remote.compatibility.update_clientHint")
        HostCompatibilityStatus.UNKNOWN -> t("remote.compatibility.unknownHint")
    }

    // ==================== Topics, Mission Control & Active Dialogues ====================

    val topicsTitle: String get() = t("chat.groups.all")
    val allScope: String get() = t("common.all")
    val generalScope: String get() = mobile("generalScope")
    val activeSection: String get() = t("missionControl.liveSessions")
    val archivedTab: String get() = t("chat.groups.archived")
    val archivedView: String get() = t("missionControl.filterArchived")
    val openView: String get() = t("missionControl.activeSessions")
    val running: String get() = t("chat.activePanel.running")
    val waiting: String get() = t("chat.activePanel.recovery")
    val updatedReply: String get() = t("chat.activePanel.updated")
    val queuedStatus: String get() = t("chat.activePanel.queued")
    val viewingBadge: String get() = t("chat.activity.viewing")
    val activePanelTitle: String get() = t("chat.activePanel.title")
    val activePanelEmpty: String get() = t("chat.activePanel.empty")
    val activePanelGroupBy: String get() = t("chat.activePanel.groupBy")
    val activePanelGroupNone: String get() = t("chat.activePanel.groupNone")
    val activePanelGroupStatus: String get() = t("chat.activePanel.groupByStatus")
    val activePanelGroupProject: String get() = t("chat.activePanel.groupByProject")
    val activePanelClearFilters: String get() = t("chat.activePanel.clearFilters")
    val newTopic: String get() = t("sidebar.newChat")
    val temporaryTopic: String get() = t("temporaryChat.title")
    val temporarySectionTitle: String get() = t("temporaryChat.sectionTitle")
    val temporaryDisconnectedPlaceholder: String get() = t("temporaryChat.disconnectedPlaceholder")
    val temporaryDescription: String get() = "${t("temporaryChat.retention")}\n${t("temporaryChat.expiration")}\n${t("temporaryChat.externalEffects")}"
    val noActiveTopics: String get() = t("missionControl.noActiveSessions")
    val noArchivedTopics: String get() = t("missionControl.noArchivedSessions")
    val channelEmptyHint: String get() = t("missionControl.channelEmptyHint")
    val includeArchived: String get() = t("sidebar.includeArchived")
    val searchLabel: String get() = t("sidebar.searchAria")
    val searchTopics: String get() = t("sidebar.searchFilterPlaceholder")
    val searchMessages: String get() = t("thread.promptNavigator.search")
    val selectTopic: String get() = t("missionControl.select")
    val deselectTopic: String get() = t("missionControl.deselect")
    val selectStale: String get() = t("missionControl.selectStale")
    val restoreAll: String get() = t("missionControl.restoreAll")
    val renameProjectTitle: String get() = t("chat.renameProjectTitle")
    val renameProjectDescription: String get() = t("chat.renameProjectDescription")
    val renameProjectPlaceholder: String get() = t("chat.renameProjectPlaceholder")
    val selectAll: String get() = t("common.selectAll")
    val pin: String get() = t("chat.pin")
    val unpin: String get() = t("chat.unpin")
    val rename: String get() = t("chat.rename")
    val archive: String get() = t("chat.archive")
    val unarchive: String get() = t("chat.unarchive")
    val delete: String get() = t("chat.delete")
    val archiveFailed: String get() = t("toast.archiveFailed")
    val renameFailed: String get() = t("chat.renameFailed")

    fun selectedCount(count: Int): String = t("chat.selectedCount", "count" to "$count")
    fun linkedAutomations(count: Int): String =
        if (count == 1) t("chat.activity.linkedAutomations_one", "count" to "1")
        else t("chat.activity.linkedAutomations_other", "count" to "$count")
    fun archivedToast(count: Int, archived: Boolean): String = when {
        archived && count == 1 -> t("toast.archivedSingle")
        archived -> t("toast.archived", "count" to "$count")
        count == 1 -> t("toast.unarchivedSingle")
        else -> t("toast.unarchived", "count" to "$count")
    }
    fun pendingDeleteToast(count: Int): String =
        if (count == 1) t("toast.pendingDeleteSingle") else t("toast.pendingDelete", "count" to "$count")
    fun deleteFailedToast(count: Int): String =
        if (count == 1) t("toast.deleteFailedSingle") else t("toast.deleteFailedMany", "count" to "$count")
    fun confirmDeleteAutomations(count: Int): String =
        if (count == 1) t("toast.confirmDeleteAutomationsSingle")
        else t("toast.confirmDeleteAutomationsMany", "count" to "$count")
    fun forkTitle(sourceTitle: String): String = t("chat.forkTitle", "title" to sourceTitle)

    fun formatRelativeTime(parts: RelativeTimeParts?): String {
        if (parts == null) return ""
        return when (parts.unit) {
            RelativeTimeUnit.NOW -> mobile("relNow")
            RelativeTimeUnit.MINUTES -> mobile("relMin", "n" to "${parts.value}")
            RelativeTimeUnit.HOURS -> mobile("relHour", "n" to "${parts.value}")
            RelativeTimeUnit.DAYS -> mobile("relDay", "n" to "${parts.value}")
            RelativeTimeUnit.WEEKS -> mobile("relWeek", "n" to "${parts.value}")
            RelativeTimeUnit.MONTHS -> mobile("relMonth", "n" to "${parts.value}")
        }
    }

    fun formatElapsed(parts: ElapsedDurationParts): String {
        val secUnit = t("settings.usage.secondsUnit")
        return if (parts.minutes <= 0L) {
            "${parts.seconds}$secUnit"
        } else {
            "${parts.minutes}m ${parts.seconds}$secUnit"
        }
    }

    // ==================== Chat, Composer, Markdown, Trajectory, Diffs, Subagents ====================

    val chatPlaceholder: String get() = t("thread.composer.placeholderCompact")
    val chatPlaceholderFull: String get() = t("thread.composer.placeholder")
    val sendMessageAria: String get() = t("thread.composer.send")
    val stopResponseAria: String get() = t("thread.composer.stop")
    val attachFilesAria: String get() = t("thread.composer.attachImage")
    val manageModels: String get() = t("thread.composer.manageModels")
    val setModelLabel: String get() = t("settings.models.selectModel")
    val switchModelLabel: String get() = t("thread.composer.switchModel")
    val thinkingModeTitle: String get() = t("thread.composer.modelOptions.thinking.title")
    val codexFastLabel: String get() = t("thread.composer.modelOptions.codexFast")
    val returnToLive: String get() = t("thread.returnToLive")
    val scrollToBottom: String get() = t("thread.scrollToBottom")
    val responseStopped: String get() = t("thread.responseStopped")
    val promptNavigatorTitle: String get() = t("thread.promptNavigator.title")
    val promptNavigatorOpen: String get() = t("thread.promptNavigator.open")
    val sessionAutomationsTitle: String get() = t("thread.header.sessionInfo")
    val queuedWaitingLabel: String get() = t("thread.composer.queued.label")
    val queuedSendNow: String get() = t("thread.composer.queued.guide")
    val goalFallbackTitle: String get() = t("thread.composer.goalStateFallback")
    val goalBlockedBadge: String get() = t("thread.composer.goalBlocked")
    val cancelGoalLabel: String get() = t("thread.composer.cancelGoal")
    val subagentsTitle: String get() = t("thread.subagents.workTitle")
    val subagentOpenAsChat: String get() = t("thread.subagents.openAsChat")
    val contextUsageTitle: String get() = t("thread.composer.context.panelTitle")
    val workspaceDirectoryTitle: String get() = t("workspace.picker.title")
    val workspaceFavoritesTitle: String get() = t("workspace.picker.favorites")
    val workspaceRecentTitle: String get() = t("workspace.picker.recent")
    val workspaceFilterHint: String get() = t("workspace.picker.filter")
    val workspaceShowHidden: String get() = t("workspace.picker.hidden")
    val workspaceEmptyDir: String get() = t("workspace.picker.empty")
    val workspaceDefaultDesc: String get() = t("thread.composer.workspace.defaultDescription")
    val workspaceFullDesc: String get() = t("thread.composer.workspace.fullDescription")
    val editReplaceHint: String get() = t("message.editReplaceHint")
    val editResend: String get() = t("message.confirmEditResend")
    val editFailed: String get() = t("message.editFailed")
    val expandMessage: String get() = t("message.expandUserMessage")
    val collapseMessage: String get() = t("message.collapseUserMessage")
    val showEnabledOnly: String get() = t("settings.channels.enabledOnly")
    val showReadyOnly: String get() = t("settings.apps.readyOnly")
    val searchTools: String get() = t("settings.apps.searchPlaceholder")
    val searchSkills: String get() = t("settings.skills.searchInstalled")
    val searchChannels: String get() = t("settings.channels.search")
    val overviewLabel: String get() = t("settings.nav.overview")
    val viewDetails: String get() = t("settings.usage.viewDetails")
    val switchToLight: String get() = t("workspace.navigation.lightMode")
    val switchToDark: String get() = t("workspace.navigation.darkMode")
    val homeLabel: String get() = t("workspace.navigation.home")
    val needsSetup: String get() = t("settings.values.needsSetup")
    val builtInLabel: String get() = t("settings.skills.builtinGroup")
    val customSkillsGroup: String get() = t("settings.skills.customGroup")
    val otherSkillsGroup: String get() = t("settings.skills.otherGroup")
    val noInstallNeeded: String get() = t("settings.channels.noInstallNeeded")
    val thinking: String get() = t("message.reasoningStreaming")
    val thought: String get() = t("message.reasoning")
    val working: String get() = t("message.activityLive.working")
    val activityParallel: String get() = t("message.activityLive.parallel")
    val activityWorked: String get() = t("message.activityWorked")
    val activityStopped: String get() = t("message.activityStopped")
    val toolSingle: String get() = t("message.toolSingle")
    val codeFallbackLanguage: String get() = t("code.fallbackLanguage")
    val codeCopy: String get() = t("code.copy")
    val codeCopied: String get() = t("code.copied")
    val codeCopyAria: String get() = t("code.copyAria")
    val diffUnavailable: String get() = t("message.fileEditDiffUnavailable")
    val diffTruncated: String get() = t("message.fileEditDiffTruncated")
    val diffOpenFile: String get() = t("message.fileEditOpenFile")
    val diffShowFewerLines: String get() = t("message.fileEditShowFewerLines")
    val traceLoadFailed: String get() = t("message.traceDetailsLoadFailed")
    val historyLoadFailed: String get() = t("thread.history.loadFailed")
    val filePreviewFailed: String get() = t("filePreview.failed")
    val filePreviewTruncated: String get() = t("filePreview.truncated")
    val filePreviewTabPreview: String get() = t("filePreview.preview")
    val filePreviewTabSource: String get() = t("filePreview.source")

    fun diffShowMoreLines(count: Int): String = t("message.fileEditShowMoreLines", "count" to "$count")
    fun activityWorkedFor(duration: String): String = t("message.activityWorkedFor", "duration" to duration)
    fun activityStoppedFor(duration: String): String = t("message.activityStoppedFor", "duration" to duration)
    fun toolMany(count: Int): String = t("message.toolMany", "count" to "$count")
    fun loadOlder(count: Int): String = t("chat.showMore", "count" to "$count")
    val loadOlder: String get() = loadOlder(80)
    fun retryInSeconds(seconds: Int): String = t("message.retryWaiting", "seconds" to "$seconds")
    fun fallbackModelNotice(model: String): String = t("thread.composer.fallbackNotice", "model" to model)
    fun reauthNotice(provider: String): String = t("thread.composer.reauthNotice", "provider" to provider)
    fun contextTooltip(percent: Int): String = t("thread.composer.context.tooltip", "percent" to "$percent")

    private fun normalizeThinkingLevel(level: String): String = when (level.trim().lowercase()) {
        "", "default", "auto" -> "auto"
        "off", "disabled", "disable", "none" -> "none"
        "on", "enabled", "enable" -> "medium"
        else -> level.trim().lowercase()
    }

    fun thinkingOptionName(level: String): String {
        val norm = normalizeThinkingLevel(level)
        val key = "thread.composer.modelOptions.thinking.name.$norm"
        if (hasKey(key)) return t(key)
        val shortKey = "thread.composer.modelOptions.thinking.short.$norm"
        if (hasKey(shortKey)) return t(shortKey)
        return norm.replaceFirstChar { it.uppercase() }
    }

    fun thinkingOptionShort(level: String): String {
        val norm = normalizeThinkingLevel(level)
        val shortKey = "thread.composer.modelOptions.thinking.short.$norm"
        if (hasKey(shortKey)) return t(shortKey)
        return thinkingOptionName(norm)
    }

    fun thinkingOptionHelp(level: String): String {
        val norm = normalizeThinkingLevel(level)
        val key = "thread.composer.modelOptions.thinking.help.$norm"
        return if (hasKey(key)) t(key) else ""
    }

    fun subagentStateLabel(state: String): String {
        val key = "thread.subagents.states.$state"
        return if (hasKey(key)) t(key) else state
    }

    fun attachmentError(error: AttachmentValidationError, maxCount: Int = 4): String = when (error) {
        AttachmentValidationError.TOO_MANY_FILES -> t("thread.composer.imageRejected.too_many_attachments", "max" to "$maxCount")
        AttachmentValidationError.FILE_TOO_LARGE -> t("errors.messageTooBig.title")
        AttachmentValidationError.VIDEO_TOO_LARGE -> t("errors.messageTooBig.title")
        AttachmentValidationError.TOTAL_TOO_LARGE -> t("thread.composer.imageRejected.total_too_large")
        AttachmentValidationError.UPLOAD_UNAVAILABLE -> t("connection.closed")
        AttachmentValidationError.UPLOAD_FAILED -> t("errors.turnRejected.title")
    }

    fun compactionLabel(reason: String?, phase: String): String {
        val r = reason?.trim()?.lowercase(Locale.ROOT)
        val p = phase.trim().lowercase(Locale.ROOT).ifBlank { "succeeded" }
        if (!r.isNullOrBlank()) {
            val specific = "thread.compaction.reasons.$r.$p"
            if (hasKey(specific)) return t(specific)
        }
        val generic = "thread.compaction.$p"
        return if (hasKey(generic)) t(generic) else t("thread.compaction.succeeded")
    }

    fun retryErrorLabel(errorKind: String): String = when (errorKind.lowercase(Locale.ROOT)) {
        "rate_limit" -> t("message.retryRateLimit")
        "timeout" -> t("message.retryTimeout")
        "connection" -> t("message.retryConnection")
        "server" -> t("message.retryServer")
        else -> t("message.retryUnknown")
    }

    fun recoveryHeadline(reason: String?, status: String): String = when {
        status == "failed" -> t("recovery.failed")
        reason == "restart" -> t("recovery.restart")
        reason == "uncertain_tool" -> t("recovery.uncertainTool")
        reason == "interrupted_again" -> t("recovery.interruptedAgain")
        else -> t("recovery.interrupted")
    }

    fun failureTitle(errorKind: String?): String = when (errorKind?.lowercase(Locale.ROOT)) {
        "authentication", "auth" -> t("errors.modelRequestFailed.authenticationTitle")
        "billing", "quota" -> t("errors.modelRequestFailed.billingTitle")
        "rate_limit" -> t("errors.modelRequestFailed.rateLimitTitle")
        "timeout" -> t("errors.modelRequestFailed.timeoutTitle")
        "connection" -> t("errors.modelRequestFailed.connectionTitle")
        "server" -> t("errors.modelRequestFailed.serverTitle")
        "image_input" -> t("errors.modelRequestFailed.imageInputTitle")
        else -> t("errors.modelRequestFailed.unknownTitle")
    }

    fun localizeToolLabel(
        rawName: String,
        state: ToolCallState,
        action: String? = null,
        fallback: String = rawName,
    ): String {
        val n = rawName.lowercase(Locale.ROOT)
        val act = action?.lowercase(Locale.ROOT)
        val running = state == ToolCallState.RUNNING
        val failed = state == ToolCallState.FAILED
        return when {
            n == "read_file" -> when {
                running -> t("message.agentActivity.readingFile")
                failed -> t("message.agentActivity.readFileFailed")
                else -> t("message.agentActivity.readFile")
            }
            n == "write_file" -> when {
                running -> t("message.agentActivity.writingFile")
                failed -> t("message.agentActivity.writeFileFailed")
                else -> t("message.agentActivity.wroteFile")
            }
            n == "edit_file" || n == "apply_patch" -> when {
                running -> t("message.agentActivity.editingFileShort")
                failed -> t("message.agentActivity.editFileFailedShort")
                else -> t("message.agentActivity.editedFileShort")
            }
            n == "grep" || n == "search_files" -> when {
                running -> t("message.agentActivity.searchingFiles")
                failed -> t("message.agentActivity.searchFilesFailed")
                else -> t("message.agentActivity.searchedFiles")
            }
            n == "find_files" || n == "glob" -> when {
                running -> t("message.agentActivity.findingFiles")
                failed -> t("message.agentActivity.findFilesFailed")
                else -> t("message.agentActivity.foundFiles")
            }
            n == "list_dir" || n == "list_files" -> when {
                running -> t("message.agentActivity.listingFiles")
                failed -> t("message.agentActivity.listFilesFailed")
                else -> t("message.agentActivity.listedFiles")
            }
            n == "exec" || n == "shell" || n == "bash" || n == "run_command" -> when {
                running -> t("message.agentActivity.runningCommand")
                failed -> t("message.agentActivity.commandFailed")
                else -> t("message.agentActivity.ranCommand")
            }
            n == "exec_session" -> when {
                running -> t("message.agentActivity.waitingCommandOutput")
                failed -> t("message.agentActivity.checkCommandError")
                else -> t("message.agentActivity.commandCompleted")
            }
            n == "web_search" -> when {
                running -> t("message.activityLive.webSearch")
                failed -> t("message.agentActivity.searchFailedPlain")
                else -> t("message.agentActivity.searchedPlain")
            }
            n == "web_fetch" -> when {
                running -> t("message.activityLive.webFetch")
                failed -> t("message.agentActivity.readSourceFailed")
                else -> t("message.agentActivity.readSource")
            }
            n == "spawn" || (n == "subagent" && act == "create") -> when {
                running -> t("message.agentActivity.delegatingTask")
                failed -> t("message.agentActivity.delegateTaskFailed")
                else -> t("message.agentActivity.delegatedTask")
            }
            n == "subagent" && act == "send" -> when {
                running -> t("message.agentActivity.messagingSubtask")
                failed -> t("message.agentActivity.messageSubtaskFailed")
                else -> t("message.agentActivity.queuedSubtaskMessage")
            }
            n == "subagent" && act == "cancel" -> when {
                running -> t("message.agentActivity.stoppingSubtask")
                failed -> t("message.agentActivity.stopSubtaskFailed")
                else -> t("message.agentActivity.requestedSubtaskStop")
            }
            n == "subagent" -> when {
                running -> t("message.agentActivity.checkingSubtask")
                failed -> t("message.agentActivity.checkSubtaskFailed")
                else -> t("message.agentActivity.checkedSubtask")
            }
            n == "read_session" -> when {
                running -> t("message.agentActivity.readingSession")
                failed -> t("message.agentActivity.readSessionFailed")
                else -> t("message.agentActivity.readSession")
            }
            else -> fallback
        }
    }

    /** Backwards-compatible 2-arg overload (defaults to completed tense). */
    fun localizeToolLabel(rawName: String, fallback: String): String =
        localizeToolLabel(rawName = rawName, state = ToolCallState.DONE, action = null, fallback = fallback)

    fun formatActivitySummary(stats: ActivitySummaryStats): String {
        if (stats.runningCount > 0) {
            if (stats.runningCount > 1) return activityParallel
            val name = stats.activeToolName
            return if (name != null) {
                localizeToolLabel(name, ToolCallState.RUNNING, fallback = stats.activeToolLabel ?: working)
            } else working
        }
        val parts = mutableListOf<String>()
        if (stats.commandCount > 0) {
            parts.add(
                if (stats.commandCount == 1) t("message.activitySummaryCommands_one", "count" to "1")
                else t("message.activitySummaryCommands_other", "count" to "${stats.commandCount}"),
            )
        }
        if (stats.lookupCount > 0) {
            parts.add(
                if (stats.lookupCount == 1) t("message.activitySummaryInspect_one", "count" to "1")
                else t("message.activitySummaryInspect_other", "count" to "${stats.lookupCount}"),
            )
        }
        if (stats.subagentCount > 0) {
            parts.add(
                if (stats.subagentCount == 1) t("message.activitySummarySubagents_one", "count" to "1")
                else t("message.activitySummarySubagents_other", "count" to "${stats.subagentCount}"),
            )
        }
        if (stats.fileEditCount > 0) {
            parts.add(
                if (stats.fileEditCount == 1) t("message.activitySummaryEdits_one", "count" to "1")
                else t("message.activitySummaryEdits_other", "count" to "${stats.fileEditCount}"),
            )
        }
        if (parts.isNotEmpty()) return parts.joinToString(" · ")
        val latestName = stats.latestToolName
        if (stats.totalTools == 1 && latestName != null) {
            return localizeToolLabel(latestName, ToolCallState.DONE, fallback = stats.latestToolLabel ?: toolSingle)
        }
        return if (stats.totalTools > 1) toolMany(stats.totalTools) else activityWorked
    }

    val forkDivider: String get() = t("thread.forkedFromHistory")
    val compacted: String get() = t("thread.compaction.succeeded")
    val editMessage: String get() = t("message.editMessage")
    val forkFromHere: String get() = t("message.forkFromHere")
    val copy: String get() = t("message.copyReply")
    val copied: String get() = t("message.copiedReply")
    val quote: String get() = mobile("quoteVerb")
    val quotedContextLabel: String get() = t("thread.composer.quotedContext")
    val fullAccess: String get() = t("thread.composer.workspace.full")
    val workspaceScope: String get() = t("thread.composer.workspace.default")
    val selectModel: String get() = t("settings.models.selectModel")
    val selectWorkspace: String get() = t("workspace.picker.title")
    val filePreview: String get() = t("filePreview.aria")
    val inspectTrace: String get() = t("recovery.details")
    val continueRun: String get() = t("recovery.continue")

    // ==================== Extensions (CLI Apps, MCP, Skills, Channels) ====================

    val appsTitle: String get() = t("settings.nav.apps")
    val appsTab: String get() = t("settings.apps.featured")
    val skillsTab: String get() = t("settings.nav.skills")
    val channelsTab: String get() = t("settings.nav.channels")
    val filterAll: String get() = t("settings.apps.allTypes")
    val filterCli: String get() = t("settings.apps.filterCli")
    val filterMcp: String get() = t("settings.apps.filterMcp")
    val filterReady: String get() = t("settings.values.ready")
    val addCustomMcp: String get() = t("settings.mcp.customAction")
    val importJson: String get() = t("settings.mcp.importAction")
    val install: String get() = t("settings.cliApps.install")
    val uninstallCli: String get() = t("settings.cliApps.uninstall")
    val installSkill: String get() = t("settings.skills.marketplaceInstall")
    val update: String get() = t("settings.about.updateNow")
    val enabled: String get() = t("settings.values.enabled")
    val disabled: String get() = t("settings.values.disabled")
    val installedTab: String get() = t("settings.skills.installedTab")
    val discoverTab: String get() = t("settings.skills.discoverTab")
    val marketplaceUnavailable: String get() = t("settings.skills.marketplaceTrendingUnavailable")
    val skillLoadFailed: String get() = t("settings.skills.loadFailed")
    val skillDeleteFailed: String get() = t("settings.skills.deleteFailed")
    val pendingPairing: String get() = t("app.pairing.title")
    val approve: String get() = mobile("approve")
    val deny: String get() = t("app.pairing.deny")
    val confirmDeny: String get() = t("app.pairing.confirmDeny")
    val reconnect: String get() = t("settings.mcp.reconnect")
    val mcpRemove: String get() = t("settings.mcp.remove")
    val mcpTest: String get() = t("settings.mcp.test")
    val mcpConnect: String get() = t("settings.mcp.configure")
    val mcpServerName: String get() = t("settings.mcp.serverName")
    val mcpCommand: String get() = t("settings.mcp.command")
    val mcpServerUrl: String get() = t("settings.mcp.serverUrl")
    val mcpTransport: String get() = t("settings.mcp.transport")
    val noAdditionalFields: String get() = mobile("noConfigFields")
    val checkConnection: String get() = t("settings.channels.checkConnection")
    val saveAndEnable: String get() = t("settings.channels.saveAndEnable")
    val saveSettings: String get() = t("settings.channels.saveSettings")
    val savedSettingsToast: String get() = t("settings.channels.savedSettings")
    val installDependencies: String get() = t("settings.channels.installDependencies")
    val restartRequired: String get() = t("settings.status.savedRestartApply")
    val restartNanobot: String get() = t("settings.rows.restart")

    // ==================== Automations ====================

    val automationsTitle: String get() = t("settings.nav.automations")
    val tasksTab: String get() = t("settings.automations.views.tasks")
    val calendarTab: String get() = t("settings.automations.views.calendar")
    val todayLabel: String get() = t("settings.automations.calendar.today")
    val noAutomations: String get() = t("settings.automations.empty")
    val automationNameLabel: String get() = t("settings.automations.fields.name")
    val automationCronLabel: String get() = t("settings.automations.fields.cronExpression")
    val automationEveryLabel: String get() = t("settings.automations.fields.every")
    val automationRunAtLabel: String get() = t("settings.automations.fields.runAt")
    val automationLinkedChat: String get() = t("settings.automations.chat.label")
    val automationChangeChat: String get() = t("settings.automations.chat.change")
    val taskPromptLabel: String get() = t("settings.automations.chat.message")
    val filterActive: String get() = t("settings.automations.filters.active")
    val filterPaused: String get() = t("settings.automations.filters.paused")
    val filterFailed: String get() = t("settings.automations.filters.failed")
    val quickAutomationPlaceholder: String get() = t("settings.automations.createPrompt")
    val runNow: String get() = t("settings.automations.runNow")
    val inspectOutput: String get() = t("settings.automations.runDetails.result")
    val automationTriggered: String get() = mobile("triggered")
    val automationNoOutput: String get() = mobile("noOutput")

    // ==================== Settings (All 9 WebUI Sections) ====================

    val settingsTitle: String get() = t("sidebar.settings")
    val settingsLoadError: String get() = t("settings.status.loadError")
    val searchSettingsPlaceholder: String get() = t("settings.search.placeholder")
    val gateways: String get() = t("settings.rows.gateway")
    val tokenUsage: String get() = t("settings.nav.usage")
    val tokens30d: String get() = t("settings.usage.shortTitle")
    val volume30d: String get() = t("settings.usage.volume30d")
    val last30Days: String get() = t("settings.usage.last30Days")
    val noUsageActivity: String get() = t("settings.usage.noActivity")
    val requests30d: String get() = t("settings.usage.requests")
    val cacheShort: String get() = t("settings.usage.cacheShort")
    val cacheHitRate: String get() = t("settings.usage.cacheHitRate")
    val dailyAverageLabel: String get() = t("settings.usage.dailyAverageLabel")
    val peakDayLabel: String get() = t("settings.usage.peakDayLabel")
    val streak: String get() = t("settings.usage.activeDaysLabel")
    val usageBySource: String get() = t("settings.usage.bySource")
    val usageModelsArena: String get() = t("settings.usage.modelsArenaTitle")
    val usageModelRanking: String get() = t("settings.usage.modelRankingTitle")
    val usageMostUsed: String get() = t("settings.usage.mostUsedBadge")
    val usageModeDaily: String get() = t("settings.usage.modes.daily")
    val usageModeWeekly: String get() = t("settings.usage.modes.weekly")
    val usageBreakdownModels: String get() = t("settings.usage.breakdownModes.models")
    val usageBreakdownCache: String get() = t("settings.usage.breakdownModes.cache")
    val personalization: String get() = t("settings.sections.interface")
    val appearance: String get() = t("settings.nav.appearance")
    val notifications: String get() = t("settings.nav.notifications")
    val aiAndCapabilities: String get() = t("settings.sections.ai")
    val modelsAndProviders: String get() = t("settings.nav.models")
    val capabilities: String get() = t("settings.nav.capabilities")
    val systemAndDevices: String get() = t("settings.sections.system")
    val systemSettings: String get() = t("settings.nav.runtime")
    val advancedSettings: String get() = t("settings.nav.advanced")
    val mobileDevices: String get() = t("mobileDevices.section")
    val about: String get() = t("settings.nav.about")
    val overviewModel: String get() = t("settings.overview.model")
    val overviewWebSearch: String get() = t("settings.overview.webSearch")
    val overviewImageGen: String get() = t("settings.overview.imageGeneration")
    val overviewVoiceInput: String get() = t("settings.overview.voiceInput")
    val notConfigured: String get() = t("settings.values.notConfigured")

    // Appearance & Custom Background
    val themeMode: String get() = t("settings.rows.theme")
    val themeSystem: String get() = t("settings.appearance.system")
    val themeLight: String get() = t("settings.values.light")
    val themeDark: String get() = t("settings.values.dark")
    val themeStyle: String get() = t("settings.appearance.style")
    val stylePlain: String get() = t("settings.values.default")
    val stylePaper: String get() = t("settings.appearance.paper")
    val styleSunset: String get() = t("settings.appearance.sunset")
    val styleCustom: String get() = t("settings.appearance.custom")
    val customStyleTitle: String get() = t("settings.appearance.customStyle")
    val styleTexture: String get() = t("settings.appearance.texture")
    val styleWallpaper: String get() = t("settings.appearance.wallpaper")
    val customStyleHelp: String get() = mobile("customStyleHelpMobile")
    val wallpaperHelp: String get() = t("settings.appearance.wallpaperHelp")
    val backgroundChoose: String get() = t("settings.appearance.backgroundChoose")
    val backgroundReplace: String get() = t("settings.appearance.backgroundReplace")
    val backgroundRemove: String get() = t("settings.appearance.backgroundRemove")
    val backgroundBlur: String get() = t("settings.appearance.backgroundBlur")
    val backgroundFade: String get() = t("settings.appearance.backgroundFade")
    val backgroundSampleTitle: String get() = t("settings.appearance.backgroundSampleTitle")
    val backgroundSampleBody: String get() = t("settings.appearance.backgroundSampleBody")
    val backgroundLowFadeWarning: String get() = t("settings.appearance.backgroundLowFadeWarning")
    val readingSection: String get() = t("settings.appearance.reading")
    val readingSize: String get() = t("settings.rows.readingTextSize")
    val readingCustomSize: String get() = t("settings.appearance.customSize")
    val readingPreview: String get() = t("settings.appearance.previewText")
    val brandLogosLabel: String get() = t("settings.rows.brandLogos")
    val brandLogosHelp: String get() = t("settings.legal.thirdPartyBrands")
    val streamingTextLabel: String get() = t("settings.rows.streamingText")
    val streamLetter: String get() = t("settings.values.streamLetter")
    val streamWord: String get() = t("settings.values.streamWord")
    val streamPhrase: String get() = t("settings.values.streamPhrase")
    val streamLetterHelp: String get() = t("settings.appearance.streamLetterHelp")
    val streamWordHelp: String get() = t("settings.appearance.streamWordHelp")
    val streamPhraseHelp: String get() = t("settings.appearance.streamPhraseHelp")
    val streamPlay: String get() = t("settings.appearance.streamPlay")
    val streamPause: String get() = t("settings.appearance.streamPause")
    val streamPreviewPrompt: String get() = t("settings.appearance.streamPreviewPrompt")
    val interfaceSection: String get() = t("settings.sections.interface")
    val language: String get() = t("settings.rows.language")
    val codeWrap: String get() = t("settings.rows.codeWrap")
    val codeWrapHelp: String get() = t("settings.help.codeWrap")
    val processSection: String get() = t("settings.appearance.process")
    val activityDetail: String get() = t("settings.rows.activityMode")
    val activityAuto: String get() = t("settings.values.collapsed")
    val activityExpanded: String get() = t("settings.values.expanded")
    val diffDisplay: String get() = t("settings.rows.fileEditDisplay")
    val diffSummary: String get() = t("settings.values.summary")
    val diffInline: String get() = t("settings.values.diff")
    val diffCollapsed: String get() = t("settings.values.collapsedDiff")

    // Notifications, Models, Providers, System, Advanced, Mobile Devices, About
    val notifyEnable: String get() = mobile("notificationsTitle")
    val notifySound: String get() = t("settings.rows.notificationSound")
    val notifySoundHelp: String get() = t("settings.help.notificationSound")
    val notifyPreview: String get() = t("settings.rows.notificationReplyPreview")
    val notifyPreviewHelp: String get() = t("settings.help.notificationReplyPreview")
    val notifyTest: String get() = t("settings.notifications.test")
    val notifyTestBody: String get() = t("settings.notifications.testBody")
    val notifyCompleted: String get() = t("settings.notifications.completed")
    val notifyFailed: String get() = t("settings.notifications.failed")
    val notifyInterrupted: String get() = t("settings.notifications.interrupted")
    val notifyOpenSettings: String get() = mobile("enableNotificationsInSettings")
    val modelPresets: String get() = t("settings.models.presets")
    val modelCallOrderTitle: String get() = t("settings.models.callOrder")
    val modelPrimaryBadge: String get() = t("settings.models.primary")
    val modelOtherPresets: String get() = t("settings.models.otherPresets")
    val modelPresetSaved: String get() = t("settings.models.presetCreated")
    val modelImageInput: String get() = t("settings.models.imageInput")
    val modelReasoningEffort: String get() = t("settings.models.reasoningEffort")
    val addPreset: String get() = t("settings.models.newPreset")
    val newPresetHelp: String get() = t("settings.models.newPresetHelp")
    val presetNameLabel: String get() = t("settings.models.presetName")
    val providerLabel: String get() = t("settings.rows.provider")
    val modelLabel: String get() = t("settings.rows.model")
    val maxTokensLabel: String get() = t("settings.models.maxTokens")
    val contextWindowLabel: String get() = t("settings.rows.contextWindow")
    val temperatureLabel: String get() = t("settings.models.temperature")
    val providers: String get() = t("settings.nav.providers")
    val apiKeyLabel: String get() = t("settings.byok.apiKey")
    val apiBaseLabel: String get() = t("settings.byok.apiBase")
    val useProxyLabel: String get() = t("settings.network.useProxy")
    val sharedProxyTitle: String get() = t("settings.runtimeConfig.groups.proxy.title")
    val sandboxTitle: String get() = t("settings.sandbox.title")
    val sandboxCheck: String get() = t("settings.sandbox.check")
    val pairAnotherDevice: String get() = t("mobileDevices.pairButton")
    val regenerateCode: String get() = t("mobileDevices.regenerate")
    val copyPairingCode: String get() = t("mobileDevices.copyCode")
    val enableLan: String get() = t("mobileDevices.enableLan")
    val lanEnabledRestart: String get() = t("mobileDevices.lanEnabledRestart")
    val revoke: String get() = t("mobileDevices.revoke")
    val removeDevice: String get() = t("mobileDevices.delete")
    val revoked: String get() = t("mobileDevices.statusRevoked")
    val deviceActive: String get() = t("mobileDevices.statusActive")
    val noPairedDevices: String get() = t("mobileDevices.pairDescription", "count" to "0")
    val aboutVersionTitle: String get() = t("settings.about.version")
    val checkForUpdates: String get() = t("settings.about.checkForUpdates")
    val upToDate: String get() = t("settings.about.upToDate")
    val sourceCode: String get() = t("settings.about.sourceCode")
    val documentation: String get() = t("settings.about.documentation")
    val reportIssue: String get() = t("settings.about.reportIssue")

    fun activeDevices(count: Int): String = t("mobileDevices.pairDescription", "count" to "$count")
    fun deviceRevokedToast(name: String): String = t("mobileDevices.revoked", "name" to name)
    fun deviceDeletedToast(name: String): String = t("mobileDevices.deleted", "name" to name)
    fun updateAvailableLabel(version: String): String = t("settings.about.updateAvailable", "version" to version)

    companion object {
        fun forContext(context: Context, localePref: String): AppStrings {
            val resolved = normalizeWebUiLocale(localePref)
            val enMap = WebUiLocaleCache.loadCommon(context.applicationContext, "en")
            val primaryMap = if (resolved.code == "en") enMap else WebUiLocaleCache.loadCommon(context.applicationContext, resolved.code)
            return AppStrings(
                locale = resolved,
                primary = primaryMap,
                fallback = enMap,
                appContext = context.applicationContext,
            )
        }
    }
}

private val FallbackEmptyStrings = AppStrings(
    locale = SupportedWebUiLocales.first(),
    primary = emptyMap(),
    fallback = emptyMap(),
)

val LocalStrings = staticCompositionLocalOf { FallbackEmptyStrings }

@Composable
fun ProvideStrings(localePref: String, content: @Composable () -> Unit) {
    val context = LocalContext.current
    val resolved = remember(localePref) { normalizeWebUiLocale(localePref) }
    val strings = remember(resolved.code) {
        AppStrings.forContext(context, resolved.code)
    }
    val layoutDir = if (resolved.isRtl) LayoutDirection.Rtl else LayoutDirection.Ltr
    CompositionLocalProvider(
        LocalStrings provides strings,
        LocalLayoutDirection provides layoutDir,
        content = content,
    )
}
