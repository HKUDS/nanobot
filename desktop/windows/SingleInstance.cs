using System.IO.Pipes;

namespace Nanobot.DesktopAgent;

internal enum TrayCommand : byte { Open = 1, Exit = 2 }

internal sealed class SingleInstance : IDisposable
{
    internal string PipeName { get; }

    private readonly Mutex _mutex;
    private readonly CancellationTokenSource _cts = new();

    public SingleInstance(string name = DesktopChannel.InstanceName)
    {
        // Local mutexes are scoped to a Windows session; named pipes are not.
        using var process = System.Diagnostics.Process.GetCurrentProcess();
        PipeName = $"{name}.{process.SessionId}";
        _mutex = new Mutex(true, @"Local\" + name, out var createdNew);
        IsFirstInstance = createdNew;
    }

    public bool IsFirstInstance { get; }

    public void StartCommandServer(Action<TrayCommand> onCommand)
    {
        if (!IsFirstInstance) return;
        var stop = _cts.Token;
        _ = Task.Run(() => ServeAsync(onCommand, stop));
    }

    private async Task ServeAsync(Action<TrayCommand> onCommand, CancellationToken stop)
    {
        var data = new byte[1];
        while (!stop.IsCancellationRequested)
        {
            try
            {
                using var pipe = new NamedPipeServerStream(PipeName, PipeDirection.In, 1, PipeTransmissionMode.Byte,
                    PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
                while (!stop.IsCancellationRequested)
                {
                    await pipe.WaitForConnectionAsync(stop);
                    using var deadline = CancellationTokenSource.CreateLinkedTokenSource(stop);
                    deadline.CancelAfter(TimeSpan.FromSeconds(1));
                    try
                    {
                        if (await pipe.ReadAsync(data, deadline.Token) == 1
                            && (TrayCommand)data[0] is TrayCommand.Open or TrayCommand.Exit)
                            onCommand((TrayCommand)data[0]);
                    }
                    catch (OperationCanceledException) { /* Drop idle peers. */ }
                    finally { pipe.Disconnect(); }
                }
            }
            catch (OperationCanceledException) { return; }
            catch (Exception ex)
            {
                AppLog.Error("Single-instance pipe server failed.", ex);
                await Task.Delay(250, stop);
            }
        }
    }

    public bool SendCommand(TrayCommand command)
    {
        try
        {
            using var pipe = new NamedPipeClientStream(".", PipeName, PipeDirection.Out, PipeOptions.CurrentUserOnly);
            pipe.Connect(timeout: 2000);
            pipe.WriteByte((byte)command);
            return true;
        }
        catch (Exception ex)
        {
            AppLog.Error("Failed to send command to existing tray instance.", ex);
            return false;
        }
    }

    public bool WaitForFirstInstanceExit(TimeSpan timeout)
    {
        if (IsFirstInstance) return true;
        try
        {
            if (!_mutex.WaitOne(timeout)) return false;
        }
        catch (AbandonedMutexException)
        {
            // WaitOne transferred ownership even though the previous tray crashed.
        }
        _mutex.ReleaseMutex();
        return true;
    }

    public void Dispose()
    {
        _cts.Cancel();
        if (IsFirstInstance) _mutex.ReleaseMutex();
        _mutex.Dispose();
        _cts.Dispose();
    }
}
