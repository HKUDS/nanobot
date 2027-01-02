namespace Nanobot.DesktopAgent;

internal sealed class TrayAppContext : ApplicationContext
{
    private readonly NotifyIcon _notifyIcon;
    private readonly ContextMenuStrip _menu = new();
    private readonly ToolStripMenuItem _statusItem = new();
    private readonly ToolStripMenuItem _openItem = new();
    private readonly ToolStripMenuItem _openBrowserItem = new();
    private readonly ToolStripMenuItem _toggleGatewayItem = new();
    private readonly ToolStripMenuItem _restartGatewayItem = new();
    private readonly ToolStripMenuItem _autostartItem = new();
    private readonly ToolStripMenuItem _updateItem = new();
#if NANOBOT_BETA
    private readonly ToolStripMenuItem _current = new() { Enabled = false };
    private readonly ToolStripMenuItem _latest = new() { Enabled = false };
    private readonly ToolStripMenuItem _ci = new() { Enabled = false };
    private string? _updateTarget;
    private string? _currentCommitText;
    private string? _latestCommitText;
    private bool _checkingMain;
    private DateTime _nextCheck;
#endif
    private readonly ToolStripMenuItem _advancedItem = new();
    private readonly ToolStripMenuItem _repairItem = new();
    private readonly ToolStripMenuItem _viewLogsItem = new();
    private readonly ToolStripMenuItem _removeTerminalItem = new();
    private readonly ToolStripMenuItem _installDirItem = new();
    private readonly ToolStripMenuItem _dataDirItem = new();
    private readonly ToolStripMenuItem _exitItem = new();
    private readonly System.Windows.Forms.Timer _statusTimer = new();
    private readonly Control _dispatcher = new();
    private readonly DesktopWindow _desktopWindow = new();
    private readonly TerminalAccess _terminalAccess = new(AppPaths.TerminalDir);

    private readonly UvBootstrapper _bootstrapper = new();
    private readonly AutostartManager _autostart = new();
    private readonly GatewayManager _gateway;

    private TrayStrings _strings;
    private readonly TrayStatusState _statusState = new();
    private int _activeOperations;
    private bool _quitting;
    private bool _disposed;
    private int _terminalGeneration;
    private bool _terminalProbeRunning;

    private bool IsBusy => _activeOperations > 0 || _quitting;

    public TrayAppContext(bool restoreGateway)
    {
        AppPaths.EnsureRuntimeDirectories();
        _strings = TrayStrings.For(NanobotState.Load().Locale);
        _desktopWindow.SetStrings(_strings);
        _gateway = new GatewayManager(_bootstrapper);

        _dispatcher.CreateControl();
        try { _terminalAccess.Start(TerminalReplyAsync); }
        catch (Exception ex) { AppLog.Error("Terminal access unavailable.", ex); }
        _notifyIcon = new NotifyIcon
        {
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application,
            Text = TrayStrings.ClampNotifyIconText(DesktopChannel.DisplayName),
            Visible = true,
            ContextMenuStrip = _menu
        };

        BuildMenu();
        ApplyStrings();
        WireEvents();

        _statusTimer.Interval = 5000;
        _statusTimer.Tick += async (_, _) => await RefreshStatusAsync();
        _statusTimer.Start();

        _ = InitializeAsync(restoreGateway);
    }

    public void PostCommand(TrayCommand command)
    {
        if (_dispatcher.IsDisposed)
        {
            return;
        }

        _dispatcher.BeginInvoke(new Action(async () =>
        {
            if (command == TrayCommand.Exit) await ExitAsync();
            else await OpenNanobotAsync();
        }));
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            _disposed = true;
            _terminalAccess.Dispose();
            _statusTimer.Stop();
            _statusTimer.Dispose();
            _desktopWindow.CloseForExit();
            _desktopWindow.Dispose();
            _notifyIcon.Visible = false;
            _notifyIcon.Dispose();
            _menu.Dispose();
            _dispatcher.Dispose();
        }

        base.Dispose(disposing);
    }

    private async Task InitializeAsync(bool restoreGateway)
    {
        await RefreshStatusAsync();
        if (restoreGateway && NanobotState.Load().GatewayWasRunning && _bootstrapper.IsNanobotInstalled)
        {
            await RunOperationAsync(_strings.OpRestoringGateway, () => _gateway.StartAsync());
        }
    }

    private void BuildMenu()
    {
        _menu.ShowImageMargin = false;
        _menu.ShowCheckMargin = true;
        _statusItem.Enabled = false;
        _statusItem.Font = new Font(_statusItem.Font, FontStyle.Bold);
        _autostartItem.CheckOnClick = false;

        _advancedItem.DropDownItems.AddRange([
            _repairItem,
            _removeTerminalItem,
            _viewLogsItem,
            new ToolStripSeparator(),
            _installDirItem,
            _dataDirItem
        ]);

        _menu.Items.AddRange([
            _statusItem,
            new ToolStripSeparator(),
            _openItem,
            _toggleGatewayItem,
            _restartGatewayItem,
            _autostartItem,
            _openBrowserItem,
#if NANOBOT_BETA
            new ToolStripSeparator(),
            _current, _latest, _ci,
#endif
            _updateItem,
            _advancedItem,
            new ToolStripSeparator(),
            _exitItem
        ]);

    }

    private void ApplyLocale(string locale)
    {
        var next = TrayStrings.For(locale);
        var state = NanobotState.Load();
        if (!string.Equals(state.Locale, next.Code, StringComparison.Ordinal))
        {
            state.Locale = next.Code;
            state.Save();
        }

        if (string.Equals(_strings.Code, next.Code, StringComparison.Ordinal))
        {
            return;
        }

        _strings = next;
        _desktopWindow.SetStrings(_strings);
        ApplyStrings();
    }

    private void ApplyStrings()
    {
        var rtl = _strings.IsRtl ? RightToLeft.Yes : RightToLeft.No;
        _menu.RightToLeft = rtl;
        _advancedItem.RightToLeft = rtl;

        _openItem.Text = _strings.OpenNanobot;
        _openBrowserItem.Text = _strings.OpenInBrowser;
        _restartGatewayItem.Text = _strings.RestartGateway;
        _autostartItem.Text = _strings.StartWithWindows;
#if NANOBOT_BETA
        _updateItem.Text = _strings.UpdateToMain;
        _current.Text = string.Format(_strings.BetaCurrentFormat, _currentCommitText ?? "—");
        _latest.Text = string.Format(_strings.BetaLatestFormat, _latestCommitText ?? "—");
        if (!_checkingMain && string.IsNullOrEmpty(_ci.Text))
        {
            _ci.Text = _strings.BetaCheckingMain;
        }
#else
        _updateItem.Text = _strings.ReinstallBundledNanobot;
#endif
        _advancedItem.Text = _strings.Advanced;
        _repairItem.Text = _strings.InstallRepairRuntime;
        _removeTerminalItem.Text = _strings.RemoveOldTerminalShortcut;
        _viewLogsItem.Text = _strings.ViewLogs;
        _installDirItem.Text = _strings.OpenAppFolder;
        _dataDirItem.Text = _strings.OpenDataFolder;
        _exitItem.Text = _strings.QuitNanobot;

        RefreshMenu();
    }

    private void WireEvents()
    {
        _notifyIcon.MouseClick += async (_, e) =>
        {
            if (e.Button == MouseButtons.Left)
            {
                await OpenNanobotAsync();
            }
        };
        _desktopWindow.HiddenToTray += (_, _) => ShowWindowCloseTip();
        _desktopWindow.LocaleChanged += (_, locale) => ApplyLocale(locale);
        _desktopWindow.RetryRequested += async (_, _) => await OpenNanobotAsync();
        _desktopWindow.ViewLogsRequested += (_, _) => OpenLogFile();

        _menu.Opening += (_, _) => RefreshMenu();
#if NANOBOT_BETA
        _menu.Opening += async (_, _) => await CheckMainAsync();
#endif
        _openItem.Click += async (_, _) => await OpenNanobotAsync();
        _openBrowserItem.Click += async (_, _) => await OpenInBrowserAsync();
        _toggleGatewayItem.Click += async (_, _) => await ToggleGatewayAsync();
        _restartGatewayItem.Click += async (_, _) =>
            await RunOperationAsync(
                _strings.OpRestartingNanobot,
                async () =>
                {
                    _desktopWindow.MarkContentStale();
                    await _gateway.RestartAsync();
                });
        _autostartItem.Click += (_, _) => ToggleAutostart();
        _updateItem.Click += async (_, _) => await UpdateNanobotAsync();
        _repairItem.Click += async (_, _) => await RepairRuntimeAsync();
        _viewLogsItem.Click += (_, _) => OpenLogFile();
        _removeTerminalItem.Click += (_, _) => RemoveTerminalCommand();
        _installDirItem.Click += (_, _) => AppPaths.OpenDirectory(AppPaths.InstallDir);
        _dataDirItem.Click += (_, _) => AppPaths.OpenDirectory(AppPaths.DataDir);
        _exitItem.Click += async (_, _) => await ExitAsync(allowWhileBusy: true);
    }

    private async Task OpenNanobotAsync()
    {
        var showWindowFeedback = _desktopWindow.IsShowingError;
        await RunOperationAsync(
            _strings.OpOpeningNanobot,
            async () =>
            {
                if (showWindowFeedback)
                {
                    _desktopWindow.ShowLoading(_strings.WindowOpening);
                }
                try
                {
                    if (!_bootstrapper.IsNanobotInstalled)
                    {
                        await _bootstrapper.UpgradeNanobotAsync(step => SetBusyText(step(_strings)));
                    }
                    var endpoints = await _gateway.EnsureRunningAsync();
                    try
                    {
                        await _desktopWindow.OpenAsync(endpoints);
                    }
                    catch (DesktopWindowUnavailableException ex)
                    {
                        AppLog.Error("Desktop window is unavailable.", ex);
                        var answer = MessageBox.Show(
                            ex.Message
                            + Environment.NewLine
                            + Environment.NewLine
                            + _strings.OpenInBrowserPrompt,
                            DesktopChannel.DisplayName,
                            MessageBoxButtons.YesNo,
                            MessageBoxIcon.Warning);
                        if (answer == DialogResult.Yes)
                        {
                            await _gateway.OpenWebUiInBrowserAsync();
                        }
                    }
                }
                catch (Exception ex)
                {
                    if ((showWindowFeedback || _desktopWindow.IsShowingError) && _desktopWindow.Visible)
                    {
                        var detail = string.IsNullOrWhiteSpace(ex.Message)
                            ? _strings.WindowOpenRetry
                            : Shorten(ex.Message, 180);
                        _desktopWindow.ShowError(detail);
                    }
                    throw;
                }
            },
            notifyOnSuccess: false);
    }

    private async Task OpenInBrowserAsync()
    {
        await RunOperationAsync(
            _strings.OpOpeningInBrowser,
            () => _gateway.OpenWebUiInBrowserAsync());
    }

    private async Task ToggleGatewayAsync()
    {
        if (!_bootstrapper.IsNanobotInstalled)
        {
            await RepairRuntimeAsync();
            return;
        }

        if (_statusState.IsRunning)
        {
            _desktopWindow.MarkContentStale();
            _desktopWindow.Hide();
            await RunOperationAsync(_strings.OpStoppingNanobot, () => _gateway.StopAsync());
        }
        else
        {
            await RunOperationAsync(_strings.OpStartingGateway, () => _gateway.StartAsync());
        }
    }

    private async Task RepairRuntimeAsync()
    {
        await ReinstallRuntimeAsync(_strings.OpInstallingRuntime);
    }

#if NANOBOT_BETA
    private async Task CheckMainAsync()
    {
        if (IsBusy || _checkingMain || !_bootstrapper.IsNanobotInstalled || DateTime.UtcNow < _nextCheck) return;
        _checkingMain = true;
        _updateTarget = null;
        _updateItem.Enabled = false;
        _ci.Text = _strings.BetaCheckingMain;
        try
        {
            using var result = System.Text.Json.JsonDocument.Parse(await UvBootstrapper.LocalMainAsync("status"));
            if (_quitting) return;
            var info = result.RootElement;
            _currentCommitText = info.GetProperty("current").GetString();
            _latestCommitText = info.GetProperty("latest").GetString();
            _current.Text = string.Format(_strings.BetaCurrentFormat, _currentCommitText);
            _latest.Text = string.Format(_strings.BetaLatestFormat, _latestCommitText);
            _ci.Text = info.GetProperty("status").GetString();
            _updateTarget = info.GetProperty("target").GetString();
            _nextCheck = DateTime.UtcNow.AddSeconds(30);
            RefreshMenu();
        }
        catch (Exception ex)
        {
            AppLog.Error("Checking main", ex);
            if (!_quitting) _ci.Text = _strings.BetaCheckFailed;
        }
        finally { _checkingMain = false; }
    }
#endif

    private async Task UpdateNanobotAsync()
    {
#if NANOBOT_BETA
        if (_updateTarget is not { } target) return;
        _updateTarget = null;
        _nextCheck = default;
        _ci.Text = string.Format(_strings.BetaBuildingFormat, target[..7]);
        await RunOperationAsync(_strings.OpUpdatingToMain, async () =>
        {
            var result = await UvBootstrapper.LocalMainAsync(expected: target);
            _desktopWindow.ReloadAfterUpdate();
            MessageBox.Show(result, DesktopChannel.DisplayName, MessageBoxButtons.OK, MessageBoxIcon.Information);
        });
#else
        await ReinstallRuntimeAsync(_strings.OpReinstallingRuntime);
#endif
    }

    private async Task ReinstallRuntimeAsync(string label)
    {
        await RunOperationAsync(
            label,
            async () =>
            {
                var wasRunning = await _gateway.IsRunningAsync();
                if (wasRunning)
                {
                    _desktopWindow.MarkContentStale();
                    await _gateway.StopAsync();
                }

                try
                {
                    await _bootstrapper.UpgradeNanobotAsync(step => SetBusyText(step(_strings)));
                }
                finally
                {
                    if (wasRunning)
                    {
                        await _gateway.StartAsync();
                    }
                }
            });
    }

    internal async Task RunOperationAsync(string label, Func<Task> operation, bool notifyOnSuccess = true)
    {
        if (IsBusy || _disposed)
        {
            return;
        }

        _activeOperations++;
        _terminalGeneration++;
        _statusState.SetBusy(label);
        RefreshMenu();

        var failed = false;
        try
        {
            await operation();
            if (_quitting || _disposed)
            {
                return;
            }
            var state = NanobotState.Load();
            state.LastError = null;
            state.Save();
            if (notifyOnSuccess)
            {
                _notifyIcon.ShowBalloonTip(
                    2500,
                    DesktopChannel.DisplayName,
                    string.Format(_strings.OperationCompletedFormat, label),
                    ToolTipIcon.Info);
            }
        }
        catch (Exception ex)
        {
            failed = true;
            AppLog.Error(label, ex);
            if (_quitting || _disposed)
            {
                return;
            }
            var state = NanobotState.Load();
            state.LastError = string.Format(_strings.OperationFailedFormat, label);
            state.Save();
            var detail = string.IsNullOrWhiteSpace(ex.Message) ? state.LastError : ex.Message;
            var runningNow = _statusState.IsRunning;
            try
            {
                runningNow = await _gateway.IsRunningAsync();
            }
            catch
            {
                // Preserve last known running state when the status probe itself fails.
            }
            if (_quitting || _disposed)
            {
                return;
            }
            _statusState.RecordError(Shorten(detail, 80), runningNow);
            RefreshMenu();
            _notifyIcon.ShowBalloonTip(5000, DesktopChannel.DisplayName, Shorten(detail, 180), ToolTipIcon.Error);
        }
        finally
        {
            _activeOperations--;
            if (!_disposed)
            {
                if (_quitting) await FinishExitAsync();
                else if (failed) RefreshMenu();
                else await RefreshStatusAsync();
            }
        }
    }

    private async Task RefreshStatusAsync()
    {
        if (IsBusy || _disposed)
        {
            return;
        }

        try
        {
            var running = await _gateway.IsRunningAsync();
            if (IsBusy || _disposed)
            {
                return;
            }
            var lastError = NanobotState.Load().LastError;
            _statusState.ApplyPoll(
                _bootstrapper.IsNanobotInstalled,
                running,
                string.IsNullOrWhiteSpace(lastError) ? null : Shorten(lastError, 80));
        }
        catch (Exception ex)
        {
            AppLog.Error("Refresh status failed.", ex);
            if (IsBusy || _disposed)
            {
                return;
            }
            _statusState.ApplyPollFailure();
        }

        RefreshMenu();
    }

    private void RefreshMenu()
    {
        if (_disposed)
        {
            return;
        }

        var busy = IsBusy;
        _statusItem.Text = _statusState.StatusText(_strings);
        _openItem.Enabled = !busy;
        _openBrowserItem.Enabled = !busy;

        _toggleGatewayItem.Text = !_bootstrapper.IsNanobotInstalled
            ? _strings.InstallRepairRuntime
            : _statusState.IsRunning
                ? _strings.StopGateway
                : _strings.StartGateway;
        _toggleGatewayItem.Enabled = !busy;

        _restartGatewayItem.Enabled = !busy && _bootstrapper.IsNanobotInstalled;
        _autostartItem.Enabled = !busy;
        _autostartItem.Checked = _autostart.IsEnabled();
        _updateItem.Enabled = !busy && _bootstrapper.IsNanobotInstalled;
#if NANOBOT_BETA
        _updateItem.Enabled &= _updateTarget != null;
#endif
        _repairItem.Enabled = !busy;
        _removeTerminalItem.Available = new TerminalRegistration(AppPaths.InstallDir).HasLegacyReceipt;
        _removeTerminalItem.Enabled = !busy;
        _exitItem.Enabled = !_quitting;

        var tooltipStatus = _statusState.Status switch
        {
            TrayStatus.Running => _strings.GatewayRunning,
            TrayStatus.SetupRequired => _strings.TooltipSetupRequired,
            TrayStatus.Busy => _strings.TooltipWorking,
            TrayStatus.Error or TrayStatus.ShutdownUnconfirmed => _strings.TooltipAttentionRequired,
            _ => _strings.GatewayStopped
        };
        _notifyIcon.Text = TrayStrings.ClampNotifyIconText($"{DesktopChannel.DisplayName} - {tooltipStatus}");
    }

    private void SetBusyText(string text)
    {
        if (_quitting || _disposed) return;
        _statusState.SetBusy(text);
        RefreshMenu();
    }

    private void ToggleAutostart()
    {
        try
        {
            _autostart.SetEnabled(!_autostart.IsEnabled());
            RefreshMenu();
        }
        catch (Exception ex)
        {
            AppLog.Error("Failed to toggle autostart.", ex);
            _notifyIcon.ShowBalloonTip(4000, DesktopChannel.DisplayName, ex.Message, ToolTipIcon.Error);
        }
    }

    private void ShowWindowCloseTip()
    {
        var state = NanobotState.Load();
        if (state.WindowCloseTipShown)
        {
            return;
        }

        state.WindowCloseTipShown = true;
        state.Save();
        _notifyIcon.ShowBalloonTip(
            5000,
            _strings.StillRunningTitle,
            _strings.StillRunningBody,
            ToolTipIcon.Info);
    }

    private static void OpenLogFile()
    {
        AppPaths.EnsureRuntimeDirectories();
        if (!File.Exists(AppPaths.TrayLogPath))
        {
            AtomicFile.WriteAllText(AppPaths.TrayLogPath, "");
        }

        System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(AppPaths.TrayLogPath)
        {
            UseShellExecute = true
        });
    }

    internal async Task ExitAsync(bool allowWhileBusy = false)
    {
        // Installer requests bypass the disabled menu. Keep the instance lock while a worker owns the runtime.
        if (_quitting || _disposed || (!allowWhileBusy && _activeOperations > 0)) return;
        _quitting = true;
        _terminalGeneration++;
        // A pending start can still acquire a gateway. Stop it only after the worker settles.
        if (_activeOperations > 0)
        {
            _statusState.SetBusy(_strings.WaitingToQuit);
            RefreshMenu();
            return;
        }
        await FinishExitAsync();
    }

    private async Task FinishExitAsync()
    {
        _statusState.SetBusy(_strings.OpStoppingNanobot);
        RefreshMenu();
        try
        {
            await _gateway.StopAsync();
        }
        catch (Exception ex)
        {
            AppLog.Error("Gateway stop during exit failed.", ex);
            _quitting = false;
            _statusState.RecordShutdownUnconfirmed();
            RefreshMenu();
            _notifyIcon.ShowBalloonTip(5000, DesktopChannel.DisplayName, _strings.ShutdownUnconfirmed, ToolTipIcon.Error);
            return;
        }

        _terminalAccess.Dispose();
        _desktopWindow.CloseForExit();
        _notifyIcon.Visible = false;
        ExitThread();
    }

    private Task<TerminalReply> TerminalReplyAsync(string operation)
    {
        var completion = new TaskCompletionSource<TerminalReply>(TaskCreationOptions.RunContinuationsAsynchronously);
        if (_dispatcher.IsDisposed)
        {
            completion.SetResult(new(1, "", "unavailable", []));
            return completion.Task;
        }
        _dispatcher.BeginInvoke(new Action(async () =>
        {
            try
            {
                var generation = _terminalGeneration;
                if (IsBusy || _terminalProbeRunning)
                {
                    completion.TrySetResult(new(1, "", "busy", []));
                    return;
                }
                _terminalProbeRunning = true;
                DesktopEndpoints? endpoints;
                TerminalTUIConnection? terminal = null;
                var supportsTUI = false;
                try
                {
                    endpoints = await _gateway.RunningEndpointsAsync();
                    if (endpoints != null && operation != "webui")
                    {
                        try
                        {
                            terminal = await TerminalTUIConnection.FetchAsync(endpoints, operation == "tui");
                            supportsTUI = true;
                        }
                        catch { /* An older/incompatible engine remains WebUI-only. */ }
                        GatewayManager.ConfirmRunning(endpoints);
                    }
                }
                finally { _terminalProbeRunning = false; }
                if (IsBusy || generation != _terminalGeneration)
                {
                    completion.TrySetResult(new(1, "", "busy", []));
                    return;
                }
                var ready = endpoints != null;
                completion.TrySetResult(new(1, "", ready ? "ready" : "unavailable",
                    ready ? (supportsTUI ? ["webui", "tui"] : ["webui"]) : [],
                    operation == "webui" ? endpoints?.BrowserAddress.AbsoluteUri : null, terminal));
            }
            catch { completion.TrySetResult(new(1, "", "unavailable", [])); }
        }));
        return completion.Task;
    }

    private void RemoveTerminalCommand()
    {
        try
        {
            var removed = new TerminalRegistration(AppPaths.InstallDir).Remove();
            RefreshMenu();
            var message = removed ? _strings.TerminalShortcutRemoved : _strings.TerminalShortcutNotFound;
            MessageBox.Show(message, _strings.TerminalShortcutTitle, MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
        catch (Exception ex)
        {
            MessageBox.Show(ex.Message, _strings.TerminalShortcutTitle, MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private static string Shorten(string text, int maxLength)
    {
        text = text.ReplaceLineEndings(" ").Trim();
        return text.Length <= maxLength ? text : text[..Math.Max(0, maxLength - 1)] + "...";
    }
}
