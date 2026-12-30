using System.Text.Json;

namespace Nanobot.DesktopAgent;

internal enum DesktopWindowAction
{
    Minimize,
    ToggleMaximize,
    Close,
    QueryState
}

internal static class TitlebarLayout
{
    private const int MaxMessageLength = 256;

    // Preserve the full client height when unmaximized; compensate for the DWM
    // resize-frame overhang when maximized and never overlap a top-docked taskbar.
    public static int ComputeClientTop(
        bool isMaximized,
        int outerTop,
        int outerLeft,
        int clientLeft,
        int? workAreaTop = null)
    {
        if (!isMaximized)
        {
            return outerTop;
        }

        var overhang = Math.Max(0, clientLeft - outerLeft);
        var top = outerTop + overhang;
        return workAreaTop is { } workTop ? Math.Max(top, workTop) : top;
    }

    public static DesktopWindowAction? ReadWindowAction(string? message)
    {
        if (string.IsNullOrEmpty(message) || message.Length > MaxMessageLength)
        {
            return null;
        }

        try
        {
            using var doc = JsonDocument.Parse(message);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("nanobotWindowControl", out var value)
                || value.ValueKind != JsonValueKind.String)
            {
                return null;
            }

            return value.GetString() switch
            {
                "minimize" => DesktopWindowAction.Minimize,
                "toggleMaximize" => DesktopWindowAction.ToggleMaximize,
                "close" => DesktopWindowAction.Close,
                "queryState" => DesktopWindowAction.QueryState,
                _ => null
            };
        }
        catch (JsonException)
        {
            return null;
        }
    }

    public static bool? ReadWindowTheme(string? message)
    {
        if (string.IsNullOrEmpty(message) || message.Length > MaxMessageLength)
        {
            return null;
        }

        try
        {
            using var doc = JsonDocument.Parse(message);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("nanobotWindowTheme", out var value)
                || value.ValueKind != JsonValueKind.String)
            {
                return null;
            }

            return value.GetString() switch
            {
                "dark" => true,
                "light" => false,
                _ => null
            };
        }
        catch (JsonException)
        {
            return null;
        }
    }

    public static string? ReadWindowLocale(string? message)
    {
        if (string.IsNullOrEmpty(message) || message.Length > MaxMessageLength)
        {
            return null;
        }

        try
        {
            using var doc = JsonDocument.Parse(message);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object
                || !root.TryGetProperty("nanobotWindowLocale", out var value)
                || value.ValueKind != JsonValueKind.String)
            {
                return null;
            }

            var locale = value.GetString()?.Trim();
            if (string.IsNullOrEmpty(locale) || locale.Length > 32)
            {
                return null;
            }

            return TrayStrings.NormalizeLocale(locale);
        }
        catch (JsonException)
        {
            return null;
        }
    }
}
