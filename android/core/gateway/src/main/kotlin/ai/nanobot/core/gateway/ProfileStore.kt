package ai.nanobot.core.gateway

import ai.nanobot.core.protocol.GatewayProfile
import ai.nanobot.core.protocol.ProtocolJson
import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer
import java.util.concurrent.ConcurrentHashMap

@Serializable
data class AppPreferences(
    val themeMode: String = "system", // system | light | dark
    val themeStyle: String = "plain", // plain | paper | sunset | custom
    val customBackgroundMode: String = "wallpaper", // wallpaper | texture
    val customWallpaperPath: String? = null,
    val customTextureLightPath: String? = null,
    val customTextureDarkPath: String? = null,
    val customWallpaperBlur: Int = 5, // 0..20 px (matches WebUI default 5px)
    val customWallpaperFade: Int = 88, // 0..100 % (matches WebUI default 88%)
    val customBackgroundVersion: Long = 0L,
    val readingSize: String = "standard", // small | standard | large | custom
    val customReadingTextSize: Int = 16, // 14..28 px
    val streamingTextMode: String = "letter", // letter | word | phrase (matches WebUI local-preferences.ts)
    val brandLogos: Boolean = true,
    val locale: String = "system", // system | en | zh-CN | zh-TW | fr | ja | ko | es | pt-BR | vi | id | he | ru
    val codeWrap: Boolean = true,
    val activityMode: String = "auto", // auto | expanded
    val fileEditMode: String = "summary", // summary | diff | collapsed_diff
    val notificationsEnabled: Boolean = false,
    val notificationSound: Boolean = false,
    val notificationPreview: Boolean = false,
    val reasoningEffort: String? = null, // null | none | minimal | low | medium | high | xhigh | max
    val codexFastMode: Boolean = false,
) {
    val effectiveReadingSp: Int
        get() = when (readingSize) {
            "small" -> 15
            "large" -> 18
            "custom" -> customReadingTextSize.coerceIn(14, 28)
            else -> 16
        }
}

class ProfileStore(context: Context) {
    private val appContext = context.applicationContext
    private val secretPrefs: SharedPreferences = createSecurePrefs(appContext)
    private val uiPrefs: SharedPreferences = appContext.getSharedPreferences(UI_PREFS_NAME, Context.MODE_PRIVATE)

    fun loadProfiles(): List<GatewayProfile> {
        val raw = secretPrefs.getString(KEY_PROFILES, null) ?: return emptyList()
        return runCatching {
            ProtocolJson.decodeFromString(ListSerializer(GatewayProfile.serializer()), raw)
        }.getOrDefault(emptyList())
    }

    fun saveProfiles(profiles: List<GatewayProfile>) {
        val encoded = ProtocolJson.encodeToString(ListSerializer(GatewayProfile.serializer()), profiles)
        secretPrefs.edit().putString(KEY_PROFILES, encoded).apply()
    }

    fun loadActiveProfileId(): String? = secretPrefs.getString(KEY_ACTIVE_PROFILE, null)

    fun saveActiveProfileId(id: String?) {
        secretPrefs.edit().putString(KEY_ACTIVE_PROFILE, id).apply()
    }

    fun loadPreferences(): AppPreferences {
        val raw = uiPrefs.getString(KEY_PREFERENCES, null)
            ?: secretPrefs.getString(KEY_PREFERENCES, null)
            ?: return AppPreferences()
        return runCatching {
            ProtocolJson.decodeFromString(AppPreferences.serializer(), raw)
        }.getOrDefault(AppPreferences())
    }

    fun savePreferences(preferences: AppPreferences) {
        val encoded = ProtocolJson.encodeToString(AppPreferences.serializer(), preferences)
        uiPrefs.edit().putString(KEY_PREFERENCES, encoded).apply()
    }

    private fun createSecurePrefs(context: Context): SharedPreferences {
        fun open(): SharedPreferences {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            return EncryptedSharedPreferences.create(
                context,
                SECURE_PREFS_NAME,
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            )
        }
        return runCatching { open() }.recoverCatching {
            // Recreate corrupted Keystore-backed store once instead of writing bearer tokens in plaintext.
            context.deleteSharedPreferences(SECURE_PREFS_NAME)
            open()
        }.getOrElse {
            InMemorySharedPreferences()
        }
    }

    companion object {
        private const val SECURE_PREFS_NAME = "nanobot_secure_store"
        private const val UI_PREFS_NAME = "nanobot_ui_prefs"
        private const val KEY_PROFILES = "profiles_v1"
        private const val KEY_ACTIVE_PROFILE = "active_profile_id_v1"
        private const val KEY_PREFERENCES = "preferences_v2"
    }
}

private class InMemorySharedPreferences : SharedPreferences {
    private val map = ConcurrentHashMap<String, Any?>()

    override fun getAll(): MutableMap<String, *> = map.toMutableMap()
    override fun getString(key: String?, defValue: String?): String? = (map[key] as? String) ?: defValue
    @Suppress("UNCHECKED_CAST")
    override fun getStringSet(key: String?, defValues: MutableSet<String>?): MutableSet<String>? =
        (map[key] as? Set<String>)?.toMutableSet() ?: defValues
    override fun getInt(key: String?, defValue: Int): Int = (map[key] as? Int) ?: defValue
    override fun getLong(key: String?, defValue: Long): Long = (map[key] as? Long) ?: defValue
    override fun getFloat(key: String?, defValue: Float): Float = (map[key] as? Float) ?: defValue
    override fun getBoolean(key: String?, defValue: Boolean): Boolean = (map[key] as? Boolean) ?: defValue
    override fun contains(key: String?): Boolean = key != null && map.containsKey(key)
    override fun registerOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
    override fun unregisterOnSharedPreferenceChangeListener(listener: SharedPreferences.OnSharedPreferenceChangeListener?) = Unit
    override fun edit(): SharedPreferences.Editor = object : SharedPreferences.Editor {
        private val pending = LinkedHashMap<String, Any?>()
        private var clearAll = false
        override fun putString(key: String?, value: String?) = apply { if (key != null) pending[key] = value }
        override fun putStringSet(key: String?, values: MutableSet<String>?) = apply { if (key != null) pending[key] = values?.toSet() }
        override fun putInt(key: String?, value: Int) = apply { if (key != null) pending[key] = value }
        override fun putLong(key: String?, value: Long) = apply { if (key != null) pending[key] = value }
        override fun putFloat(key: String?, value: Float) = apply { if (key != null) pending[key] = value }
        override fun putBoolean(key: String?, value: Boolean) = apply { if (key != null) pending[key] = value }
        override fun remove(key: String?) = apply { if (key != null) pending[key] = null }
        override fun clear() = apply { clearAll = true }
        override fun commit(): Boolean {
            if (clearAll) map.clear()
            pending.forEach { (k, v) -> if (v == null) map.remove(k) else map[k] = v }
            return true
        }
        override fun apply() { commit() }
    }
}
