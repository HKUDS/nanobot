import XCTest

/// Sending photos, with the simulator's own photo library. Against the demo gateway, or a running
/// one when `GatewaySmokeTests`' variables are set.
final class AttachmentTests: XCTestCase {
    private var app: XCUIApplication!

    @MainActor
    override func setUp() async throws {
        continueAfterFailure = false
        app = XCUIApplication()
        app.launchArguments = ["-nanobot.themeStyle", "default"]
        let environment = ProcessInfo.processInfo.environment
        if let url = environment["NANOBOT_GATEWAY_URL"], let password = environment["NANOBOT_GATEWAY_PASSWORD"] {
            app.launchEnvironment = ["NANOBOT_GATEWAY_URL": url, "NANOBOT_GATEWAY_PASSWORD": password]
        } else {
            app.launchEnvironment = ["NANOBOT_DEMO": "1"]
        }
        app.launch()
        let newTopic = app.buttons["New topic"]
        XCTAssertTrue(newTopic.waitForExistence(timeout: 15))
        await fulfillment(of: [expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: newTopic)], timeout: 15)
        newTopic.tap()
        XCTAssertTrue(app.buttons["Add photos or files"].waitForExistence(timeout: 10))
    }

    /// Two photos go into the composer, one comes out again, and the other is sent without any text.
    @MainActor
    func testPickedPhotosCanBeRemovedAndSent() {
        XCTAssertFalse(app.buttons["Send"].isEnabled)
        app.buttons["Add photos or files"].tap()
        attach("menu")
        app.buttons["Photo Library"].tap()
        let photos = app.scrollViews.images.matching(NSPredicate(format: "label BEGINSWITH 'Photo'"))
        XCTAssertTrue(photos.element(boundBy: 1).waitForExistence(timeout: 15))
        photos.element(boundBy: 0).tap()
        photos.element(boundBy: 1).tap()
        app.buttons["Add"].firstMatch.tap()

        let removers = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Remove '"))
        XCTAssertTrue(removers.element(boundBy: 1).waitForExistence(timeout: 10))
        let send = app.buttons["Send"]
        wait(for: [expectation(for: NSPredicate(format: "isEnabled == true"), evaluatedWith: send)], timeout: 15)
        XCTAssertEqual(app.images.matching(NSPredicate(format: "label BEGINSWITH 'IMG_'")).count, 2, "drawn, not just named")
        attach("draft")
        removers.element(boundBy: 1).tap()
        wait(for: [expectation(for: NSPredicate(format: "count == 1"), evaluatedWith: removers)], timeout: 5)

        send.tap()
        let sent = app.buttons.matching(NSPredicate(format: "label BEGINSWITH 'Image, '"))
        XCTAssertTrue(sent.firstMatch.waitForExistence(timeout: 5))
        XCTAssertEqual(removers.count, 0, "the composer is empty again")
        attach("sending")
        XCTAssertTrue(app.staticTexts["Sending…"].waitForNonExistence(timeout: 20))
        XCTAssertTrue(app.buttons["Copy"].firstMatch.waitForExistence(timeout: 60), "an answer came")
        XCTAssertEqual(sent.count, 1)
        attach("answered")
        sent.firstMatch.tap()
        XCTAssertTrue(app.buttons["Close"].waitForExistence(timeout: 5))
    }

    @MainActor
    private func attach(_ name: String) {
        let attachment = XCTAttachment(screenshot: app.screenshot())
        attachment.name = name
        attachment.lifetime = .keepAlways
        add(attachment)
    }
}
