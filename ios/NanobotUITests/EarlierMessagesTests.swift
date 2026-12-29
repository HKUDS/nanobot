import XCTest

/// Reading back through a topic many pages long, against the demo gateway. Its prompts are numbered.
final class EarlierMessagesTests: XCTestCase {
    private var app: XCUIApplication!
    @MainActor private var composer: XCUIElement { app.descendants(matching: .any)["composer"] }
    /// By name: the keyboard brings scroll views of its own.
    @MainActor private var list: XCUIElement { app.scrollViews["transcript"] }

    @MainActor
    override func setUp() async throws {
        continueAfterFailure = false
    }

    @MainActor
    private func open(_ environment: [String: String] = [:]) {
        app = XCUIApplication()
        app.launchEnvironment = ["NANOBOT_DEMO": "1", "NANOBOT_DEMO_CHAT": "long"].merging(environment) { $1 }
        app.launchArguments = ["-nanobot.themeStyle", "default"]
        app.launch()
        XCTAssertTrue(composer.waitForExistence(timeout: 10))
        XCTAssertTrue(day(48).waitForExistence(timeout: 5))
    }

    /// Scrolling up alone reaches the first message, with every day in between where it belongs.
    @MainActor
    func testScrollingUpReadsBackToTheFirstMessage() {
        open()
        var seen: Set<Int> = []
        // Since a prompt was last on screen: a long answer can fill it. A page is eight days.
        var swipes = 0
        for _ in 0..<60 where !day(1).exists {
            let days = daysOnScreen()
            XCTAssertEqual(days, days.sorted(), "in order from the top")
            if let last = days.last {
                if let lowest = seen.min() {
                    XCTAssertGreaterThanOrEqual(last, lowest - 3 * swipes, "no page was skipped over")
                }
                swipes = 0
            }
            seen.formUnion(days)
            list.swipeDown(velocity: .fast)
            swipes += 1
        }
        XCTAssertTrue(day(1).exists)
        XCTAssertFalse(app.activityIndicators["Loading earlier messages"].exists, "nothing left to load")

        app.buttons["Jump to latest"].tap()
        XCTAssertTrue(day(48).waitForExistence(timeout: 5))
        XCTAssertTrue(app.buttons["Jump to latest"].waitForNonExistence(timeout: 5))
    }

    /// A topic opened after another one loads, and reads back, like the first.
    @MainActor
    func testATopicOpenedAfterAnotherReadsBackToo() {
        app = XCUIApplication()
        app.launchEnvironment = ["NANOBOT_DEMO": "1"]
        app.launchArguments = ["-nanobot.themeStyle", "default"]
        app.launch()
        for (title, text) in [("Morning briefing", "Good morning."), ("Speed up the WebUI test suite", "Most of what"), ("A question a day", "Day 48:")] {
            let topic = app.staticTexts[title].firstMatch
            XCTAssertTrue(topic.waitForExistence(timeout: 10))
            topic.tap()
            let shown = list.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", text)).firstMatch
            XCTAssertTrue(shown.waitForExistence(timeout: 5), "\(title) opens")
            if title != "A question a day" { app.navigationBars.buttons.element(boundBy: 0).tap() }
        }
        for _ in 0..<12 where !day(36).exists { list.swipeDown(velocity: .fast) }
        XCTAssertTrue(day(36).exists, "earlier pages arrive")
    }

    /// Pages that arrive while the reader rests leave every line where it was, and so do a refresh
    /// that replaces the newest page and the keyboard.
    @MainActor
    func testTheReaderKeepsTheirPlace() throws {
        open()
        // Rests with the next page on its way.
        repeat { drag(400) } while daysOnScreen().last ?? 0 > 43
        assertHolds(for: 2, "while a page arrives")

        app.navigationBars["A question a day"].buttons["More"].tap()
        app.buttons["Refresh"].tap()
        XCTAssertTrue(app.buttons["Refresh"].waitForNonExistence(timeout: 3))
        assertHolds(for: 2, "through a refresh")

        // The keyboard covers the lower half, so look at a line in the upper one.
        let text = try XCTUnwrap(list.staticTexts.allElementsBoundByIndex.first { $0.frame.minY > 130 && $0.frame.maxY < 380 }).label
        let line = list.staticTexts.matching(NSPredicate(format: "label == %@", text)).firstMatch
        let top = line.frame.minY
        composer.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3))
        sleep(1)
        XCTAssertEqual(line.frame.minY, top, accuracy: 1.5, "with the keyboard up")
    }

    /// An answer streaming in at the end doesn't move the reader either.
    @MainActor
    func testAnAnswerArrivingDoesNotMoveTheReader() {
        open()
        composer.tap()
        composer.typeText("Is it safe to merge")
        app.buttons["Send"].tap()
        XCTAssertTrue(app.buttons["Stop"].waitForExistence(timeout: 5))
        list.swipeDown(velocity: .fast)
        XCTAssertTrue(app.buttons["Stop"].exists, "still answering")
        assertHolds(for: 3, "while the answer streams and a page arrives")
        XCTAssertTrue(app.buttons["Stop"].waitForNonExistence(timeout: 15))
    }

    /// A tap on the status bar goes to the top of what's loaded, and the reader stays there: while the
    /// page before arrives, and when the keyboard comes up.
    @MainActor
    func testGoingUpByTheStatusBarStaysThere() throws {
        open()
        // On the right: beside an iPhone's camera, and over the topic rather than the list on an iPad.
        app.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0)).withOffset(CGVector(dx: 0, dy: 20)).tap()
        sleep(4)
        let first = try XCTUnwrap(prompts().first)
        XCTAssertLessThan(first.day, 42, "it went up")
        XCTAssertEqual(first.day % 8, 1, "to the top of a page, not into the one that arrived meanwhile")
        composer.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 3))
        sleep(1)
        XCTAssertEqual(day(first.day).frame.minY, first.top, accuracy: 1.5)
    }

    @MainActor
    func testAPageThatFailsToArriveCanBeAskedForAgain() {
        open(["NANOBOT_DEMO_FAIL_EARLIER": "1"])
        let retry = app.buttons["Try Again"]
        for _ in 0..<12 where !(retry.exists && retry.isHittable) { list.swipeDown() }
        XCTAssertTrue(retry.isHittable)
        XCTAssertTrue(day(41).exists, "the first message there is stays readable")
        retry.tap()
        XCTAssertTrue(retry.waitForNonExistence(timeout: 5))
        XCTAssertTrue(day(41).isHittable, "and stays in place")
        for _ in 0..<4 where !day(40).exists { list.swipeDown() }
        XCTAssertTrue(day(40).waitForExistence(timeout: 3))
    }

    @MainActor
    private func day(_ number: Int) -> XCUIElement {
        app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH 'Day \(number):'")).firstMatch
    }

    /// The numbered prompts in the transcript, from the top.
    @MainActor
    private func daysOnScreen() -> [Int] {
        prompts().map(\.day)
    }

    @MainActor
    private func prompts() -> [(day: Int, top: CGFloat)] {
        guard let snapshot = try? list.snapshot() else { return [] }
        var found: [(day: Int, top: CGFloat)] = []
        func visit(_ element: any XCUIElementSnapshot) {
            if element.label.hasPrefix("Day "), let day = Int(element.label.dropFirst(4).prefix { $0.isNumber }),
               element.frame.midY > 120, element.frame.midY < 760, !found.contains(where: { $0.day == day }) {
                found.append((day, element.frame.minY))
            }
            element.children.forEach(visit)
        }
        visit(snapshot)
        return found.sorted { $0.top < $1.top }
    }

    /// Drags without letting the list run on.
    @MainActor
    private func drag(_ distance: CGFloat) {
        let from = list.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25))
        from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: distance)), withVelocity: .default, thenHoldForDuration: 0.3)
    }

    @MainActor
    private func assertHolds(for seconds: UInt32, _ message: String, file: StaticString = #filePath, line: UInt = #line) {
        let before = prompts()
        XCTAssertFalse(before.isEmpty, file: file, line: line)
        sleep(seconds)
        let after = Dictionary(prompts().map { ($0.day, $0.top) }) { first, _ in first }
        for (day, top) in before {
            XCTAssertEqual(after[day] ?? -1, top, accuracy: 1.5, "Day \(day) \(message)", file: file, line: line)
        }
    }
}
