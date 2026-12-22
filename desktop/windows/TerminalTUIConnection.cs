using System.Text.Json;

namespace Nanobot.DesktopAgent;

internal sealed record TerminalTUIConnection(
    int ProtocolVersion, string GatewayId, string ApiUrl, string WsUrl, string WsToken, string ApiToken)
{
    internal static async Task<TerminalTUIConnection?> FetchAsync(DesktopEndpoints endpoints, bool credentials)
    {
        var origin = new UriBuilder(endpoints.WebUiUrl);
        var secret = endpoints.Secret;
        if (origin.Host == "localhost") origin.Host = "127.0.0.1";
        if (origin.Scheme != "http" || origin.Host.Trim('[', ']') is not ("127.0.0.1" or "::1")
            || origin.UserName.Length != 0 || origin.Password.Length != 0)
            throw new IOException("Invalid terminal endpoint.");
        if (string.IsNullOrEmpty(secret)) throw new IOException("Terminal authentication unavailable.");
        var apiUrl = origin.Uri.GetLeftPart(UriPartial.Authority);
        origin.Path = credentials ? "/webui/bootstrap" : "/webui/terminal";
        using var handler = new HttpClientHandler { AllowAutoRedirect = false, UseProxy = false };
        using var client = new HttpClient(handler);
        using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(3));
        using var request = new HttpRequestMessage(HttpMethod.Get, origin.Uri);
        request.Headers.Add("X-Nanobot-Auth", secret);
        using var response = await client.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, deadline.Token);
        if (response.StatusCode != System.Net.HttpStatusCode.OK) throw new IOException("Terminal handshake unavailable.");
        await using var stream = await response.Content.ReadAsStreamAsync(deadline.Token);
        using var buffer = new MemoryStream();
        var bytes = new byte[1024];
        int count;
        while ((count = await stream.ReadAsync(bytes, deadline.Token)) > 0)
        {
            if (buffer.Length + count > 8192) throw new IOException("Terminal handshake too large.");
            buffer.Write(bytes, 0, count);
        }
        using var document = JsonDocument.Parse(buffer.ToArray());
        var root = document.RootElement;
        var terminal = credentials ? root.GetProperty("terminal") : root;
        var id = terminal.GetProperty("gatewayId").GetString();
        if (terminal.GetProperty("protocolVersion").GetInt32() != 1 || !Guid.TryParse(id, out _))
            throw new IOException("Unsupported terminal protocol.");
        if (!credentials) return null;
        var ws = root.GetProperty("ws_url").GetString();
        var token = root.GetProperty("token").GetString();
        var apiToken = root.GetProperty("api_token").GetString();
        if (!Uri.TryCreate(ws, UriKind.Absolute, out var socket) || socket.Scheme != "ws"
            || socket.Host != origin.Uri.Host || socket.Port != origin.Port
            || socket.UserInfo.Length != 0 || socket.Query.Length != 0 || socket.Fragment.Length != 0
            || string.IsNullOrEmpty(token) || string.IsNullOrEmpty(apiToken))
            throw new IOException("Invalid terminal handshake.");
        return new(1, id!, apiUrl, ws!, token, apiToken);
    }

}
