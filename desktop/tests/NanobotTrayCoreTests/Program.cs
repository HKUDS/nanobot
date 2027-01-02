using System.Collections.Concurrent;
using System.IO.Pipes;
using System.Text.Json.Nodes;

namespace Nanobot.DesktopAgent;

internal static class Program
{
    private static int Main(string[] args)
    {
        if (args is ["--browser-handoff-test-child", var mode, var marker])
            return BrowserHandoffTests.RunChildAsync(mode, marker).GetAwaiter().GetResult();

        Require(TitlebarLayout.ComputeClientTop(isMaximized: false, outerTop: 120, outerLeft: 80, clientLeft: 88, workAreaTop: 0) == 120,
            "an unmaximized borderless window should start WebView2 at the top edge without a top strip");
        Require(TitlebarLayout.ComputeClientTop(isMaximized: true, outerTop: -8, outerLeft: -8, clientLeft: 0, workAreaTop: 0) == 0,
            "a maximized window should cancel the 96-DPI DWM frame overhang");
        Require(TitlebarLayout.ComputeClientTop(isMaximized: true, outerTop: -12, outerLeft: 1908, clientLeft: 1920, workAreaTop: 0) == 0,
            "a maximized window on a high-DPI secondary monitor should cancel its frame overhang");
        Require(TitlebarLayout.ComputeClientTop(isMaximized: true, outerTop: -8, outerLeft: -8, clientLeft: 0, workAreaTop: 48) == 48,
            "a maximized window must not cover a top-docked taskbar");

        Require(TitlebarLayout.ReadWindowAction("""{"nanobotWindowControl":"minimize"}""") == DesktopWindowAction.Minimize,
            "minimize control message should parse");
        Require(TitlebarLayout.ReadWindowAction("""{"nanobotWindowControl":"toggleMaximize"}""") == DesktopWindowAction.ToggleMaximize,
            "toggleMaximize control message should parse");
        Require(TitlebarLayout.ReadWindowAction("""{"nanobotWindowControl":"close"}""") == DesktopWindowAction.Close,
            "close control message should parse");
        Require(TitlebarLayout.ReadWindowAction("""{"nanobotWindowControl":"queryState"}""") == DesktopWindowAction.QueryState,
            "queryState control message should parse");
        Require(TitlebarLayout.ReadWindowAction("""{"nanobotWindowTheme":"dark"}""") == DesktopWindowAction.DarkTheme,
            "dark theme message should parse");
        Require(TitlebarLayout.ReadWindowAction("""{"nanobotWindowTheme":"light"}""") == DesktopWindowAction.LightTheme,
            "light theme message should parse");
        foreach (var invalid in new[] { null, "", "{}", "null", "not-json", """{"nanobotWindowControl":"quit"}""",
                     """{"nanobotWindowControl":1}""", """{"nanobotWindowTheme":"system"}""",
                     """{"nanobotWindowTheme":true}""", """{"nanobotWindowControl":"close"}""" + new string(' ', 256) })
            Require(TitlebarLayout.ReadWindowAction(invalid) == null, "ignore malformed or unknown window messages");

        var origin = new Uri("http://127.0.0.1:8765");
        Require(DesktopDocument.ReadTicket("""{"nanobotDocument":"Abc-123_="}""") == "Abc-123_=",
            "recognize only a document ticket from the local WebUI");
        foreach (var invalid in new[] { "{}", "null", """{"nanobotDocument":""}""", """{"nanobotDocument":42}""",
                     """{"nanobotDocument":"C:\\File.pdf"}""", """{"nanobotDocument":"a\r\nb"}""" })
            Require(DesktopDocument.ReadTicket(invalid) == null, "never accept a path or malformed message");
        Require(DesktopDocument.IsDocument("报告 1.PPTX"), "presentation should be openable");
        foreach (var name in new[] { "test.pdf.exe", "file.lnk", "test.bat", "file.ps1", "report.xlsm", "a.url" })
            Require(!DesktopDocument.IsDocument(name), "non-document formats are reveal-only");
        Require(
            DesktopNavigationPolicy.Allows(
                "http://127.0.0.1:8765/chat/session-1",
                origin),
            "same-origin route should be allowed");
        Require(
            DesktopNavigationPolicy.Allows("about:blank", origin),
            "WebView initialization should be allowed");
        Require(
            DesktopNavigationPolicy.Allows(
                "http://127.0.0.1:80/",
                new Uri("http://127.0.0.1")),
            "default and explicit origin ports should be equivalent");
        Require(
            !DesktopNavigationPolicy.Allows("http://127.0.0.1:8766/", origin),
            "another loopback port must be denied");
        Require(
            !DesktopNavigationPolicy.Allows("http://localhost:8765/", origin),
            "a different host alias must be denied");
        Require(
            !DesktopNavigationPolicy.Allows("https://example.com/", origin),
            "external navigation must be denied");
        Require(
            !DesktopNavigationPolicy.Allows("file:///tmp/untrusted.html", origin),
            "file navigation must be denied");
        Require(
            DesktopNavigationPolicy.CanOpenLink(new Uri("https://example.com/"), origin),
            "HTTPS links should be eligible for the system browser");
        foreach (var blocked in new[] { "file:///tmp/untrusted.html", "http://127.0.0.1:8765/api/media/id",
                     "https://user:pass@example.com/", "https://example.com/#/?%62ootstrapSecret=test",
                     "http://127.0.0.1:8765/#/?nativeHostToken=test" })
            Require(!DesktopNavigationPolicy.CanOpenLink(new Uri(blocked), origin),
                "private or non-HTTP links must not leave the desktop host");

        var address = WebUiAddress.Build(
            origin,
            " secret+/=?#&猫 ");
        Require(
            address.AbsoluteUri
                == "http://127.0.0.1:8765/#/?bootstrapSecret=secret%2B%2F%3D%3F%23%26%E7%8C%AB",
            "bootstrap secret must remain in a percent-encoded fragment");
        Require(
            WebUiAddress.Build(origin, "  \n") == origin,
            "blank bootstrap secret should preserve the bare URL");
        Require(
            DesktopEndpoints.BootstrapSecret(new JsonObject { ["tokenIssueSecret"] = "issue", ["token"] = "token" })
                == "issue",
            "tokenIssueSecret should take precedence over the channel token");
        Require(
            DesktopEndpoints.BootstrapSecret(new JsonObject { ["tokenIssueSecret"] = "  ", ["token"] = "fallback" })
                == "fallback",
            "a blank tokenIssueSecret should use the compatible channel-token fallback");

        var legacyStatePath = Path.Combine(
            Path.GetTempPath(),
            $"nanobot-desktop-state-{Guid.NewGuid():N}.json");
        AppPaths.StatePath = legacyStatePath;
        try
        {
            File.WriteAllText(
                legacyStatePath,
                """{"GatewayWasRunning":true,"LastError":"legacy"}""");
            var legacyState = NanobotState.Load();
            Require(legacyState.GatewayWasRunning, "existing desktop state must still load");
            legacyState.Locale = "fr";
            legacyState.SaveOrThrow();
            Require(TrayStrings.For(NanobotState.Load().Locale).Code == "fr", "tray language must survive restart");
            Require(
                !legacyState.WindowCloseTipShown,
                "the additive close-tip flag must default to false for existing state");
        }
        finally
        {
            File.Delete(legacyStatePath);
        }

        GatewayIndependenceTests.RunAsync().GetAwaiter().GetResult();
        VerifyTrayLocales();
        VerifyTrayStatusState();
        VerifySingleInstance();
        VerifyAbandonedInstance();
        TerminalAccessTests.RunAsync().GetAwaiter().GetResult();
        BrowserHandoffTests.RunAsync().GetAwaiter().GetResult();
        Console.WriteLine("Nanobot tray core tests passed.");
        return 0;
    }

    private static void VerifyTrayLocales()
    {
        Require(TrayStrings.For("zh-Hans-SG").Code == "zh-CN" && TrayStrings.For("zh-HK").Code == "zh-TW"
            && TrayStrings.For("pt-PT").Code == "pt-BR" && TrayStrings.For("iw-IL").IsRtl
            && TrayStrings.For("unknown").Code == "en", "Windows language fallback");
        foreach (var invalid in new[] { "", "null", "{}", "{\"nanobotLocale\":1}", "{\"nanobotLocale\":\"unknown\"}" })
            Require(TrayStrings.ReadLocale(invalid) == null, "invalid locale must not replace the saved language");

        var english = TrayStrings.For("en");
        foreach (var code in "en zh-CN zh-TW fr ja ko es pt-BR vi id he ru sv lv pl".Split())
        {
            var strings = TrayStrings.For(code);
            Require(TrayStrings.ReadLocale($$"""{"nanobotLocale":"{{code}}"}""") == code, $"locale message {code}");
            Require(strings.Code == code && strings.IsRtl == (code == "he"), $"offline locale {code}");
            Require(code == "en" || (strings.OpenNanobot != english.OpenNanobot
                && strings.GatewayRunning != english.GatewayRunning && strings.QuitNanobot != english.QuitNanobot),
                $"untranslated menu in {code}");
            foreach (var property in typeof(TrayStrings).GetProperties().Where(p => p.PropertyType == typeof(string)))
            {
                var value = (string)property.GetValue(strings)!;
                Require(!string.IsNullOrWhiteSpace(value), $"empty {code} {property.Name}");
                if (property.Name.EndsWith("Format"))
                    Require(string.Format(value, "sample").Contains("sample"), $"missing placeholder {code} {property.Name}");
            }
        }
        Require(TrayStrings.ClampNotifyIconText(new string('x', 80)).Length == 63, "NotifyIcon tooltip length");
    }

    private static void VerifyTrayStatusState()
    {
        var state = new TrayStatusState();
        var english = TrayStrings.For("en");
        var french = TrayStrings.For("fr");
        Require(state.StatusText(french) == french.Starting, "starting status must use the active language");
        state.SetBusy("Starting gateway");
        state.RecordError("Port 18790 is already in use.", isRunning: false);

        // Immediate and periodic polls must not erase the real failure with a generic string.
        state.ApplyPoll(isInstalled: true, isRunning: false, persistedLastError: "Starting gateway failed.");
        Require(state.Status == TrayStatus.Error && state.StatusText(english) == "Port 18790 is already in use.",
            "active startup error must survive immediate status refresh");
        state.ApplyPollFailure();
        Require(state.Status == TrayStatus.Error && state.StatusText(french) == "Port 18790 is already in use.",
            "poll failure must not erase a more specific active error");

        // Real recovery (stopped -> running) clears the error cleanly.
        state.ApplyPoll(isInstalled: true, isRunning: true, persistedLastError: "Starting gateway failed.");
        Require(state.Status == TrayStatus.Running && state.StatusText(english) == english.GatewayRunning
            && state.StatusText(french) == french.GatewayRunning,
            "real gateway recovery should clear a stopped-state error and follow language changes");

        // An error that happens while the gateway is already running must not be wiped by a poll.
        state.SetBusy("Opening Nanobot");
        state.RecordError("WebView2 failed to initialize.", isRunning: true);
        state.ApplyPoll(isInstalled: true, isRunning: true, persistedLastError: "Opening Nanobot failed.");
        Require(state.Status == TrayStatus.Error && state.StatusText(english) == "WebView2 failed to initialize.",
            "error raised while gateway is running must survive background status polls");

        // A subsequent successful operation clears the error.
        state.SetBusy("Opening Nanobot");
        state.ApplyPoll(isInstalled: true, isRunning: true, persistedLastError: null);
        Require(state.Status == TrayStatus.Running && state.StatusText(english) == english.GatewayRunning,
            "successful retry should restore running status");

        // Install/repair error must not be overwritten with generic setup-required text.
        state.SetBusy("Installing Nanobot runtime");
        state.RecordError("Archive checksum mismatch.", isRunning: false);
        state.ApplyPoll(isInstalled: false, isRunning: false, persistedLastError: "Installing Nanobot runtime failed.");
        Require(state.Status == TrayStatus.Error && state.StatusText(english) == "Archive checksum mismatch.",
            "setup failure must remain visible when runtime is still missing");

        state.SetBusy(english.OpStoppingNanobot);
        state.RecordShutdownUnconfirmed();
        state.ApplyPoll(isInstalled: true, isRunning: false, persistedLastError: null);
        state.ApplyPollFailure();
        Require(state.StatusText(french) == french.ShutdownUnconfirmed,
            "unconfirmed shutdown should survive polling and use the active language");
    }

    private static void VerifySingleInstance()
    {
        var name = $"nb-{Guid.NewGuid():N}";
        using var first = new SingleInstance(name);
        using var second = new SingleInstance(name);
        using var other = new SingleInstance(name + ".Beta");
        Require(first.IsFirstInstance && !second.IsFirstInstance && other.IsFirstInstance,
            "single-instance lock is not scoped to the edition");

        using var received = new BlockingCollection<TrayCommand>();
        first.StartCommandServer(received.Add);
        using (var disconnected = new NamedPipeClientStream(".", first.PipeName, PipeDirection.Out))
            disconnected.Connect(3000);
        using var idle = new NamedPipeClientStream(".", first.PipeName, PipeDirection.Out);
        idle.Connect(3000);
        Require(second.SendCommand((TrayCommand)255), "invalid-command fixture did not connect");
        foreach (var command in new[] { TrayCommand.Open, TrayCommand.Exit })
            Require(second.SendCommand(command) && received.TryTake(out var message, 3000)
                && message == command, "silent or invalid peer blocked " + command);
        Console.WriteLine("Single-instance tests passed: edition lock, disconnected, idle and invalid peers, open and exit.");
    }

    private static void VerifyAbandonedInstance()
    {
        var name = $"nb-{Guid.NewGuid():N}";
        using var mutex = new Mutex(false, @"Local\" + name);
        var owner = new Thread(() => mutex.WaitOne());
        owner.Start();
        owner.Join(); // The owning thread exited without releasing its mutex.
        using var waiter = new SingleInstance(name);
        Require(!waiter.IsFirstInstance && waiter.WaitForFirstInstanceExit(TimeSpan.Zero),
            "abandoned tray still running");
        Require(Task.Run(() => waiter.WaitForFirstInstanceExit(TimeSpan.Zero)).GetAwaiter().GetResult(),
            "waiting for a crashed tray left the mutex held");
    }

    private static void Require(bool condition, string message)
    {
        if (!condition)
        {
            throw new InvalidOperationException(message);
        }
    }
}

internal static class AppPaths
{
    public static RuntimeLayout ActiveRuntimeLayout { get; set; } = RuntimeLayout.Under("/unused-test-runtime");
    public static string CacheDir => Path.Combine(ActiveRuntimeLayout.RootDir, "cache");
    public static string UvDir => Path.Combine(ActiveRuntimeLayout.RootDir, "uv");
    public static string ConfigPath { get; set; } = string.Empty;
    public static string NanobotExe { get; set; } = "/unused-test-nanobot";
    public static string StatePath { get; set; } = string.Empty;

    public static void EnsureRuntimeDirectories()
    {
    }
}

internal static class AtomicFile
{
    public static void WriteAllText(string path, string content) =>
        File.WriteAllText(path, content);
}

internal static class AppLog
{
    public static void Info(string message) { }
    public static void Error(string message, Exception exception)
    {
    }
}

internal sealed class UvBootstrapper
{
    public bool IsNanobotInstalled => true;
    public Task EnsureConfigAsync(CancellationToken cancellationToken = default) => Task.CompletedTask;
}

internal sealed record ProcessResult(int ExitCode, string StandardOutput, string StandardError)
{
    public bool Success => ExitCode == 0;
}

internal sealed class ProcessRunner
{
    public static List<string[]> Calls { get; } = [];
    public static string StatusOutput { get; set; } = "Running: no\n";
    public static string? StartFailure { get; set; }
    public static bool AllowOwnedStop { get; set; }
    public static int StopExitCode { get; set; }
    public static string StopOutput { get; set; } = "Gateway stopped.\n";
    public Task<ProcessResult> RunAsync(string fileName, IEnumerable<string> arguments,
        string label, CancellationToken cancellationToken = default)
    {
        var args = arguments.ToArray();
        Calls.Add(args);
        if (args.Take(2).SequenceEqual(new[] { "gateway", "status" }))
            return Task.FromResult(new ProcessResult(0, StatusOutput, ""));
        if (StartFailure != null && args.Contains("--background"))
            return Task.FromResult(new ProcessResult(1, "", StartFailure));
        if (AllowOwnedStop && args.SequenceEqual(new[] { "gateway", "stop", "--config", AppPaths.ConfigPath }))
            return Task.FromResult(new ProcessResult(StopExitCode, StopOutput, ""));
        throw new InvalidOperationException("Unexpected process mutation in independence test: " + string.Join(" ", args));
    }
}
