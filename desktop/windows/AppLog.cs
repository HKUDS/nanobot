using System.Text;

namespace Nanobot.DesktopAgent;

internal static class AppLog
{
    private static readonly object Sync = new();

    public static void Info(string message) => Write("INFO", message);

    public static void Error(string message, Exception? exception = null)
    {
        Write("ERROR", exception is null ? message : $"{message}: {exception.GetType().Name} (0x{exception.HResult:X8})");
    }

    private static void Write(string level, string message)
    {
        try
        {
            if (Directory.CreateDirectory(AppPaths.LogsDir).LinkTarget is not null
                || new FileInfo(AppPaths.TrayLogPath).LinkTarget is not null) return;
            var line = $"{DateTimeOffset.Now:O} [{level}] {message}{Environment.NewLine}";
            lock (Sync)
            {
                File.AppendAllText(AppPaths.TrayLogPath, line, Encoding.UTF8);
            }
        }
        catch
        {
            // Logging must never break tray lifecycle operations.
        }
    }
}
