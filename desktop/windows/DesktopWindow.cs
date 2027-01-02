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
    private TrayStrings _strings = TrayStrings.For(null);
    public event EventHandler<string>? LocaleChanged;
    public void SetStrings(TrayStrings strings)
    {
        _strings = strings;
        _retryButton.Text = strings.Retry;
        _viewLogsButton.Text = strings.ViewLogs;
        _statusPanel.RightToLeft = strings.IsRtl ? RightToLeft.Yes : RightToLeft.No;
    }

    private readonly WebView2 _webView = new() { Dock = DockStyle.Fill };
    private readonly TableLayoutPanel _statusPanel = new()
    {
        Dock = DockStyle.Fill,
        ColumnCount = 1,
        RowCount = 4
    };
    private readonly Label _status = new()
    {
        AutoSize = true,
        MaximumSize = new Size(560, 0),
        TextAlign = ContentAlignment.MiddleCenter,
        Anchor = AnchorStyles.None
    };
    private readonly FlowLayoutPanel _errorActions = new()
    {
        AutoSize = true,
        FlowDirection = FlowDirection.LeftToRight,
        WrapContents = false,
        Anchor = AnchorStyles.None,
        Margin = new Padding(0, 14, 0, 0),
        Visible = false
    };
    private readonly Button _retryButton = new()
    {
        AutoSize = true,
        MinimumSize = new Size(96, 32),
        Padding = new Padding(12, 4, 12, 4),
        Margin = new Padding(0, 0, 8, 0)
    };
    private readonly Button _viewLogsButton = new()
    {
        AutoSize = true,
        MinimumSize = new Size(96, 32),
        Padding = new Padding(12, 4, 12, 4),
        Margin = new Padding(0)
    };

    private Uri? _allowedOrigin;
    private string? _bootstrapFragment;
    private bool _allowClose;
    private bool _configured;
    private bool _navigationFailed;
    private bool _reloadPending;
    private bool _choosingDocument;

    public event EventHandler? HiddenToTray;
    public event EventHandler? RetryRequested;
    public event EventHandler? ViewLogsRequested;

    public DesktopWindow()
    {
        Text = DesktopChannel.DisplayName;
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        StartPosition = FormStartPosition.CenterScreen;
        MinimumSize = new Size(800, 560);
        ClientSize = new Size(1280, 820);
        ApplyTheme(IsSystemDarkTheme());
        SetStrings(_strings);

        _statusPanel.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100f));
        _statusPanel.RowStyles.Add(new RowStyle(SizeType.Percent, 50f));
        _statusPanel.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        _statusPanel.RowStyles.Add(new RowStyle(SizeType.AutoSize));
        _statusPanel.RowStyles.Add(new RowStyle(SizeType.Percent, 50f));
        _errorActions.Controls.Add(_retryButton);
        _errorActions.Controls.Add(_viewLogsButton);
        _statusPanel.Controls.Add(_status, 0, 1);
        _statusPanel.Controls.Add(_errorActions, 0, 2);

        Controls.Add(_webView);
        Controls.Add(_statusPanel);
        _statusPanel.BringToFront();

        _retryButton.Click += (_, _) => RetryRequested?.Invoke(this, EventArgs.Empty);
        _viewLogsButton.Click += (_, _) => ViewLogsRequested?.Invoke(this, EventArgs.Empty);
        FormClosing += OnFormClosing;
        SizeChanged += (_, _) => PostWindowState();
        _webView.NavigationCompleted += OnNavigationCompleted;
    }

    public async Task OpenAsync(DesktopEndpoints endpoints)
    {
        var origin = new Uri(endpoints.WebUiUrl);
        if (_webView.CoreWebView2 is null || _navigationFailed)
        {
            ShowStatus(_strings.WindowOpening);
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
                _strings.WebViewMissingMessage,
                ex);
        }
        catch
        {
            if (_statusPanel.Visible) ShowError(_strings.WindowOpenRetry);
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
            if (_webView.CoreWebView2 is { } core)
            {
                core.Navigate(address.AbsoluteUri);
            }
            else
            {
                _webView.Source = address;
            }
        }
        else
        {
            if (_reloadPending) ReloadAfterUpdate();
            _statusPanel.Visible = false;
            _webView.Visible = true;
        }
    }

    public bool IsShowingError => Visible && _navigationFailed;

    public void ShowLoading(string message) => ShowStatus(message, showActions: false);

    public void ShowError(string message)
    {
        _navigationFailed = true;
        ShowStatus(message, showActions: true);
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
                SetCustomTitlebar(false);
            }
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.UserAgent += " nanobot-documents/1";
            core.WebMessageReceived += OnWindowMessage;
            core.WebMessageReceived += OnDocumentRequest;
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
            // The WebUI sets lang both during startup and on language changes.
            await core.AddScriptToExecuteOnDocumentCreatedAsync("""
                if (window === window.top) {
                    document.addEventListener('DOMContentLoaded', () => {
                        const root = document.documentElement;
                        const sync = () => chrome.webview.postMessage({ nanobotLocale: root.lang });
                        new MutationObserver(sync).observe(root, { attributeFilter: ['lang'] });
                        sync();
                    }, { once: true });
                }
                """);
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
                ShowError(_strings.WindowViewStopped);
            };
        }

        await core.Profile.SetPermissionStateAsync(
            CoreWebView2PermissionKind.Camera, origin.AbsoluteUri, CoreWebView2PermissionState.Deny);
    }

    private async void OnDocumentRequest(object? sender, CoreWebView2WebMessageReceivedEventArgs args)
    {
        if (_choosingDocument || _allowedOrigin is not { } origin ||
            !Uri.TryCreate(args.Source, UriKind.Absolute, out var page) ||
            !DesktopNavigationPolicy.HasSameOrigin(page, origin)) return;

        if (TrayStrings.ReadLocale(args.WebMessageAsJson) is { } locale)
        {
            LocaleChanged?.Invoke(this, locale);
            return;
        }

        // Uri equality ignores fragment-only changes between chats.
        var fragment = _bootstrapFragment;
        bool Current() => !IsDisposed && Visible && _webView.Visible && !_navigationFailed && ActiveForm == this
            && _allowedOrigin == origin && _bootstrapFragment == fragment
            && _webView.Source?.AbsoluteUri == page.AbsoluteUri;
        if (!Current()) return;
        _choosingDocument = true;
        try
        {
            if (DesktopDocument.ReadTicket(args.WebMessageAsJson) is not { } ticket) return;
            var document = await DesktopDocument.ResolveAsync(origin, fragment, ticket);
            var file = document.FilePath;
            if (!Current()) return;
            var open = new TaskDialogButton(_strings.DocumentOpen) { Enabled = DesktopDocument.IsDocument(file) };
            var reveal = new TaskDialogButton(_strings.DocumentReveal);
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
            if (Current()) MessageBox.Show(this, _strings.DocumentUnavailable,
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
            _statusPanel.Visible = false;
            _webView.Visible = true;
            return;
        }

        if (eventArgs.WebErrorStatus == CoreWebView2WebErrorStatus.OperationCanceled)
        {
            return;
        }

        ShowError(string.Format(_strings.WindowLoadFailedFormat, eventArgs.WebErrorStatus));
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

    private void ShowStatus(string text, bool showActions = false)
    {
        if (_navigationFailed)
        {
            SetCustomTitlebar(false);
        }
        _status.Text = text;
        _errorActions.Visible = showActions;
        _statusPanel.Visible = true;
        _statusPanel.BringToFront();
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
