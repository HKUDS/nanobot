package ai.nanobot.core.design

import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.border
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.outlined.*
import androidx.compose.material.icons.rounded.*
import androidx.compose.material3.Icon
import androidx.compose.material3.Text
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.layout.ContentScale
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import coil3.compose.AsyncImage
import coil3.compose.AsyncImagePainter
import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder

/**
 * Exact WebUI Channel brand emblem (matching `webui-dark-view-channels.png`):
 * - `websocket`: unboxed crisp orange nanobot cat mark.
 * - Official colored brand SVGs (`wechat`, `linear`, `mattermost`, `signal`, `whatsapp`, `discord`,
 *   `telegram`, `qq`): rendered crisp inside a clean `7dp`-rounded white badge.
 * - `matrix`: crisp monochrome SVG tinted to ink.
 * - Generic channels (`email`, `feishu`, `msteams`, `napcat`, `dingtalk`, `slack`, `wecom`):
 *   quiet monochrome outline icons — ZERO garish pastel 2-letter monogram boxes!
 */
@Composable
fun ChannelLogo(
    name: String,
    displayName: String? = null,
    size: Dp = 30.dp,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val key = name.lowercase().trim()

    val svgRes: Pair<Int, Boolean>? = when (key) {
        "discord" -> R.drawable.ic_channel_discord to false
        "linear" -> R.drawable.ic_channel_linear to false
        "matrix" -> R.drawable.ic_channel_matrix to true
        "mattermost" -> R.drawable.ic_channel_mattermost to false
        "qq" -> R.drawable.ic_channel_qq to false
        "signal" -> R.drawable.ic_channel_signal to false
        "telegram" -> R.drawable.ic_channel_telegram to false
        "wechat", "weixin" -> R.drawable.ic_channel_wechat to false
        "whatsapp", "whatsapp_agent" -> R.drawable.ic_channel_whatsapp to false
        else -> null
    }

    when {
        key == "websocket" -> {
            Box(modifier = modifier.size(size), contentAlignment = Alignment.Center) {
                NanobotBrandMark(size = size * 0.84f)
            }
        }
        svgRes != null && !svgRes.second -> {
            val shape = RoundedCornerShape(8.dp)
            Box(
                modifier = modifier
                    .size(size)
                    .clip(shape)
                    .background(Color.White)
                    .border(
                        width = if (colors.isDark) 0.dp else 0.5.dp,
                        color = if (colors.isDark) Color.Transparent else colors.hairline,
                        shape = shape,
                    ),
                contentAlignment = Alignment.Center,
            ) {
                Image(
                    painter = painterResource(id = svgRes.first),
                    contentDescription = displayName ?: name,
                    contentScale = ContentScale.Fit,
                    modifier = Modifier.size(size * 0.72f),
                )
            }
        }
        svgRes != null && svgRes.second -> {
            Box(modifier = modifier.size(size), contentAlignment = Alignment.Center) {
                Image(
                    painter = painterResource(id = svgRes.first),
                    contentDescription = displayName ?: name,
                    contentScale = ContentScale.Fit,
                    colorFilter = ColorFilter.tint(colors.ink),
                    modifier = Modifier.size(size * 0.68f),
                )
            }
        }
        else -> {
            val icon = when (key) {
                "email" -> Icons.Outlined.Email
                "feishu", "lark" -> Icons.Outlined.SmartToy
                "msteams" -> Icons.Outlined.AccountTree
                "napcat" -> Icons.Outlined.ElectricalServices
                "dingtalk" -> Icons.Outlined.Notifications
                "slack" -> Icons.Outlined.Tag
                "wecom" -> Icons.Outlined.WorkOutline
                else -> Icons.Outlined.ChatBubbleOutline
            }
            Box(modifier = modifier.size(size), contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = icon,
                    contentDescription = displayName ?: name,
                    tint = colors.muted,
                    modifier = Modifier.size(size * 0.70f),
                )
            }
        }
    }
}

/**
 * Official LLM Provider logo tile mirroring `webui/src/lib/provider-brand.ts`.
 */
@Composable
fun ProviderLogo(
    providerName: String,
    displayName: String? = null,
    size: Dp = 32.dp,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val key = providerName.lowercase().trim()
    val bundled: Pair<Int, Boolean>? = when {
        key.contains("anthropic") || key.contains("claude") -> R.drawable.ic_provider_anthropic to true
        key.contains("openai") -> R.drawable.ic_provider_openai to true
        key.contains("deepseek") -> R.drawable.ic_provider_deepseek to false
        key.contains("gemini") || key.contains("google") -> R.drawable.ic_provider_gemini to false
        else -> null
    }
    if (bundled != null) {
        val shape = RoundedCornerShape(9.dp)
        Box(
            modifier = modifier
                .size(size)
                .clip(shape)
                .background(if (bundled.second) colors.secondary else Color.White),
            contentAlignment = Alignment.Center,
        ) {
            Image(
                painter = painterResource(id = bundled.first),
                contentDescription = displayName ?: providerName,
                contentScale = ContentScale.Fit,
                colorFilter = if (bundled.second) ColorFilter.tint(colors.ink) else null,
                modifier = Modifier.size(size * 0.60f),
            )
        }
        return
    }

    CatalogLogo(
        url = null,
        brandColor = null,
        name = displayName ?: providerName,
        size = size,
        modifier = modifier,
    )
}

/**
 * Restrained neutral brand logo tile for CLI Apps and MCP Servers:
 * - Quiet neutral elevated container (`colors.secondary`) with crisp monochrome monogram fallback
 *   (no garish neon candy squares!).
 * - When a real favicon loads cleanly, overlays it inside a crisp white rounded plate.
 */
@Composable
fun CatalogLogo(
    url: String?,
    brandColor: String?,
    name: String,
    size: Dp = 34.dp,
    modifier: Modifier = Modifier,
) {
    val colors = NanobotTheme.colors
    val urls = remember(url) { buildFaviconFallbackUrls(url) }
    var candidateIdx by remember(url) { mutableIntStateOf(0) }
    var loaded by remember(url) { mutableStateOf(false) }

    val activeUrl = urls.getOrNull(candidateIdx)
    val shape = RoundedCornerShape(9.dp)

    Box(
        modifier = modifier
            .size(size)
            .clip(shape)
            .background(if (loaded) Color.White else colors.secondary),
        contentAlignment = Alignment.Center,
    ) {
        if (!loaded) {
            Text(
                text = monogramLetters(name),
                color = colors.ink.copy(alpha = 0.82f),
                fontSize = (size.value * 0.34f).sp,
                fontWeight = FontWeight.SemiBold,
                maxLines = 1,
            )
        }
        if (activeUrl != null) {
            AsyncImage(
                model = activeUrl,
                contentDescription = name,
                contentScale = ContentScale.Fit,
                onState = { state ->
                    when (state) {
                        is AsyncImagePainter.State.Success -> loaded = true
                        is AsyncImagePainter.State.Error -> {
                            loaded = false
                            if (candidateIdx + 1 < urls.size) {
                                candidateIdx++
                            } else {
                                candidateIdx = urls.size
                            }
                        }
                        else -> Unit
                    }
                },
                modifier = Modifier
                    .size(size)
                    .padding(6.dp)
                    .alpha(if (loaded) 1f else 0f),
            )
        }
    }
}

fun monogramLetters(name: String): String {
    val clean = name.trim()
    if (clean.isEmpty()) return "?"
    val parts = clean.split(Regex("[\\s_\\-]+")).filter { it.isNotEmpty() }
    return if (parts.size >= 2) {
        "${parts[0].first()}${parts[1].first()}".uppercase()
    } else {
        clean.take(2).uppercase()
    }
}

private fun buildFaviconFallbackUrls(rawUrl: String?): List<String> {
    val trimmed = rawUrl?.trim().orEmpty()
    if (trimmed.isEmpty()) return emptyList()
    val domain = extractDomain(trimmed)?.lowercase()
    if (domain == "github.com" || domain?.startsWith("github.com/") == true) {
        return emptyList()
    }

    val list = LinkedHashSet<String>()
    val cleanDomain = domain?.substringBefore('/')
    val isGoogleProxy = trimmed.contains("google.com/s2/favicons", ignoreCase = true)
    val isRemoteSvg = trimmed.substringBefore('?').endsWith(".svg", ignoreCase = true) ||
        trimmed.contains("cdn.simpleicons.org", ignoreCase = true)

    if (!isGoogleProxy && !isRemoteSvg) {
        list.add(trimmed)
    }
    if (!cleanDomain.isNullOrBlank()) {
        val enc = URLEncoder.encode(cleanDomain, "UTF-8")
        list.add("https://favicon.im/$enc?larger=true")
        list.add("https://icons.duckduckgo.com/ip3/$cleanDomain.ico")
        list.add("https://$cleanDomain/favicon.ico")
    }
    return list.toList()
}

private fun extractDomain(raw: String): String? = runCatching {
    val uri = URI(raw)
    val query = uri.rawQuery
    if (!query.isNullOrBlank()) {
        query.split('&').forEach { pair ->
            val parts = pair.split('=', limit = 2)
            if (parts.size == 2 && parts[0].equals("domain", ignoreCase = true)) {
                return@runCatching URLDecoder.decode(parts[1], "UTF-8")
            }
        }
    }
    uri.host
}.getOrNull()
