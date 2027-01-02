import XCTest

/// The topic list against the demo gateway: no server needed.
final class TopicListTests: XCTestCase {
    private var app: XCUIApplication!

    @MainActor
    override func setUp() async throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchEnvironment = ["NANOBOT_DEMO": "1"]
        // Whatever style was chosen on this device, tests start in the default one.
        app.launchArguments = ["-nanobot.themeStyle", "default"]
        app.launch()
        XCTAssertTrue(app.buttons["Topic actions for Morning briefing"].waitForExistence(timeout: 10))
    }

    @MainActor
    func testGroupsTopicsByProjectWithLiveOnesFirst() {
        for tab in ["All", "Topics", "nanobot"] { XCTAssertTrue(app.buttons[tab].exists, "tab \(tab)") }
        XCTAssertTrue(app.staticTexts["Active"].exists)
        XCTAssertTrue(app.buttons["Active topics: 2"].exists)
        attach("overview")

        app.buttons["nanobot"].tap()
        XCTAssertTrue(app.staticTexts["Flaky websocket reconnect test"].waitForExistence(timeout: 2))
        XCTAssertFalse(app.staticTexts["Morning briefing"].exists, "other projects leave the list")
    }

    @MainActor
    func testRowMenuArchivesAndTheArchiveRestores() {
        app.buttons["Topic actions for Morning briefing"].tap()
        for item in ["Select", "Rename", "Unpin", "Archive", "Delete"] {
            XCTAssertTrue(app.buttons[item].waitForExistence(timeout: 2), "menu item \(item)")
        }
        attach("row menu")
        app.buttons["Archive"].tap()
        XCTAssertTrue(app.staticTexts["Morning briefing"].waitForNonExistence(timeout: 3))

        app.buttons["More actions"].tap()
        app.buttons["Archived"].tap()
        XCTAssertTrue(app.staticTexts["Morning briefing"].waitForExistence(timeout: 3))
        XCTAssertTrue(app.staticTexts["Weekend hike on Lantau"].exists)
        attach("archive")
        app.buttons["Restore Morning briefing"].tap()
        XCTAssertTrue(app.staticTexts["Morning briefing"].waitForNonExistence(timeout: 3))

        app.buttons["More actions"].tap()
        app.buttons["Active"].tap()
        XCTAssertTrue(app.staticTexts["Morning briefing"].waitForExistence(timeout: 3), "restored to the list")
    }

    /// On a phone iOS cancels the tasks of every topic's screen but the first, while it's coming in.
    @MainActor
    func testTopicsOpenOneAfterAnother() {
        for (title, text) in [("Morning briefing", "Good morning."), ("Speed up the WebUI test suite", "Most of what"),
                              ("Flaky websocket reconnect test", "The websocket reconnect test")] {
            app.staticTexts[title].firstMatch.tap()
            let shown = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", text)).firstMatch
            XCTAssertTrue(shown.waitForExistence(timeout: 5), "\(title) opens")
            app.navigationBars.buttons.element(boundBy: 0).tap()
            XCTAssertTrue(app.staticTexts["Morning briefing"].firstMatch.waitForExistence(timeout: 5))
        }
    }

    @MainActor
    func testRenameShowsTheNewTitle() {
        app.buttons["Topic actions for SQLite or DuckDB for gateway logs?"].tap()
        app.buttons["Rename"].tap()
        let field = app.alerts.textFields.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 2))
        field.clearText()
        field.typeText("Log storage")
        app.alerts.buttons["Save"].tap()
        XCTAssertTrue(app.staticTexts["Log storage"].waitForExistence(timeout: 3))
    }

    @MainActor
    func testSelectionBarActsOnPickedTopics() {
        app.buttons["Select: SQLite or DuckDB for gateway logs?"].tap()
        XCTAssertTrue(app.staticTexts["1 selected"].waitForExistence(timeout: 2))
        app.staticTexts["Speed up the WebUI test suite"].tap()
        XCTAssertTrue(app.staticTexts["2 selected"].waitForExistence(timeout: 2), "a tap picks while picking")
        attach("selection")
        app.buttons["Archive"].tap()
        XCTAssertTrue(app.staticTexts["Speed up the WebUI test suite"].waitForNonExistence(timeout: 3))
        XCTAssertFalse(app.staticTexts["1 selected"].exists)
    }

    @MainActor
    func testSelectingOverASceneKeepsTheRowsInPlace() {
        app.launchArguments = ["-nanobot.themeStyle", "sunset"]
        app.launch()
        let row = app.staticTexts["SQLite or DuckDB for gateway logs?"]
        XCTAssertTrue(row.waitForExistence(timeout: 10))
        let top = row.frame.minY
        app.buttons["Select: SQLite or DuckDB for gateway logs?"].tap()
        XCTAssertTrue(app.staticTexts["1 selected"].waitForExistence(timeout: 2))
        XCTAssertEqual(row.frame.minY, top, accuracy: 1, "the next tap lands on the row it aimed at")
    }

    @MainActor
    func testChosenStylePaintsTheAppAndStaysAfterRelaunch() {
        // The launch argument would hide the choice this test saves.
        app.launchArguments = []
        app.launch()
        XCTAssertTrue(app.buttons["Topic actions for Morning briefing"].waitForExistence(timeout: 10))
        for style in ["Paper", "Sunset"] {
            choose(style)
            attach("\(style) topics")
            // Over a scene the list starts further down, so its end is behind the composer until it's scrolled up.
            app.swipeUp()
            app.staticTexts["Speed up the WebUI test suite"].tap()
            XCTAssertTrue(app.descendants(matching: .any)["composer"].waitForExistence(timeout: 5))
            attach("\(style) topic")
            app.navigationBars.buttons.element(boundBy: 0).tap()
            XCTAssertTrue(app.buttons["Topic actions for Morning briefing"].waitForExistence(timeout: 3))
        }

        app.terminate()
        app.launch()
        XCTAssertTrue(app.buttons["Topic actions for Morning briefing"].waitForExistence(timeout: 10))
        openSettings()
        XCTAssertTrue(app.buttons["Sunset"].isSelected, "the style is kept on the device")
        app.buttons["Default"].tap()
        XCTAssertTrue(app.buttons["Default"].isSelected)
    }

    @MainActor
    private func choose(_ style: String) {
        openSettings()
        app.buttons[style].tap()
        XCTAssertTrue(app.buttons[style].isSelected, "\(style) is chosen")
        attach("\(style) settings")
        app.buttons["Close"].tap()
        XCTAssertTrue(app.buttons["Default"].waitForNonExistence(timeout: 3))
    }

    @MainActor
    private func openSettings() {
        // On an iPad, the topic beside the list has one as well.
        app.buttons.matching(identifier: "More").firstMatch.tap()
        app.buttons["Settings"].tap()
        XCTAssertTrue(app.buttons["Default"].waitForExistence(timeout: 3))
    }

    @MainActor
    private func attach(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}

private extension XCUIElement {
    func clearText() {
        guard let value = value as? String, !value.isEmpty else { return }
        // Tap the trailing edge so the cursor sits after the text.
        coordinate(withNormalizedOffset: CGVector(dx: 0.97, dy: 0.5)).tap()
        typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: value.count))
    }
}
