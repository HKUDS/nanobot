import XCTest

/// Answering a turn that broke off, against the demo gateway.
final class InterruptionTests: XCTestCase {
    private var app: XCUIApplication!

    @MainActor
    override func setUp() async throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchEnvironment = ["NANOBOT_DEMO": "1"]
        app.launchArguments = ["-nanobot.themeStyle", "default"]
        app.launch()
        let topic = app.staticTexts["Draft release notes for 0.5.1"].firstMatch
        XCTAssertTrue(topic.waitForExistence(timeout: 10))
        XCTAssertTrue(app.staticTexts["Waiting"].exists)
        topic.tap()
        XCTAssertTrue(app.staticTexts["Model provider service error"].waitForExistence(timeout: 5))
    }

    @MainActor
    func testContinuingCarriesTheTurnOn() {
        attach("asks")
        app.buttons["Details"].tap()
        XCTAssertTrue(app.staticTexts["529 Overloaded. Please try again in a few minutes."].waitForExistence(timeout: 3))
        attach("details")
        for name in ["Hide Details", "Dismiss", "Continue"] {
            XCTAssertGreaterThanOrEqual(app.buttons[name].frame.height, 43.5, name)
        }
        app.buttons["Continue"].tap()
        XCTAssertTrue(app.buttons["Continue"].waitForNonExistence(timeout: 3), "asks no more")
        XCTAssertTrue(app.buttons["Stop"].waitForExistence(timeout: 5), "the turn runs")
        XCTAssertTrue(app.buttons["Stop"].waitForNonExistence(timeout: 30))
        attach("carried on")
        goBack()
    }

    @MainActor
    func testDismissingLeavesItAtThat() {
        app.buttons["Dismiss"].tap()
        XCTAssertTrue(app.buttons["Dismiss"].waitForNonExistence(timeout: 3))
        XCTAssertFalse(app.buttons["Stop"].exists)
        goBack()
    }

    @MainActor
    private func goBack() {
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.buttons["Topic actions for Draft release notes for 0.5.1"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.staticTexts["Waiting"].exists, "the list says so too")
    }

    @MainActor
    private func attach(_ name: String) {
        sleep(1)
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
