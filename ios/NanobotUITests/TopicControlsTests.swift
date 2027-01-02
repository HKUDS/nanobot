import XCTest

/// The composer's buttons for a topic's model, thinking, access and context, against the demo gateway.
final class TopicControlsTests: XCTestCase {
    private var app: XCUIApplication!

    @MainActor
    private func open(_ topic: String) {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchEnvironment = ["NANOBOT_DEMO": "1", "NANOBOT_DEMO_CHAT": topic]
        app.launchArguments = ["-nanobot.themeStyle", "default"]
        app.launch()
        XCTAssertTrue(app.buttons["model"].waitForExistence(timeout: 10))
    }

    @MainActor
    func testPicksAModelAndHowMuchItThinks() {
        open("tests")
        waitFor(app.buttons["model"], toShow: "deepseek-flash")
        waitFor(app.buttons["thinking"], toShow: "Deep")
        app.buttons["model"].tap()
        attach("model")
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'sonnet'")).firstMatch.tap()
        waitFor(app.buttons["model"], toShow: "sonnet")
        waitFor(app.buttons["thinking"], toShow: "Balanced")

        app.buttons["thinking"].tap()
        attach("thinking")
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Maximum'")).firstMatch.tap()
        waitFor(app.buttons["thinking"], toShow: "Maximum")
        let composer = app.descendants(matching: .any)["composer"]
        composer.tap()
        composer.typeText("Use the new model")
        attach("typing")
        app.buttons["Send"].tap()
        XCTAssertTrue(app.buttons["Stop"].waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Stop"].waitForNonExistence(timeout: 30))
        waitFor(app.buttons["thinking"], toShow: "Maximum")
        waitFor(app.buttons["context"], toShow: "77%")

        // Some models have nothing to set.
        app.buttons["model"].tap()
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'local'")).firstMatch.tap()
        XCTAssertTrue(app.buttons["thinking"].waitForNonExistence(timeout: 5))
    }

    @MainActor
    func testChangesAccessAndShowsTheContext() {
        open("tests")
        waitFor(app.buttons["access"], toShow: "Full access")
        app.buttons["access"].tap()
        attach("access")
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Workspace only'")).firstMatch.tap()
        waitFor(app.buttons["access"], toShow: "Workspace only")

        waitFor(app.buttons["context"], toShow: "34%")
        app.buttons["context"].tap()
        // The digits are grouped as the device's region does it.
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label MATCHES '.*43.210 of 128.000 tokens'"))
            .firstMatch.waitForExistence(timeout: 5))
        attach("context")
    }

    @MainActor
    func testAccessWaitsForTheTurnToEnd() {
        open("flaky")
        XCTAssertTrue(app.buttons["Stop"].waitForExistence(timeout: 5))
        app.buttons["access"].tap()
        XCTAssertTrue(app.buttons["Can change once nanobot has finished"].waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Full access'")).firstMatch.isEnabled)
        attach("running")
    }

    /// Every button is a finger tall, none of them overlap, and they keep clear of the screen's edge.
    @MainActor
    func testButtonsAreLargeEnoughToTap() {
        open("tests")
        waitFor(app.buttons["context"], toShow: "34%")
        let row = ["Add photos or files", "access", "context", "model", "thinking", "Send"].map { app.buttons[$0].frame }
        for frame in row {
            XCTAssertGreaterThanOrEqual(frame.height, 43.5)
            XCTAssertGreaterThanOrEqual(frame.width, 39.5)
        }
        for (left, right) in zip(row, row.dropFirst()) { XCTAssertLessThanOrEqual(left.maxX, right.minX + 0.5) }
        guard UIDevice.current.userInterfaceIdiom == .phone else { return }
        let edge = app.windows.firstMatch.frame.maxY
        XCTAssertGreaterThanOrEqual(edge - row[0].maxY, 56, "well above the home indicator")
    }

    @MainActor
    private func waitFor(_ button: XCUIElement, toShow value: String) {
        let shown = expectation(for: NSPredicate(format: "value == %@", value), evaluatedWith: button)
        XCTAssertEqual(XCTWaiter.wait(for: [shown], timeout: 10), .completed, "\(button.value ?? "nothing") instead of \(value)")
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
