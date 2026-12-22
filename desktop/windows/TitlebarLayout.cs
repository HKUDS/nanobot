using System.Drawing;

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
