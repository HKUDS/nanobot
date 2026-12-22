using System.Diagnostics;
using System.Text.RegularExpressions;

namespace Nanobot.DesktopAgent;

internal static class AppPaths
{
    public static string InstallDir { get; } =
        Path.GetFullPath(AppContext.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar));

    public static string ResourcesDir => Path.Combine(InstallDir, "resources");
    public static string UvDir => Path.Combine(ResourcesDir, "uv");
    public static string UvExe => Path.Combine(UvDir, "uv.exe");
    public static string NanobotWheelDir => Path.Combine(ResourcesDir, "nanobot", "webui");
    public static string ConstraintsPath => Path.Combine(NanobotWheelDir, "constraints.txt");

    public static string RuntimeDir => Path.Combine(InstallDir, "runtime");
    public static string RuntimeReleasesDir => Path.Combine(RuntimeDir, "releases");
    public static string CacheDir => Path.Combine(RuntimeDir, "cache");
    public static string InstallStatePath => Path.Combine(RuntimeDir, "install-state.json");
    public static RuntimeLayout ActiveRuntimeLayout => ResolveActiveRuntimeLayout();
#if NANOBOT_BETA
    public static string MainUpdates => Path.Combine(RuntimeDir, "main");
    public static string NanobotExe
    {
        get
        {
            var active = Path.Combine(MainUpdates, "active");
            if (!File.Exists(active)) return ActiveRuntimeLayout.NanobotExe;
            var parts = File.ReadAllLines(active);
            if (parts.Length != 2 || parts.Any(s => !Regex.IsMatch(s, @"\A[0-9a-f]{40}\z")))
                throw new InvalidDataException("Invalid beta runtime selection.");
            return parts[0] == ReleaseManifest.Current.Nanobot.Commit && parts[1] != parts[0]
                ? Path.Combine(MainUpdates, "r-" + parts[1], "venv", "Scripts", "nanobot.exe")
                : ActiveRuntimeLayout.NanobotExe;
        }
    }
#else
    public static string NanobotExe => ActiveRuntimeLayout.NanobotExe;
#endif

    private static readonly string Profile = ResolveDataDir();
    public static string DataDir
    {
        get
        {
            var directory = new DirectoryInfo(Profile);
            if (directory.Exists ? directory.Attributes.HasFlag(FileAttributes.ReparsePoint) : directory.LinkTarget != null)
                throw new InvalidOperationException("Desktop requires a separate profile directory.");
            return Profile;
        }
    }

    public static string ConfigPath => Path.Combine(DataDir, "config.json");
    public static string WorkspaceDir => Path.Combine(DataDir, "workspace");
    public static string StatePath => Path.Combine(DataDir, "desktop-state.json");
    public static string TerminalDir => Path.Combine(
        string.IsNullOrWhiteSpace(Environment.GetEnvironmentVariable("NANOBOT_DESKTOP_DATA_DIR"))
            ? Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), DesktopChannel.Profile)
            : DataDir,
        "terminal");
    public static string WebViewDataDir => Path.Combine(DataDir, "webview2");
    public static string LogsDir => Path.Combine(DataDir, "logs");
    public static string TrayLogPath => Path.Combine(LogsDir, "tray.log");

    public static void EnsureRuntimeDirectories()
    {
        Directory.CreateDirectory(RuntimeDir);
        Directory.CreateDirectory(NanobotWheelDir);
        Directory.CreateDirectory(RuntimeReleasesDir);
        Directory.CreateDirectory(CacheDir);
        Directory.CreateDirectory(DataDir);
        Directory.CreateDirectory(WorkspaceDir);
        Directory.CreateDirectory(WebViewDataDir);
        Directory.CreateDirectory(LogsDir);
    }

    public static void OpenDirectory(string path)
    {
        Directory.CreateDirectory(path);
        Process.Start(new ProcessStartInfo(path) { UseShellExecute = true });
    }

    private static string ResolveDataDir()
    {
        var overrideDir = Environment.GetEnvironmentVariable("NANOBOT_DESKTOP_DATA_DIR");
        if (!string.IsNullOrWhiteSpace(overrideDir))
        {
            return Path.GetFullPath(Environment.ExpandEnvironmentVariables(overrideDir));
        }

        return Path.Combine(InstallDir, "data");
    }

    public static bool IsSafeRuntimeRelease(string? value) =>
        value is not null && Regex.IsMatch(value, @"\Arelease-[0-9a-f]{32}\z");

    private static RuntimeLayout ResolveActiveRuntimeLayout()
    {
        if (!File.Exists(InstallStatePath))
        {
            return new RuntimeLayout(
                RuntimeDir,
                Path.Combine(RuntimeDir, "python"),
                Path.Combine(RuntimeDir, "python-bin"),
                Path.Combine(RuntimeDir, "tools"),
                Path.Combine(InstallDir, "bin"));
        }

        var state = RuntimeInstallState.Load();
        if (state is not null && IsSafeRuntimeRelease(state.RuntimeRelease))
        {
            return RuntimeLayout.Under(Path.Combine(RuntimeReleasesDir, state.RuntimeRelease));
        }

        return RuntimeLayout.Under(Path.Combine(RuntimeReleasesDir, ".invalid"));
    }

}
