using System.Diagnostics;
using System.Text;

namespace Nanobot.DesktopAgent;

internal static class BrowserHandoff
{
    private const string Failure = "Could not open the browser securely. Restart Desktop or repair its private runtime and try again.";
    private const int MaxUrlBytes = 65536;

    public static async Task OpenAsync(Uri address, CancellationToken cancellationToken = default)
    {
        try
        {
            // Resolve once: repair may activate another runtime concurrently.
            var start = CreateStartInfo(AppPaths.ActiveRuntimeLayout);
            if (!File.Exists(start.FileName) || !File.Exists(start.ArgumentList[2]))
                throw new IOException(Failure);
            await ExchangeAsync(address, start, TimeSpan.FromSeconds(10), cancellationToken);
        }
        catch
        {
            // Never propagate URL-bearing details, helper stderr or inner exceptions,
            // and never fall back to a URL argv.
            throw new IOException(Failure);
        }
    }

    internal static ProcessStartInfo CreateStartInfo(RuntimeLayout layout)
    {
        var start = new ProcessStartInfo(layout.PythonExe)
        {
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardInput = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true
        };
        start.ArgumentList.Add("-I");
        start.ArgumentList.Add("-S");
        start.ArgumentList.Add(Path.Combine(layout.AppDir, "Lib", "site-packages", "nanobot", "cli", "windows_browser.py"));
        start.ArgumentList.Add("--serve");
        RuntimeEnvironment.ApplyTo(start.Environment, layout);
        start.Environment.Remove("BROWSER");
        return start;
    }

    // Separate the pipe exchange so portable tests can substitute a test-owned
    // child process, without opening a browser or changing installed runtimes.
    internal static async Task ExchangeAsync(Uri address, ProcessStartInfo start,
        TimeSpan timeout, CancellationToken cancellationToken = default)
    {
        Process? process = null;
        var opened = false;
        try
        {
            if (!address.IsAbsoluteUri || address.Scheme is not ("http" or "https")
                || string.IsNullOrEmpty(address.Host)
                || address.OriginalString.Any(c => c < 32 || c == 127))
                throw new IOException(Failure);
            var data = Encoding.UTF8.GetBytes(address.AbsoluteUri);
            if (data.Length > MaxUrlBytes) throw new IOException(Failure);
            using var deadline = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            deadline.CancelAfter(timeout);
            deadline.Token.ThrowIfCancellationRequested();
            process = Process.Start(start) ?? throw new IOException(Failure);
            // Windows redirected pipes can block even when the async stream
            // method receives a token. Closing the child breaks both pipe ends.
            using var abort = deadline.Token.Register(() =>
            {
                try { process.Kill(); } catch { }
            });
            _ = DiscardErrorsAsync(process);
            // The upstream protocol is UTF-8 without BOM + LF, even on Windows.
            await process.StandardInput.BaseStream.WriteAsync(data, deadline.Token);
            await process.StandardInput.BaseStream.WriteAsync(new byte[] { (byte)'\n' }, deadline.Token);
            process.StandardInput.Close();
            var reply = new byte[1];
            if (await process.StandardOutput.BaseStream.ReadAsync(reply, deadline.Token) != 1
                || reply[0] != (byte)'1')
                throw new IOException(Failure);
            abort.Dispose();
            deadline.Token.ThrowIfCancellationRequested();
            opened = true;
        }
        catch
        {
            throw new IOException(Failure);
        }
        finally
        {
            if (process is not null)
            {
                if (!opened)
                {
                    try { process.Kill(); } catch { }
                }
                // Success leaves the helper alive to own redirect-file expiry.
                // Failure kills only our helper, never the user's browser tree.
                _ = ReapAsync(process);
            }
        }
    }

    private static async Task DiscardErrorsAsync(Process process)
    {
        try { await process.StandardError.BaseStream.CopyToAsync(Stream.Null); }
        catch { } // Includes stream disposal during process cleanup; never log.
    }

    private static async Task ReapAsync(Process process)
    {
        try { await process.WaitForExitAsync(); }
        catch { }
        finally { process.Dispose(); }
    }
}
