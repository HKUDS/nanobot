using System.Drawing;
using System.Text.Json;

namespace Nanobot.DesktopAgent;

// DWM uses window-relative device pixels; WebView2 uses zoomed CSS pixels.
internal readonly record struct TitlebarLayout(Rectangle Cutout, int Inset, int Top)
{
    public int FrameHeight => Top + Cutout.Bottom;

    public static TitlebarLayout Measure(Rectangle buttons, Size client, int border, int dpi, double zoom)
    {
        var width = buttons.Width;
        var height = buttons.Bottom - border;
        if (width <= 0 || width >= client.Width || border < 0 || buttons.Height <= 0 || height <= 0 || height >= client.Height)
        {
            return default;
        }

        // Anchor to the live client edge, even when DWM still reports the previous window width.
        var cutout = new Rectangle(client.Width - width, 0, width, height);
        var inset = (int)Math.Ceiling(height * 96.0 / (dpi * zoom));
        return new(cutout, inset, border);
    }
}

internal readonly record struct CaptionSurface(bool Dark, bool ModalOpen, byte R, byte G, byte B)
{
    public int ColorRef => R | (G << 8) | (B << 16);

    public static bool TryRead(string json, out CaptionSurface surface)
    {
        surface = default;
        try
        {
            using var doc = JsonDocument.Parse(json);
            if (doc.RootElement.ValueKind != JsonValueKind.Object
                || !doc.RootElement.TryGetProperty("nanobotCaptionSurface", out var node)
                || node.ValueKind != JsonValueKind.Object
                || !node.TryGetProperty("dark", out var dark)
                || (dark.ValueKind != JsonValueKind.True && dark.ValueKind != JsonValueKind.False)
                || !node.TryGetProperty("modalOpen", out var modal)
                || (modal.ValueKind != JsonValueKind.True && modal.ValueKind != JsonValueKind.False)
                || !node.TryGetProperty("r", out var r) || !r.TryGetByte(out var red)
                || !node.TryGetProperty("g", out var g) || !g.TryGetByte(out var green)
                || !node.TryGetProperty("b", out var b) || !b.TryGetByte(out var blue))
            {
                return false;
            }

            surface = new(dark.GetBoolean(), modal.GetBoolean(), red, green, blue);
            return true;
        }
        catch (JsonException)
        {
            return false;
        }
    }
}
