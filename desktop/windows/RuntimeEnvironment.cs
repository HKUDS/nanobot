namespace Nanobot.DesktopAgent;

internal sealed record RuntimeLayout(
    string RootDir,
    string PythonDir,
    string PythonBinDir,
    string ToolDir,
    string LegacyBinDir)
{
    // The selected uv slot must stay runnable until a packed replacement is committed.
    private bool UsesUvLayout { get; } = File.Exists(Path.Combine(LegacyBinDir, "nanobot.exe"));
    public string AppDir => Path.Combine(ToolDir, "nanobot-ai");
    public string BinDir => UsesUvLayout ? LegacyBinDir : AppDir;
    public string NanobotExe => Path.Combine(BinDir, "nanobot.exe");
    public string PythonExe => UsesUvLayout
        ? Path.Combine(AppDir, "Scripts", "python.exe")
        : Path.Combine(AppDir, "python.exe");
    public string FactoryJson => Path.Combine(AppDir, "factory.json");
    public string ApplicationMarker => Path.Combine(AppDir, "nanobot-application");
    public bool IsComplete => File.Exists(NanobotExe) && File.Exists(PythonExe)
        && File.Exists(FactoryJson) && File.Exists(ApplicationMarker);

    public static RuntimeLayout Under(string rootDir) => new(
        rootDir,
        Path.Combine(rootDir, "python"),
        Path.Combine(rootDir, "python-bin"),
        Path.Combine(rootDir, "tools"),
        Path.Combine(rootDir, "bin"));
}

internal static class RuntimeEnvironment
{
    // Preserve the host's preview profile for beta recovery, not shell CLI settings.
    private static bool IsRuntimeOverride(string key) => key.ToUpperInvariant() switch
    {
        "NANOBOT_DESKTOP_DATA_DIR" or "NANOBOT_DESKTOP_AUTOSTART_VALUE" or "NANOBOT_DESKTOP_HOST"
            or "NANOBOT_DESKTOP_WEBUI_PORT" or "NANOBOT_DESKTOP_GATEWAY_PORT" => false,
        "VIRTUAL_ENV" or "CONDA_PREFIX" or "CONDA_DEFAULT_ENV" or "_NANOBOT_COMPLETE" => true,
        var name => name.StartsWith("NANOBOT_", StringComparison.Ordinal) || name.StartsWith("PYTHON", StringComparison.Ordinal)
            || name.StartsWith("UV_", StringComparison.Ordinal) || name.StartsWith("PIP_", StringComparison.Ordinal)
    };

    public static void ApplyTo(
        IDictionary<string, string?> environment,
        RuntimeLayout? runtimeLayout = null)
    {
        foreach (var key in environment.Keys.Where(IsRuntimeOverride).ToArray())
        {
            environment.Remove(key);
        }

        environment["PYTHONNOUSERSITE"] = "1";
        environment["PYTHONDONTWRITEBYTECODE"] = "1";
        environment["UV_NO_CONFIG"] = "1";
        environment["UV_MANAGED_PYTHON"] = "1";
        environment["UV_PYTHON_INSTALL_REGISTRY"] = "0";
        var layout = runtimeLayout ?? AppPaths.ActiveRuntimeLayout;
        environment["UV_PYTHON_INSTALL_DIR"] = layout.PythonDir;
        environment["UV_PYTHON_BIN_DIR"] = layout.PythonBinDir;
        var binDir = layout.BinDir;
#if NANOBOT_BETA
        if (runtimeLayout is null) binDir = Path.GetDirectoryName(AppPaths.NanobotExe)!;
#endif
        environment["UV_TOOL_DIR"] = layout.ToolDir;
        environment["UV_TOOL_BIN_DIR"] = binDir;
        environment["UV_CACHE_DIR"] = AppPaths.CacheDir;

        environment.TryGetValue("PATH", out var originalPath);
        var privatePath = string.Join(Path.PathSeparator, binDir, AppPaths.UvDir, layout.PythonBinDir);
        environment["PATH"] = string.IsNullOrWhiteSpace(originalPath)
            ? privatePath
            : privatePath + Path.PathSeparator + originalPath;
    }
}
