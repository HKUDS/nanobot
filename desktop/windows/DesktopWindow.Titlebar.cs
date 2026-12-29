using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;

namespace Nanobot.DesktopAgent;

internal sealed partial class DesktopWindow
{
    private const string TitlebarBootstrapScriptTemplate = """
        (() => {
          if (window.top !== window) return;
          const id = "nanobot-desktop-titlebar-style";
          const css = __CSS__;
          const parseRgb = (value) => {
            const match = value && value.match(/rgba?\(\s*(\d+)[\s,]+(\d+)[\s,]+(\d+)(?:[\s,/]+([\d.]+))?\s*\)/i);
            if (!match) return null;
            const a = match[4] === undefined ? 1 : Number(match[4]);
            return { r: Number(match[1]), g: Number(match[2]), b: Number(match[3]), a };
          };
          const blend = (base, over) => {
            if (!over || over.a <= 0) return base;
            const a = Math.max(0, Math.min(1, over.a));
            return {
              r: Math.round(over.r * a + base.r * (1 - a)),
              g: Math.round(over.g * a + base.g * (1 - a)),
              b: Math.round(over.b * a + base.b * (1 - a)),
            };
          };
          let lastSent = "";
          const reportSurface = () => {
            const webview = window.chrome && window.chrome.webview;
            if (!webview || !document.documentElement) return;
            const dark = document.documentElement.classList.contains("dark");
            const fallback = dark ? { r: 31, g: 31, b: 31 } : { r: 251, g: 250, b: 249 };
            const bodyBg = document.body ? parseRgb(getComputedStyle(document.body).backgroundColor) : null;
            let base = bodyBg && bodyBg.a > 0 ? { r: bodyBg.r, g: bodyBg.g, b: bodyBg.b } : fallback;
            const backdrop = document.querySelector('[data-dialog-backdrop]:not(.absolute):not([data-state="closed"])');
            const modalOpen = Boolean(backdrop);
            if (backdrop) {
              const scrim = parseRgb(getComputedStyle(backdrop).backgroundColor) || { r: 0, g: 0, b: 0, a: 0.25 };
              base = blend(base, scrim);
            }
            const message = {
              nanobotCaptionSurface: { dark, modalOpen, r: base.r, g: base.g, b: base.b },
            };
            const key = JSON.stringify(message);
            if (key !== lastSent) {
              lastSent = key;
              webview.postMessage(message);
            }
          };
          let scheduled = false;
          const scheduleSurface = () => {
            if (scheduled) return;
            scheduled = true;
            requestAnimationFrame(() => {
              scheduled = false;
              reportSurface();
            });
          };
          const apply = () => {
            const root = document.documentElement;
            if (!root) return false;
            root.classList.add("window-controls-overlay");
            const host = document.head || root;
            let style = document.getElementById(id);
            if (!style) {
              style = document.createElement("style");
              style.id = id;
              host.appendChild(style);
            } else if (document.head && style.parentNode !== document.head) {
              document.head.appendChild(style);
            }
            if (style.textContent !== css) style.textContent = css;
            reportSurface();
            return Boolean(document.head);
          };
          if (!apply()) {
            const headObserver = new MutationObserver(() => {
              if (apply()) headObserver.disconnect();
            });
            headObserver.observe(document, { childList: true, subtree: true });
          }
          if (!window.__nanobotTitlebarSurfaceObserver) {
            window.__nanobotTitlebarSurfaceObserver = true;
            const surfaceObserver = new MutationObserver(scheduleSurface);
            const startObserving = () => {
              if (document.documentElement) {
                surfaceObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style"] });
              }
              if (document.body) {
                surfaceObserver.observe(document.body, { childList: true });
                reportSurface();
              }
            };
            if (document.body) startObserving();
            else document.addEventListener("DOMContentLoaded", startObserving, { once: true });
          }
        })();
        """;

    private TitlebarLayout _caption;
    private CaptionSurface? _captionSurface;
    private string? _titlebarScriptId;
    private bool _supportsCaption;
    private bool _styling;
    private bool _pendingLayout;
    private int _captionInset;

    private TitlebarLayout MeasureTitlebar()
    {
        const int captionButtonBounds = 5; // DWMWA_CAPTION_BUTTON_BOUNDS
        if (!IsHandleCreated)
        {
            return default;
        }

        var zoom = _webView.ZoomFactor > 0 ? _webView.ZoomFactor : 1.0;
        return DwmGetWindowAttribute(Handle, captionButtonBounds, out var buttons, Marshal.SizeOf<Rect>()) < 0
            ? default
            : TitlebarLayout.Measure(
                Rectangle.FromLTRB(buttons.Left, buttons.Top, buttons.Right, buttons.Bottom),
                ClientSize,
                PointToScreen(Point.Empty).X - Left,
                DeviceDpi,
                zoom);
    }

    // Pre-inject the titlebar stylesheet before first navigation so the first painted frame
    // already reserves --window-controls-top without a post-navigation jump.
    private async Task PrepareTitlebarAsync(CoreWebView2 core)
    {
        if (!_supportsCaption || IsDisposed || !IsHandleCreated || WindowState == FormWindowState.Minimized)
        {
            return;
        }

        var layout = MeasureTitlebar();
        if (layout == default || (_captionInset == layout.Inset && _titlebarScriptId is not null))
        {
            return;
        }

        try
        {
            await InstallTitlebarScriptAsync(core, layout.Inset, applyLive: false);
            if (!IsDisposed)
            {
                _captionInset = layout.Inset;
            }
        }
        catch (Exception ex)
        {
            _supportsCaption = false;
            SetOverlay(default);
            AppLog.Error("Keeping the Windows title bar.", ex);
        }
    }

    private async void UpdateTitlebar(object? sender, EventArgs e)
    {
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

        var layout = MeasureTitlebar();
        if (layout == default)
        {
            SetOverlay(default);
            return;
        }
        if (_captionInset == layout.Inset && _titlebarScriptId is not null)
        {
            SetOverlay(layout);
            return;
        }

        _styling = true;
        try
        {
            await InstallTitlebarScriptAsync(core, layout.Inset, applyLive: true);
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

    private static string BuildTitlebarScript(int inset)
    {
        using var css = new StreamReader(typeof(DesktopWindow).Assembly.GetManifestResourceStream("Titlebar.css")!);
        var text = css.ReadToEnd().Replace("INSET", $"{inset}px", StringComparison.Ordinal);
        return TitlebarBootstrapScriptTemplate.Replace("__CSS__", JsonSerializer.Serialize(text), StringComparison.Ordinal);
    }

    private async Task InstallTitlebarScriptAsync(CoreWebView2 core, int inset, bool applyLive)
    {
        var script = BuildTitlebarScript(inset);
        var previousId = _titlebarScriptId;
        var nextId = await core.AddScriptToExecuteOnDocumentCreatedAsync(script);
        _titlebarScriptId = nextId;
        if (previousId is not null)
        {
            core.RemoveScriptToExecuteOnDocumentCreated(previousId);
        }
        if (applyLive)
        {
            await core.ExecuteScriptAsync(script);
        }
    }

    private void OnTitlebarMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (IsDisposed || _navigationFailed || _allowedOrigin is not { } origin
            || !Uri.TryCreate(args.Source, UriKind.Absolute, out var page)
            || !DesktopNavigationPolicy.HasSameOrigin(page, origin)
            || !CaptionSurface.TryRead(args.WebMessageAsJson, out var surface))
        {
            return;
        }

        ApplyCaptionSurface(surface);
    }

    private void ApplyCaptionSurface(CaptionSurface surface)
    {
        _captionSurface = surface;
        if (IsDisposed || !IsHandleCreated)
        {
            return;
        }

        const int useImmersiveDarkMode = 20;
        const int useImmersiveDarkModeLegacy = 19;
        const int captionColor = 35;
        var dark = surface.Dark ? 1 : 0;
        if (DwmSetWindowAttribute(Handle, useImmersiveDarkMode, ref dark, sizeof(int)) < 0)
        {
            DwmSetWindowAttribute(Handle, useImmersiveDarkModeLegacy, ref dark, sizeof(int));
        }

        var color = _caption != default ? surface.ColorRef : unchecked((int)0xFFFFFFFF);
        DwmSetWindowAttribute(Handle, captionColor, ref color, sizeof(int));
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
        // A black GDI background gives DWM zero-alpha pixels behind the WebView cutout,
        // while DWMWA_CAPTION_COLOR matches the live page theme and modal backdrop scrim.
        Region? region = null;
        if (enabled)
        {
            region = new Region();
            region.Exclude(layout.Cutout);
        }
        var previousRegion = _webView.Region;
        _webView.Region = region;
        previousRegion?.Dispose();
        if (Padding.Top != layout.Top)
            Padding = new Padding(0, layout.Top, 0, 0);
        if (_captionSurface is { } surface)
        {
            ApplyCaptionSurface(surface);
        }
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
    private static extern int DwmSetWindowAttribute(nint hwnd, int attribute, ref int value, int size);

    [DllImport("dwmapi.dll")]
    private static extern bool DwmDefWindowProc(nint hwnd, int msg, nint wParam, nint lParam, out nint result);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int w, int h, uint flags);
}
