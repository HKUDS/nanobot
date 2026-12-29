import Foundation
import NanobotModel
import Security

/// The password or this device's secret lives in the Keychain, readable only on this device after first unlock;
/// the address and client id are not secret and live in `UserDefaults`.
public struct KeychainCredentialStore: CredentialStore {
    private let service: String
    private static let addressKey = "gatewayURL"
    private static let clientKey = "clientId"

    public init(service: String = "wiki.nanobot.ios.gateway") {
        self.service = service
    }

    public var lastAddress: String? { UserDefaults.standard.string(forKey: Self.addressKey) }

    public var clientId: String {
        if let id = UserDefaults.standard.string(forKey: Self.clientKey) { return id }
        let id = "ios-\(UUID().uuidString.prefix(8).lowercased())"
        UserDefaults.standard.set(id, forKey: Self.clientKey)
        return id
    }

    public func load() -> SavedGateway? {
        guard let address = lastAddress, let url = URL(string: address) else { return nil }
        if let data = read(base(address, isDevice: true)), let device = try? JSONDecoder().decode(Device.self, from: data) {
            return SavedGateway(baseURL: url, credential: .device(id: device.id, secret: device.secret))
        }
        guard let data = read(base(address)), let password = String(data: data, encoding: .utf8) else { return nil }
        return SavedGateway(baseURL: url, credential: .password(password))
    }

    private struct Device: Codable { var id, secret: String }

    private func read(_ item: [String: Any]) -> Data? {
        var query = item
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: CFTypeRef?
        return SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess ? result as? Data : nil
    }

    public func save(_ gateway: SavedGateway) {
        let address = gateway.baseURL.absoluteString
        UserDefaults.standard.set(address, forKey: Self.addressKey)
        clear()
        var query: [String: Any]
        switch gateway.credential {
        case .password(let password):
            query = base(address)
            query[kSecValueData as String] = Data(password.utf8)
        case .device(let id, let secret):
            query = base(address, isDevice: true)
            query[kSecValueData as String] = try? JSONEncoder().encode(Device(id: id, secret: secret))
        }
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(query as CFDictionary, nil)
    }

    /// Forget how to sign in; keep the address so signing back in only needs the password.
    public func clear() {
        guard let address = lastAddress else { return }
        SecItemDelete(base(address) as CFDictionary)
        SecItemDelete(base(address, isDevice: true) as CFDictionary)
    }

    private func base(_ account: String, isDevice: Bool = false) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: isDevice ? service + ".device" : service,
            kSecAttrAccount as String: account,
        ]
    }
}
