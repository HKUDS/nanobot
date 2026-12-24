using System.Runtime.InteropServices;

namespace Nanobot.DesktopAgent;

internal static class TerminalCommand
{
    [DllImport("kernel32.dll")]
    private static extern bool AttachConsole(uint processId);

    internal static void AttachParentConsole()
    {
        AttachConsole(unchecked((uint)-1));
    }

    internal static async Task<int> RunAsync(string[] args)
    {
        if (Environment.GetEnvironmentVariable("_NANOBOT_COMPLETE") is not null) return 2;
        if (args is ["--help"] or ["-h"])
        {
            Console.WriteLine("nanobot Desktop browser access\n  nanobot webui   Open the running Desktop backend in your browser\nFor terminal chat, use a separately installed nanobot CLI and select the running Desktop. This launcher never starts or stops Desktop.");
            return 0;
        }
        if (args is ["--version"])
        {
            Console.WriteLine($"nanobot desktop {typeof(TerminalCommand).Assembly.GetName().Version} (terminal protocol 1)");
            return 0;
        }
        if (args is not ([] or ["webui"]))
        {
            Console.Error.WriteLine("Unsupported Desktop command. Use nanobot --help; Python CLI options are not forwarded.");
            return 2;
        }
        if (Console.IsInputRedirected || Console.IsOutputRedirected)
        {
            Console.Error.WriteLine("Desktop terminal access is interactive only. No backend was started.");
            return 2;
        }
        if (args.Length == 0)
        {
            Console.Error.WriteLine("Use a separately installed nanobot CLI for terminal chat, or run nanobot webui for browser access.");
            return 4;
        }
        if (!File.Exists(Path.Combine(AppPaths.TerminalDir, "instance-v1.json")))
        {
            Console.Error.WriteLine("Please start Nanobot Desktop first.");
            return 3;
        }
        try
        {
            var reply = await TerminalAccess.RequestAsync(AppPaths.TerminalDir, "webui");
            if (reply.State != "ready")
            {
                Console.Error.WriteLine("Nanobot Desktop is not ready. Open Desktop and try again when it is ready.");
                return 3;
            }
            if (!reply.Capabilities.Contains("webui") || !Uri.TryCreate(reply.WebuiUrl, UriKind.Absolute, out var uri)
                || uri.Scheme != "http" || !DesktopEndpoints.IsLoopbackHost(uri.Host.Trim('[', ']')) || uri.UserInfo.Length != 0)
                throw new IOException("Incompatible Desktop connection.");
            await BrowserHandoff.OpenAsync(uri);
            Console.WriteLine("Connected to Nanobot Desktop. Closing the browser leaves Desktop running.");
            return 0;
        }
        catch
        {
            // Do not leak connection URLs, tokens, or raw exception messages.
            Console.Error.WriteLine("Desktop connection unavailable. Please start Nanobot Desktop, or restart it if already open. No backend was started.");
            return 3;
        }
    }
}
