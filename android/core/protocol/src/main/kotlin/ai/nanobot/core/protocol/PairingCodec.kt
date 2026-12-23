package ai.nanobot.core.protocol

import kotlinx.serialization.SerialName
import kotlinx.serialization.Serializable
import kotlinx.serialization.json.Json
import java.net.URI
import java.net.URLDecoder
import java.nio.charset.StandardCharsets
import java.util.Base64

const val PAIRING_CODE_PREFIX = "nbmp1."
const val PAIRING_URI_PREFIX = "nanobot://pair"

enum class PairingErrorCode {
    EMPTY_CODE,
    MISSING_URI_CODE,
    UNRECOGNIZED_FORMAT,
    EMPTY_PAYLOAD,
    MISSING_TOKEN,
    EXPIRED,
    NO_REACHABLE_URLS,
}

class PairingCodecException(
    val code: PairingErrorCode,
    message: String = code.name,
) : IllegalArgumentException(message)

@Serializable
data class PairingPayload(
    @SerialName("v") val version: Int = 1,
    @SerialName("t") val compactToken: String = "",
    @SerialName("pair_token") val verboseToken: String = "",
    @SerialName("u") val compactUrls: List<String> = emptyList(),
    @SerialName("urls") val verboseUrls: List<String> = emptyList(),
    @SerialName("g") val compactGatewayId: String = "",
    @SerialName("gateway_id") val verboseGatewayId: String = "",
    @SerialName("n") val compactGatewayName: String = "",
    @SerialName("gateway_name") val verboseGatewayName: String = "",
    @SerialName("e") val compactExpiresAt: Long = 0L,
    @SerialName("expires_at") val verboseExpiresAt: Long = 0L,
) {
    val pairToken: String get() = compactToken.ifBlank { verboseToken }
    val urls: List<String> get() = compactUrls.ifEmpty { verboseUrls }
    val gatewayId: String get() = compactGatewayId.ifBlank { verboseGatewayId }
    val gatewayName: String get() = compactGatewayName.ifBlank { verboseGatewayName }
    val expiresAt: Long get() = if (compactExpiresAt > 0L) compactExpiresAt else verboseExpiresAt

    fun isExpired(nowEpochSeconds: Long = System.currentTimeMillis() / 1000L): Boolean =
        expiresAt > 0L && nowEpochSeconds >= expiresAt

    fun remainingSeconds(nowEpochSeconds: Long = System.currentTimeMillis() / 1000L): Long =
        if (expiresAt <= 0L) 0L else (expiresAt - nowEpochSeconds).coerceAtLeast(0L)
}

object PairingCodec {
    private val json = Json {
        ignoreUnknownKeys = true
        isLenient = true
    }

    private val whitespaceRegex = Regex("\\s+")

    /**
     * Parses either a `nanobot://pair?code=nbmp1...` URI or a raw `nbmp1.<base64url>` pairing code.
     * Strips internal whitespace/newlines so wrapped terminal or clipboard copies decode cleanly.
     */
    fun decode(rawInput: String): Result<PairingPayload> = runCatching {
        val compact = rawInput.replace(whitespaceRegex, "")
        if (compact.isEmpty()) {
            throw PairingCodecException(PairingErrorCode.EMPTY_CODE)
        }

        val code = when {
            compact.startsWith(PAIRING_URI_PREFIX, ignoreCase = true) -> {
                val uri = URI(compact)
                val query = uri.rawQuery.orEmpty()
                val extracted = query
                    .split("&")
                    .mapNotNull { part ->
                        val idx = part.indexOf('=')
                        if (idx <= 0) null
                        else part.substring(0, idx) to URLDecoder.decode(
                            part.substring(idx + 1),
                            StandardCharsets.UTF_8.name(),
                        )
                    }
                    .firstOrNull { it.first == "code" }
                    ?.second
                    ?.replace(whitespaceRegex, "")
                if (extracted.isNullOrEmpty()) {
                    throw PairingCodecException(PairingErrorCode.MISSING_URI_CODE)
                }
                extracted
            }

            else -> compact
        }

        if (!code.startsWith(PAIRING_CODE_PREFIX)) {
            throw PairingCodecException(PairingErrorCode.UNRECOGNIZED_FORMAT)
        }

        val encoded = code.removePrefix(PAIRING_CODE_PREFIX)
        if (encoded.isEmpty()) {
            throw PairingCodecException(PairingErrorCode.EMPTY_PAYLOAD)
        }

        val padded = when (encoded.length % 4) {
            2 -> "$encoded=="
            3 -> "$encoded="
            else -> encoded
        }
        val decodedBytes = Base64.getUrlDecoder().decode(padded)
        val payload = json.decodeFromString<PairingPayload>(decodedBytes.toString(StandardCharsets.UTF_8))
        if (payload.pairToken.isBlank()) {
            throw PairingCodecException(PairingErrorCode.MISSING_TOKEN)
        }
        payload
    }

    /**
     * Normalizes a user-supplied host or URL:
     * - Bare `localhost` / private LAN IPs default to `http://`
     * - Bare MagicDNS / domain names (e.g. `my-mac.tailnet.ts.net`) default to `https://`
     * - Trailing slashes are removed.
     */
    fun normalizeBaseUrl(raw: String): String {
        val trimmed = raw.trim().trimEnd('/')
        if (trimmed.isEmpty()) return ""
        val withScheme = if (trimmed.startsWith("http://", ignoreCase = true) ||
            trimmed.startsWith("https://", ignoreCase = true)
        ) {
            trimmed
        } else {
            val hostPart = trimmed.substringBefore('/').substringBefore(':')
            val isLanOrLocal = hostPart.equals("localhost", ignoreCase = true) ||
                hostPart.startsWith("127.") ||
                hostPart.startsWith("10.") ||
                hostPart.startsWith("192.168.") ||
                hostPart.matches(Regex("^172\\.(1[6-9]|2\\d|3[0-1])\\..*")) ||
                hostPart.endsWith(".local", ignoreCase = true) ||
                trimmed.contains(':')
            if (isLanOrLocal) "http://$trimmed" else "https://$trimmed"
        }
        return withScheme.trimEnd('/')
    }

    fun candidateUrls(payload: PairingPayload, overrideHost: String? = null): List<String> {
        val result = LinkedHashSet<String>()
        if (!overrideHost.isNullOrBlank()) {
            val normalized = normalizeBaseUrl(overrideHost)
            if (normalized.isNotEmpty()) result.add(normalized)
        }
        for (url in payload.urls) {
            val normalized = normalizeBaseUrl(url)
            if (normalized.isNotEmpty()) result.add(normalized)
        }
        return result.toList()
    }
}
