using System.Text.Json;

namespace Nanobot.DesktopAgent;

internal sealed record NanobotRelease(
    string Version,
    string Commit,
    string Wheel,
    string WheelSha256,
    string ConstraintsSha256);

internal sealed record ToolRelease(string Version, string Sha256, string ExecutableSha256);

internal sealed record ReleaseManifest(
    int SchemaVersion,
    string DesktopVersion,
    string RuntimeIdentifier,
    string PythonPlatform,
    string PythonVersion,
    string OfflineSha256,
    NanobotRelease Nanobot,
    ToolRelease Uv)
{
    private static readonly Lazy<ReleaseManifest> LazyCurrent = new(Load);

    public static ReleaseManifest Current => LazyCurrent.Value;

    private static ReleaseManifest Load()
    {
        var path = Path.Combine(AppContext.BaseDirectory, "resources", "release-manifest.json");
        if (!File.Exists(path))
        {
            throw new FileNotFoundException("Nanobot release manifest is missing.", path);
        }

        var manifest = JsonSerializer.Deserialize<ReleaseManifest>(
            File.ReadAllText(path),
            new JsonSerializerOptions { PropertyNameCaseInsensitive = true })
            ?? throw new InvalidOperationException($"Invalid release manifest: {path}");

        if (manifest.SchemaVersion != 1
            || string.IsNullOrWhiteSpace(manifest.DesktopVersion)
            || string.IsNullOrWhiteSpace(manifest.RuntimeIdentifier)
            || string.IsNullOrWhiteSpace(manifest.PythonPlatform)
            || string.IsNullOrWhiteSpace(manifest.PythonVersion)
            || !IsSha256(manifest.OfflineSha256)
            || manifest.Nanobot is null
            || string.IsNullOrWhiteSpace(manifest.Nanobot.Version)
            || string.IsNullOrWhiteSpace(manifest.Nanobot.Commit)
            || manifest.Nanobot.Commit.Length != 40
            || !manifest.Nanobot.Commit.All(Uri.IsHexDigit)
            || string.IsNullOrWhiteSpace(manifest.Nanobot.Wheel)
            || !IsSha256(manifest.Nanobot.WheelSha256)
            || !IsSha256(manifest.Nanobot.ConstraintsSha256)
            || manifest.Uv is null
            || string.IsNullOrWhiteSpace(manifest.Uv.Version)
            || !IsSha256(manifest.Uv.Sha256)
            || !IsSha256(manifest.Uv.ExecutableSha256))
        {
            throw new InvalidOperationException($"Incomplete release manifest: {path}");
        }

        return manifest;
    }

    private static bool IsSha256(string? value) =>
        value is { Length: 64 } && value.All(Uri.IsHexDigit);
}
