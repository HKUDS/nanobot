using System.Text.Json.Nodes;

namespace Nanobot.DesktopAgent;

internal static class WebUiAddress
{
    internal static bool EnsureBootstrapSecret(JsonObject websocket)
    {
        if (DesktopEndpoints.BootstrapSecret(websocket) is not null) return false;
        websocket["tokenIssueSecret"] = Convert.ToBase64String(
            System.Security.Cryptography.RandomNumberGenerator.GetBytes(32));
        return true;
    }

    internal static Uri Build(Uri baseUri, string? bootstrapSecret)
    {
        var secret = bootstrapSecret?.Trim();
        if (string.IsNullOrEmpty(secret))
        {
            return baseUri;
        }

        return new Uri(baseUri, $"#/?bootstrapSecret={Uri.EscapeDataString(secret)}");
    }
}
