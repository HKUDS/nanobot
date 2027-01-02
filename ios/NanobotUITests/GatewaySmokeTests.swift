import XCTest

/// Drives the app against a running gateway, so it is skipped unless one is configured:
///
///     TEST_RUNNER_NANOBOT_GATEWAY_URL=http://127.0.0.1:8765 \
///     TEST_RUNNER_NANOBOT_GATEWAY_PASSWORD=<tokenIssueSecret> \
///     xcodebuild test -project Nanobot.xcodeproj -scheme Nanobot -destination 'platform=iOS Simulator,name=iPhone 18 Pro'
///
/// Each run starts one topic on that gateway and sends one short prompt to its configured model.
final class GatewaySmokeTests: XCTestCase {
    @MainActor
    func testNewChatRoundTrip() throws {
        let environment = ProcessInfo.processInfo.environment
        guard let url = environment["NANOBOT_GATEWAY_URL"], let password = environment["NANOBOT_GATEWAY_PASSWORD"] else {
            throw XCTSkip("Set NANOBOT_GATEWAY_URL and NANOBOT_GATEWAY_PASSWORD to run against a gateway")
        }
        let app = XCUIApplication()
        app.launchEnvironment = ["NANOBOT_GATEWAY_URL": url, "NANOBOT_GATEWAY_PASSWORD": password]
        app.launch()

        let newChat = app.buttons["New topic"]
        XCTAssertTrue(newChat.waitForExistence(timeout: 15))
        wait(for: [expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: newChat)], timeout: 15)
        // Every listed topic has one actions menu. Count them once the list has loaded.
        let topics = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Topic actions for'"))
        let loaded = NSPredicate { _, _ in topics.count > 0 || app.staticTexts["No active sessions"].exists }
        wait(for: [expectation(for: loaded, evaluatedWith: nil)], timeout: 15)
        let before = topics.count
        attach(app, "topics")
        newChat.tap()

        let composer = app.descendants(matching: .any)["composer"]
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        let prompt = "iOS smoke test: reply with the single word pong."
        composer.tap()
        composer.typeText(prompt)
        app.buttons["Send"].tap()
        XCTAssertTrue(app.staticTexts[prompt].waitForExistence(timeout: 10))

        // Either an answer or the gateway's failure notice ends the turn. "Working…" hides once the
        // answer streams; Stop turns back into Send only when the turn has ended.
        let working = app.staticTexts["Working…"]
        wait(for: [expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: working)], timeout: 180)
        let stop = app.buttons["Stop"]
        wait(for: [expectation(for: NSPredicate(format: "exists == false"), evaluatedWith: stop)], timeout: 60)
        attach(app, "chat")

        app.navigationBars.buttons.element(boundBy: 0).tap()
        // The gateway's model titles the topic, in any language, so look for one more topic, not a title.
        let listed = NSPredicate { _, _ in topics.count == before + 1 }
        wait(for: [expectation(for: listed, evaluatedWith: nil)], timeout: 15)
    }

    /// Uses up a fresh code: `TEST_RUNNER_NANOBOT_PAIR_LINK="nanobot://pair?code=…"`. Someone has to choose Allow
    /// on the gateway's side within 45 seconds. Signs out at the end, so
    /// `nanobot mobile devices` shows no more devices than before.
    @MainActor
    func testPairingOutlivesARelaunch() throws {
        guard let link = ProcessInfo.processInfo.environment["NANOBOT_PAIR_LINK"].flatMap(URL.init(string:)) else {
            throw XCTSkip("Set NANOBOT_PAIR_LINK to a code the gateway just made")
        }
        let app = XCUIApplication()
        app.launch()
        XCTAssertTrue(app.buttons["Scan QR Code"].waitForExistence(timeout: 15), "Sign out first")
        XCUIDevice.shared.system.open(link)
        let ask = XCUIApplication(bundleIdentifier: "com.apple.springboard").buttons["Open"]
        if ask.waitForExistence(timeout: 3) { ask.tap() }
        let connect = app.alerts.buttons["Connect"]
        XCTAssertTrue(connect.waitForExistence(timeout: 10))
        connect.tap()
        let newChat = app.buttons["New topic"]
        XCTAssertTrue(newChat.waitForExistence(timeout: 60))
        attach(app, "paired")

        app.terminate()
        app.launch()
        XCTAssertTrue(newChat.waitForExistence(timeout: 15))
        wait(for: [expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: newChat)], timeout: 15)

        app.buttons["nanobot settings"].tap()
        let signOut = app.buttons["Sign Out"]
        while !signOut.isHittable { app.swipeUp() }
        signOut.tap()
        app.sheets.buttons["Sign Out"].firstMatch.tap()
        XCTAssertTrue(app.buttons["Scan QR Code"].waitForExistence(timeout: 10))
    }

    @MainActor
    private func attach(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
