namespace Nanobot.DesktopAgent;

internal enum TrayStatus
{
    Starting,
    SetupRequired,
    Stopped,
    Running,
    Busy,
    ShutdownUnconfirmed,
    Error
}

internal sealed class TrayStatusState
{
    public TrayStatus Status { get; private set; } = TrayStatus.Starting;
    public bool IsRunning { get; private set; }
    private string? _customStatusText;
    private bool? _runningAtError;

    public string StatusText(TrayStrings strings) => _customStatusText ?? Status switch
    {
        TrayStatus.Starting => strings.Starting,
        TrayStatus.SetupRequired => strings.RuntimeSetupRequired,
        TrayStatus.Running => strings.GatewayRunning,
        TrayStatus.ShutdownUnconfirmed => strings.ShutdownUnconfirmed,
        TrayStatus.Error => strings.StatusCheckFailed,
        _ => strings.GatewayStopped
    };

    public void SetBusy(string text)
    {
        _runningAtError = null;
        Status = TrayStatus.Busy;
        _customStatusText = text;
    }

    public void RecordError(string message, bool isRunning)
    {
        IsRunning = isRunning;
        _runningAtError = isRunning;
        Status = TrayStatus.Error;
        _customStatusText = message;
    }

    public void RecordShutdownUnconfirmed()
    {
        _runningAtError = IsRunning;
        Status = TrayStatus.ShutdownUnconfirmed;
        _customStatusText = null;
    }

    public void ApplyPoll(bool isInstalled, bool isRunning, string? persistedLastError)
    {
        IsRunning = isRunning;
        // Only a stopped-to-running transition can clear a live operation error on a poll.
        if (_runningAtError is bool wasRunning && (wasRunning || !isInstalled || !isRunning)) return;

        _runningAtError = null;
        _customStatusText = null;
        if (!isInstalled)
        {
            Status = TrayStatus.SetupRequired;
        }
        else if (isRunning)
        {
            Status = TrayStatus.Running;
        }
        else if (!string.IsNullOrWhiteSpace(persistedLastError))
        {
            Status = TrayStatus.Error;
            _customStatusText = persistedLastError;
        }
        else
        {
            Status = TrayStatus.Stopped;
        }
    }

    public void ApplyPollFailure()
    {
        if (_runningAtError is not null) return;
        Status = TrayStatus.Error;
        _customStatusText = null;
    }
}
