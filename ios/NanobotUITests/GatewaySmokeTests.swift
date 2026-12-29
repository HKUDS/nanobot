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

    @MainActor
    private func attach(_ app: XCUIApplication, _ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
