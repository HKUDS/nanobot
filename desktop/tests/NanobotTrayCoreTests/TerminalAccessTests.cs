namespace Nanobot.DesktopAgent;

internal static class TerminalAccessTests
{
    internal static async Task RunAsync()
    {
        var root = Path.Combine(Path.GetTempPath(), "nb-terminal-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(root);
        try
        {
            var directory = Path.Combine(root, "discovery");
            using var server = new TerminalAccess(directory);
            var calls = new List<string>();
            server.Start(operation =>
            {
                calls.Add(operation);
                return Task.FromResult(new TerminalReply(1, "", "ready", ["webui", "tui"],
                    operation == "webui" ? "http://127.0.0.1:8765/#/?bootstrapSecret=fixture" : null,
                    operation == "tui" ? new TerminalTUIConnection(1, "4d7d6bea-6d4b-4da1-975f-3d835c986c50",
                        "http://127.0.0.1:8765", "ws://127.0.0.1:8765/ws", "short-ws", "short-api") : null));
            });
            var descriptor = await File.ReadAllTextAsync(Path.Combine(directory, "instance-v1.json"));
            Require(!descriptor.Contains("fixture") && !descriptor.Contains("config"), "Discovery leaked private connection data");
            var status = await TerminalAccess.RequestAsync(directory, "status");
            Require(status.State == "ready" && status.WebuiUrl is null && status.Tui is null, "Status handoff failed or leaked credentials");
            var webui = await TerminalAccess.RequestAsync(directory, "webui");
            Require(webui.WebuiUrl?.Contains("bootstrapSecret=fixture") == true, "Private handoff failed");
            var tui = await TerminalAccess.RequestAsync(directory, "tui");
            Require(tui.Tui?.WsToken == "short-ws" && tui.Tui?.ApiToken == "short-api" && tui.WebuiUrl is null,
                "Private TUI handoff failed");
            var rejected = false;
            try { await TerminalAccess.RequestAsync(directory, "stop"); } catch { rejected = true; }
            Require(rejected && calls.SequenceEqual(new[] { "status", "webui", "tui" }), "Lifecycle operation reached host");
            using var duplicate = new TerminalAccess(directory);
            rejected = false;
            try { duplicate.Start(_ => Task.FromResult(new TerminalReply(1, "", "ready", []))); } catch { rejected = true; }
            Require(rejected, "Duplicate host replaced discovery");
            Require(await File.ReadAllTextAsync(Path.Combine(directory, "instance-v1.json")) == descriptor, "Host ownership changed");
            var savedIdentity = System.Text.Json.JsonSerializer.Deserialize<TerminalDescriptor>(descriptor, TerminalAccess.Json)!;
            var staleId = Guid.NewGuid().ToString();
            // A syntactically valid descriptor with a different identity must not reach the old host.
            await File.WriteAllTextAsync(Path.Combine(directory, "instance-v1.json"),
                System.Text.Json.JsonSerializer.Serialize(savedIdentity with { InstanceId = staleId }, TerminalAccess.Json));
            rejected = false;
            try { await TerminalAccess.RequestAsync(directory, "status"); } catch { rejected = true; }
            Require(rejected && calls.Count == 3, "Stale identity was accepted");
            await File.WriteAllTextAsync(Path.Combine(directory, "instance-v1.json"), descriptor);
            server.Dispose();
            Require(!File.Exists(Path.Combine(directory, "instance-v1.json")), "Quit left discovery advertised");

            var install = Path.Combine(root, "app with spaces");
            var registration = new TerminalRegistration(install);
            var pathBefore = Environment.GetEnvironmentVariable("PATH");
            var commands = Path.Combine(install, "commands");
            var command = Path.Combine(commands, "nanobot.cmd");
            var receipt = Path.Combine(commands, "desktop-command-v1.receipt");
            const string legacy = "@echo off\r\nrem nanobot-desktop terminal launcher v1\r\n"
                + "if not exist \"%~dp0..\\NanobotTray.exe\" (\r\n"
                + "  echo Nanobot Desktop moved or was removed. Set up its terminal command again. 1>&2\r\n"
                + "  exit /b 3\r\n)\r\n"
                + "\"%~dp0..\\NanobotTray.exe\" --terminal %*\r\nexit /b %errorlevel%\r\n";
            Require(!registration.HasLegacyReceipt && !registration.Remove() && !Directory.Exists(commands), "Fresh install wrote command state");
            Directory.CreateDirectory(commands);
            await File.WriteAllTextAsync(command, legacy);
            Require(!registration.Remove() && File.Exists(command), "A command without a receipt was removed");
            await File.WriteAllTextAsync(receipt, legacy);
            Require(registration.HasLegacyReceipt && registration.Remove() && !Directory.Exists(commands), "Managed launcher or receipt not removed");
            Directory.CreateDirectory(commands);
            await File.WriteAllTextAsync(receipt, legacy);
            await File.WriteAllTextAsync(command, "replacement-python-command");
            rejected = false;
            try { registration.Remove(); } catch (IOException) { rejected = true; }
            Require(rejected && await File.ReadAllTextAsync(command) == "replacement-python-command", "Cleanup deleted a replacement command");
            Require(Environment.GetEnvironmentVariable("PATH") == pathBefore, "PATH was changed");
            Console.WriteLine("Terminal tests passed: private rendezvous, identity, lifecycle rejection, duplicate host, launcher ownership and PATH preservation.");
        }
        finally { Directory.Delete(root, recursive: true); }
    }

    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }
}
