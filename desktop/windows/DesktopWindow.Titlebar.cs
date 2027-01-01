using System.Runtime.InteropServices;
using Microsoft.Web.WebView2.Core;
using Microsoft.Win32;

namespace Nanobot.DesktopAgent;

internal sealed partial class DesktopWindow
{
    private const int DwmwaUseImmersiveDarkMode = 20;
    private const int DwmwaWindowCornerPreference = 33;
    private const int DwmwcpRound = 2;
    private const int WmNcCalcSize = 0x0083;
    private const int WmSettingChange = 0x001A;
    private const uint MonitorDefaultToNearest = 2;

    private bool _supportsCaption;
    private bool _customTitlebar = true;
    private bool _webThemeSynced;
    private bool _darkTheme;
    private bool? _lastMaximized;

    internal static bool IsSystemDarkTheme()
    {
        try
        {
            using var key = Registry.CurrentUser.OpenSubKey(
                @"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
                writable: false);
            return key?.GetValue("AppsUseLightTheme") is int value && value == 0;
        }
        catch
        {
            return false;
        }
    }

    private void ApplyTheme(bool dark)
    {
        _darkTheme = dark;
        var bg = dark ? Color.FromArgb(0x1F, 0x1F, 0x1F) : Color.FromArgb(0xFB, 0xFA, 0xF9);
        var fg = dark ? Color.FromArgb(0xDF, 0xDF, 0xDF) : Color.FromArgb(0x25, 0x25, 0x28);
        BackColor = bg;
        _status.BackColor = bg;
        _status.ForeColor = fg;
        _webView.DefaultBackgroundColor = bg;

        if (IsHandleCreated)
        {
            var value = dark ? 1 : 0;
            _ = DwmSetWindowAttribute(Handle, DwmwaUseImmersiveDarkMode, ref value, sizeof(int));
        }
    }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        ApplyTheme(_darkTheme);
        var corner = DwmwcpRound;
        _ = DwmSetWindowAttribute(Handle, DwmwaWindowCornerPreference, ref corner, sizeof(int));
    }

    private void SetCustomTitlebar(bool enabled)
    {
        if (IsDisposed || _customTitlebar == enabled)
        {
            return;
        }

        _customTitlebar = enabled;
        if (!IsHandleCreated)
        {
            return;
        }

        const uint frameChanged = 0x20 | 0x10 | 0x04 | 0x02 | 0x01; // SWP_FRAMECHANGED | NOACTIVATE | NOZORDER | NOMOVE | NOSIZE
        SetWindowPos(Handle, 0, 0, 0, 0, 0, frameChanged);
    }

    private void PostWindowState(bool requested = false)
    {
        var maximized = WindowState == FormWindowState.Maximized;
        if (IsDisposed || !_supportsCaption
            || (!requested && _lastMaximized == maximized)
            || WindowState == FormWindowState.Minimized
            || _webView.CoreWebView2 is not { } core
            || _allowedOrigin is not { } origin
            || _webView.Source is not { } source
            || !DesktopNavigationPolicy.HasSameOrigin(source, origin))
        {
            return;
        }

        _lastMaximized = maximized;
        core.PostWebMessageAsJson(
            maximized
                ? "{\"nanobotWindowState\":{\"maximized\":true}}"
                : "{\"nanobotWindowState\":{\"maximized\":false}}");
    }

    private void OnWindowMessage(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (IsDisposed || !_supportsCaption
            || _allowedOrigin is not { } origin
            || !Uri.TryCreate(args.Source, UriKind.Absolute, out var page)
            || !DesktopNavigationPolicy.HasSameOrigin(page, origin)
            || _webView.Source is not { } current
            || !DesktopNavigationPolicy.HasSameOrigin(current, origin))
        {
            return;
        }

        var action = TitlebarLayout.ReadWindowAction(args.WebMessageAsJson);
        switch (action)
        {
            case DesktopWindowAction.Minimize:
                WindowState = FormWindowState.Minimized;
                break;
            case DesktopWindowAction.ToggleMaximize:
                WindowState = WindowState == FormWindowState.Maximized
                    ? FormWindowState.Normal
                    : FormWindowState.Maximized;
                break;
            case DesktopWindowAction.Close:
                BeginInvoke(Close);
                break;
            case DesktopWindowAction.QueryState:
                PostWindowState(requested: true);
                break;
            case DesktopWindowAction.DarkTheme:
            case DesktopWindowAction.LightTheme:
                _webThemeSynced = true;
                ApplyTheme(action == DesktopWindowAction.DarkTheme);
                break;
        }
    }

    protected override void WndProc(ref Message m)
    {
        if (_customTitlebar && m.Msg == WmNcCalcSize && m.WParam != 0)
        {
            var outer = Marshal.PtrToStructure<Rect>(m.LParam);
            base.WndProc(ref m);
            var client = Marshal.PtrToStructure<Rect>(m.LParam);
            client.Top = TitlebarLayout.ComputeClientTop(
                IsZoomed(m.HWnd),
                outer.Top,
                outer.Left,
                client.Left,
                GetMonitorWorkTop(m.HWnd));
            Marshal.StructureToPtr(client, m.LParam, false);
            m.Result = 0;
            return;
        }

        if (m.Msg == WmSettingChange)
        {
            base.WndProc(ref m);
            if (!_webThemeSynced)
            {
                ApplyTheme(IsSystemDarkTheme());
            }
            return;
        }

        base.WndProc(ref m);
    }

    private static int? GetMonitorWorkTop(nint hwnd)
    {
        var monitor = MonitorFromWindow(hwnd, MonitorDefaultToNearest);
        if (monitor == 0)
        {
            return null;
        }

        var info = new MonitorInfo { cbSize = Marshal.SizeOf<MonitorInfo>() };
        return GetMonitorInfoW(monitor, ref info) ? info.rcWork.Top : null;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct Rect
    {
        public int Left, Top, Right, Bottom;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct MonitorInfo
    {
        public int cbSize;
        public Rect rcMonitor;
        public Rect rcWork;
        public uint dwFlags;
    }

    [DllImport("dwmapi.dll")]
    private static extern int DwmSetWindowAttribute(nint hwnd, int attribute, ref int value, int size);

    [DllImport("user32.dll")]
    private static extern bool SetWindowPos(nint hwnd, nint after, int x, int y, int w, int h, uint flags);

    [DllImport("user32.dll")]
    private static extern bool IsZoomed(nint hwnd);

    [DllImport("user32.dll")]
    private static extern nint MonitorFromWindow(nint hwnd, uint flags);

    [DllImport("user32.dll", EntryPoint = "GetMonitorInfoW")]
    private static extern bool GetMonitorInfoW(nint hMonitor, ref MonitorInfo lpmi);
}
