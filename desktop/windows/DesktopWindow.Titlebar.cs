using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace Nanobot.DesktopAgent;

internal sealed partial class DesktopWindow
{
    private TitlebarLayout _caption;
    private bool _supportsCaption;
    private bool _styling;
    private bool _pendingLayout;
    private int _captionInset;

    private async void UpdateTitlebar(object? sender, EventArgs e)
    {
        const int captionButtonBounds = 5; // DWMWA_CAPTION_BUTTON_BOUNDS
        if (!_supportsCaption || IsDisposed || _navigationFailed || !_webView.Visible || WindowState == FormWindowState.Minimized
            || _webView.CoreWebView2 is not { } core || _allowedOrigin is null
            || _webView.Source is not { } source || !DesktopNavigationPolicy.HasSameOrigin(source, _allowedOrigin))
        {
            return;
        }

        if (_styling)
        {
            _pendingLayout = true;
            return;
        }

        var layout = DwmGetWindowAttribute(Handle, captionButtonBounds, out var buttons, Marshal.SizeOf<Rect>()) < 0
            ? default
            : TitlebarLayout.Measure(Rectangle.FromLTRB(buttons.Left, buttons.Top, buttons.Right, buttons.Bottom),
                ClientSize, PointToScreen(Point.Empty).X - Left, DeviceDpi, _webView.ZoomFactor);
        if (layout == default)
        {
            SetOverlay(default);
            return;
        }
        if (_captionInset == layout.Inset)
        {
            SetOverlay(layout);
            return;
        }

        _styling = true;
        try
        {
            await StyleCaptionAsync(core, layout.Inset);
            if (!IsDisposed && !_navigationFailed)
            {
                _captionInset = layout.Inset;
                SetOverlay(layout);
            }
        }
        catch (Exception ex)
        {
            _supportsCaption = false;
            SetOverlay(default);
            AppLog.Error("Keeping the Windows title bar.", ex);
        }
        finally
        {
            _styling = false;
            if (_pendingLayout)
            {
                _pendingLayout = false;
                UpdateTitlebar(this, EventArgs.Empty);
            }
        }
    }

    // Scope the stylesheet to the top document. No injected JavaScript, messages
    // from web content, or local debugging port are needed.
    private static async Task StyleCaptionAsync(CoreWebView2 core, int inset)
    {
        using var css = new StreamReader(typeof(DesktopWindow).Assembly.GetManifestResourceStream("Titlebar.css")!);
        var text = css.ReadToEnd().Replace("INSET", $"{inset}px");
        Task<string> Send(string method, object? args = null) =>
            core.CallDevToolsProtocolMethodAsync(method, args is null ? "{}" : JsonSerializer.Serialize(args));

        await Send("DOM.enable");
        try
        {
            await Send("CSS.enable");
            using var tree = JsonDocument.Parse(await Send("Page.getFrameTree"));
            var frameId = tree.RootElement.GetProperty("frameTree").GetProperty("frame").GetProperty("id");
            using var sheet = JsonDocument.Parse(await Send("CSS.createStyleSheet", new { frameId }));
            var styleSheetId = sheet.RootElement.GetProperty("styleSheetId");
            await Send("CSS.setStyleSheetText", new { styleSheetId, text });
        }
        finally
        {
            await Send("CSS.disable");
            await Send("DOM.disable");
        }
    }

    private void SetOverlay(TitlebarLayout layout)
    {
        if (_caption == layout || IsDisposed || !IsHandleCreated)
        {
            return;
        }

        var wasEnabled = _caption != default;
        if (_caption.FrameHeight != layout.FrameHeight)
        {
            var margins = new Margins { Top = layout.FrameHeight };
            if (DwmExtendFrameIntoClientArea(Handle, ref margins) < 0)
                layout = default;
        }
        _caption = layout;
        var enabled = layout != default;
        // Both layers must leave the whole caption clear on the first paint.
        // A black GDI background gives DWM zero-alpha pixels behind the WebView cutout.
        Region? region = null;
        if (enabled)
        {
            region = new Region();
            region.Exclude(layout.Cutout);
        }
        _webView.Region = region;
        if (Padding.Top != layout.Top)
            Padding = new Padding(0, layout.Top, 0, 0);
        if (wasEnabled == enabled) return;

        BackColor = enabled ? Color.Black : SystemColors.Window;
        const uint frameChanged = 0x20 | 0x10 | 0x04 | 0x02 | 0x01; // No activate, reorder, move or size.
        SetWindowPos(Handle, 0, 0, 0, 0, 0, frameChanged);
    }

    protected override void WndProc(ref Message m)
    {
        const int wmNcCalcSize = 0x83;
        if (_caption != default && m.Msg == wmNcCalcSize && m.WParam != 0)
        {
            var outer = Marshal.PtrToStructure<Rect>(m.LParam);
            base.WndProc(ref m);
            var client = Marshal.PtrToStructure<Rect>(m.LParam);
            // DWM only owns the buttons if the client reaches the window's top.
            // Inset the WebView, not the frame, for resize and maximized overscan.
            client.Top = outer.Top;
            Marshal.StructureToPtr(client, m.LParam, false);
            m.Result = 0;
            return;
        }

        if (_caption != default && DwmDefWindowProc(m.HWnd, m.Msg, m.WParam, m.LParam, out var result))
        {
            m.Result = result;
            return;
        }
        base.WndProc(ref m);
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    private struct Margins { public int Left, Right, Top, Bottom; }

    [DllImport("dwmapi.dll")]
    private static extern int DwmExtendFrameIntoClientArea(nint hwnd, ref Margins margins);

    [DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(nint hwnd, int attribute, out Rect bounds, int size);

    [DllImport("dwmapi.dll")]
    private static extern bool DwmDefWindowProc(nint hwnd, int msg, nint wParam, nint lParam, out nint result);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int w, int h, uint flags);
}
