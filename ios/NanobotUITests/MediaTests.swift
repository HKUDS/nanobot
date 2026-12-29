import XCTest

/// Images and files in a topic, against the demo gateway.
final class MediaTests: XCTestCase {
    private var app: XCUIApplication!

    @MainActor
    override func setUp() async throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchEnvironment = ["NANOBOT_DEMO": "1", "NANOBOT_DEMO_CHAT": "poster"]
        app.launchArguments = ["-nanobot.themeStyle", "default"]
        app.launch()
        XCTAssertTrue(app.buttons["Image, portrait.webp"].waitForExistence(timeout: 10))
    }

    /// Images sent together open together, one swipe apart, and close back into the topic.
    @MainActor
    func testImagesOpenFullScreenAndClose() {
        app.buttons["Image, portrait.webp"].tap()
        XCTAssertTrue(app.staticTexts["1 of 2"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.images["portrait.webp"].exists)
        XCTAssertTrue(app.buttons["Share"].waitForExistence(timeout: 3))
        attach("viewer")

        app.swipeLeft()
        XCTAssertTrue(app.staticTexts["2 of 2"].waitForExistence(timeout: 3))
        app.images["canopy.webp"].tap()
        XCTAssertTrue(app.buttons["Close"].waitForNonExistence(timeout: 3), "a tap clears the controls")
        app.images["canopy.webp"].tap()
        app.buttons["Close"].tap()
        XCTAssertTrue(app.staticTexts["2 of 2"].waitForNonExistence(timeout: 3))
        XCTAssertTrue(app.buttons["Image, canopy.webp"].isHittable, "the topic is where it was")
    }

    /// An image within an answer opens too, on its own, and a drag down closes it.
    @MainActor
    func testAnImageInTheTextOpensAlone() {
        app.scrollViews.firstMatch.swipeDown()
        app.buttons["Image, Evening ridges"].tap()
        XCTAssertTrue(app.images["Evening ridges"].waitForExistence(timeout: 3))
        XCTAssertFalse(app.staticTexts["1 of 1"].exists)
        let middle = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
        middle.press(forDuration: 0.05, thenDragTo: middle.withOffset(CGVector(dx: 0, dy: 400)))
        XCTAssertTrue(app.buttons["Close"].waitForNonExistence(timeout: 3))
    }

    @MainActor
    func testAFileOpensInQuickLookUnlessItIsGone() {
        let gone = app.buttons.matching(NSPredicate(format: "label CONTAINS 'first draft.key'")).firstMatch
        XCTAssertTrue(gone.exists)
        XCTAssertFalse(gone.isEnabled)
        app.buttons.matching(NSPredicate(format: "label CONTAINS 'agenda.pdf'")).firstMatch.tap()
        XCTAssertTrue(app.navigationBars["agenda"].waitForExistence(timeout: 8))
        XCTAssertTrue(app.staticTexts["Lantau, Saturday"].waitForExistence(timeout: 8), "the PDF's own text")
        attach("quick look")
    }

    @MainActor
    private func attach(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
