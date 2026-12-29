import XCTest

/// Looking around without a gateway, as Apple's reviewers and new users do.
@MainActor
final class DemoTests: XCTestCase {
    func testTheDemoOpensFromTheSignInScreenAndCanBeLeft() {
        continueAfterFailure = false
        let app = XCUIApplication()
        #if DEBUG
        // Never the saved sign-in of whoever runs this.
        app.launchEnvironment["NANOBOT_DEMO"] = "signed-out"
        #endif
        app.launch()
        XCTAssert(app.buttons["Try the demo"].waitForExistence(timeout: 10))
        attach(app, "sign in")
        app.buttons["Try the demo"].tap()
        XCTAssert(app.staticTexts["Flaky websocket reconnect test"].waitForExistence(timeout: 10))
        attach(app, "topics")

        app.staticTexts["SQLite or DuckDB for gateway logs?"].firstMatch.tap()
        XCTAssert(app.staticTexts.containing(NSPredicate(format: "label CONTAINS 'wins on scans'")).firstMatch.waitForExistence(timeout: 10))
        attach(app, "topic")
        app.navigationBars.buttons.firstMatch.tap()

        app.buttons["nanobot settings"].tap()
        let leave = app.buttons["Leave Demo"]
        XCTAssert(app.staticTexts["Demo"].waitForExistence(timeout: 5))
        while !leave.isHittable { app.swipeUp() }
        attach(app, "settings")
        leave.tap()
        XCTAssert(app.buttons["Scan QR Code"].waitForExistence(timeout: 10))
    }

    private func attach(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
