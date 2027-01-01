using System.Text.Json;

namespace Nanobot.DesktopAgent;

internal sealed record RuntimeInstallState(
    int SchemaVersion,
    string RuntimeRelease,
    string DesktopVersion,
    string NanobotVersion,
    string NanobotCommit,
    string WheelSha256,
    string ConstraintsSha256,
    string? OfflineSha256,
    string UvVersion,
    string PythonVersion,
    DateTimeOffset InstalledAt)
{
    public static RuntimeInstallState FromRelease(
        ReleaseManifest release,
        string runtimeRelease) => new(
        2,
        runtimeRelease,
        release.DesktopVersion,
        release.Nanobot.Version,
        release.Nanobot.Commit,
        release.Nanobot.WheelSha256,
        release.Nanobot.ConstraintsSha256,
        release.OfflineSha256,
        release.Uv.Version,
        release.PythonVersion,
        DateTimeOffset.UtcNow);

    public static RuntimeInstallState? Load()
    {
        try
        {
            if (!File.Exists(AppPaths.InstallStatePath))
            {
                return null;
            }

            return JsonSerializer.Deserialize<RuntimeInstallState>(
                File.ReadAllText(AppPaths.InstallStatePath),
                new JsonSerializerOptions { PropertyNameCaseInsensitive = true });
        }
        catch (Exception ex)
        {
            AppLog.Error("Failed to read runtime install state.", ex);
            return null;
        }
    }

    public bool Matches(ReleaseManifest release) =>
        SchemaVersion == 2
        && AppPaths.IsSafeRuntimeRelease(RuntimeRelease)
        && NanobotVersion == release.Nanobot.Version
        && NanobotCommit == release.Nanobot.Commit
        && string.Equals(WheelSha256, release.Nanobot.WheelSha256, StringComparison.OrdinalIgnoreCase)
        && string.Equals(ConstraintsSha256, release.Nanobot.ConstraintsSha256, StringComparison.OrdinalIgnoreCase)
        && string.Equals(OfflineSha256, release.OfflineSha256, StringComparison.OrdinalIgnoreCase)
        && UvVersion == release.Uv.Version
        && PythonVersion == release.PythonVersion;

    public void Save()
    {
        var json = JsonSerializer.Serialize(this, new JsonSerializerOptions { WriteIndented = true });
        AtomicFile.WriteAllText(AppPaths.InstallStatePath, json + Environment.NewLine);
    }
}
