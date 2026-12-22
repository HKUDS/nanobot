using System.IO.Pipes;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Text;
using System.Text.Json;

namespace Nanobot.DesktopAgent;

internal sealed record TerminalDescriptor(int SchemaVersion, string InstanceId, string Transport, string Address);
internal sealed record TerminalRequest(int SchemaVersion, string InstanceId, string Operation);
internal sealed record TerminalReply(
    int SchemaVersion, string InstanceId, string State, string[] Capabilities, string? WebuiUrl = null,
    TerminalTUIConnection? Tui = null);

// No gateway lifecycle operations, executable paths, or credentials in discovery.
internal sealed class TerminalAccess : IDisposable
{
    internal static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };
    private readonly string _directory;
    private readonly CancellationTokenSource _lifetime = new();
    private FileStream? _lease;
    private TerminalDescriptor? _descriptor;
    private Task? _server;

    public TerminalAccess(string directory) => _directory = directory;

    public void Start(Func<string, Task<TerminalReply>> handler)
    {
        if (_descriptor is not null) return;
        PrepareDirectory(_directory);
        _lease = new FileStream(Path.Combine(_directory, "owner.lock"), FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None);
        try
        {
            var id = Guid.NewGuid().ToString();
            var descriptor = new TerminalDescriptor(1, id, "namedPipe", "nanobot-desktop-v1-" + id);
            // Create the authenticated pipe BEFORE advertising the address.
            var pipe = CreatePipe(descriptor.Address);
            try
            {
                var staging = Path.Combine(_directory, Guid.NewGuid() + ".tmp");
                try
                {
                    File.WriteAllText(staging, JsonSerializer.Serialize(descriptor, Json));
                    File.Move(staging, Path.Combine(_directory, "instance-v1.json"), overwrite: true);
                }
                finally { if (File.Exists(staging)) File.Delete(staging); }
                _descriptor = descriptor;
                _server = ServeAsync(pipe, descriptor, handler);
            }
            catch { pipe.Dispose(); throw; }
        }
        catch { _lease.Dispose(); _lease = null; throw; }
    }

    private static NamedPipeServerStream CreatePipe(string name) => new(
        name, PipeDirection.InOut, 1, PipeTransmissionMode.Byte,
        PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);

    private async Task ServeAsync(NamedPipeServerStream first, TerminalDescriptor descriptor, Func<string, Task<TerminalReply>> handler)
    {
        var pipe = first;
        try
        {
            while (!_lifetime.IsCancellationRequested)
            {
                using (pipe)
                {
                    await pipe.WaitForConnectionAsync(_lifetime.Token);
                    using var deadline = CancellationTokenSource.CreateLinkedTokenSource(_lifetime.Token);
                    deadline.CancelAfter(TimeSpan.FromSeconds(6));
                    try
                    {
                        var request = JsonSerializer.Deserialize<TerminalRequest>(await ReadLineAsync(pipe, deadline.Token), Json);
                        if (request is not null && request.SchemaVersion == 1 && request.InstanceId == descriptor.InstanceId
                            && request.Operation is "status" or "webui" or "tui")
                        {
                            var reply = await handler(request.Operation).WaitAsync(deadline.Token);
                            reply = reply with { SchemaVersion = 1, InstanceId = descriptor.InstanceId };
                            await WriteLineAsync(pipe, JsonSerializer.Serialize(reply, Json), deadline.Token);
                        }
                    }
                    catch (Exception ex) when (ex is IOException or JsonException or OperationCanceledException or TimeoutException)
                    { /* Invalid, stale, or disconnected requests never mutate Desktop. */ }
                }
                if (!_lifetime.IsCancellationRequested) pipe = CreatePipe(descriptor.Address);
            }
        }
        catch (Exception ex) when (ex is IOException or OperationCanceledException or ObjectDisposedException)
        { /* Shutdown/disconnection is not permission to restart a backend. */ }
        finally { pipe.Dispose(); }
    }

    internal static void PrepareDirectory(string directory)
    {
        var info = new DirectoryInfo(directory);
        if (info.Exists && info.Attributes.HasFlag(FileAttributes.ReparsePoint))
            throw new IOException("Desktop terminal directory must not be a link.");
        if (OperatingSystem.IsWindows())
        {
            var user = WindowsIdentity.GetCurrent().User ?? throw new IOException("Current user is unavailable.");
            if (info.Exists && info.GetAccessControl().GetOwner(typeof(SecurityIdentifier))?.Equals(user) != true)
                throw new IOException("Desktop terminal directory belongs to another user.");
            var acl = new DirectorySecurity();
            acl.SetOwner(user);
            acl.SetAccessRuleProtection(isProtected: true, preserveInheritance: false);
            acl.AddAccessRule(new FileSystemAccessRule(user, FileSystemRights.FullControl,
                InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit, PropagationFlags.None, AccessControlType.Allow));
            if (info.Exists) info.SetAccessControl(acl);
            else FileSystemAclExtensions.CreateDirectory(acl, directory);
        }
        else
        {
            Directory.CreateDirectory(directory, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
        }
    }

    public static async Task<TerminalReply> RequestAsync(string directory, string operation)
    {
        var text = await File.ReadAllTextAsync(Path.Combine(directory, "instance-v1.json"));
        if (text.Length > 8192) throw new IOException("Invalid Desktop descriptor.");
        var descriptor = JsonSerializer.Deserialize<TerminalDescriptor>(text, Json);
        if (descriptor is null || descriptor.SchemaVersion != 1 || descriptor.Transport != "namedPipe"
            || !Guid.TryParse(descriptor.InstanceId, out _) || descriptor.Address != "nanobot-desktop-v1-" + descriptor.InstanceId)
            throw new IOException("Unsupported Desktop descriptor.");
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(6));
        // CurrentUserOnly checks the pipe server's owner as well as protecting the server end.
        using var pipe = new NamedPipeClientStream(".", descriptor.Address, PipeDirection.InOut,
            PipeOptions.Asynchronous | PipeOptions.CurrentUserOnly);
        await pipe.ConnectAsync(deadline.Token);
        var request = new TerminalRequest(1, descriptor.InstanceId, operation);
        await WriteLineAsync(pipe, JsonSerializer.Serialize(request, Json), deadline.Token);
        var reply = JsonSerializer.Deserialize<TerminalReply>(await ReadLineAsync(pipe, deadline.Token), Json);
        if (reply is null || reply.SchemaVersion != 1 || reply.InstanceId != descriptor.InstanceId)
            throw new IOException("Desktop changed during connection.");
        return reply;
    }

    private static async Task<string> ReadLineAsync(Stream stream, CancellationToken ct)
    {
        using var data = new MemoryStream();
        var one = new byte[1];
        while (data.Length < 8192 && await stream.ReadAsync(one, ct) == 1)
        {
            if (one[0] == 10) return Encoding.UTF8.GetString(data.ToArray());
            data.WriteByte(one[0]);
        }
        throw new IOException("Desktop disconnected or returned an oversized message.");
    }

    private static async Task WriteLineAsync(Stream stream, string json, CancellationToken ct)
    {
        var data = Encoding.UTF8.GetBytes(json + "\n");
        if (data.Length > 8192) throw new IOException("Desktop response is too large.");
        await stream.WriteAsync(data, ct);
        await stream.FlushAsync(ct);
    }

    public void Dispose()
    {
        if (_lifetime.IsCancellationRequested) return;
        _lifetime.Cancel();
        var file = Path.Combine(_directory, "instance-v1.json");
        try
        {
            if (_descriptor is not null && File.Exists(file)
                && JsonSerializer.Deserialize<TerminalDescriptor>(File.ReadAllText(file), Json) == _descriptor)
                File.Delete(file);
        }
        catch (Exception ex) when (ex is IOException or JsonException or UnauthorizedAccessException) { }
        // Release the lease only after the old pipe has been closed.
        var lease = _lease;
        _lease = null;
        if (_server is not null) _ = _server.ContinueWith(_ => lease?.Dispose(), TaskScheduler.Default);
        else lease?.Dispose();
    }
}
