import Testing
@testable import NanobotFeatures

@Suite struct ReasoningViewTests {
    @Test func aShortThoughtStreamsWhole() {
        #expect(ReasoningView.tail(of: "Profile first.") == "Profile first.")
    }

    @Test func aLongThoughtStreamsItsEndFromAParagraphThatStaysPut() {
        let text = String(repeating: "x ", count: 520) + "\n" + String(repeating: "y ", count: 600)
        let tail = ReasoningView.tail(of: text)
        #expect(tail.hasPrefix("y y"), "starts the paragraph after the cut")
        #expect(text.hasSuffix(tail))
        let more = text + String(repeating: "z ", count: 200)
        #expect(ReasoningView.tail(of: more).hasPrefix(tail), "arriving text leaves the earlier lines where they were")
    }
}
