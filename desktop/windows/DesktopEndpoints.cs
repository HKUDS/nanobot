using System.Text.Json.Nodes;

namespace Nanobot.DesktopAgent;

internal sealed record DesktopEndpoints(
    string WebUiHost,
    int WebUiPort,
    string GatewayHost,
    int GatewayPort)
{
    public string WebUiUrl => $"http://{FormatHost(WebUiHost)}:{WebUiPort}/";
    public string GatewayHealthUrl => $"http://{FormatHost(GatewayHost)}:{GatewayPort}/health";

    // Keep the bootstrap secret with the endpoints that were actually probed, out of record.ToString().
    internal string? Secret { get; private init; }
    internal Uri BrowserAddress => WebUiAddress.Build(new Uri(WebUiUrl), Secret);

    internal void RequireCurrent()
    {
        if (this != Load())
            throw new InvalidOperationException("Desktop gateway configuration changed. Please retry.");
    }

    public static DesktopEndpoints Load()
    {
        var defaults = DefaultsFromEnvironment();
        if (!DesktopConfig.Exists(AppPaths.ConfigPath))
        {
            defaults.ValidateLoopback();
            return defaults;
        }

        var root = JsonNode.Parse(File.ReadAllText(AppPaths.ConfigPath))?.AsObject()
            ?? throw new InvalidOperationException($"Invalid Nanobot config: {AppPaths.ConfigPath}");
        var websocket = root["channels"]?["websocket"]?.AsObject();
        var gateway = root["gateway"]?.AsObject();

        var endpoints = new DesktopEndpoints(
            Environment.GetEnvironmentVariable("NANOBOT_DESKTOP_HOST")
                ?? StringValue(websocket?["host"])
                ?? defaults.WebUiHost,
            ResolvePort("NANOBOT_DESKTOP_WEBUI_PORT", IntValue(websocket?["port"]), defaults.WebUiPort),
            Environment.GetEnvironmentVariable("NANOBOT_DESKTOP_HOST")
                ?? StringValue(gateway?["host"])
                ?? defaults.GatewayHost,
            ResolvePort("NANOBOT_DESKTOP_GATEWAY_PORT", IntValue(gateway?["port"]), defaults.GatewayPort))
        { Secret = BootstrapSecret(websocket) };
        endpoints.ValidateLoopback();
        return endpoints;
    }

    internal static string? BootstrapSecret(JsonObject? websocket)
    {
        string? Read(string key) => StringValue(websocket?[key])?.Trim() is { Length: > 0 } value ? value : null;
        return Read("tokenIssueSecret") ?? Read("token");
    }

    public static DesktopEndpoints DefaultsFromEnvironment() => new(
        Environment.GetEnvironmentVariable("NANOBOT_DESKTOP_HOST") ?? "127.0.0.1",
        ResolvePort("NANOBOT_DESKTOP_WEBUI_PORT", null, DesktopChannel.WebUiPort),
        Environment.GetEnvironmentVariable("NANOBOT_DESKTOP_HOST") ?? "127.0.0.1",
        ResolvePort("NANOBOT_DESKTOP_GATEWAY_PORT", null, DesktopChannel.GatewayPort));

    public void ValidateLoopback()
    {
        if (!IsLoopbackHost(WebUiHost) || !IsLoopbackHost(GatewayHost))
        {
            throw new InvalidOperationException(
                "Nanobot Desktop only supports loopback hosts (127.0.0.1, ::1, or localhost). "
                + "Update channels.websocket.host and gateway.host in config.json.");
        }
    }

    public static bool IsLoopbackHost(string? host) =>
        string.Equals(host, "127.0.0.1", StringComparison.OrdinalIgnoreCase)
        || string.Equals(host, "::1", StringComparison.OrdinalIgnoreCase)
        || string.Equals(host, "localhost", StringComparison.OrdinalIgnoreCase);

    private static string FormatHost(string host) => host.Contains(':') ? $"[{host}]" : host;

    private static int ResolvePort(string envName, int? configured, int fallback)
    {
        var raw = Environment.GetEnvironmentVariable(envName);
        if (!string.IsNullOrWhiteSpace(raw))
        {
            if (int.TryParse(raw, out var envPort) && IsValidPort(envPort))
            {
                return envPort;
            }
            throw new InvalidOperationException($"Invalid port in {envName}: {raw}");
        }

        if (configured is not null)
        {
            if (IsValidPort(configured.Value))
            {
                return configured.Value;
            }
            throw new InvalidOperationException($"Invalid Nanobot Desktop port: {configured}");
        }

        return fallback;
    }

    private static bool IsValidPort(int port) => port is > 0 and <= 65535;

    private static int? IntValue(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<int>(out var number) ? number : null;

    private static string? StringValue(JsonNode? node) =>
        node is JsonValue value && value.TryGetValue<string>(out var text) ? text : null;
}
