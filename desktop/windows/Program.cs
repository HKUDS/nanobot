namespace Nanobot.DesktopAgent;

internal static class Program
{
    [STAThread]
    private static int Main(string[] args)
    {
        if (IsTerminalMode(args)) TerminalCommand.AttachParentConsole();
        try
        {
            return TryRunCommandAsync(args).GetAwaiter().GetResult() ?? RunTray(args);
        }
        catch (Exception ex)
        {
            if (IsTerminalMode(args))
            {
                Console.Error.WriteLine("Nanobot Desktop terminal command failed. Existing commands and backends were left unchanged.");
                return 1;
            }
            AppLog.Error("Fatal error.", ex);
            if (!IsCommandLineMode(args))
            {
                MessageBox.Show(
                    ex.Message,
                    "Nanobot",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error);
            }
            return 1;
        }
    }

    private static async Task<int?> TryRunCommandAsync(string[] args)
    {
        // These branches MUST precede directory setup, update recovery and gateway flags.
        if (args.FirstOrDefault() == "--terminal")
            return await TerminalCommand.RunAsync(args.Skip(1).ToArray());
        if (args.FirstOrDefault() == "--install-terminal-command")
        {
            Console.Error.WriteLine("Desktop no longer installs a terminal shortcut. Use Open in Browser or install the nanobot CLI separately.");
            return 2;
        }
        if (args is ["--remove-terminal-command"])
        {
            new TerminalRegistration(AppPaths.InstallDir).Remove();
            return 0;
        }
        if (IsTerminalMode(args))
        {
            Console.Error.WriteLine("Terminal registration does not accept additional options.");
            return 2;
        }
        AppPaths.EnsureRuntimeDirectories();

#if NANOBOT_BETA
        if (args is ["--update-to-main"])
        {
            Console.WriteLine(await UvBootstrapper.LocalMainAsync());
            return 0;
        }
        if (args is ["--stop-gateway"])
        {
            await new GatewayManager(new UvBootstrapper()).StopForUpdateAsync();
            return 0;
        }
#endif
        if (HasArg(args, "--bootstrap"))
        {
            await new UvBootstrapper().BootstrapAsync(force: false, progress: step => Console.WriteLine(step(TrayStrings.For("en"))));
            return 0;
        }

        if (HasArg(args, "--repair"))
        {
            var bootstrapper = new UvBootstrapper();
            var gateway = new GatewayManager(bootstrapper);
            var wasRunning = await gateway.IsRunningAsync();
            if (wasRunning)
            {
                await gateway.StopAsync();
            }
            try
            {
                await bootstrapper.BootstrapAsync(force: true);
            }
            finally
            {
                if (wasRunning)
                {
                    await gateway.StartAsync();
                }
            }
            return 0;
        }

        if (HasArg(args, "--stop"))
        {
            await new GatewayManager(new UvBootstrapper()).StopAsync();
            return 0;
        }

        if (HasArg(args, "--start-gateway"))
        {
            await new GatewayManager(new UvBootstrapper()).StartAsync();
            return 0;
        }

        if (HasArg(args, "--restart-gateway"))
        {
            await new GatewayManager(new UvBootstrapper()).RestartAsync();
            return 0;
        }

        if (HasArg(args, "--enable-autostart"))
        {
            new AutostartManager().SetEnabled(true);
            return 0;
        }

        if (HasArg(args, "--disable-autostart"))
        {
            new AutostartManager().SetEnabled(false);
            return 0;
        }

        if (HasArg(args, "--autostart-status"))
        {
            return new AutostartManager().IsEnabled() ? 0 : 2;
        }

        return null;
    }

    // The mutex and WinForms must stay on the entry STA, including after beta recovery.
    private static int RunTray(string[] args)
    {
        var exit = HasArg(args, "--exit");
        using var singleInstance = new SingleInstance();
        if (!singleInstance.IsFirstInstance)
        {
            if (!singleInstance.SendCommand(exit ? TrayCommand.Exit : TrayCommand.Open))
            {
                return 1;
            }
            if (!exit) return 0;
            if (!singleInstance.WaitForFirstInstanceExit(TimeSpan.FromSeconds(30)))
            {
                AppLog.Error("Timed out waiting for the running tray instance to exit.");
                return 1;
            }
        }

        if (exit)
        {
            // A tray may exit without confirming shutdown. Retry only if it retained ownership.
            new GatewayManager(new UvBootstrapper()).StopAsync().GetAwaiter().GetResult();
            return 0;
        }

        var restoreGateway = HasArg(args, "--startup");
#if NANOBOT_BETA
        if (Directory.Exists(AppPaths.MainUpdates))
            UvBootstrapper.LocalMainAsync("recover").GetAwaiter().GetResult();
        UvBootstrapper.RetryBetaCleanup();
#endif
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(defaultValue: false);
        using var context = new TrayAppContext(restoreGateway);
        singleInstance.StartCommandServer(context.PostCommand);

        if (!restoreGateway || HasArg(args, "--open"))
        {
            context.PostCommand(TrayCommand.Open);
        }

        Application.Run(context);
        return 0;
    }

    private static bool HasArg(IEnumerable<string> args, string value)
    {
        return args.Any(arg => string.Equals(arg, value, StringComparison.OrdinalIgnoreCase));
    }

    private static bool IsCommandLineMode(IEnumerable<string> args)
    {
        return HasArg(args, "--bootstrap")
#if NANOBOT_BETA
            || HasArg(args, "--update-to-main") || HasArg(args, "--stop-gateway")
#endif
            || HasArg(args, "--repair")
            || HasArg(args, "--stop")
            || HasArg(args, "--start-gateway")
            || HasArg(args, "--restart-gateway")
            || HasArg(args, "--enable-autostart")
            || HasArg(args, "--disable-autostart")
            || HasArg(args, "--autostart-status")
            || HasArg(args, "--exit");
    }

    private static bool IsTerminalMode(string[] args) => args.FirstOrDefault() == "--terminal"
        || args.FirstOrDefault() is "--install-terminal-command" or "--remove-terminal-command";

}
