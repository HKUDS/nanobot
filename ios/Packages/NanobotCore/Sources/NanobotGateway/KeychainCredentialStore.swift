import Foundation
import NanobotModel
import Security

/// The password lives in the Keychain, readable only on this device after first unlock;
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
        var query = base(address)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data, let password = String(data: data, encoding: .utf8) else { return nil }
        return SavedGateway(baseURL: url, password: password)
    }

    public func save(_ gateway: SavedGateway) {
        let address = gateway.baseURL.absoluteString
        UserDefaults.standard.set(address, forKey: Self.addressKey)
        SecItemDelete(base(address) as CFDictionary)
        var query = base(address)
        query[kSecValueData as String] = Data(gateway.password.utf8)
        query[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(query as CFDictionary, nil)
    }

    /// Forget the password; keep the address so signing back in only needs the password.
    public func clear() {
        guard let address = lastAddress else { return }
        SecItemDelete(base(address) as CFDictionary)
    }

    private func base(_ account: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
    }
}
