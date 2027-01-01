namespace Nanobot.DesktopAgent;

internal static class DesktopChannel
{
#if NANOBOT_BETA
    internal const string Profile = "NanobotBeta", DisplayName = "nanobot (beta)", InstanceName = "NanobotDesktopAgent.Beta";
    internal const int WebUiPort = 8767, GatewayPort = 18792;
#else
    internal const string Profile = "Nanobot", DisplayName = "Nanobot", InstanceName = "NanobotDesktopAgent";
    internal const int WebUiPort = 8765, GatewayPort = 18790;
#endif
}
