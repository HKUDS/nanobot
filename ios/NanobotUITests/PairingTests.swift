import XCTest

/// Signing in with the gateway's code. The simulator has no camera, so these open the link the code holds.
@MainActor
final class PairingTests: XCTestCase {
    private var app: XCUIApplication!

    override func setUp() async throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchEnvironment["NANOBOT_DEMO"] = "signed-out"
        app.launch()
    }

    private func open(_ payload: String) throws {
        let code = Data(payload.utf8).base64EncodedString().replacingOccurrences(of: "=", with: "")
        XCUIDevice.shared.system.open(try XCTUnwrap(URL(string: "nanobot://pair?code=nbmp1.\(code)")))
        // iOS asks first when the link comes from outside.
        let ask = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if ask.waitForExistence(timeout: 3) { ask.tap() }
    }

    func testALinkSignsInOnlyAfterAYes() throws {
        XCTAssert(app.buttons["Scan QR Code"].waitForExistence(timeout: 10))
        try open(#"{"v":1,"u":["https://studio.test"],"t":"token","n":"Studio Mac"}"#)
        let alert = app.alerts["Connect to Studio Mac?"]
        XCTAssert(alert.waitForExistence(timeout: 10))
        XCTAssert(alert.staticTexts.containing(NSPredicate(format: "label CONTAINS 'studio.test'")).firstMatch.exists)
        attach("link")
        alert.buttons["Cancel"].tap()
        XCTAssert(app.buttons["Scan QR Code"].isHittable)

        try open(#"{"v":1,"u":["https://studio.test"],"t":"token","n":"Studio Mac"}"#)
        XCTAssert(alert.waitForExistence(timeout: 10))
        alert.buttons["Connect"].tap()
        XCTAssert(app.staticTexts["Choose Allow on your computer to let this device in."].waitForExistence(timeout: 3))
        XCTAssert(app.buttons["Cancel"].exists)
        attach("waiting")
        XCTAssert(app.textFields["new topic composer"].waitForExistence(timeout: 10) || app.textViews["new topic composer"].exists)
    }

    func testTheAddressAndPasswordAreStillThere() {
        let other = app.buttons["Use address and password"]
        XCTAssert(other.waitForExistence(timeout: 10))
        other.tap()
        let address = app.textFields["Gateway address"]
        XCTAssert(address.waitForExistence(timeout: 5))
        attach("form")
        address.tap()
        address.typeText("studio.test\n")
        app.secureTextFields["Password"].typeText("secret\n")
        XCTAssert(app.descendants(matching: .any)["new topic composer"].waitForExistence(timeout: 10))
    }

    func testTheScannerTakesACopiedCodeWithoutACamera() {
        app.buttons["Scan QR Code"].tap()
        XCTAssert(app.staticTexts["No camera to scan with"].waitForExistence(timeout: 10))
        XCTAssert(app.buttons["Paste"].exists)
        attach("scanner")
    }

    private func attach(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
