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
enum class ThemeStyle { PLAIN, PAPER, SUNSET }
enum class ReadingSize { SMALL, STANDARD, LARGE }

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

private fun buildColors(isDark: Boolean, style: ThemeStyle, readingSize: ReadingSize): NanobotColors {
    val readingSp = when (readingSize) {
        ReadingSize.SMALL -> 15.sp
        ReadingSize.STANDARD -> 16.sp
        ReadingSize.LARGE -> 18.sp
    }
    val codeSp = when (readingSize) {
        ReadingSize.SMALL -> 12.5.sp
        ReadingSize.STANDARD -> 13.5.sp
        ReadingSize.LARGE -> 15.sp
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

    return when (style) {
        ThemeStyle.PLAIN -> if (isDark) {
            NanobotColors(
                isDark = true,
                style = style,
                canvas = Color(0xFF303030),          // hsl(0 0% 19%) exact WebUI dark canvas
                surface = Color(0xFF363636),         // calm grouped settings/list surface
                card = Color(0xFF383838),            // hsl(0 0% 22%) composer & cards
                secondary = Color(0xFF424242),       // hsl(0 0% 25%) icon tiles / active segments
                inset = Color(0xFF333333),           // search field & tracks
                hairline = Color(0xFF474747),        // hsl(0 0% 28%) border
                ink = Color(0xFFF4F4F6),             // hsl(240 4% 96%)
                muted = Color(0xFFA8A8AE),           // calm secondary ink
                userBubble = Color(0xFF3D3D3F),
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
                surface = Color(0xFFF7F7F5),         // hsl(60 6% 96.7%) exact --settings-surface
                card = Color(0xFFFFFFFF),            // crisp white elevated cards/composer
                secondary = Color(0xFFEFEFED),       // calm subtle icon tiles / chips
                inset = Color(0xFFF5F5F3),
                hairline = Color(0xFFE9E7E4),        // hsl(40 8% 90.5%) warm subtle hairline
                ink = Color(0xFF1E1E20),             // hsl(240 3% 12%)
                muted = Color(0xFF62626B),           // hsl(240 4% 40%)
                userBubble = Color(0xFFF4F4F2),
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

        ThemeStyle.PAPER -> if (isDark) {
            NanobotColors(
                isDark = true,
                style = style,
                canvas = Color(0xFF1E2024),
                surface = Color(0xCC27292E),
                card = Color(0xE62B2D32),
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
                surface = Color(0xCCF3EDE5),
                card = Color(0xEBFFFDFA),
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

        ThemeStyle.SUNSET -> if (isDark) {
            NanobotColors(
                isDark = true,
                style = style,
                canvas = Color(0xFF1D1E21),
                surface = Color(0xBD2A2B2F),
                card = Color(0xD9303134),
                secondary = Color(0xCC3C3D42),
                inset = Color(0xB825262A),
                hairline = Color(0x1AFFFFFF),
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
                surface = Color(0xBDF2EBE2),
                card = Color(0xE6FFFDFA),
                secondary = Color(0xCCEBE2D8),
                inset = Color(0xCCF3ECE3),
                hairline = Color(0x162A2520),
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
    content: @Composable () -> Unit,
) {
    val isDark = when (mode) {
        ThemeMode.SYSTEM -> isSystemInDarkTheme()
        ThemeMode.LIGHT -> false
        ThemeMode.DARK -> true
    }
    val colors = buildColors(isDark = isDark, style = style, readingSize = readingSize)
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
            fontSize = colors.readingSp,
            lineHeight = colors.readingSp * 1.6f,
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

    CompositionLocalProvider(LocalNanobotColors provides colors) {
        MaterialTheme(
            colorScheme = m3Scheme,
            typography = typography,
            content = content,
        )
    }
}
