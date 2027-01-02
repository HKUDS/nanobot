import XCTest

/// Starting a topic from the home screen, against the demo gateway.
final class NewTopicTests: XCTestCase {
    private var app: XCUIApplication!
    private var composer: XCUIElement { app.descendants(matching: .any)["new topic composer"] }

    @MainActor
    private func launch(style: String = "default") {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchEnvironment = ["NANOBOT_DEMO": "1"]
        app.launchArguments = ["-nanobot.themeStyle", style]
        app.launch()
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
    }

    @MainActor
    func testAMessageFromHomeStartsATopicAndOpensIt() {
        launch(style: "sunset")
        app.buttons["model"].tap()
        app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'deepseek-flash'")).firstMatch.tap()
        let top = app.staticTexts["Active"].frame.minY
        composer.tap()
        composer.typeText("What's new today?")
        attach("typing")
        XCTAssertEqual(app.staticTexts["Active"].frame.minY, top, accuracy: 1, "the keyboard doesn't move the topics")
        app.buttons["Send"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["composer"].waitForExistence(timeout: 5), "the topic opens")
        XCTAssertTrue(app.staticTexts["What's new today?"].firstMatch.waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Stop"].waitForExistence(timeout: 5), "and its turn runs")
        XCTAssertEqual(app.buttons["model"].value as? String, "deepseek-flash")
        attach("topic")
        XCTAssertTrue(app.buttons["Stop"].waitForNonExistence(timeout: 30))
        let transcript = app.scrollViews["transcript"]
        XCTAssertEqual(transcript.staticTexts.matching(NSPredicate(format: "label == %@", "What's new today?")).count, 1)
        XCTAssertTrue(app.buttons["Topic actions for What's new today?"].waitForExistence(timeout: 5) || !isBesideTheList)
        guard !isBesideTheList else { return }

        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.buttons["Topic actions for What's new today?"].waitForExistence(timeout: 5))
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        XCTAssertFalse(app.buttons["Send"].isEnabled, "nothing is left in it")
        XCTAssertEqual(app.buttons["model"].value as? String, "sonnet", "the next one follows the gateway")
    }

    /// On an iPad a topic opens beside the list, in this composer's place, so there's nothing to go back to.
    @MainActor
    private var isBesideTheList: Bool { UIDevice.current.userInterfaceIdiom == .pad }

    /// Covering the home screen while its keyboard is up must not leave the composer under the next one.
    @MainActor
    func testTheComposerStaysAboveTheKeyboardAfterATopic() throws {
        try XCTSkipIf(isBesideTheList, "No topic covers the list on an iPad")
        launch()
        composer.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        app.staticTexts["Draft release notes for 0.5.1"].firstMatch.tap()
        goBackAndType("one")
        app.buttons["Send"].tap()
        goBackAndType("two")
    }

    @MainActor
    private func goBackAndType(_ text: String) {
        XCTAssertTrue(app.descendants(matching: .any)["composer"].waitForExistence(timeout: 5), "a topic opens")
        sleep(1)
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 5))
        composer.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5))
        composer.typeText(text)
        sleep(1)
        XCTAssertLessThanOrEqual(app.buttons["Send"].frame.maxY, app.keyboards.firstMatch.frame.minY)
    }

    @MainActor
    func testAProjectsTabStartsTheTopicThere() {
        launch()
        app.buttons["nanobot"].tap()
        XCTAssertTrue(app.staticTexts["Start a topic in nanobot"].waitForExistence(timeout: 3)
            || composer.placeholderValue == "Start a topic in nanobot")
        composer.tap()
        composer.typeText("Tidy the docs")
        app.buttons["Send"].tap()
        XCTAssertTrue(app.descendants(matching: .any)["composer"].waitForExistence(timeout: 5))
        app.navigationBars.buttons.element(boundBy: 0).tap()
        XCTAssertTrue(app.buttons["Topic actions for Tidy the docs"].waitForExistence(timeout: 5), "listed in the project on show")
    }

    @MainActor
    func testTheComposerMakesWayForSelectingSearchingAndTheArchive() throws {
        try XCTSkipIf(isBesideTheList, "The composer isn't in the list on an iPad")
        launch()
        composer.tap()
        composer.typeText("Later")
        app.buttons["Select: Morning briefing"].tap()
        XCTAssertTrue(app.staticTexts["1 selected"].waitForExistence(timeout: 3))
        XCTAssertTrue(composer.waitForNonExistence(timeout: 3))
        app.buttons["Clear selection"].tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 3))
        XCTAssertEqual(composer.value as? String, "Later", "the draft is kept")

        app.buttons["More"].tap()
        app.buttons["Search"].tap()
        XCTAssertTrue(composer.waitForNonExistence(timeout: 3))
        app.buttons["Cancel"].tap()
        XCTAssertTrue(composer.waitForExistence(timeout: 3))

        app.buttons["More actions"].tap()
        app.buttons["Archived"].tap()
        XCTAssertTrue(composer.waitForNonExistence(timeout: 3))
    }

    @MainActor
    func testTheCatOpensSettings() {
        launch()
        let cat = app.buttons["nanobot settings"]
        XCTAssertGreaterThanOrEqual(cat.frame.width, 43.5)
        XCTAssertEqual(cat.frame.width, cat.frame.height, accuracy: 0.5, "round")
        cat.tap()
        XCTAssertTrue(app.navigationBars["Settings"].waitForExistence(timeout: 3))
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
