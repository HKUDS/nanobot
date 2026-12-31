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
        var buttons = new System.Drawing.Rectangle(1134, 8, 138, 32);
        var client = new System.Drawing.Size(800, 560);
        var caption = TitlebarLayout.Measure(buttons, client, 8, 96, 1);
        Require(caption.Cutout == new System.Drawing.Rectangle(662, 0, 138, 32) && caption.Inset == 32,
            "the WebUI toolbar starts below the native buttons, aligned with the right edge");
        Require(caption.FrameHeight == 40 && caption.Top == 8 && default(TitlebarLayout).FrameHeight == 0,
            "the first frame must expose the full caption, not just its top pixel");
        var win11 = TitlebarLayout.Measure(new(747, 0, 146, 30), new(884, 624), 8, 96, 1);
        Require(win11.FrameHeight == 30 && win11.Top == 8 && win11.Cutout.Height == 22 && win11.Inset == 22,
            "the top border belongs inside the DWM frame and outside the WebView");
        Require(TitlebarLayout.Measure(default, client, 8, 96, 1) == default,
            "missing DWM metrics should keep the standard frame");
        foreach (var dpi in new[] { 96, 120, 144, 192 })
        foreach (var zoom in new[] { 0.8, 1.0, 1.25, 1.5 })
        {
            var physical = new System.Drawing.Rectangle(0, 0, (int)Math.Ceiling(138.0 * dpi / 96), 32 * dpi / 96);
            var layout = TitlebarLayout.Measure(physical, client, 0, dpi, zoom);
            var reserved = physical.Height * 96.0 / dpi / zoom;
            Require(layout.Cutout.Width == physical.Width && layout.Cutout.Right == client.Width
                && layout.FrameHeight == physical.Height
                && layout.Inset >= reserved && layout.Inset < reserved + 1,
                "zoom scales only the CSS inset; fractional pixels round away from native controls");
        }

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
