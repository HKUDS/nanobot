using Nanobot.DesktopAgent;

internal static class Program
{
    [STAThread]
    static int Main()
    {
        var profile = Directory.CreateTempSubdirectory("nanobot-tray-");
        Environment.SetEnvironmentVariable("NANOBOT_DESKTOP_DATA_DIR", profile.FullName);
        Application.EnableVisualStyles();
        using var tray = new TrayAppContext(restoreGateway: false);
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
                passed = true;
                tray.PostCommand(TrayCommand.Exit);
            }
            catch (Exception ex)
            {
                Console.Error.WriteLine(ex);
                tray.ExitThread();
            }
        }));
        Application.Run(tray);
        profile.Delete(recursive: true);
        if (!passed) return 1;
        Console.WriteLine("Tray smoke passed.");
        return 0;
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

        // Missing config prevents confirmation of a previously owned gateway's shutdown.
        new NanobotState { GatewayWasRunning = true }.SaveOrThrow();
        tray.PostCommand(TrayCommand.Exit);
        Application.DoEvents();
        if (!File.Exists(discovery)) throw new Exception("Failed quit removed the tray's terminal service.");
        new NanobotState().SaveOrThrow();
    }
}
