using System.Net;

namespace Nanobot.DesktopAgent;

internal sealed class GatewayManager
{
    private static readonly TimeSpan StartupTimeout = TimeSpan.FromSeconds(35);
    private static readonly TimeSpan StartupPollInterval = TimeSpan.FromMilliseconds(500);

    private static readonly HttpClient Probe = new(new HttpClientHandler
    {
        AllowAutoRedirect = false, UseProxy = false, UseCookies = false
    }) { Timeout = TimeSpan.FromSeconds(2) };

    private readonly ProcessRunner _runner = new();
    private readonly UvBootstrapper _bootstrapper;
    public GatewayManager(UvBootstrapper bootstrapper)
    {
        _bootstrapper = bootstrapper;
    }

    public async Task<bool> IsRunningAsync(CancellationToken cancellationToken = default) =>
        await RunningEndpointsAsync(cancellationToken) is not null;

    internal async Task<DesktopEndpoints?> RunningEndpointsAsync(CancellationToken cancellationToken = default)
    {
        if (!NanobotState.Load().GatewayWasRunning || !_bootstrapper.IsNanobotInstalled) return null;
        var endpoints = DesktopEndpoints.Load();
        var ready = await ManagedGatewayIsRunningAsync(endpoints, cancellationToken)
            && await IsGatewayHealthyAsync(endpoints, cancellationToken)
            && await IsWebUiAvailableAsync(endpoints, cancellationToken);
        // A stale failure must not trigger a fresh start either.
        ConfirmRunning(endpoints);
        return ready ? endpoints : null;
    }

    // A separate stop command can complete while the host is awaiting a probe.
    internal static NanobotState ConfirmRunning(DesktopEndpoints endpoints)
    {
        endpoints.RequireCurrent();
        var state = NanobotState.Load();
        if (!state.GatewayWasRunning) throw new InvalidOperationException("The desktop gateway stopped.");
        return state;
    }

    private static Task<bool> IsGatewayHealthyAsync(DesktopEndpoints endpoints, CancellationToken cancellationToken) =>
        CheckAsync(endpoints.GatewayHealthUrl, cancellationToken);

    private static Task<bool> IsWebUiAvailableAsync(DesktopEndpoints endpoints, CancellationToken cancellationToken) =>
        CheckAsync(endpoints.WebUiUrl, cancellationToken, "nanobot");

    private static async Task<bool> CheckAsync(string url, CancellationToken cancellationToken, string? marker = null)
    {
        try
        {
            using var response = await Probe.GetAsync(url, cancellationToken);
            if (response.StatusCode != HttpStatusCode.OK) return false;
            return marker == null || (await response.Content.ReadAsStringAsync(cancellationToken))
                .Contains(marker, StringComparison.OrdinalIgnoreCase);
        }
        catch (HttpRequestException) { return false; }
        catch (OperationCanceledException) when (!cancellationToken.IsCancellationRequested) { return false; }
    }

    public async Task<DesktopEndpoints> StartAsync(CancellationToken cancellationToken = default)
    {
        AppPaths.EnsureRuntimeDirectories();

        if (!_bootstrapper.IsNanobotInstalled)
        {
            throw new FileNotFoundException(
                "nanobot.exe is not installed. Run Install/Repair from the tray menu.",
                AppPaths.NanobotExe);
        }

        await _bootstrapper.EnsureConfigAsync(cancellationToken);
        var endpoints = DesktopEndpoints.Load();
        if (!await ManagedGatewayIsRunningAsync(endpoints, cancellationToken))
        {
            endpoints.RequireCurrent();
            if (endpoints.WebUiPort == endpoints.GatewayPort
                || !LocalPorts.Available(endpoints.WebUiPort)
                || !LocalPorts.Available(endpoints.GatewayPort))
            {
                throw new InvalidOperationException(
                    "Nanobot Desktop ports are already in use. Change Desktop's configured ports and try again. Other services were left running.");
            }

            var result = await StartGatewayCommandAsync(endpoints, cancellationToken);
            // A concurrent launch must be confirmed by private status, not error text.
            if (!result.Success && !await ManagedGatewayIsRunningAsync(endpoints, cancellationToken))
            {
                throw new InvalidOperationException(
                    "Nanobot gateway did not start. See tray.log for details."
                    + Environment.NewLine
                    + result.StandardOutput
                    + result.StandardError);
            }
        }

        // Persist ownership even if readiness fails, but only record a successful start after both probes.
        var state = NanobotState.Load();
        if (!state.GatewayWasRunning)
        {
            state.GatewayWasRunning = true;
            state.SaveOrThrow();
        }
        await WaitForAsync(() => IsGatewayHealthyAsync(endpoints, cancellationToken),
            $"Gateway health check timed out: {endpoints.GatewayHealthUrl}");
        await WaitForAsync(() => IsWebUiAvailableAsync(endpoints, cancellationToken),
            $"WebUI did not become reachable: {endpoints.WebUiUrl}. "
            + "Gateway health may be running, but the browser port is not ready.");

        state = ConfirmRunning(endpoints);
        state.LastSuccessfulStart = DateTimeOffset.Now;
        state.LastError = null;
        state.SaveOrThrow();
        return endpoints;

        async Task WaitForAsync(Func<Task<bool>> ready, string timeout)
        {
            var deadline = DateTimeOffset.Now + StartupTimeout;
            while (DateTimeOffset.Now < deadline)
            {
                if (await ready()) return;
                ConfirmRunning(endpoints);
                await Task.Delay(StartupPollInterval, cancellationToken);
            }
            throw new TimeoutException(timeout);
        }
    }

    internal static string[] StartArguments(DesktopEndpoints endpoints, string configPath) =>
        ["gateway", "--port", endpoints.GatewayPort.ToString(), "--background", "--config", configPath];

    private Task<ProcessResult> StartGatewayCommandAsync(
        DesktopEndpoints endpoints,
        CancellationToken cancellationToken)
    {
        return _runner.RunAsync(
            AppPaths.NanobotExe,
            StartArguments(endpoints, DesktopConfig.ForGateway()),
            "nanobot gateway --background",
            cancellationToken);
    }

    public async Task StopAsync(CancellationToken cancellationToken = default)
    {
        var state = NanobotState.Load();
        if (!state.GatewayWasRunning)
        {
            state.LastError = null;
            state.SaveOrThrow();
            return;
        }
        await StopPrivateGatewayAsync(cancellationToken);
    }

#if NANOBOT_BETA
    // During recovery the previous host may have exited before persisting ownership.
    public Task StopForUpdateAsync() => DesktopConfig.Exists(AppPaths.ConfigPath) || NanobotState.Load().GatewayWasRunning
        ? StopPrivateGatewayAsync(CancellationToken.None)
        : Task.CompletedTask;
#endif

    private async Task StopPrivateGatewayAsync(CancellationToken cancellationToken)
    {
        var result = await _runner.RunAsync(AppPaths.NanobotExe,
            ["gateway", "stop", "--config", DesktopConfig.ForGateway()], "nanobot gateway stop", cancellationToken);
        if (!result.Success || !ConfirmsStopped(result.StandardOutput))
            throw new InvalidOperationException("The desktop gateway did not confirm it stopped; its files were kept.");
        var state = NanobotState.Load();
        state.GatewayWasRunning = false;
        state.SaveOrThrow();
    }

    public async Task RestartAsync(CancellationToken cancellationToken = default)
    {
        await StopAsync(cancellationToken);
        await StartAsync(cancellationToken);
    }

    public async Task<DesktopEndpoints> EnsureRunningAsync(CancellationToken cancellationToken = default) =>
        await RunningEndpointsAsync(cancellationToken) ?? await StartAsync(cancellationToken);

    private async Task<bool> ManagedGatewayIsRunningAsync(DesktopEndpoints endpoints, CancellationToken cancellationToken)
    {
        var result = await _runner.RunAsync(AppPaths.NanobotExe,
            ["gateway", "status", "--config", DesktopConfig.ForGateway()], "nanobot gateway status", cancellationToken);
        if (!result.Success)
            throw new InvalidOperationException("Gateway status failed." + Environment.NewLine + result.StandardError);
        if (ConfirmsStopped(result.StandardOutput)) return false;
        if (!StatusOutputMatches(result.StandardOutput, endpoints))
            throw new InvalidOperationException("Could not confirm gateway status. Check whether the desktop gateway is running on a different port.");
        return true;
    }

    private static bool ConfirmsStopped(string output) =>
        output.ToLowerInvariant().Split('\n', StringSplitOptions.TrimEntries)
            .Where(line => line.StartsWith("running:")).SequenceEqual(["running: no"]);

    internal static bool StatusOutputMatches(string output, DesktopEndpoints endpoints)
    {
        var lines = output.ToLowerInvariant().Split('\n', StringSplitOptions.TrimEntries);
        var ports = lines.Where(line => line.StartsWith("port:") || line.StartsWith("health endpoint (")).ToArray();
        var web = lines.Where(line => line.StartsWith("webui endpoint (")).ToArray();
        return lines.Where(line => line.StartsWith("running:")).SequenceEqual(["running: yes"])
            && ports.Length == 1
            && (ports[0] == $"port: {endpoints.GatewayPort}" || ports[0].StartsWith($"health endpoint ({endpoints.GatewayPort}):"))
            && (web.Length == 0 || web.Length == 1 && web[0].StartsWith($"webui endpoint ({endpoints.WebUiPort}):"));
    }

    public async Task OpenWebUiInBrowserAsync(CancellationToken cancellationToken = default)
    {
        var endpoints = await EnsureRunningAsync(cancellationToken);
        await BrowserHandoff.OpenAsync(endpoints.BrowserAddress, cancellationToken);
    }
}
