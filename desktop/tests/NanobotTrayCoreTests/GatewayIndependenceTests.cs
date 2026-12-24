using System.Net;
using System.Net.Sockets;

namespace Nanobot.DesktopAgent;

internal static class GatewayIndependenceTests
{
    private static void Require(bool condition, string message)
    {
        if (!condition) throw new InvalidOperationException(message);
    }

    // Model the gateway's resolved document paths even when the test runner uses a /tmp alias.
    private static string PhysicalPath(DirectoryInfo directory) =>
        directory.Parent is not { } parent ? directory.FullName :
            directory.ResolveLinkTarget(true)?.FullName ?? Path.Combine(PhysicalPath(parent), directory.Name);

    public static async Task RunAsync()
    {
        var temporary = PhysicalPath(Directory.CreateTempSubdirectory("nanobot-independence-"));
        var keys = new[] { "NANOBOT_DESKTOP_HOST", "NANOBOT_DESKTOP_WEBUI_PORT", "NANOBOT_DESKTOP_GATEWAY_PORT" };
        var previous = keys.Select(Environment.GetEnvironmentVariable).ToArray();
        foreach (var key in keys) Environment.SetEnvironmentVariable(key, null);
        try
        {
            AppPaths.ConfigPath = Path.Combine(temporary, "desktop-config.json");
            AppPaths.StatePath = Path.Combine(temporary, "desktop-state.json");
            Environment.SetEnvironmentVariable("NANOBOT_DESKTOP_HOST", "example.invalid");
            await ExpectRejected(() => Task.FromResult(DesktopEndpoints.Load()), "loopback");
            Environment.SetEnvironmentVariable("NANOBOT_DESKTOP_HOST", null);
            var externalPath = Path.Combine(temporary, "external-config.json");
            const string external = """{"sentinel":"untouched"}""";
            File.WriteAllText(externalPath, external);

            var expected = new DesktopEndpoints("127.0.0.1", 8765, "127.0.0.1", 29872);
            Require(GatewayManager.StatusOutputMatches("Running: yes\nPort: 29872\n", expected), "matching status rejected");
            const string endpoints = "Running: yes\r\nHealth Endpoint (29872): http://127.0.0.1:29872/health\r\nWebUI Endpoint (8765): http://127.0.0.1:8765\r\n";
            Require(GatewayManager.StatusOutputMatches(endpoints, expected), "health endpoint rejected");
            Require(!GatewayManager.StatusOutputMatches(endpoints, expected with { WebUiPort = 8767 }), "wrong WebUI port accepted");
            Require(!GatewayManager.StatusOutputMatches(endpoints + "WebUI Endpoint (8765): ...", expected), "ambiguous WebUI port accepted");
            Require(!GatewayManager.StatusOutputMatches(endpoints, expected with { GatewayPort = 8765 }), "WebUI port accepted");
            Require(!GatewayManager.StatusOutputMatches(endpoints + "Port: 8765\n", expected with { GatewayPort = 8765 }), "ambiguous port accepted");
            Require(!GatewayManager.StatusOutputMatches("Running: yes\nPort: 18790\n", expected), "wrong port accepted");
            Require(!GatewayManager.StatusOutputMatches("Running: no\nPort: 29872\n", expected), "stopped status accepted");
            Require(!GatewayManager.StatusOutputMatches("untrusted Running: yes\nPort: 29872\n", expected), "ambiguous status accepted");

            using var listener = new TcpListener(IPAddress.Loopback, 0);
            listener.Start();
            var occupied = ((IPEndPoint)listener.LocalEndpoint).Port;
            Require(!LocalPorts.Available(occupied), "non-HTTP listener missed");
            File.WriteAllText(AppPaths.ConfigPath,
                """{"channels":{"websocket":{"enabled":true,"port":TEST_PORT,"tokenIssueSecret":"desktop-secret"}},"gateway":{"port":29872},"custom":{"keep":true}}""".Replace("TEST_PORT", occupied.ToString()));
            var before = File.ReadAllText(AppPaths.ConfigPath);
            Require(!DesktopEndpoints.Load().ToString().Contains("desktop-secret"), "connection text exposed authentication");
            Require(GatewayManager.StartArguments(DesktopEndpoints.Load(), AppPaths.ConfigPath)
                .SequenceEqual(new[] { "gateway", "--port", "29872", "--background", "--config", AppPaths.ConfigPath }),
                "startup must use explicit gateway lifecycle and the private config");
            var freshAuth = new System.Text.Json.Nodes.JsonObject();
            Require(WebUiAddress.EnsureBootstrapSecret(freshAuth), "bootstrap secret was not generated");
            var generated = freshAuth["tokenIssueSecret"]!.GetValue<string>();
            Require(Convert.FromBase64String(generated).Length == 32, "bootstrap secret has incorrect size");
            Require(!WebUiAddress.EnsureBootstrapSecret(freshAuth)
                && freshAuth["tokenIssueSecret"]!.GetValue<string>() == generated, "existing secret was replaced");
            var legacyAuth = new System.Text.Json.Nodes.JsonObject { ["token"] = "legacy-token" };
            Require(!WebUiAddress.EnsureBootstrapSecret(legacyAuth) && legacyAuth["tokenIssueSecret"] is null,
                "legacy channel token was replaced");
            // Old experimental selection fields must not reconnect Desktop to Python.
            File.WriteAllText(AppPaths.StatePath,
                System.Text.Json.JsonSerializer.Serialize(new {
                    GatewayWasRunning = false, InstanceChoice = 1, ExternalConfigPath = externalPath
                }));
            var gateway = new GatewayManager(new UvBootstrapper());
            ProcessRunner.Calls.Clear();
            await gateway.StopAsync();
            Require(ProcessRunner.Calls.Count == 0, "unowned gateway received stop");

            ProcessRunner.StatusOutput = "Running: no\n";
            await ExpectRejected(() => gateway.StartAsync(), "occupied");
            Require(ProcessRunner.Calls.Count == 1
                && ProcessRunner.Calls[0].SequenceEqual(new[] { "gateway", "status", "--config", AppPaths.ConfigPath }),
                "port conflict caused a launch or external probe");
            Require(File.ReadAllText(AppPaths.ConfigPath) == before, "ports/config silently rewritten");

            foreach (var invalid in new[] { "", "Running: unknown", "Running: no\nRunning: no" })
            {
                ProcessRunner.Calls.Clear();
                ProcessRunner.StatusOutput = invalid;
                await ExpectRejected(() => gateway.StartAsync(), "gateway status");
                Require(ProcessRunner.Calls.Count == 1, "uncertain gateway status caused a launch");
            }

            // A running private instance with changed config must not cause another start.
            ProcessRunner.Calls.Clear();
            ProcessRunner.StatusOutput = "Running: yes\nPort: 29873\n";
            await ExpectRejected(() => gateway.StartAsync(), "different port");
            Require(ProcessRunner.Calls.Count == 1, "mismatched running instance caused a launch");

            // A failed launch is not proof that our gateway won a startup race.
            using var spare = new TcpListener(IPAddress.Loopback, 0);
            spare.Start();
            Environment.SetEnvironmentVariable("NANOBOT_DESKTOP_GATEWAY_PORT", ((IPEndPoint)spare.LocalEndpoint).Port.ToString());
            spare.Stop();
            listener.Stop();
            ProcessRunner.StatusOutput = "Running: no\n";
            ProcessRunner.Calls.Clear();
            ProcessRunner.StartFailure = "another service is already running";
            using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3)))
                await ExpectRejected(() => gateway.StartAsync(timeout.Token), "did not start");
            Require(ProcessRunner.Calls.Select(args => args[1]).SequenceEqual(["status", "--port", "status"]),
                "launch failure did not recheck private status");
            Require(!NanobotState.Load().GatewayWasRunning, "claimed an unconfirmed gateway");
            ProcessRunner.StartFailure = null;
            Environment.SetEnvironmentVariable("NANOBOT_DESKTOP_GATEWAY_PORT", null);

            // Healthy reuse must not invoke start. Separate listeners model both endpoints.
            using var healthy = new TcpListener(IPAddress.Loopback, 0);
            using var web = new TcpListener(IPAddress.Loopback, 0);
            healthy.Start();
            web.Start();
            var healthyPort = ((IPEndPoint)healthy.LocalEndpoint).Port;
            var webPort = ((IPEndPoint)web.LocalEndpoint).Port;
            File.WriteAllText(AppPaths.ConfigPath,
                """{"channels":{"websocket":{"enabled":true,"port":WEB_PORT,"tokenIssueSecret":"desktop-secret"}},"gateway":{"port":HEALTH_PORT}}"""
                    .Replace("WEB_PORT", webPort.ToString()).Replace("HEALTH_PORT", healthyPort.ToString()));
            ProcessRunner.StatusOutput = $"Running: yes\nPort: {healthyPort}\n";
            using (var cancel = new CancellationTokenSource(TimeSpan.FromSeconds(5)))
            {
                var starting = gateway.StartAsync(cancel.Token);
                using var probe = await healthy.AcceptTcpClientAsync(cancel.Token);
                cancel.Cancel();
                try { await starting; throw new Exception("Unresponsive gateway accepted"); }
                catch (OperationCanceledException) { }
                var state = NanobotState.Load();
                Require(state.GatewayWasRunning && state.LastSuccessfulStart == null,
                    "interrupted startup must retain ownership without claiming success");
            }

            using var serving = new CancellationTokenSource();
            using var redirect = new TcpListener(IPAddress.Loopback, 0);
            redirect.Start();
            var redirectPort = ((IPEndPoint)redirect.LocalEndpoint).Port;
            Action? onWebProbe = null;
            var server = Task.WhenAll(ServeAsync(healthy, serving.Token),
                ServeAsync(web, serving.Token, onRequest: () => onWebProbe?.Invoke()),
                ServeAsync(redirect, serving.Token, $"http://127.0.0.1:{webPort}/", () => onWebProbe?.Invoke()));
            try
            {
                var original = File.ReadAllText(AppPaths.ConfigPath);
                onWebProbe = () => File.WriteAllText(AppPaths.ConfigPath, original.Replace("desktop-secret", "rotated"));
                await ExpectRejected(() => gateway.StartAsync(), "configuration changed");
                Require(NanobotState.Load().LastSuccessfulStart == null, "changed connection recorded as ready");
                File.WriteAllText(AppPaths.ConfigPath, original);
                onWebProbe = () => File.WriteAllText(AppPaths.ConfigPath, original.Replace($"\"port\":{webPort},", $"\"port\":{redirectPort},"));
                await ExpectRejected(() => gateway.EnsureRunningAsync(), "configuration changed");
                File.WriteAllText(AppPaths.ConfigPath, original);
                onWebProbe = () => new NanobotState { GatewayWasRunning = false }.SaveOrThrow();
                await ExpectRejected(() => gateway.StartAsync(), "gateway stopped");
                Require(!NanobotState.Load().GatewayWasRunning && NanobotState.Load().LastSuccessfulStart == null,
                    "a late readiness response undid a concurrent stop");
                // A stop during a failing probe must not wait for the full startup timeout.
                Environment.SetEnvironmentVariable("NANOBOT_DESKTOP_WEBUI_PORT", redirectPort.ToString());
                using (var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(3)))
                    await ExpectRejected(() => gateway.StartAsync(timeout.Token), "gateway stopped");
                ProcessRunner.Calls.Clear();
                new NanobotState { GatewayWasRunning = true }.SaveOrThrow();
                await ExpectRejected(() => gateway.EnsureRunningAsync(), "gateway stopped");
                Require(ProcessRunner.Calls.Count == 1, "failed probe attempted to restart after a concurrent stop");
                Environment.SetEnvironmentVariable("NANOBOT_DESKTOP_WEBUI_PORT", null);
                onWebProbe = null;
                new NanobotState { GatewayWasRunning = true }.SaveOrThrow();
                ProcessRunner.StatusOutput += $"WebUI Endpoint ({redirectPort}): http://127.0.0.1:{redirectPort}\n";
                await ExpectRejected(() => gateway.EnsureRunningAsync(), "different port");
                ProcessRunner.StatusOutput = $"Running: yes\nPort: {healthyPort}\nWebUI Endpoint ({webPort}): http://127.0.0.1:{webPort}\n";
                ProcessRunner.Calls.Clear();
                await gateway.StartAsync();
                Require(NanobotState.Load().LastSuccessfulStart != null, "ready gateway not recorded");
                Require(ProcessRunner.Calls.Count == 1 && ProcessRunner.Calls[0][1] == "status",
                    "healthy gateway was started twice");
                var address = (await gateway.EnsureRunningAsync()).BrowserAddress;
                Require(address.Port == webPort && address.Fragment.Contains("desktop-secret"),
                    "private URL/authentication lost");
                foreach (var key in new[] { "NANOBOT_DESKTOP_WEBUI_PORT", "NANOBOT_DESKTOP_GATEWAY_PORT" })
                {
                    Environment.SetEnvironmentVariable(key, redirectPort.ToString());
                    ProcessRunner.StatusOutput = $"Running: yes\nPort: {DesktopEndpoints.Load().GatewayPort}\n";
                    Require(!await gateway.IsRunningAsync(), $"redirect counted as ready for {key}");
                    Environment.SetEnvironmentVariable(key, null);
                }
                var file = Path.Combine(temporary, "测试 报告.pptx");
                File.WriteAllText(file, "slides");
                var origin = new Uri(address.GetLeftPart(UriPartial.Authority));
                var resolved = await DesktopDocument.ResolveAsync(origin, address.Fragment, "test-ticket");
                Require(resolved.FilePath == file, "the host must resolve the original project document");
                Require(resolved == await DesktopDocument.ResolveAsync(origin, address.Fragment, "test-ticket"),
                    "unchanged documents should remain available after confirmation");
                File.Move(file, file + ".old");
                File.WriteAllText(file, "slides");
                File.SetLastWriteTimeUtc(file, File.GetLastWriteTimeUtc(file + ".old").AddMinutes(-1));
                Require(resolved != await DesktopDocument.ResolveAsync(origin, address.Fragment, "test-ticket"),
                    "a replacement with the same name and length needs a new confirmation");
                try
                {
                    await DesktopDocument.ResolveAsync(origin, "#/?bootstrapSecret=stale", "test-ticket");
                    throw new Exception("a stale window could request the current profile's document");
                }
                catch (IOException) { }
                File.Delete(file);
                try
                {
                    await DesktopDocument.ResolveAsync(origin, address.Fragment, "test-ticket");
                    throw new Exception("a removed document was accepted");
                }
                catch (IOException) { }
            }
            finally
            {
                serving.Cancel();
                healthy.Stop();
                web.Stop();
                try { await server; } catch (OperationCanceledException) { }
            }

            var executable = Path.Combine(temporary, "fake-nanobot");
            File.WriteAllText(executable, "fixture");
            AppPaths.NanobotExe = executable;
            ProcessRunner.Calls.Clear();
            ProcessRunner.AllowOwnedStop = true;
            var saved = AppPaths.ConfigPath;
            AppPaths.ConfigPath = Path.Combine(temporary, "absent.json");
            await ExpectRejected(() => gateway.StopAsync(), "config");
#if NANOBOT_BETA
            await ExpectRejected(() => gateway.StopForUpdateAsync(), "config");
#endif
            if (!OperatingSystem.IsWindows()) // Windows symlinks may require extra privileges.
            {
                File.CreateSymbolicLink(AppPaths.ConfigPath, externalPath);
                await ExpectRejected(() => Task.FromResult(DesktopEndpoints.Load()), "config");
                await ExpectRejected(() => gateway.StopAsync(), "config");
            }
            Require(ProcessRunner.Calls.Count == 0 && NanobotState.Load().GatewayWasRunning,
                "an unavailable or linked profile must not send stop or drop ownership");
            AppPaths.ConfigPath = saved;
            foreach (var reply in new[] { "Gateway stopped.", "Running: yes", "Running: no\nRunning: yes" })
            {
                ProcessRunner.StopOutput = reply;
                await ExpectRejected(() => gateway.StopAsync(), "did not confirm");
                Require(NanobotState.Load().GatewayWasRunning, "unconfirmed stop lost ownership");
            }
            ProcessRunner.StopOutput = "Running: no\r\n";
            ProcessRunner.Calls.Clear();
            ProcessRunner.StopExitCode = 1;
            await ExpectRejected(() => gateway.StopAsync(), "did not confirm");
            Require(ProcessRunner.Calls.Count == 1 && NanobotState.Load().GatewayWasRunning,
                "failed stop must not force-kill a process by PID or forget ownership");
            ProcessRunner.StopExitCode = 0;
            ProcessRunner.Calls.Clear();
#if NANOBOT_BETA
            ProcessRunner.StopOutput = "Gateway stopped.";
            try
            {
                await gateway.StopForUpdateAsync();
                throw new Exception("Unconfirmed stop must never allow deleting the previous runtime");
            }
            catch (InvalidOperationException ex) when (ex.Message.Contains("did not confirm")) { }
            ProcessRunner.StopOutput = "Running: no\r\n";
            await gateway.StopForUpdateAsync();
            new NanobotState { GatewayWasRunning = true }.SaveOrThrow();
            ProcessRunner.Calls.Clear();
#endif
            await gateway.StopAsync();
            Require(ProcessRunner.Calls.Count == 1
                && ProcessRunner.Calls[0].SequenceEqual(new[] { "gateway", "stop", "--config", AppPaths.ConfigPath }),
                "stop did not target private config");
            Require(File.ReadAllText(externalPath) == external, "external config was changed");
        }
        finally
        {
            ProcessRunner.StopExitCode = 0;
            ProcessRunner.StartFailure = null;
            ProcessRunner.AllowOwnedStop = false;
            ProcessRunner.StatusOutput = "Running: no\n";
            for (var i = 0; i < keys.Length; i++) Environment.SetEnvironmentVariable(keys[i], previous[i]);
            Directory.Delete(temporary, recursive: true);
        }
        Console.WriteLine("Gateway independence tests passed: ports, identity, reuse, legacy state and private stop.");
    }

    private static async Task ExpectRejected(Func<Task> operation, string message)
    {
        try { await operation(); }
        catch (InvalidOperationException ex) when (
            ex.Message.Contains(message, StringComparison.OrdinalIgnoreCase)
            || (message == "occupied" && ex.Message.Contains("already in use"))) { return; }
        throw new InvalidOperationException("Expected rejection: " + message);
    }

    private static async Task ServeAsync(TcpListener listener, CancellationToken cancellationToken,
        string? redirect = null, Action? onRequest = null)
    {
        while (!cancellationToken.IsCancellationRequested)
        {
            using var client = await listener.AcceptTcpClientAsync(cancellationToken);
            using var stream = client.GetStream();
            using var reader = new StreamReader(stream, leaveOpen: true);
            var headers = new List<string>();
            while (await reader.ReadLineAsync(cancellationToken) is { Length: > 0 } line) headers.Add(line);
            onRequest?.Invoke();
            var body = "nanobot";
            if (headers.Contains("GET /api/webui/local-document HTTP/1.1"))
            {
                Require(headers.Contains("X-Nanobot-Auth: desktop-secret") &&
                    headers.Contains("X-Nanobot-Document: test-ticket"), "missing document credentials");
                var path = Path.Combine(Path.GetDirectoryName(AppPaths.ConfigPath)!, "测试 报告.pptx");
                body = System.Text.Json.JsonSerializer.Serialize(new { path });
            }
            var status = redirect == null ? "200 OK" : $"302 Found\r\nLocation: {redirect}";
            var bytes = System.Text.Encoding.ASCII.GetBytes(
                $"HTTP/1.1 {status}\r\nContent-Length: {body.Length}\r\nConnection: close\r\n\r\n{body}");
            await stream.WriteAsync(bytes, cancellationToken);
        }
    }
}
