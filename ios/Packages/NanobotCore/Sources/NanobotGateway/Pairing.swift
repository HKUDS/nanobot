import Foundation
import NanobotModel
import NanobotProtocol

/// Trades an invitation for a credential of this device's own, so the gateway's password never leaves it.
enum Pairing {
    /// The gateway answers only once its owner has allowed this device, which it lets them do for 45 seconds.
    /// `onAsked` is called when that wait begins. Giving up earlier uses up the invitation.
    static func redeem(
        _ invitation: PairingInvitation, deviceName: String, model: String, session: URLSession,
        onAsked: @Sendable () async -> Void
    ) async throws -> SavedGateway {
        guard !invitation.isExpired() else { throw GatewayError.rejected("This code has expired. Show a new one and scan it.") }
        // Asked first, with less patience: whether anything answers there shouldn't take as long as its owner may.
        guard await isReachable(invitation.address, session: session),
              let baseURL = GatewayEndpoint.baseURL(from: invitation.address.absoluteString) else {
            throw GatewayError.rejected("Can't reach that gateway from here. Join the network it's on, or connect Tailscale.")
        }
        await onAsked()
        struct Body: Encodable { var pair_token, device_name, platform, model: String }
        var request = URLRequest(url: baseURL.appending(path: "api/mobile/pair/redeem"), timeoutInterval: 60)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(
            Body(pair_token: invitation.token, device_name: deviceName, platform: "ios", model: model))
        let data: Data, response: URLResponse
        do {
            (data, response) = try await session.data(for: request, delegate: SameHostRedirects.shared)
        } catch let error as URLError where error.code != .cancelled {
            throw GatewayError.rejected("The connection dropped before this device was allowed in. Show a new code and scan it.")
        }
        guard let status = (response as? HTTPURLResponse)?.statusCode else { throw GatewayError.invalidResponse("not HTTP") }
        return SavedGateway(baseURL: baseURL, credential: try credential(from: data, status: status))
    }

    static func credential(from data: Data, status: Int) throws -> GatewayCredential {
        struct Payload: Decodable { var deviceId, deviceSecret: String }
        switch status {
        case 200..<300:
            guard let payload = try? Wire.decoder.decode(Payload.self, from: data),
                  !payload.deviceId.isEmpty, !payload.deviceSecret.isEmpty else { throw GatewayError.invalidResponse("pairing") }
            return .device(id: payload.deviceId, secret: payload.deviceSecret)
        // The gateway doesn't say which.
        case 401: throw GatewayError.rejected(
            "This code has expired, was already used, or wasn't allowed on your computer. Show a new one and scan it.")
        case 403: throw GatewayError.rejected("This gateway only pairs devices over HTTPS, or directly on your local network.")
        case 404, 405, 426: throw GatewayError.rejected("This gateway can't pair devices yet. Update nanobot, or use its address and password.")
        case 409: throw GatewayError.rejected("The gateway has too many paired devices. Remove one in its settings.")
        case 429: throw GatewayError.rejected("Too many tries. Wait a few minutes, then scan a new code.")
        default: throw GatewayError.http(status)
        }
    }

    private static func isReachable(_ address: URL, session: URLSession) async -> Bool {
        let request = URLRequest(url: address.appending(path: "webui/bootstrap"), timeoutInterval: 6)
        return (try? await session.data(for: request, delegate: SameHostRedirects.shared))?.1 is HTTPURLResponse
    }
}
