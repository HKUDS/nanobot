using System.Net;
using System.Net.Sockets;

namespace Nanobot.DesktopAgent;

internal static class LocalPorts
{
    public static bool Available(int port)
    {
        try
        {
            using var ipv4 = Bind(port, IPAddress.Loopback);
            if (Socket.OSSupportsIPv6)
            {
                using var ipv6 = Bind(port, IPAddress.IPv6Loopback);
            }
            return true;
        }
        catch (SocketException) { return false; }
    }

    private static Socket Bind(int port, IPAddress address)
    {
        var socket = new Socket(address.AddressFamily, SocketType.Stream, ProtocolType.Tcp);
        try
        {
            socket.ExclusiveAddressUse = true;
            if (address.AddressFamily == AddressFamily.InterNetworkV6) socket.DualMode = false;
            socket.Bind(new IPEndPoint(address, port));
            return socket;
        }
        catch { socket.Dispose(); throw; }
    }

}
