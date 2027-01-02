import XCTest

/// What shows while the gateway's answer is on its way, against a demo gateway that takes seconds.
final class LoadingTests: XCTestCase {
    private var app: XCUIApplication!

    @MainActor
    private func open(_ environment: [String: String], style: String = "default") {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchEnvironment = environment.merging(["NANOBOT_DEMO": "1"]) { $1 }
        app.launchArguments = ["-nanobot.themeStyle", style]
        app.launch()
    }

    @MainActor
    func testAFirstVisitShowsThatSomethingIsComing() {
        open(["NANOBOT_DEMO_SLOW": "4"])
        XCTAssertTrue(element("Loading topics").waitForExistence(timeout: 3))
        attach("topics loading")
        let topic = app.staticTexts["Speed up the WebUI test suite"].firstMatch
        XCTAssertTrue(topic.waitForExistence(timeout: 8))
        XCTAssertFalse(element("Loading topics").exists)

        topic.tap()
        XCTAssertTrue(element("Loading messages").waitForExistence(timeout: 3))
        attach("messages loading")
        XCTAssertTrue(answer.waitForExistence(timeout: 8))
        XCTAssertFalse(element("Loading messages").exists)
    }

    @MainActor
    func testTheNextVisitOpensOnWhatWasSaved() {
        open(["NANOBOT_DEMO_SLOW": "8", "NANOBOT_DEMO_SAVED": "1"])
        let topic = app.staticTexts["Speed up the WebUI test suite"].firstMatch
        XCTAssertTrue(topic.waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["Updating…"].waitForExistence(timeout: 3))
        attach("topics updating")

        topic.tap()
        XCTAssertTrue(answer.waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["Updating…"].waitForExistence(timeout: 3))
        attach("messages updating")
        let place = answer.frame
        XCTAssertTrue(app.staticTexts["Updating…"].waitForNonExistence(timeout: 12))
        XCTAssertEqual(answer.frame.minY, place.minY, accuracy: 1.5, "the text stays where it was")
        attach("messages updated")
    }

    /// A topic just started has nothing on its way.
    @MainActor
    func testANewTopicIsReadyAtOnce() {
        open(["NANOBOT_DEMO_SLOW": "4", "NANOBOT_DEMO_SAVED": "1"])
        XCTAssertTrue(app.buttons["New topic"].firstMatch.waitForExistence(timeout: 3))
        app.buttons["New topic"].firstMatch.tap()
        XCTAssertTrue(app.staticTexts["What should we work on?"].waitForExistence(timeout: 3))
    }

    /// The topic can be deleted in the WebUI while it's open here.
    @MainActor
    func testATopicDeletedElsewhereStaysReadableAndItsDraftMovesOn() {
        open(["NANOBOT_DEMO_DELETE": "6", "NANOBOT_DEMO_CHAT": "tests"])
        XCTAssertTrue(answer.waitForExistence(timeout: 5))
        let composer = app.descendants(matching: .any)["composer"]
        composer.tap()
        composer.typeText("One more thing")
        XCTAssertTrue(app.staticTexts["This topic was deleted on another device"].waitForExistence(timeout: 12))
        XCTAssertFalse(composer.exists)
        XCTAssertTrue(answer.exists)
        XCTAssertTrue(app.navigationBars["Speed up the WebUI test suite"].exists)
        attach("deleted elsewhere")
        app.buttons["Continue in a New Topic"].tap()
        XCTAssertTrue(app.staticTexts["What should we work on?"].waitForExistence(timeout: 5))
        XCTAssertEqual(composer.value as? String, "One more thing")
        attach("draft moved on")
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.staticTexts["Morning briefing"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Speed up the WebUI test suite"].exists)
    }

    @MainActor
    private var answer: XCUIElement {
        app.scrollViews["transcript"].staticTexts.matching(NSPredicate(format: "label CONTAINS 'Most of what'")).firstMatch
    }

    @MainActor
    private func element(_ label: String) -> XCUIElement {
        app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
    }

    @MainActor
    private func attach(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
