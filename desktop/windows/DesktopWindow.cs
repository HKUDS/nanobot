using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Nanobot.DesktopAgent;

internal sealed class DesktopWindowUnavailableException : Exception
{
    public DesktopWindowUnavailableException(string message, Exception innerException)
        : base(message, innerException)
    {
    }
}

internal sealed partial class DesktopWindow : Form
{
    private readonly WebView2 _webView = new() { Dock = DockStyle.Fill };
    private readonly Label _status = new()
    {
        Dock = DockStyle.Fill,
        TextAlign = ContentAlignment.MiddleCenter
    };

    private Uri? _allowedOrigin;
    private string? _bootstrapFragment;
    private bool _allowClose;
    private bool _configured;
    private bool _navigationFailed;
    private bool _reloadPending;
    private bool _choosingDocument;

    public event EventHandler? HiddenToTray;

    public DesktopWindow()
    {
        Text = DesktopChannel.DisplayName;
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(800, 560);
        ClientSize = new Size(1280, 820);
        ApplyTheme(IsSystemDarkTheme());

        Controls.Add(_webView);
        Controls.Add(_status);
        _status.BringToFront();

        FormClosing += OnFormClosing;
        SizeChanged += (_, _) => PostWindowState();
        _webView.NavigationCompleted += OnNavigationCompleted;
    }

    public async Task OpenAsync(DesktopEndpoints endpoints)
    {
        var origin = new Uri(endpoints.WebUiUrl);
        if (_webView.CoreWebView2 is null || _navigationFailed)
        {
            ShowStatus("Opening nanobot…");
        }
        ShowAndActivate();

        try
        {
            if (_webView.CoreWebView2 is null)
            {
                var environment = await CoreWebView2Environment.CreateAsync(
                    userDataFolder: AppPaths.WebViewDataDir);
                await _webView.EnsureCoreWebView2Async(environment);
            }
            await ConfigureWebViewAsync(origin);
            GatewayManager.ConfirmRunning(endpoints);
        }
        catch (WebView2RuntimeNotFoundException ex)
        {
            Hide();
            throw new DesktopWindowUnavailableException(
                "Nanobot needs the Microsoft Edge WebView2 Runtime to open its desktop window.",
                ex);
        }
        catch
        {
            if (_status.Visible) ShowStatus("Could not open nanobot. Please retry from the tray.");
            throw;
        }

        _allowedOrigin = origin;
        var address = endpoints.BrowserAddress;
        var bootstrapChanged = !string.Equals(
            _bootstrapFragment,
            address.Fragment,
            StringComparison.Ordinal);
        if (_webView.Source is null
            || !DesktopNavigationPolicy.HasSameOrigin(_webView.Source, address)
            || bootstrapChanged
            || _navigationFailed)
        {
            _bootstrapFragment = address.Fragment;
            _navigationFailed = _reloadPending = false;
            _webView.Source = address;
        }
        else
        {
            if (_reloadPending) ReloadAfterUpdate();
            _status.Visible = false;
            _webView.Visible = true;
        }
    }

    public void CloseForExit()
    {
        if (IsDisposed)
        {
            return;
        }

        _allowClose = true;
        Close();
    }

    public void ReloadAfterUpdate()
    {
        _reloadPending = true;
        if (!Visible || _webView.CoreWebView2 is null) return;
        // Restoring just the bootstrap fragment can leave the old JS bundle running.
        _webView.Reload();
        _reloadPending = false;
    }

    public void MarkContentStale()
    {
        _navigationFailed = true;
    }

    private async Task ConfigureWebViewAsync(Uri origin)
    {
        if (_webView.CoreWebView2 is not { } core)
        {
            return;
        }

        if (!_configured)
        {
            _configured = true;
            core.Settings.UserAgent += " nanobot-window/overlay";
            try
            {
                core.Settings.IsNonClientRegionSupportEnabled = true;
                core.Settings.UserAgent += " nanobot-window-controls/1";
                _supportsCaption = true;
                SetCustomTitlebar(true);
            }
            catch (NotImplementedException)
            {
                // Older WebView2 runtimes keep the standard frame.
                _supportsCaption = false;
                SetCustomTitlebar(false);
            }
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.UserAgent += " nanobot-documents/1";
            core.WebMessageReceived += OnWebMessageReceived;
#if !DEBUG
            core.Settings.AreDevToolsEnabled = false;
#endif
            core.NavigationStarting += async (_, eventArgs) =>
            {
                if (DesktopNavigationPolicy.Allows(eventArgs.Uri, _allowedOrigin))
                {
                    return;
                }

                eventArgs.Cancel = true;
                if (eventArgs.IsUserInitiated && !eventArgs.IsRedirected)
                    await OpenExternalAsync(eventArgs.Uri);
            };
            core.NewWindowRequested += async (_, eventArgs) =>
            {
                eventArgs.Handled = true;
                if (eventArgs.IsUserInitiated)
                    await OpenExternalAsync(eventArgs.Uri);
            };
            core.PermissionRequested += (_, eventArgs) =>
            {
                var staysLocal = _allowedOrigin is not null
                    && Uri.TryCreate(eventArgs.Uri, UriKind.Absolute, out var requestOrigin)
                    && DesktopNavigationPolicy.HasSameOrigin(requestOrigin, _allowedOrigin);
                if (!staysLocal || eventArgs.PermissionKind == CoreWebView2PermissionKind.Camera)
                {
                    eventArgs.State = CoreWebView2PermissionState.Deny;
                }
            };
            core.ProcessFailed += (_, _) =>
            {
                _navigationFailed = true;
                ShowStatus("Nanobot's desktop view stopped. Close and reopen this window to retry.");
            };
        }

        await core.Profile.SetPermissionStateAsync(
            CoreWebView2PermissionKind.Camera, origin.AbsoluteUri, CoreWebView2PermissionState.Deny);
    }

    private void OnWebMessageReceived(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (TryHandleWindowMessage(args))
        {
            return;
        }

        OnDocumentRequest(sender, args);
    }

    private async void OnDocumentRequest(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (_choosingDocument || _allowedOrigin is not { } origin ||
            !Uri.TryCreate(args.Source, UriKind.Absolute, out var page) ||
            !DesktopNavigationPolicy.HasSameOrigin(page, origin)) return;

        // Uri equality ignores fragment-only changes between chats.
        var fragment = _bootstrapFragment;
        bool Current() => !IsDisposed && Visible && _webView.Visible && !_navigationFailed && ActiveForm == this
            && _allowedOrigin == origin && _bootstrapFragment == fragment
            && _webView.Source?.AbsoluteUri == page.AbsoluteUri;
        if (!Current()) return;
        var chinese = System.Globalization.CultureInfo.CurrentUICulture.TwoLetterISOLanguageName == "zh";
        _choosingDocument = true;
        try
        {
            if (DesktopDocument.ReadTicket(args.WebMessageAsJson) is not { } ticket) return;
            var document = await DesktopDocument.ResolveAsync(origin, fragment, ticket);
            var file = document.FilePath;
            if (!Current()) return;
            var open = new TaskDialogButton(chinese ? "打开" : "Open") { Enabled = DesktopDocument.IsDocument(file) };
            var reveal = new TaskDialogButton(chinese ? "在文件资源管理器中显示" : "Show in File Explorer");
            var choice = TaskDialog.ShowDialog(this, new TaskDialogPage
            {
                Caption = Text, Heading = Path.GetFileName(file), Text = Path.GetDirectoryName(file),
                Buttons = { open, reveal, TaskDialogButton.Cancel }, AllowCancel = true
            });
            if (choice != reveal && (choice != open || !open.Enabled)) return;
            if (!Current()) return;
            var confirmed = await DesktopDocument.ResolveAsync(origin, fragment, ticket);
            if (confirmed != document || !Current()) return;
            if (choice == reveal) confirmed.Reveal();
            else confirmed.Open();
        }
        catch (Exception)
        {
            if (Current()) MessageBox.Show(this, chinese ? "无法打开文件。" : "Document unavailable.",
                Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        finally { _choosingDocument = false; }
    }

    private async Task OpenExternalAsync(string value)
    {
        if (_navigationFailed || _allowedOrigin is not { } origin || _webView.Source is not { } source
            || !DesktopNavigationPolicy.HasSameOrigin(source, origin)
            || !Uri.TryCreate(value, UriKind.Absolute, out var uri)
            || !DesktopNavigationPolicy.CanOpenLink(uri, origin))
        {
            return;
        }

        try
        {
            await BrowserHandoff.OpenAsync(uri);
        }
        catch (Exception ex)
        {
            AppLog.Error("Failed to open an external WebUI link.", ex);
        }
    }

    private void OnNavigationCompleted(
        object? sender,
        CoreWebView2NavigationCompletedEventArgs eventArgs)
    {
        if (eventArgs.IsSuccess)
        {
            _navigationFailed = false;
            SetCustomTitlebar(_supportsCaption);
            _status.Visible = false;
            _webView.Visible = true;
            PostWindowState();
            return;
        }

        if (eventArgs.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled)
        {
            return;
        }

        _navigationFailed = true;
        SetCustomTitlebar(false);
        ShowStatus($"Nanobot could not load its local WebUI ({eventArgs.WebErrorStatus}).");
    }

    private void OnFormClosing(object? sender, FormClosingEventArgs eventArgs)
    {
        if (_allowClose || eventArgs.CloseReason != CloseReason.UserClosing)
        {
            return;
        }

        eventArgs.Cancel = true;
        Hide();
        HiddenToTray?.Invoke(this, EventArgs.Empty);
    }

    private void ShowStatus(string text)
    {
        if (_navigationFailed)
        {
            SetCustomTitlebar(false);
        }
        _status.Text = text;
        _status.Visible = true;
        _status.BringToFront();
        _webView.Visible = false;
    }

    private void ShowAndActivate()
    {
        if (WindowState == FormWindowState.Minimized)
        {
            WindowState = FormWindowState.Normal;
        }
        Show();
        Activate();
        BringToFront();
    }
}
