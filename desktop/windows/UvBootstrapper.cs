using System.IO.Compression;
using System.Security.Cryptography;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace Nanobot.DesktopAgent;

internal sealed class UvBootstrapper
{
    private readonly ProcessRunner _runner = new();

    public bool IsNanobotInstalled => File.Exists(AppPaths.NanobotExe);

#if NANOBOT_BETA
    public static async Task<string> LocalMainAsync(string action = "update", string? expected = null)
    {
        // Recovery must run before the selected runtime is safe to read.
        var factory = AppPaths.ActiveRuntimeLayout;
        var result = await new ProcessRunner().RunAsync(factory.PythonExe,
            ["-I", "-B", Path.Combine(AppPaths.ResourcesDir, "main-update", "beta_update.py"), action,
             "--root", AppPaths.MainUpdates, "--manifest", Path.Combine(AppPaths.ResourcesDir, "release-manifest.json"),
             "--constraints", AppPaths.ConstraintsPath, "--host", Environment.ProcessPath!, "--uv", AppPaths.UvExe,
             .. expected is null ? Array.Empty<string>() : new[] { "--expected", expected }],
            "Local beta update", runtimeLayout: factory);
        if (!result.Success) throw new InvalidOperationException(result.StandardError.Trim());
        return result.StandardOutput.Trim();
    }
#endif

    private static RuntimeLayout? InstalledFactory(ReleaseManifest release)
    {
        var state = RuntimeInstallState.Load();
        if (state is null || !state.Matches(release)) return null;
        var layout = RuntimeLayout.Under(Path.Combine(AppPaths.RuntimeReleasesDir, state.RuntimeRelease));
        return layout.IsComplete ? layout : null;
    }

    // Only prune generated slots after a complete replacement. Old unversioned
    // bin/ and tools/ directories may contain files not owned by the installer.
    private static void SweepFactory(ReleaseManifest release)
    {
        if (InstalledFactory(release) is not { } active) return;
        try
        {
            // A link into an apparently inactive slot would make deletion break the active runtime.
            if (!IsPrivatePath(active.NanobotExe) || !IsPrivatePath(active.PythonExe)
                || !IsPrivatePath(active.ApplicationMarker)) return;
            foreach (var slot in Directory.EnumerateDirectories(AppPaths.RuntimeReleasesDir, "release-*"))
            {
                if (!slot.Equals(active.RootDir, StringComparison.OrdinalIgnoreCase)
                    && AppPaths.IsSafeRuntimeRelease(Path.GetFileName(slot))
                    && !File.GetAttributes(slot).HasFlag(FileAttributes.ReparsePoint))
                    DeleteDirectoryBestEffort(slot);
            }
#if NANOBOT_BETA
            if (!IsPrivatePath(AppPaths.NanobotWheelDir)) return;
            foreach (var wheel in Directory.EnumerateFiles(AppPaths.NanobotWheelDir, "nanobot_ai-*-py3-none-any.whl"))
            {
                if (!Path.GetFileName(wheel).Equals(release.Nanobot.Wheel, StringComparison.OrdinalIgnoreCase))
                    File.Delete(wheel);
            }
            if (IsPrivatePath(AppPaths.CacheDir)) DeleteDirectoryBestEffort(AppPaths.CacheDir);
#endif
        }
        catch (Exception e) when (e is IOException or UnauthorizedAccessException)
        {
            AppLog.Error("Runtime cleanup pending.", e);
        }
    }

    private static bool IsPrivatePath(string path)
    {
        for (string? current = path; current is not null; current = Path.GetDirectoryName(current))
        {
            if (File.GetAttributes(current).HasFlag(FileAttributes.ReparsePoint)) return false;
            if (current.Equals(AppPaths.InstallDir, StringComparison.OrdinalIgnoreCase)) return true;
        }
        return false;
    }

#if NANOBOT_BETA
    public static void RetryBetaCleanup()
    {
        using var installLock = AcquireInstallLock();
        SweepFactory(ReleaseManifest.Current);
    }
#endif

    public async Task BootstrapAsync(
        bool force,
        Action<Func<TrayStrings, string>>? progress = null,
        CancellationToken cancellationToken = default)
    {
        cancellationToken.ThrowIfCancellationRequested();
        AppPaths.EnsureRuntimeDirectories();
        using var installLock = AcquireInstallLock();

        if (!File.Exists(AppPaths.UvExe))
        {
            throw new FileNotFoundException(
                "Private uv.exe was not found. Re-run the installer.",
                AppPaths.UvExe);
        }
        progress?.Invoke(text => text.ProgressCheckingBundledFiles);
        var release = ReleaseManifest.Current;
        var wheelPath = ValidateReleaseArtifacts(release);

        var factory = force ? null : InstalledFactory(release);
        if (factory is null)
        {
            await InstallRuntimeTransactionallyAsync(release, wheelPath, progress, cancellationToken);
        }
        else
        {
            progress?.Invoke(text => text.ProgressReusingRuntime);
            await EnsureConfigAsync(cancellationToken, factory);
        }

        SweepFactory(release);
        progress?.Invoke(text => text.ProgressSetupComplete);
    }

    public Task UpgradeNanobotAsync(
        Action<Func<TrayStrings, string>>? progress = null,
        CancellationToken cancellationToken = default) =>
        BootstrapAsync(force: true, progress, cancellationToken);

    private static FileStream AcquireInstallLock()
    {
        var path = Path.Combine(AppPaths.RuntimeDir, "install.lock");
        try
        {
            return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        }
        catch (IOException ex)
        {
            const string message = "Another Nanobot runtime install or repair is already in progress.";
            AppLog.Error(message, ex);
            throw new InvalidOperationException(message, ex);
        }
    }

    private async Task InstallRuntimeTransactionallyAsync(
        ReleaseManifest release, string wheelPath, Action<Func<TrayStrings, string>>? progress, CancellationToken cancellationToken)
    {
        var runtimeRelease = "release-" + Guid.NewGuid().ToString("N");
        var layout = RuntimeLayout.Under(Path.Combine(AppPaths.RuntimeReleasesDir, runtimeRelease));
        var offline = Path.Combine(layout.RootDir, "offline");
        var committed = false;
        try
        {
            Directory.CreateDirectory(layout.PythonDir);
            Directory.CreateDirectory(layout.PythonBinDir);
            Directory.CreateDirectory(layout.ToolDir);
            Directory.CreateDirectory(layout.BinDir);

            var archive = Path.Combine(AppPaths.ResourcesDir, "offline.zip");
            AssertSha256(archive, release.OfflineSha256);
            progress?.Invoke(text => text.ProgressInstallingPython);
            ZipFile.ExtractToDirectory(archive, offline);
            await RunUvCheckedAsync(
                [
                    "--no-config",
                    "--offline",
                    "python",
                    "install",
                    release.PythonVersion,
                    "--mirror", new Uri(offline).AbsoluteUri,
                    "--install-dir",
                    layout.PythonDir,
                    "--managed-python",
                    "--no-registry"
                ],
                "uv python install",
                cancellationToken,
                layout);

            progress?.Invoke(text => text.ProgressUnpackingDependencies);
            await RunUvCheckedAsync(
                [
                    "--no-config", "--offline", "run", "--no-project", "--no-env-file",
                    "--managed-python", "--no-python-downloads", "--python", release.PythonVersion,
                    "python", "-I", "-B", "-m", "tarfile", "--filter", "data",
                    "-e", Path.Combine(offline, "wheels.tar.xz"), offline
                ],
                "Unpack bundled wheels",
                cancellationToken,
                layout);

            progress?.Invoke(text => text.ProgressInstallingNanobot);
            await RunUvCheckedAsync(
                [
                    "--no-config",
                    "--offline",
                    "tool",
                    "install",
                    "--no-index", "--no-build",
                    // Stage on the target volume: --no-cache uses %TEMP%, which can force cross-drive copies.
                    "--cache-dir", Path.Combine(offline, "cache"), "--link-mode", "hardlink",
                    "--find-links", Path.GetRelativePath(AppPaths.InstallDir, Path.Combine(offline, "wheels")),
                    "--managed-python",
                    "--no-python-downloads",
                    "--python",
                    release.PythonVersion,
                    "--constraint",
                    // ProcessRunner starts in InstallDir; pinned uv splits constraint paths on spaces.
                    Path.GetRelativePath(AppPaths.InstallDir, AppPaths.ConstraintsPath),
                    wheelPath + "[api]"
                ],
                "uv tool install bundled nanobot-ai",
                cancellationToken,
                layout);

            progress?.Invoke(text => text.ProgressVerifyingInstall);
            Directory.Delete(offline, recursive: true);
            File.WriteAllText(layout.ApplicationMarker, string.Empty);
            await VerifyNanobotAsync(layout, cancellationToken);
            progress?.Invoke(text => text.ProgressPreparingSettings);
            await EnsureConfigAsync(cancellationToken, layout);
            cancellationToken.ThrowIfCancellationRequested();
            RuntimeInstallState.FromRelease(release, runtimeRelease).Save();
            committed = true;
        }
        finally
        {
            if (!committed)
            {
                DeleteDirectoryBestEffort(layout.RootDir);
            }
        }
    }

    private async Task VerifyNanobotAsync(RuntimeLayout layout, CancellationToken cancellationToken)
    {
        if (!layout.IsComplete)
            throw new FileNotFoundException("The staged nanobot runtime is incomplete.");

        foreach (var (arguments, label) in new[]
        {
            (new[] { "--version" }, "nanobot --version"),
            (new[] { "gateway", "--help" }, "nanobot gateway --help"),
            (new[] { "webui", "--help" }, "nanobot webui --help")
        })
        {
            var result = await _runner.RunAsync(
                layout.NanobotExe,
                arguments,
                label,
                cancellationToken,
                layout);
            if (!result.Success)
            {
                throw new InvalidOperationException(
                    $"Staged runtime verification failed: {label}.{Environment.NewLine}{result.StandardError}");
            }
        }
    }

    public async Task EnsureConfigAsync(CancellationToken cancellationToken = default, RuntimeLayout? factory = null)
    {
        cancellationToken.ThrowIfCancellationRequested();
        AppPaths.EnsureRuntimeDirectories();
        var isNew = !DesktopConfig.Exists(AppPaths.ConfigPath);
        var text = isNew
            ? await CreateInitialConfigAsync(factory, cancellationToken)
            : await File.ReadAllTextAsync(AppPaths.ConfigPath, cancellationToken);
        var root = JsonNode.Parse(text)?.AsObject()
            ?? throw new InvalidOperationException($"Invalid Nanobot config: {AppPaths.ConfigPath}");

        if (PrepareDesktopConfig(root, isNew))
        {
            var options = new JsonSerializerOptions { WriteIndented = true };
            await AtomicFile.WriteAllTextAsync(AppPaths.ConfigPath, root.ToJsonString(options) + Environment.NewLine,
                cancellationToken, overwrite: !isNew);
        }
        _ = DesktopEndpoints.Load();
    }

    private async Task<string> CreateInitialConfigAsync(RuntimeLayout? factory, CancellationToken cancellationToken)
    {
        var temporaryConfig = AppPaths.ConfigPath
            + "."
            + Guid.NewGuid().ToString("N")
            + ".onboard.tmp";
        try
        {
            var result = await _runner.RunAsync(
                factory?.NanobotExe ?? AppPaths.NanobotExe,
                [
                    "onboard",
                    "--config",
                    temporaryConfig,
                    "--workspace",
                    AppPaths.WorkspaceDir
                ],
                "nanobot onboard",
                cancellationToken,
                factory);

            if (!result.Success)
            {
                throw new InvalidOperationException(
                    $"nanobot onboard failed with exit code {result.ExitCode}."
                    + Environment.NewLine
                    + result.StandardError);
            }

            if (!DesktopConfig.Exists(temporaryConfig))
            {
                throw new FileNotFoundException(
                    "nanobot onboard completed but its temporary config was not created.",
                    temporaryConfig);
            }

            return await File.ReadAllTextAsync(temporaryConfig, cancellationToken);
        }
        finally
        {
            File.Delete(temporaryConfig);
        }
    }

    private static bool PrepareDesktopConfig(JsonObject root, bool isNewConfig)
    {
        var changed = isNewConfig;
        var defaultsForDesktop = DesktopEndpoints.DefaultsFromEnvironment();
        defaultsForDesktop.ValidateLoopback();

        var agents = EnsureObject(root, "agents", ref changed);
        var defaults = EnsureObject(agents, "defaults", ref changed);
        if (isNewConfig && string.IsNullOrWhiteSpace(StringValue(defaults["workspace"])))
        {
            changed |= SetString(defaults, "workspace", AppPaths.WorkspaceDir);
        }

        // Leave model selection to the WebUI's Choose your AI flow, without
        // replacing onboard defaults or the user's existing provider settings.

        var channels = EnsureObject(root, "channels", ref changed);
        var websocket = EnsureObject(channels, "websocket", ref changed);
        changed |= SetBool(websocket, "enabled", true);
        EnsureDesktopEndpoint(
            websocket,
            defaultsForDesktop.WebUiHost,
            defaultsForDesktop.WebUiPort,
            isNewConfig,
            ref changed);
        changed |= SetBool(websocket, "websocketRequiresToken", true);
        changed |= WebUiAddress.EnsureBootstrapSecret(websocket);
        if (websocket["allowFrom"] is not JsonArray)
        {
            websocket["allowFrom"] = new JsonArray("*");
            changed = true;
        }

        var gateway = EnsureObject(root, "gateway", ref changed);
        EnsureDesktopEndpoint(
            gateway,
            defaultsForDesktop.GatewayHost,
            defaultsForDesktop.GatewayPort,
            isNewConfig,
            ref changed);

        return changed;
    }

    private static void EnsureDesktopEndpoint(
        JsonObject obj,
        string host,
        int port,
        bool isNewConfig,
        ref bool changed)
    {
        if (isNewConfig)
        {
            changed |= SetString(obj, "host", host);
            changed |= SetInt(obj, "port", port);
            return;
        }

        EnsureLoopbackHost(obj, "host", host, ref changed);
        EnsurePort(obj, "port", port, ref changed);
    }

    private static void EnsureLoopbackHost(
        JsonObject obj,
        string key,
        string fallback,
        ref bool changed)
    {
        var host = StringValue(obj[key]);
        if (string.IsNullOrWhiteSpace(host))
        {
            changed |= SetString(obj, key, fallback);
            return;
        }

        if (!DesktopEndpoints.IsLoopbackHost(host))
        {
            throw new InvalidOperationException(
                $"Nanobot Desktop requires a loopback {key}; found '{host}'.");
        }
    }

    private static void EnsurePort(JsonObject obj, string key, int fallback, ref bool changed)
    {
        if (obj[key] is null)
        {
            changed |= SetInt(obj, key, fallback);
            return;
        }

        if (obj[key] is not JsonValue value
            || !value.TryGetValue<int>(out var port)
            || port is <= 0 or > 65535)
        {
            throw new InvalidOperationException($"Invalid Nanobot Desktop port in '{key}'.");
        }
    }

    private static string ValidateReleaseArtifacts(ReleaseManifest release)
    {
        var name = release.Nanobot.Wheel;
        if (!name.StartsWith("nanobot_ai-", StringComparison.OrdinalIgnoreCase)
            || !name.EndsWith(".whl", StringComparison.OrdinalIgnoreCase)
            || name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0)
        {
            throw new InvalidOperationException("The release manifest must name a bundled nanobot-ai wheel.");
        }

        var wheel = Path.Combine(AppPaths.NanobotWheelDir, name);
        AssertSha256(wheel, release.Nanobot.WheelSha256);
        AssertSha256(AppPaths.ConstraintsPath, release.Nanobot.ConstraintsSha256);
        AssertSha256(AppPaths.UvExe, release.Uv.ExecutableSha256);
        return wheel;
    }

    private static void AssertSha256(string path, string expected)
    {
        if (!File.Exists(path))
        {
            throw new FileNotFoundException("Required release artifact is missing.", path);
        }

        using var stream = File.OpenRead(path);
        var actual = Convert.ToHexString(SHA256.HashData(stream)).ToLowerInvariant();
        if (!actual.Equals(expected, StringComparison.OrdinalIgnoreCase))
        {
            throw new InvalidOperationException(
                $"SHA256 mismatch for {path}. Expected {expected}, got {actual}.");
        }
    }

    private static JsonObject EnsureObject(JsonObject parent, string key, ref bool changed)
    {
        if (parent[key] is JsonObject existing)
        {
            return existing;
        }

        if (parent[key] is not null)
        {
            throw new InvalidOperationException($"Expected '{key}' to be a JSON object.");
        }

        var created = new JsonObject();
        parent[key] = created;
        changed = true;
        return created;
    }

    private static string? StringValue(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;

    private static bool SetString(JsonObject obj, string key, string value)
    {
        if (StringValue(obj[key]) == value)
        {
            return false;
        }
        obj[key] = value;
        return true;
    }

    private static bool SetBool(JsonObject obj, string key, bool value)
    {
        if (obj[key] is JsonValue jsonValue
            && jsonValue.TryGetValue<bool>(out var current)
            && current == value)
        {
            return false;
        }
        obj[key] = value;
        return true;
    }

    private static bool SetInt(JsonObject obj, string key, int value)
    {
        if (obj[key] is JsonValue jsonValue
            && jsonValue.TryGetValue<int>(out var current)
            && current == value)
        {
            return false;
        }
        obj[key] = value;
        return true;
    }

    private async Task RunUvCheckedAsync(
        string[] arguments,
        string label,
        CancellationToken cancellationToken,
        RuntimeLayout runtimeLayout)
    {
        // Report the offline install policy without recording filenames or user directories.
        var policy = arguments.Select(arg => arg switch
        {
            "--offline" or "python" or "tool" or "run" or "install" or "--mirror" or "--no-index" or "--find-links" => arg,
            _ when arg.StartsWith("file:", StringComparison.Ordinal) => "file:",
            _ => null
        }).OfType<string>();
        var result = await _runner.RunAsync(
            AppPaths.UvExe,
            arguments,
            $"{label} ({string.Join(" ", policy)})",
            cancellationToken,
            runtimeLayout);
        if (!result.Success)
        {
            throw new InvalidOperationException(
                $"{label} failed with exit code {result.ExitCode}.{Environment.NewLine}{result.StandardError}");
        }
    }

    private static void DeleteDirectoryBestEffort(string path)
    {
        Exception? lastError = null;
        for (var attempt = 1; attempt <= 6; attempt++)
        {
            try
            {
                if (!Directory.Exists(path))
                {
                    return;
                }

                Directory.Delete(path, recursive: true);
                return;
            }
            catch (DirectoryNotFoundException)
            {
                return;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                lastError = ex;
                ClearReadOnlyAttributesBestEffort(path);
                Thread.Sleep(attempt * 200);
            }
            catch (Exception ex)
            {
                lastError = ex;
                break;
            }
        }

        AppLog.Error("Failed to clean runtime directory.", lastError!);
    }

    private static void ClearReadOnlyAttributesBestEffort(string path)
    {
        try
        {
            if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0) return;
            var entries = new EnumerationOptions { RecurseSubdirectories = true, AttributesToSkip = FileAttributes.ReparsePoint };
            foreach (var file in Directory.EnumerateFiles(path, "*", entries))
            {
                var attributes = File.GetAttributes(file);
                if ((attributes & FileAttributes.ReadOnly) != 0)
                {
                    File.SetAttributes(file, attributes & ~FileAttributes.ReadOnly);
                }
            }
        }
        catch
        {
            // The following delete attempt remains the source of truth.
        }
    }

}
