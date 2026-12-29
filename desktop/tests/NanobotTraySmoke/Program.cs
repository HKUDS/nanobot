using System.Net;
using System.Net.Sockets;
using Microsoft.Web.WebView2.WinForms;
using Nanobot.DesktopAgent;

internal static class Program
{
    [STAThread]
    static int Main(string[] args)
    {
        var profile = Directory.CreateTempSubdirectory("nanobot-tray-");
        Environment.SetEnvironmentVariable("NANOBOT_DESKTOP_DATA_DIR", profile.FullName);
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        var tray = new TrayAppContext(restoreGateway: false);
        var passed = false;
        using var timeout = new System.Windows.Forms.Timer { Interval = 30000 };
        timeout.Tick += (_, _) => { passed = false; tray.ExitThread(); };
        timeout.Start();
        using var dispatcher = new Control();
        dispatcher.CreateControl();
        dispatcher.BeginInvoke(new Action(async () =>
        {
            try
            {
                await VerifyShutdown(tray);
                if (args is not ["--tray-only"]) await VerifyUpdate();
                passed = true;
                tray.PostCommand(TrayCommand.Exit);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine(ex);
                new NanobotState().SaveOrThrow();
                tray.PostCommand(TrayCommand.Exit);
            }
        }));
        using (tray) Application.Run(tray);
        // WebView2 releases its profile from a separate process after the window closes.
        for (var i = 0; ; i++)
        {
            try { profile.Delete(recursive: true); break; }
            catch (IOException) when (i < 50) { Application.DoEvents(); Thread.Sleep(100); }
        }
        if (!passed) return 1;
        Console.WriteLine("Tray smoke passed.");
        return 0;
    }

    static async Task VerifyUpdate()
    {
        using var server = new TcpListener(IPAddress.Loopback, 0);
        server.Start();
        var port = ((IPEndPoint)server.LocalEndpoint).Port;
        var config = new { channels = new { websocket = new { port, tokenIssueSecret = "fixture" } } };
        File.WriteAllText(AppPaths.ConfigPath, System.Text.Json.JsonSerializer.Serialize(config));
        new NanobotState { GatewayWasRunning = true }.SaveOrThrow();
        var endpoints = DesktopEndpoints.Load();
        using var window = new DesktopWindow();
        var view = window.Controls.OfType<WebView2>().Single();
        var language = new TaskCompletionSource<string>(TaskCreationOptions.RunContinuationsAsynchronously);
        window.LocaleChanged += (_, code) => language.TrySetResult(code);
        var loaded = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        view.NavigationCompleted += (_, e) => { if (e.IsSuccess) loaded.TrySetResult(); };

        async Task ServePage()
        {
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            while (true)
            {
                using var client = await server.AcceptTcpClientAsync(timeout.Token);
                using var stream = client.GetStream();
                using var reader = new StreamReader(stream);
                var page = (await reader.ReadLineAsync(timeout.Token))?.StartsWith("GET / ") == true;
                while (await reader.ReadLineAsync(timeout.Token) is { Length: > 0 }) { }
                await stream.WriteAsync("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n<html lang=fr><link rel=icon href=data:,><script>history.replaceState(null,'','#/chat')</script>"u8.ToArray());
                if (page) break;
            }
            await loaded.Task.WaitAsync(timeout.Token);
            loaded = new(TaskCreationOptions.RunContinuationsAsynchronously);
        }

        await window.OpenAsync(endpoints);
        await ServePage();
        if (await language.Task.WaitAsync(TimeSpan.FromSeconds(5)) != "fr") throw new Exception("Initial language missed.");
        language = new(TaskCreationOptions.RunContinuationsAsynchronously);
        await view.ExecuteScriptAsync("document.documentElement.lang = 'he'");
        if (await language.Task.WaitAsync(TimeSpan.FromSeconds(5)) != "he") throw new Exception("Language change missed.");
        window.ReloadAfterUpdate();
        await ServePage();
        window.Hide();
        window.ReloadAfterUpdate();
        if (window.Visible) throw new Exception("Update reopened a hidden window.");
        await window.OpenAsync(endpoints);
        await ServePage();
        window.CloseForExit();
        new NanobotState().SaveOrThrow();
    }

    static async Task VerifyShutdown(TrayAppContext tray)
    {
        var discovery = Path.Combine(AppPaths.TerminalDir, "instance-v1.json");
        if (!File.Exists(discovery)) throw new Exception("Terminal discovery was not published.");
        await tray.RunOperationAsync("Repair fixture", () =>
        {
            tray.PostCommand(TrayCommand.Exit);
            Application.DoEvents();
            return Task.CompletedTask;
        });
        if (!File.Exists(discovery)) throw new Exception("Installer interrupted a running operation.");

        // User quit must not release the tray before a pending start records ownership.
        var retained = false;
        await tray.RunOperationAsync("Starting fixture", async () =>
        {
            await tray.ExitAsync(allowWhileBusy: true);
            retained = File.Exists(discovery);
            new NanobotState { GatewayWasRunning = true }.SaveOrThrow();
        });
        if (!retained) throw new Exception("User quit released the tray during startup.");

        // Missing config prevents confirmation of the late gateway's shutdown.
        if (!File.Exists(discovery)) throw new Exception("Queued quit ignored an unconfirmed stop.");
        tray.PostCommand(TrayCommand.Exit);
        Application.DoEvents();
        if (!File.Exists(discovery)) throw new Exception("Failed quit removed the tray's terminal service.");
        new NanobotState().SaveOrThrow();
    }
}
