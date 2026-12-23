package ai.nanobot.core.design

import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.TextUnit
import androidx.compose.ui.unit.sp

enum class ThemeMode { SYSTEM, LIGHT, DARK }
enum class ThemeStyle { PLAIN, PAPER, SUNSET, CUSTOM }
enum class ReadingSize { SMALL, STANDARD, LARGE, CUSTOM }

@Immutable
data class CustomBackgroundConfig(
    val mode: String = "wallpaper", // wallpaper | texture
    val wallpaperPath: String? = null,
    val textureLightPath: String? = null,
    val textureDarkPath: String? = null,
    val blurDp: Int = 5,
    val fadePercent: Int = 88,
    val version: Long = 0L,
) {
    val isTextureMode: Boolean get() = mode == "texture"
    val isWallpaperMode: Boolean get() = mode != "texture"

    fun hasAnyImage(): Boolean =
        !wallpaperPath.isNullOrBlank() || !textureLightPath.isNullOrBlank() || !textureDarkPath.isNullOrBlank()

    fun activePath(isDark: Boolean): String? = when (mode) {
        "texture" -> if (isDark) textureDarkPath?.takeIf { it.isNotBlank() } ?: textureLightPath?.takeIf { it.isNotBlank() }
        else textureLightPath?.takeIf { it.isNotBlank() } ?: textureDarkPath?.takeIf { it.isNotBlank() }
        else -> wallpaperPath?.takeIf { it.isNotBlank() }
    }
}

val LocalCustomBackground = staticCompositionLocalOf { CustomBackgroundConfig() }
val LocalBrandLogosEnabled = staticCompositionLocalOf { true }

/**
 * Exact design tokens ported directly from `webui/src/styles/tokens.css`,
 * `liquid-glass.css`, and `theme-styles.css`.
 */
@Immutable
data class NanobotColors(
    val isDark: Boolean,
    val style: ThemeStyle,
    val canvas: Color,         // --background (#303030 dark / #FFFFFF light)
    val surface: Color,        // --settings-surface (#363636 dark / #F7F7F5 light)
    val card: Color,           // --card (#383838 dark / #FFFFFF light)
    val secondary: Color,      // --accent / icon tile / active segment (#424242 dark / #EFEFED light)
    val inset: Color,          // input / switch off track / subtle recessed surface
    val hairline: Color,       // --border (#474747 dark / #E9E7E4 light)
    val ink: Color,            // --foreground (#F4F4F6 dark / #1E1E20 light)
    val muted: Color,          // --muted-foreground (#B8B8B8 dark / #62626B light)
    val userBubble: Color,     // .user-message-surface
    val primaryButton: Color,  // --primary (#FAFAFC dark / #27272A light)
    val onPrimaryButton: Color,// --primary-foreground (#171717 dark / #FAFAFA light)
    val brand: Color,          // --inline-token-highlight / --temporary-control-active (#EF8E30)
    val brandDeep: Color,
    val teal: Color,           // --content-link (#91D6DE dark / #207781 light)
    val indigo: Color,         // --mcp-badge-fg
    val success: Color,
    val successContainer: Color,
    val warning: Color,
    val warningContainer: Color,
    val danger: Color,
    val dangerContainer: Color,
    val inlineCode: Color,
    val glassFill: Color,      // --liquid-glass-capsule-bg (neutral smoked quartz / crisp white)
    val glassPopover: Color,   // --liquid-glass-panel-bg / modal-bg
    val glassBorder: Color,    // --liquid-glass-edge (subtle glint, zero chalky outline)
    val glassHighlight: Color, // --liquid-glass-specular-top
    val glassActivePill: Color,
    val readingSp: TextUnit,
    val codeSp: TextUnit,
) {
    fun laneColor(lane: Int): Color = when (lane % 4) {
        0 -> brand
        1 -> teal
        2 -> indigo
        else -> brandDeep
    }
}

private fun buildColors(
    isDark: Boolean,
    style: ThemeStyle,
    readingSize: ReadingSize,
    customReadingSp: Int? = null,
    customBackground: CustomBackgroundConfig = CustomBackgroundConfig(),
): NanobotColors {
    val readingPx: Float = when {
        readingSize == ReadingSize.CUSTOM && customReadingSp != null -> customReadingSp.coerceIn(14, 28).toFloat()
        readingSize == ReadingSize.SMALL -> 15f
        readingSize == ReadingSize.LARGE -> 18f
        else -> 16f
    }
    val readingSp = readingPx.sp
    val codeSp = when {
        readingSize == ReadingSize.CUSTOM && customReadingSp != null -> (readingPx * 0.85f).coerceIn(11.5f, 24f).sp
        readingSize == ReadingSize.SMALL -> 12.5.sp
        readingSize == ReadingSize.LARGE -> 15.sp
        else -> 13.5.sp
    }

    val brand = if (isDark) Color(0xFFEF8E30) else Color(0xFFD97724)
    val brandDeep = if (isDark) Color(0xFFF4A949) else Color(0xFFB45309)
    val teal = if (isDark) Color(0xFF91D6DE) else Color(0xFF207781)
    val indigo = if (isDark) Color(0xFFC6C9E4) else Color(0xFF50598E)
    val success = if (isDark) Color(0xFF6EE7B7) else Color(0xFF047857)
    val successContainer = if (isDark) Color(0x1C6EE7B7) else Color(0x1710B981)
    val warning = if (isDark) Color(0xFFF4A949) else Color(0xFFB45309)
    val warningContainer = if (isDark) Color(0x20F4A949) else Color(0x18D97706)
    val danger = if (isDark) Color(0xFFFDA4AF) else Color(0xFFBE123C)
    val dangerContainer = if (isDark) Color(0x1CFDA4AF) else Color(0x17F43F5E)
    val inlineCode = if (isDark) Color(0xFFEF8E30) else Color(0xFFAD450B)

    val isCustomWallpaper = style == ThemeStyle.CUSTOM &&
        customBackground.isWallpaperMode &&
        !customBackground.wallpaperPath.isNullOrBlank()
    val isCustomTexture = style == ThemeStyle.CUSTOM && customBackground.isTextureMode

    return when {
        isCustomTexture -> if (isDark) {
            NanobotColors(
                isDark = true,
                style = style,
                canvas = Color(0xFF1D1E21),
                surface = Color(0xB827292E),        // 0.72f translucent matching theme-styles.css
                card = Color(0xFF2B2D32),
                secondary = Color(0xFF36383E),
                inset = Color(0xFF23252A),
                hairline = Color(0xFF3D3F46),
                ink = Color(0xFFEDE8E1),
                muted = Color(0xFFA9A29A),
                userBubble = Color(0xFF39332F),
                primaryButton = Color(0xFFEF9847),
                onPrimaryButton = Color(0xFF1D1E21),
                brand = Color(0xFFEF9847),
                brandDeep = brandDeep,
                teal = teal,
                indigo = indigo,
                success = success,
                successContainer = successContainer,
                warning = warning,
                warningContainer = warningContainer,
                danger = danger,
                dangerContainer = dangerContainer,
                inlineCode = inlineCode,
                glassFill = Color(0xE62E3036),
                glassPopover = Color(0xFA2C2E34),
                glassBorder = Color(0x18FFFFFF),
                glassHighlight = Color(0x20FFFFFF),
                glassActivePill = Color(0xFF3D3F46),
                readingSp = readingSp,
                codeSp = codeSp,
            )
        } else {
            NanobotColors(
                isDark = false,
                style = style,
                canvas = Color(0xFFFBF9F5),
                surface = Color(0xB8F3EDE5),        // 0.72f translucent matching theme-styles.css
                card = Color(0xFFFFFDFA),
                secondary = Color(0xFFEBE4D9),
                inset = Color(0xFFF4EFE7),
                hairline = Color(0xFFE5DDD0),
                ink = Color(0xFF2A2520),
                muted = Color(0xFF6E665D),
                userBubble = Color(0xFFF8EDE0),
                primaryButton = Color(0xFFC85214),
                onPrimaryButton = Color(0xFFFFFCF8),
                brand = Color(0xFFC85214),
                brandDeep = brandDeep,
                teal = teal,
                indigo = indigo,
                success = success,
                successContainer = successContainer,
                warning = warning,
                warningContainer = warningContainer,
                danger = danger,
                dangerContainer = dangerContainer,
                inlineCode = inlineCode,
                glassFill = Color(0xEEFFFDFA),
                glassPopover = Color(0xFAFFFDFA),
                glassBorder = Color(0x1C2A2520),
                glassHighlight = Color(0xE6FFFFFF),
                glassActivePill = Color(0xFFFFFDFA),
                readingSp = readingSp,
                codeSp = codeSp,
            )
        }

        style == ThemeStyle.PLAIN || style == ThemeStyle.CUSTOM -> if (isDark) {
            NanobotColors(
                isDark = true,
                style = style,
                canvas = Color(0xFF303030),          // hsl(0 0% 19%) exact WebUI dark canvas
                surface = if (isCustomWallpaper) Color(0xC7363636) else Color(0xFF363636), // 0.78f on wallpaper
                card = Color(0xFF323234),
                secondary = Color(0xFF424242),       // hsl(0 0% 25%) icon tiles / active segments
                inset = Color(0xFF333333),           // search field & tracks
                hairline = Color(0xFF474747),        // hsl(0 0% 28%) border
                ink = Color(0xFFF4F4F6),             // hsl(240 4% 96%)
                muted = Color(0xFFB8B8B8),           // hsl(0 0% 72%) exact --muted-foreground
                userBubble = if (isCustomWallpaper) Color(0xC73D3D3F) else Color(0xFF3D3D3F),
                primaryButton = Color(0xFFFAFAFC),
                onPrimaryButton = Color(0xFF171717),
                brand = brand,
                brandDeep = brandDeep,
                teal = teal,
                indigo = indigo,
                success = success,
                successContainer = successContainer,
                warning = warning,
                warningContainer = warningContainer,
                danger = danger,
                dangerContainer = dangerContainer,
                inlineCode = inlineCode,
                glassFill = Color(0xEB3B3B3B),       // smoked-quartz capsule matching WebUI
                glassPopover = Color(0xFA383838),    // elevated popover matching WebUI
                glassBorder = Color(0x15FFFFFF),     // rgb(255 255 255 / 0.08)
                glassHighlight = Color(0x1FFFFFFF),  // subtle top edge glint only
                glassActivePill = Color(0xFF484848),
                readingSp = readingSp,
                codeSp = codeSp,
            )
        } else {
            NanobotColors(
                isDark = false,
                style = style,
                canvas = Color(0xFFFFFFFF),          // hsl(0 0% 100%) pure crisp white
                surface = if (isCustomWallpaper) Color(0xC7F7F7F5) else Color(0xFFF7F7F5), // 0.78f on wallpaper
                card = Color(0xFFFFFFFF),
                secondary = Color(0xFFEFEFED),       // calm subtle icon tiles / chips
                inset = Color(0xFFF5F5F3),
                hairline = Color(0xFFE9E7E4),        // hsl(40 8% 90.5%) warm subtle hairline
                ink = Color(0xFF1E1E20),             // hsl(240 3% 12%)
                muted = Color(0xFF62626B),           // hsl(240 4% 40%)
                userBubble = if (isCustomWallpaper) Color(0xC7F4F4F2) else Color(0xFFF4F4F2),
                primaryButton = Color(0xFF27272A),   // hsl(240 4% 16%)
                onPrimaryButton = Color(0xFFFAFAFA),
                brand = brand,
                brandDeep = brandDeep,
                teal = teal,
                indigo = indigo,
                success = success,
                successContainer = successContainer,
                warning = warning,
                warningContainer = warningContainer,
                danger = danger,
                dangerContainer = dangerContainer,
                inlineCode = inlineCode,
                glassFill = Color(0xF5FFFFFF),       // crisp pure translucent white capsule
                glassPopover = Color(0xFAFFFFFF),
                glassBorder = Color(0x1C0F172A),     // rgb(15 23 42 / 0.11)
                glassHighlight = Color(0xE6FFFFFF),
                glassActivePill = Color(0xFFFFFFFF),
                readingSp = readingSp,
                codeSp = codeSp,
            )
        }

        style == ThemeStyle.PAPER -> if (isDark) {
            NanobotColors(
                isDark = true,
                style = style,
                canvas = Color(0xFF1E2024),
                surface = Color(0xB827292E),
                card = Color(0xFF2B2D32),
                secondary = Color(0xFF36383E),
                inset = Color(0xFF23252A),
                hairline = Color(0xFF3E4047),
                ink = Color(0xFFEDE8E1),
                muted = Color(0xFFA9A29A),
                userBubble = Color(0xFF39332F),
                primaryButton = Color(0xFFEF9847),
                onPrimaryButton = Color(0xFF1D1E21),
                brand = Color(0xFFEF9847),
                brandDeep = brandDeep,
                teal = teal,
                indigo = indigo,
                success = success,
                successContainer = successContainer,
                warning = warning,
                warningContainer = warningContainer,
                danger = danger,
                dangerContainer = dangerContainer,
                inlineCode = inlineCode,
                glassFill = Color(0xE62E3036),
                glassPopover = Color(0xFA2C2E34),
                glassBorder = Color(0x18FFFFFF),
                glassHighlight = Color(0x20FFFFFF),
                glassActivePill = Color(0xFF3D3F46),
                readingSp = readingSp,
                codeSp = codeSp,
            )
        } else {
            NanobotColors(
                isDark = false,
                style = style,
                canvas = Color(0xFFFBF9F5),
                surface = Color(0xB8F3EDE5),
                card = Color(0xFFFFFDFA),
                secondary = Color(0xFFEBE4D9),
                inset = Color(0xFFF4EFE7),
                hairline = Color(0xFFE5DDD0),
                ink = Color(0xFF2A2520),
                muted = Color(0xFF6E665D),
                userBubble = Color(0xFFF8EDE0),
                primaryButton = Color(0xFFC85214),
                onPrimaryButton = Color(0xFFFFFCF8),
                brand = Color(0xFFC85214),
                brandDeep = brandDeep,
                teal = teal,
                indigo = indigo,
                success = success,
                successContainer = successContainer,
                warning = warning,
                warningContainer = warningContainer,
                danger = danger,
                dangerContainer = dangerContainer,
                inlineCode = inlineCode,
                glassFill = Color(0xEEFFFDFA),
                glassPopover = Color(0xFAFFFDFA),
                glassBorder = Color(0x1C2A2520),
                glassHighlight = Color(0xE6FFFFFF),
                glassActivePill = Color(0xFFFFFDFA),
                readingSp = readingSp,
                codeSp = codeSp,
            )
        }

        else -> if (isDark) { // ThemeStyle.SUNSET
            NanobotColors(
                isDark = true,
                style = style,
                canvas = Color(0xFF1D1E21),
                surface = Color(0xB82A2B2F),
                card = Color(0xFF2C2D31),
                secondary = Color(0xCC3C3D42),
                inset = Color(0xB825262A),
                hairline = Color(0xFF3C3E44),
                ink = Color(0xFFEDE8E1),
                muted = Color(0xFFB4ABA2),
                userBubble = Color(0xFF39332F),
                primaryButton = Color(0xFFEF9847),
                onPrimaryButton = Color(0xFF1D1E21),
                brand = Color(0xFFEF9847),
                brandDeep = brandDeep,
                teal = teal,
                indigo = indigo,
                success = success,
                successContainer = successContainer,
                warning = warning,
                warningContainer = warningContainer,
                danger = danger,
                dangerContainer = dangerContainer,
                inlineCode = inlineCode,
                glassFill = Color(0xD938383A),
                glassPopover = Color(0xFA303034),
                glassBorder = Color(0x18FFFFFF),
                glassHighlight = Color(0x22FFFFFF),
                glassActivePill = Color(0xCC48484C),
                readingSp = readingSp,
                codeSp = codeSp,
            )
        } else {
            NanobotColors(
                isDark = false,
                style = style,
                canvas = Color(0xFFFBF7F2),
                surface = Color(0xB8F2EBE2),
                card = Color(0xFFFFFDFA),
                secondary = Color(0xCCEBE2D8),
                inset = Color(0xCCF3ECE3),
                hairline = Color(0xFFE4DCD2),
                ink = Color(0xFF2A2520),
                muted = Color(0xFF6B6259),
                userBubble = Color(0xFFF8EDE0),
                primaryButton = Color(0xFFC85214),
                onPrimaryButton = Color(0xFFFFFCF8),
                brand = Color(0xFFC85214),
                brandDeep = brandDeep,
                teal = teal,
                indigo = indigo,
                success = success,
                successContainer = successContainer,
                warning = warning,
                warningContainer = warningContainer,
                danger = danger,
                dangerContainer = dangerContainer,
                inlineCode = inlineCode,
                glassFill = Color(0xE6FFFFFF),
                glassPopover = Color(0xFAFFFFFF),
                glassBorder = Color(0x160F172A),
                glassHighlight = Color(0xE6FFFFFF),
                glassActivePill = Color(0xF5FFFFFF),
                readingSp = readingSp,
                codeSp = codeSp,
            )
        }
    }
}

val LocalNanobotColors = staticCompositionLocalOf {
    buildColors(isDark = false, style = ThemeStyle.PLAIN, readingSize = ReadingSize.STANDARD)
}

object NanobotTheme {
    val colors: NanobotColors
        @Composable get() = LocalNanobotColors.current
}

@Composable
fun NanobotTheme(
    mode: ThemeMode = ThemeMode.SYSTEM,
    style: ThemeStyle = ThemeStyle.PLAIN,
    readingSize: ReadingSize = ReadingSize.STANDARD,
    customBackground: CustomBackgroundConfig = CustomBackgroundConfig(),
    customReadingSp: Int? = null,
    brandLogos: Boolean = true,
    content: @Composable () -> Unit,
) {
    val isDark = when (mode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.LIGHT -> false
        ThemeMode.DARK -> true
    }
    val colors = buildColors(
        isDark = isDark,
        style = style,
        readingSize = readingSize,
        customReadingSp = customReadingSp,
        customBackground = customBackground,
    )
    val m3Scheme = if (isDark) {
        darkColorScheme(
            primary = colors.primaryButton,
            onPrimary = colors.onPrimaryButton,
            secondary = colors.secondary,
            onSecondary = colors.ink,
            background = colors.canvas,
            onBackground = colors.ink,
            surface = colors.surface,
            onSurface = colors.ink,
            surfaceVariant = colors.card,
            onSurfaceVariant = colors.muted,
            outline = colors.hairline,
            error = colors.danger,
        )
    } else {
        lightColorScheme(
            primary = colors.primaryButton,
            onPrimary = colors.onPrimaryButton,
            secondary = colors.secondary,
            onSecondary = colors.ink,
            background = colors.canvas,
            onBackground = colors.ink,
            surface = colors.surface,
            onSurface = colors.ink,
            surfaceVariant = colors.card,
            onSurfaceVariant = colors.muted,
            outline = colors.hairline,
            error = colors.danger,
        )
    }
    // Keep reading-size preferences strictly decoupled from Material3 control/navigation typography
    // (AGENTS.md). Reading surfaces explicitly read `NanobotTheme.colors.readingSp` / `codeSp`.
    val typography = Typography(
        headlineMedium = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.SemiBold,
            fontSize = 24.sp,
            lineHeight = 30.sp,
            letterSpacing = (-0.4).sp,
        ),
        titleLarge = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.SemiBold,
            fontSize = 19.sp,
            lineHeight = 25.sp,
            letterSpacing = (-0.25).sp,
        ),
        titleMedium = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.SemiBold,
            fontSize = 15.5.sp,
            lineHeight = 21.sp,
        ),
        bodyLarge = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.Normal,
            fontSize = 16.sp,
            lineHeight = 24.sp,
        ),
        bodyMedium = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.Normal,
            fontSize = 14.sp,
            lineHeight = 20.sp,
        ),
        labelLarge = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.Medium,
            fontSize = 13.5.sp,
            lineHeight = 18.sp,
        ),
        labelMedium = TextStyle(
            fontFamily = FontFamily.SansSerif,
            fontWeight = FontWeight.Medium,
            fontSize = 12.sp,
            lineHeight = 16.sp,
        ),
    )

    CompositionLocalProvider(
        LocalNanobotColors provides colors,
        LocalCustomBackground provides customBackground,
        LocalBrandLogosEnabled provides brandLogos,
    ) {
        MaterialTheme(
            colorScheme = m3Scheme,
            typography = typography,
            content = content,
        )
    }
}
