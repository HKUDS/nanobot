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
        foreach (var invalid in new[] { null, "", "{}", "null", "not-json", """{"nanobotWindowControl":"quit"}""",
                     """{"nanobotWindowControl":1}""", new string('a', 300) })
            Require(TitlebarLayout.ReadWindowAction(invalid) == null, "malformed or unknown window control must be ignored");

        Require(TitlebarLayout.ReadWindowTheme("""{"nanobotWindowTheme":"dark"}""") == true,
            "dark theme message should parse");
        Require(TitlebarLayout.ReadWindowTheme("""{"nanobotWindowTheme":"light"}""") == false,
            "light theme message should parse");
        foreach (var invalid in new[] { null, "", "{}", "null", """{"nanobotWindowTheme":"system"}""",
                     """{"nanobotWindowTheme":true}""", new string('b', 300) })
            Require(TitlebarLayout.ReadWindowTheme(invalid) == null, "malformed or unknown theme message must be ignored");

        Require(TitlebarLayout.ReadWindowLocale("""{"nanobotWindowLocale":"zh-CN"}""") == "zh-CN",
            "zh-CN locale message should parse");
        Require(TitlebarLayout.ReadWindowLocale("""{"nanobotWindowLocale":"zh-Hans-SG"}""") == "zh-CN",
            "zh-Hans-SG locale message should normalize to zh-CN");
        Require(TitlebarLayout.ReadWindowLocale("""{"nanobotWindowLocale":"zh-HK"}""") == "zh-TW",
            "zh-HK locale message should normalize to zh-TW");
        Require(TitlebarLayout.ReadWindowLocale("""{"nanobotWindowLocale":"pt-PT"}""") == "pt-BR",
            "pt-PT locale message should normalize to pt-BR");
        Require(TitlebarLayout.ReadWindowLocale("""{"nanobotWindowLocale":"iw-IL"}""") == "he",
            "legacy iw-IL locale should normalize to he");
        foreach (var invalid in new[] { null, "", "{}", "null", """{"nanobotWindowLocale":""}""",
                     """{"nanobotWindowLocale":123}""", new string('c', 300) })
            Require(TitlebarLayout.ReadWindowLocale(invalid) == null, "malformed locale message must be ignored");

        var english = TrayStrings.For("en");
        Require(TrayStrings.SupportedCodes.Length == 15, "all 15 supported locales must be registered");
        foreach (var code in TrayStrings.SupportedCodes)
        {
            var loc = TrayStrings.For(code);
            Require(loc.Code == code, $"locale {code} should resolve to itself");
            Require(loc.IsRtl == (code == "he"), $"RTL flag mismatch for {code}");
            Require(!string.IsNullOrWhiteSpace(loc.OpenNanobot)
                && !string.IsNullOrWhiteSpace(loc.GatewayRunning)
                && !string.IsNullOrWhiteSpace(loc.StartWithWindows)
                && !string.IsNullOrWhiteSpace(loc.QuitNanobot)
                && !string.IsNullOrWhiteSpace(loc.Advanced),
                $"empty tray strings in locale {code}");
            if (code != "en")
            {
                Require(loc.OpenNanobot != english.OpenNanobot
                    && loc.GatewayRunning != english.GatewayRunning
                    && loc.QuitNanobot != english.QuitNanobot,
                    $"locale {code} must not fall back to English");
            }
            var clamped = TrayStrings.ClampNotifyIconText($"{DesktopChannel.DisplayName} - {loc.GatewayRunning}");
            Require(clamped.Length <= 63, $"NotifyIcon tooltip exceeded 63 chars for {code}");
        }
        Require(TrayStrings.ClampNotifyIconText(new string('x', 80)).Length == 63,
            "oversized NotifyIcon tooltip must clamp to 63 chars");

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
            Require(
                !legacyState.WindowCloseTipShown,
                "the additive close-tip flag must default to false for existing state");
        }
        finally
        {
            File.Delete(legacyStatePath);
        }

        GatewayIndependenceTests.RunAsync().GetAwaiter().GetResult();
        VerifySingleInstance();
        VerifyAbandonedInstance();
        TerminalAccessTests.RunAsync().GetAwaiter().GetResult();
        BrowserHandoffTests.RunAsync().GetAwaiter().GetResult();
        Console.WriteLine("Nanobot tray core tests passed.");
        return 0;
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
