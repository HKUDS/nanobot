package ai.nanobot.core.gateway

import ai.nanobot.core.protocol.*
import android.os.Build
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import java.util.UUID
import java.util.concurrent.TimeUnit

class DeviceRevokedException(
    message: String = "device_revoked",
) : Exception(message)

class GatewayAuthRequiredException(
    val localhostOnly: Boolean = false,
    message: String = "auth_required",
) : Exception(message)

class GatewayReachabilityException(
    val candidates: List<String>,
    cause: Throwable? = null,
) : Exception("unreachable", cause)

class GatewayHttpException(
    val statusCode: Int,
    message: String,
) : Exception(message)

object LanPairingClient {
    private val jsonMediaType = "application/json; charset=utf-8".toMediaType()

    private val client: OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(6, TimeUnit.SECONDS)
        .readTimeout(10, TimeUnit.SECONDS)
        .writeTimeout(10, TimeUnit.SECONDS)
        .build()

    suspend fun redeem(
        rawCodeOrUri: String,
        overrideHost: String? = null,
        deviceName: String = defaultDeviceName(),
    ): GatewayProfile = withContext(Dispatchers.IO) {
        val payload = PairingCodec.decode(rawCodeOrUri).getOrThrow()
        if (payload.isExpired()) {
            throw PairingCodecException(PairingErrorCode.EXPIRED)
        }
        val candidates = PairingCodec.candidateUrls(payload, overrideHost)
        if (candidates.isEmpty()) {
            throw PairingCodecException(PairingErrorCode.NO_REACHABLE_URLS)
        }

        val bodyJson = buildJsonObject {
            put("pair_token", payload.pairToken)
            put("device_name", deviceName)
            put("platform", "android")
            put("model", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
        }.toString()

        var lastError: Exception? = null
        for (baseUrl in candidates) {
            try {
                val request = Request.Builder()
                    .url("$baseUrl/api/mobile/pair/redeem")
                    .post(bodyJson.toRequestBody(jsonMediaType))
                    .build()
                client.newCall(request).execute().use { resp ->
                    val respText = resp.body?.string().orEmpty()
                    if (!resp.isSuccessful) {
                        val msg = extractErrorMessage(respText) ?: "HTTP ${resp.code}"
                        if (resp.code in 400..499) {
                            throw GatewayHttpException(resp.code, msg)
                        }
                        lastError = GatewayHttpException(resp.code, msg)
                        return@use
                    }
                    val redeemed = ProtocolJson.decodeFromString(PairingRedeemResponse.serializer(), respText)
                    return@withContext GatewayProfile(
                        id = "gw_${UUID.randomUUID().toString().take(8)}",
                        name = redeemed.gatewayName.ifBlank { payload.gatewayName }.ifBlank { hostLabel(baseUrl) },
                        baseUrl = baseUrl,
                        authKind = GatewayProfile.AuthKind.DEVICE,
                        deviceId = redeemed.deviceId,
                        deviceSecret = redeemed.deviceSecret,
                        gatewayId = redeemed.gatewayId.ifBlank { payload.gatewayId }.ifBlank { null },
                        lastConnectedAt = System.currentTimeMillis(),
                    )
                }
            } catch (e: GatewayHttpException) {
                if (e.statusCode in 400..499) throw e
                lastError = e
            } catch (e: Exception) {
                lastError = e
            }
        }
        throw GatewayReachabilityException(candidates, lastError)
    }

    suspend fun verifyManualProfile(
        rawUrl: String,
        secret: String,
        customName: String? = null,
    ): GatewayProfile = withContext(Dispatchers.IO) {
        val baseUrl = PairingCodec.normalizeBaseUrl(rawUrl)
        if (baseUrl.isEmpty()) {
            throw PairingCodecException(PairingErrorCode.NO_REACHABLE_URLS)
        }
        val cleanSecret = secret.trim()
        val reqBuilder = Request.Builder().url("$baseUrl/webui/bootstrap").get()
        if (cleanSecret.isNotEmpty()) {
            reqBuilder.header("X-Nanobot-Auth", cleanSecret)
        }
        client.newCall(reqBuilder.build()).execute().use { resp ->
            val body = resp.body?.string().orEmpty()
            if (!resp.isSuccessful) {
                val msg = extractErrorMessage(body) ?: "HTTP ${resp.code}"
                if (resp.code == 401 || resp.code == 403) {
                    val localhostOnly = msg.contains("localhost", ignoreCase = true)
                    throw GatewayAuthRequiredException(localhostOnly = localhostOnly, message = msg)
                }
                throw GatewayHttpException(resp.code, msg)
            }
            val boot = ProtocolJson.decodeFromString(BootstrapResponse.serializer(), body)
            GatewayProfile(
                id = "gw_${UUID.randomUUID().toString().take(8)}",
                name = customName?.trim()?.takeIf { it.isNotEmpty() } ?: hostLabel(baseUrl),
                baseUrl = baseUrl,
                authKind = if (cleanSecret.isNotEmpty()) GatewayProfile.AuthKind.SECRET else GatewayProfile.AuthKind.NONE,
                secret = cleanSecret.ifEmpty { null },
                gatewayId = boot.terminal?.gatewayId,
                lastConnectedAt = System.currentTimeMillis(),
            )
        }
    }

    private fun extractErrorMessage(body: String): String? {
        if (body.isBlank()) return null
        return runCatching {
            val obj = ProtocolJson.parseToJsonElement(body) as? JsonObject
            listOf("message", "detail", "error").firstNotNullOfOrNull { key ->
                (obj?.get(key) as? JsonPrimitive)?.content?.takeIf { it.isNotBlank() }
            }
        }.getOrNull() ?: body.take(160)
    }

    private fun hostLabel(baseUrl: String): String =
        baseUrl.removePrefix("https://").removePrefix("http://").substringBefore('/')

    private fun defaultDeviceName(): String {
        val model = Build.MODEL.orEmpty().trim()
        val mfg = Build.MANUFACTURER.orEmpty().trim()
        return when {
            model.isBlank() -> "Android"
            mfg.isNotBlank() && !model.startsWith(mfg, ignoreCase = true) -> "$mfg $model"
            else -> model
        }
    }
}
