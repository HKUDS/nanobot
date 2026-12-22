using Microsoft.Win32;

namespace Nanobot.DesktopAgent;

internal sealed class AutostartManager
{
    private const string RunKeyPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private static string ValueName =>
        Environment.GetEnvironmentVariable("NANOBOT_DESKTOP_AUTOSTART_VALUE") ?? DesktopChannel.Profile;

    public bool IsEnabled()
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKeyPath, writable: false);
        var value = key?.GetValue(ValueName) as string;
        return !string.IsNullOrWhiteSpace(value)
            && value.Contains(CurrentExePath(), StringComparison.OrdinalIgnoreCase);
    }

    public void SetEnabled(bool enabled)
    {
        using var key = Registry.CurrentUser.OpenSubKey(RunKeyPath, writable: true)
            ?? Registry.CurrentUser.CreateSubKey(RunKeyPath, writable: true);

        if (enabled)
        {
            key.SetValue(ValueName, $"\"{CurrentExePath()}\" --startup", RegistryValueKind.String);
            AppLog.Info("Autostart enabled.");
        }
        else
        {
            key.DeleteValue(ValueName, throwOnMissingValue: false);
            AppLog.Info("Autostart disabled.");
        }
    }

    private static string CurrentExePath()
    {
        return Environment.ProcessPath ?? Application.ExecutablePath;
    }
}
