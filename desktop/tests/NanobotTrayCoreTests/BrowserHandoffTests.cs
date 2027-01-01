using System.Diagnostics;
using System.Text;

namespace Nanobot.DesktopAgent;

internal static class BrowserHandoffTests
{
    private const string Canary = "synthetic-browser-secret";
    private static readonly Uri[] Addresses =
    [
        new("http://127.0.0.1:8765/#/?bootstrapSecret=" + Canary + "%2B%E7%8C%AB"),
        new("https://example.com/help?q=hello#details"),
        new("http://[::1]:8765/?%62ootstrapSecret=" + Canary + "#otherToken=" + Canary)
    ];

    internal static async Task RunAsync()
    {
        var root = Path.Combine(Path.GetTempPath(), "nb-browser-test-猫 " + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        var previousLayout = AppPaths.ActiveRuntimeLayout;
        var blocked = new[] { "BROWSER", "PYTHONPATH", "PYTHONHOME", "UV_PYTHON_INSTALL_MIRROR",
            "NANOBOT_HOME", "nanobot_gateway__host", "NANOBOT_DESKTOP_DOCUMENTS", "_NANOBOT_COMPLETE",
            "UV_CONFIG_FILE", "PIP_TARGET", "PYTHONUSERBASE" };
        var oldEnvironment = blocked.ToDictionary(key => key, Environment.GetEnvironmentVariable);
        try
        {
            foreach (var key in blocked) Environment.SetEnvironmentVariable(key, Canary);
            var layout = RuntimeLayout.Under(root);
            AppPaths.ActiveRuntimeLayout = layout;
            var start = BrowserHandoff.CreateStartInfo(layout);
            Require(start.FileName == Path.Combine(layout.ToolDir, "nanobot-ai", "python.exe"), "private Python path");
            Require(layout.NanobotExe == Path.Combine(layout.AppDir, "nanobot.exe")
                && start.Environment["UV_TOOL_BIN_DIR"] == layout.AppDir, "private CLI beside Python");
            Require(start.ArgumentList.SequenceEqual(new[] { "-I", "-S",
                Path.Combine(layout.ToolDir, "nanobot-ai", "Lib", "site-packages", "nanobot", "cli", "windows_browser.py"), "--serve" }), "isolated helper argv");
            Require(!start.UseShellExecute && start.CreateNoWindow && start.RedirectStandardInput
                && start.RedirectStandardOutput && start.RedirectStandardError, "protected streams and launch flags");
            Require(!blocked.Any(start.Environment.ContainsKey), "poisoned startup environment removed");
            Require(start.Environment["UV_TOOL_DIR"] == layout.ToolDir, "same runtime snapshot for environment");
            Require(!start.FileName.Contains(Canary) && start.ArgumentList.All(arg => !arg.Contains(Canary))
                && start.Environment.Values.All(value => value is null || !value.Contains(Canary)), "no URL credentials in argv/environment");
            await ExpectFailure(() => BrowserHandoff.OpenAsync(Addresses[0])); // Missing private helper, no fallback.

            var oldRoot = Path.Combine(root, "previous");
            var oldCli = Path.Combine(oldRoot, "bin", "nanobot.exe");
            var oldPython = Path.Combine(oldRoot, "tools", "nanobot-ai", "Scripts", "python.exe");
            foreach (var path in new[] { oldCli, oldPython })
            {
                Directory.CreateDirectory(Path.GetDirectoryName(path)!);
                File.WriteAllText(path, string.Empty);
            }
            var old = RuntimeLayout.Under(oldRoot);
            Require(old.NanobotExe == oldCli && BrowserHandoff.CreateStartInfo(old).FileName == oldPython,
                "previous runtime remains usable before activation");

            for (var i = 0; i < Addresses.Length; i++)
                await FixtureAsync(root, layout, "success-" + i, Addresses[i], false);
            foreach (var mode in new[] { "eof", "bad-ack", "stderr", "hang-ack", "hang-write", "cancel" })
                await FixtureAsync(root, layout, mode, mode == "hang-write"
                    ? new Uri("https://example.com/?q=" + new string('a', 65000)) : Addresses[0], true);

            foreach (var uri in new[] { new Uri("file:///tmp/no-browser"), new Uri("/relative", UriKind.Relative),
                new Uri("https://example.com/\n?secret=" + Canary), new Uri("https://example.com/?q=" + new string('猫', 8000)) })
            {
                var marker = Path.Combine(root, Guid.NewGuid().ToString("N"));
                await ExpectFailure(() => BrowserHandoff.ExchangeAsync(uri, ChildStart(layout, "bad-ack", marker), TimeSpan.FromSeconds(3)));
                Require(!File.Exists(marker), "invalid URL must not start a child");
            }
            using var cancelled = new CancellationTokenSource();
            cancelled.Cancel();
            var absentMarker = Path.Combine(root, "never-started");
            await ExpectFailure(() => BrowserHandoff.ExchangeAsync(Addresses[0], ChildStart(layout, "eof", absentMarker), TimeSpan.FromSeconds(3), cancelled.Token));
            Require(!File.Exists(absentMarker), "pre-cancelled request must not start a child");
            start.FileName = Path.Combine(root, "missing-executable-" + Canary);
            await ExpectFailure(() => BrowserHandoff.ExchangeAsync(Addresses[0], start, TimeSpan.FromSeconds(3)));
        }
        finally
        {
            AppPaths.ActiveRuntimeLayout = previousLayout;
            foreach (var pair in oldEnvironment) Environment.SetEnvironmentVariable(pair.Key, pair.Value);
            Directory.Delete(root, recursive: true);
        }
        Console.WriteLine("Browser handoff pipe, failure, lifetime and isolation tests passed (no browser launched).");
    }

    private static ProcessStartInfo ChildStart(RuntimeLayout layout, string mode, string marker)
    {
        var start = BrowserHandoff.CreateStartInfo(layout);
        start.FileName = Environment.ProcessPath!;
        start.ArgumentList.Clear();
        if (Path.GetFileNameWithoutExtension(start.FileName).Equals("dotnet", StringComparison.OrdinalIgnoreCase))
            start.ArgumentList.Add(typeof(BrowserHandoffTests).Assembly.Location);
        start.ArgumentList.Add("--browser-handoff-test-child");
        start.ArgumentList.Add(mode);
        start.ArgumentList.Add(marker);
        return start;
    }

    private static async Task FixtureAsync(string root, RuntimeLayout layout, string mode, Uri uri, bool failure)
    {
        var marker = Path.Combine(root, Guid.NewGuid().ToString("N"));
        using var cancel = new CancellationTokenSource();
        if (mode == "cancel") cancel.CancelAfter(TimeSpan.FromSeconds(2));
        Process? child = null;
        try
        {
            var watch = Stopwatch.StartNew();
            Task Exchange() => BrowserHandoff.ExchangeAsync(uri, ChildStart(layout, mode, marker), TimeSpan.FromSeconds(3), cancel.Token);
            if (failure) await ExpectFailure(Exchange);
            else await Exchange();
            Require(watch.Elapsed < TimeSpan.FromSeconds(6), "bounded exchange, not redirect lifetime");
            Require(File.Exists(marker), "fixture actually ran");
            var pid = int.Parse(await File.ReadAllTextAsync(marker));
            try { child = Process.GetProcessById(pid); }
            catch (ArgumentException) { Require(failure, "acknowledged helper must survive launcher return"); }
            if (!failure)
            {
                Require(child is not null && !child.HasExited, "helper owns file lifetime after acknowledgement");
                await File.WriteAllTextAsync(marker + ".release", "release");
            }
            if (child is not null)
            {
                await child.WaitForExitAsync().WaitAsync(TimeSpan.FromSeconds(5));
                if (!failure) Require(File.Exists(marker + ".cleaned"), "helper completed its own cleanup");
            }
        }
        finally
        {
            if (child is not null)
            {
                try { if (!child.HasExited) child.Kill(); } catch { }
                child.Dispose();
            }
        }
    }

    internal static async Task<int> RunChildAsync(string mode, string marker)
    {
        await File.WriteAllTextAsync(marker, Environment.ProcessId.ToString());
        if (mode == "hang-write") { await Task.Delay(30000); return 1; }
        using var payload = new MemoryStream();
        await Console.OpenStandardInput().CopyToAsync(payload);
        if (mode is "hang-ack" or "cancel") { await Task.Delay(30000); return 1; }
        if (mode == "stderr")
        {
            await Console.Error.WriteAsync(string.Concat(Enumerable.Repeat(Canary, 10000)));
            return 1;
        }
        if (mode == "eof") return 1;
        var output = Console.OpenStandardOutput();
        if (mode.StartsWith("success-", StringComparison.Ordinal))
        {
            var expected = Encoding.UTF8.GetBytes(Addresses[int.Parse(mode[8..])].AbsoluteUri + "\n");
            if (!payload.ToArray().SequenceEqual(expected)) return 1;
            await output.WriteAsync(new byte[] { (byte)'1' }); // No newline: ReadLine would hang.
            await output.FlushAsync();
            var expires = Stopwatch.StartNew();
            while (!File.Exists(marker + ".release") && expires.Elapsed < TimeSpan.FromSeconds(15))
                await Task.Delay(25);
            await File.WriteAllTextAsync(marker + ".cleaned", "cleaned");
            return 0;
        }
        await output.WriteAsync(new byte[] { (byte)'0' });
        return 1;
    }

    private static async Task ExpectFailure(Func<Task> action)
    {
        try { await action(); }
        catch (IOException error)
        {
            Require(error.InnerException is null && !error.ToString().Contains(Canary)
                && error.Message.StartsWith("Could not open the browser securely.", StringComparison.Ordinal), "fixed safe error without secret/inner exception");
            return;
        }
        throw new InvalidOperationException("Expected browser handoff to fail safely.");
    }

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }
}
