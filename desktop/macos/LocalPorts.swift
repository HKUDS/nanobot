import Darwin

/// Bind probes detect any listener, including non-HTTP services and HTTP 500s.
/// They are not a reservation: the gateway still owns the final bind and startup check.
enum LocalPorts {
    static func available(_ port: Int) -> Bool {
        guard let ipv4 = bindSocket(port, ipv6: false) else { return false }
        defer { Darwin.close(ipv4) }
        guard let ipv6 = bindSocket(port, ipv6: true) else { return false }
        Darwin.close(ipv6)
        return true
    }

    private static func bindSocket(_ port: Int, ipv6: Bool) -> Int32? {
        let fd = Darwin.socket(ipv6 ? AF_INET6 : AF_INET, SOCK_STREAM, 0)
        guard fd >= 0 else { return nil }
        // Match the gateway's POSIX listener: recently closed connections in
        // TIME_WAIT are not another running service. Never enable SO_REUSEPORT.
        var reuse: Int32 = 1
        guard setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &reuse,
                         socklen_t(MemoryLayout.size(ofValue: reuse))) == 0 else {
            Darwin.close(fd)
            return nil
        }
        let result: Int32
        if ipv6 {
            var only: Int32 = 1
            setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &only, socklen_t(MemoryLayout.size(ofValue: only)))
            var address = sockaddr_in6()
            address.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
            address.sin6_family = sa_family_t(AF_INET6)
            address.sin6_port = UInt16(port).bigEndian
            address.sin6_addr = in6addr_loopback
            result = withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in6>.size))
                }
            }
        } else {
            var address = sockaddr_in()
            address.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            address.sin_family = sa_family_t(AF_INET)
            address.sin_port = UInt16(port).bigEndian
            address.sin_addr.s_addr = inet_addr("127.0.0.1")
            result = withUnsafePointer(to: &address) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
        }
        guard result == 0, Darwin.listen(fd, 1) == 0 else { Darwin.close(fd); return nil }
        return fd
    }
}
