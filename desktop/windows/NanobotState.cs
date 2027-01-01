using System.Text.Json;

namespace Nanobot.DesktopAgent;

internal sealed class NanobotState
{
    public bool GatewayWasRunning { get; set; }
    public DateTimeOffset? LastSuccessfulStart { get; set; }
    public string? LastError { get; set; }
    public bool WindowCloseTipShown { get; set; }
    public string? Locale { get; set; }

    public static NanobotState Load()
    {
        try
        {
            if (!File.Exists(AppPaths.StatePath))
            {
                return new NanobotState();
            }

            var json = File.ReadAllText(AppPaths.StatePath);
            return JsonSerializer.Deserialize<NanobotState>(json) ?? new NanobotState();
        }
        catch (Exception ex)
        {
            AppLog.Error("Failed to read desktop state.", ex);
            return new NanobotState();
        }
    }

    public void Save()
    {
        try
        {
            SaveOrThrow();
        }
        catch (Exception ex)
        {
            AppLog.Error("Failed to write desktop state.", ex);
        }
    }

    public void SaveOrThrow()
    {
        AppPaths.EnsureRuntimeDirectories();
        var json = JsonSerializer.Serialize(this, new JsonSerializerOptions { WriteIndented = true });
        AtomicFile.WriteAllText(AppPaths.StatePath, json + Environment.NewLine);
    }
}
