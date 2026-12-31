using System.Text.Json;

namespace Nanobot.DesktopAgent;

internal enum DesktopWindowAction
{
    Minimize,
    ToggleMaximize,
    Close,
    QueryState,
    DarkTheme,
    LightTheme
}

internal static class TitlebarLayout
{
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
        if (string.IsNullOrEmpty(message) || message.Length > 256) return null;

        try
        {
            using var doc = JsonDocument.Parse(message);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object) return null;
            if (root.TryGetProperty("nanobotWindowControl", out var control))
            {
                if (control.ValueKind != JsonValueKind.String) return null;
                return control.GetString() switch
                {
                    "minimize" => DesktopWindowAction.Minimize,
                    "toggleMaximize" => DesktopWindowAction.ToggleMaximize,
                    "close" => DesktopWindowAction.Close,
                    "queryState" => DesktopWindowAction.QueryState,
                    _ => null
                };
            }
            if (root.TryGetProperty("nanobotWindowTheme", out var theme) && theme.ValueKind == JsonValueKind.String)
            {
                return theme.GetString() switch
                {
                    "dark" => DesktopWindowAction.DarkTheme,
                    "light" => DesktopWindowAction.LightTheme,
                    _ => null
                };
            }
            return null;
        }
        catch (JsonException)
        {
            return null;
        }
    }
}
