using System.Diagnostics;
using System.Text.Json;

namespace Nanobot.DesktopAgent;

internal sealed record DesktopDocument
{
    internal string FilePath { get; }
    private (long Length, DateTime Created, DateTime Written) Stamp { get; }

    private DesktopDocument(string? path)
    {
        if (path is not { Length: > 2 } || path is ['/' or '\\', '/' or '\\', ..]
            || !Path.IsPathFullyQualified(path) || path.Contains('"') || path.AsSpan(2).Contains(':'))
            throw new IOException("Not a local document.");

        // Check each parent before inspecting its children, including directory junctions.
        FilePath = Path.GetFullPath(path);
        for (var i = Path.GetPathRoot(FilePath)!.Length; i < FilePath.Length; i++)
            if (FilePath[i] == Path.DirectorySeparatorChar && new DirectoryInfo(FilePath[..i]).LinkTarget is not null)
                throw new IOException("Not a local document.");

        var file = new FileInfo(FilePath);
        if (!file.Exists || file.Attributes.HasFlag(FileAttributes.ReparsePoint))
            throw new IOException("Not a local document.");
        Stamp = (file.Length, file.CreationTimeUtc, file.LastWriteTimeUtc);
    }

    private static readonly HttpClient Client = new(new HttpClientHandler
    {
        AllowAutoRedirect = false, UseProxy = false, UseCookies = false
    }) { Timeout = TimeSpan.FromSeconds(3), MaxResponseContentBufferSize = 8192 };

    internal static string? ReadTicket(string message)
    {
        if (message.Length > 8300) return null;
        using var json = JsonDocument.Parse(message);
        var root = json.RootElement;
        if (root.ValueKind != JsonValueKind.Object || !root.TryGetProperty("nanobotDocument", out var value)
            || value.ValueKind != JsonValueKind.String) return null;
        var ticket = value.GetString()!;
        return ticket.Length is > 0 and <= 8192
            && ticket.All(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_' or '=') ? ticket : null;
    }

    internal static bool IsDocument(string file) => Path.GetExtension(file).ToLowerInvariant()
        is ".pdf" or ".pptx" or ".docx" or ".xlsx" or ".txt" or ".md" or ".csv" or ".rtf";

    internal static async Task<DesktopDocument> ResolveAsync(Uri origin, string? fragment, string ticket)
    {
        var endpoints = DesktopEndpoints.Load();
        var secret = endpoints.Secret;
        if (new Uri(endpoints.WebUiUrl) != origin || string.IsNullOrEmpty(secret)
            || endpoints.BrowserAddress.Fragment != fragment)
            throw new IOException("Desktop gateway unavailable.");
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(origin, "/api/webui/local-document"));
        request.Headers.Add("X-Nanobot-Auth", secret);
        request.Headers.Add("X-Nanobot-Document", ticket);
        using var response = await Client.SendAsync(request);
        if (response.StatusCode != System.Net.HttpStatusCode.OK) throw new IOException("Document unavailable.");
        using var json = JsonDocument.Parse(await response.Content.ReadAsByteArrayAsync());
        return new DesktopDocument(json.RootElement.GetProperty("path").GetString());
    }

    internal void Open()
    {
        if (!IsDocument(FilePath)) throw new IOException("Unsupported document format.");
        Process.Start(new ProcessStartInfo(FilePath) { UseShellExecute = true, Verb = "open" });
    }

    internal void Reveal() => Process.Start(
        Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.Windows), "explorer.exe"),
        $"/select,\"{FilePath}\"");
}
