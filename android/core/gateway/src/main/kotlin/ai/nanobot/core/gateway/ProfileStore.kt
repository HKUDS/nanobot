package ai.nanobot.core.gateway

import ai.nanobot.core.protocol.GatewayProfile
import ai.nanobot.core.protocol.ProtocolJson
import android.content.Context
import android.content.SharedPreferences
import androidx.security.crypto.EncryptedSharedPreferences
import androidx.security.crypto.MasterKey
import kotlinx.serialization.Serializable
import kotlinx.serialization.builtins.ListSerializer

@Serializable
data class AppPreferences(
    val themeMode: String = "system", // system | light | dark
    val themeStyle: String = "plain", // plain | paper | sunset
    val readingSize: String = "standard", // small | standard | large
    val locale: String = "system", // system | zh-CN | en
    val codeWrap: Boolean = true,
    val activityMode: String = "auto", // auto | expanded
    val fileEditMode: String = "summary", // summary | diff | collapsed_diff
    val notificationsEnabled: Boolean = true,
    val notificationSound: Boolean = true,
    val notificationPreview: Boolean = true,
)

class ProfileStore(context: Context) {
    private val prefs: SharedPreferences = createSecurePrefs(context.applicationContext)

    fun loadProfiles(): List<GatewayProfile> {
        val raw = prefs.getString(KEY_PROFILES, null) ?: return emptyList()
        return runCatching {
            ProtocolJson.decodeFromString(ListSerializer(GatewayProfile.serializer()), raw)
        }.getOrDefault(emptyList())
    }

    fun saveProfiles(profiles: List<GatewayProfile>) {
        val encoded = ProtocolJson.encodeToString(ListSerializer(GatewayProfile.serializer()), profiles)
        prefs.edit().putString(KEY_PROFILES, encoded).apply()
    }

    fun loadActiveProfileId(): String? = prefs.getString(KEY_ACTIVE_PROFILE, null)

    fun saveActiveProfileId(id: String?) {
        prefs.edit().putString(KEY_ACTIVE_PROFILE, id).apply()
    }

    fun loadPreferences(): AppPreferences {
        val raw = prefs.getString(KEY_PREFERENCES, null) ?: return AppPreferences()
        return runCatching {
            ProtocolJson.decodeFromString(AppPreferences.serializer(), raw)
        }.getOrDefault(AppPreferences())
    }

    fun savePreferences(preferences: AppPreferences) {
        val encoded = ProtocolJson.encodeToString(AppPreferences.serializer(), preferences)
        prefs.edit().putString(KEY_PREFERENCES, encoded).apply()
    }

    private fun createSecurePrefs(context: Context): SharedPreferences =
        runCatching {
            val masterKey = MasterKey.Builder(context)
                .setKeyScheme(MasterKey.KeyScheme.AES256_GCM)
                .build()
            EncryptedSharedPreferences.create(
                context,
                "nanobot_secure_store",
                masterKey,
                EncryptedSharedPreferences.PrefKeyEncryptionScheme.AES256_SIV,
                EncryptedSharedPreferences.PrefValueEncryptionScheme.AES256_GCM,
            )
        }.getOrElse {
            context.getSharedPreferences("nanobot_store_fallback", Context.MODE_PRIVATE)
        }

    companion object {
        private const val KEY_PROFILES = "profiles_v1"
        private const val KEY_ACTIVE_PROFILE = "active_profile_id_v1"
        private const val KEY_PREFERENCES = "preferences_v2"
    }
}
