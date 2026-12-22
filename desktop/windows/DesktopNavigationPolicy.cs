namespace Nanobot.DesktopAgent;

internal static class DesktopNavigationPolicy
{
    public static bool Allows(string value, Uri? origin)
    {
        if (value == "about:blank")
        {
            return true;
        }

        return origin is not null
            && Uri.TryCreate(value, UriKind.Absolute, out var candidate)
            && HasSameOrigin(candidate, origin);
    }

    public static bool HasSameOrigin(Uri left, Uri right) =>
        left.UserInfo.Length == 0
        && string.Equals(left.Scheme, right.Scheme, StringComparison.OrdinalIgnoreCase)
        && string.Equals(left.Host, right.Host, StringComparison.OrdinalIgnoreCase)
        && left.Port == right.Port;

    public static bool CanOpenLink(Uri uri, Uri origin)
    {
        if (uri.Scheme is not ("http" or "https") || uri.Host.Length == 0 || uri.UserInfo.Length != 0) return false;
        var link = Uri.UnescapeDataString(uri.AbsoluteUri);
        return !link.Contains("bootstrapSecret=", StringComparison.OrdinalIgnoreCase)
            && !link.Contains("nativeHostToken=", StringComparison.OrdinalIgnoreCase)
            && !(HasSameOrigin(uri, origin) && uri.AbsolutePath.StartsWith("/api/media/", StringComparison.Ordinal));
    }
}
