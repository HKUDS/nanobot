import Foundation
import Testing
@testable import NanobotProtocol

@Suite struct PairingInvitationTests {
    /// Made by the gateway's own `encode_pairing_code`.
    private let code = "nbmp1.eyJ2IjoxLCJ1IjpbImh0dHA6Ly8xOTIuMTY4LjEuMjA6ODc2NSIsImh0dHBzOi8vc3R1ZGlvLmV4YW1wbGUudHMubmV0Il0sInQiOiJ0b2tfYWJjZGVmZ2hpamtsbW5vcCIsIm4iOiJCw7xyby1NYWMg8J-QiCIsImciOiJndy0xIiwiZSI6MTc5ODQ2MDAwMH0"

    @Test func readsTheGatewaysLinkAndItsBareCode() throws {
        let invitation = try #require(PairingInvitation("nanobot://pair?code=\(code)"))
        #expect(invitation == PairingInvitation(code))
        #expect(invitation.token == "tok_abcdefghijklmnop")
        #expect(invitation.gatewayName == "Büro-Mac 🐈")
        // The address that encrypts, wherever the gateway lists it.
        #expect(invitation.address.absoluteString == "https://studio.example.ts.net")
    }

    @Test func takesAPlainAddressIfThatIsAllThereIs() throws {
        let payload = Data(#"{"v":1,"u":["http://192.168.1.20:8765"],"t":"token"}"#.utf8).base64EncodedString()
        let invitation = try #require(PairingInvitation("nbmp1." + payload.replacing("=", with: "")))
        #expect(invitation.address.absoluteString == "http://192.168.1.20:8765")
    }

    @Test func readsACodeATerminalWrapped() {
        let wrapped = code.prefix(60) + "\n  " + code.dropFirst(60) + "\n"
        #expect(PairingInvitation(String(wrapped)) == PairingInvitation(code))
    }

    @Test func expiresWhenTheGatewaySays() throws {
        let invitation = try #require(PairingInvitation(code))
        #expect(!invitation.isExpired(at: Date(timeIntervalSince1970: 1_798_459_999)))
        #expect(invitation.isExpired(at: Date(timeIntervalSince1970: 1_798_460_000)))
    }

    @Test(arguments: [
        "", "https://example.com", "nanobot://pair", "nanobot://other?code=x", "nbmp1.", "nbmp1.!!!", "nbmp2.e30", "WIFI:S:home;;",
    ])
    func refusesAnythingElse(_ text: String) { #expect(PairingInvitation(text) == nil) }

    @Test(arguments: [
        #"{"v":2,"u":["https://a.test"],"t":"token"}"#,
        #"{"v":1,"u":[],"t":"token"}"#,
        #"{"v":1,"u":["https://a.test"],"t":""}"#,
        #"{"v":1,"u":["file:///etc/hosts","javascript:alert(1)","https://user@a.test"],"t":"token"}"#,
    ])
    func refusesAnInvitationItCannotUse(_ payload: String) {
        #expect(PairingInvitation("nbmp1." + Data(payload.utf8).base64EncodedString()) == nil)
    }
}
