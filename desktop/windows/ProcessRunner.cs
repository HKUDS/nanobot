using System.Diagnostics;

namespace Nanobot.DesktopAgent;

internal sealed record ProcessResult(int ExitCode, string StandardOutput, string StandardError)
{
    public bool Success => ExitCode == 0;
}

internal sealed class ProcessRunner
{
    public async Task<ProcessResult> RunAsync(
        string fileName,
        IEnumerable<string> arguments,
        string logLabel,
        CancellationToken cancellationToken = default,
        RuntimeLayout? runtimeLayout = null)
    {
        var args = arguments.ToArray();
        var startInfo = new ProcessStartInfo
        {
            FileName = fileName,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            WorkingDirectory = AppPaths.InstallDir
        };

        foreach (var arg in args)
        {
            startInfo.ArgumentList.Add(arg);
        }

        RuntimeEnvironment.ApplyTo(startInfo.Environment, runtimeLayout);
        if (args.Contains("gateway") && args.Contains("--background"))
            startInfo.Environment["NANOBOT_DESKTOP_DOCUMENTS"] = "1";

        AppLog.Info($"{logLabel}: starting");
        using var process = new Process { StartInfo = startInfo };
        if (!process.Start())
        {
            throw new InvalidOperationException($"Failed to start process: {fileName}");
        }

        // Commands can return private paths, configuration or credentials. Keep both pipes in memory.
        var stdout = process.StandardOutput.ReadToEndAsync(cancellationToken);
        var stderr = process.StandardError.ReadToEndAsync(cancellationToken);
        await process.WaitForExitAsync(cancellationToken);
        var result = new ProcessResult(process.ExitCode, await stdout, await stderr);
        AppLog.Info($"{logLabel}: exit code {result.ExitCode}");
        return result;
    }
}
