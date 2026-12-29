#if DEBUG
import Foundation
import NanobotModel
import NanobotProtocol

/// A topic many pages long, with rows of every height, for reading back through it.
enum DemoLongTopic {
    static let turnCount = 48

    static let history: [InboundEvent] = (1...turnCount).flatMap(turn)

    /// Pages of whole turns, as the gateway cuts them. The cursor counts the turns before the page.
    static func page(of events: [InboundEvent], before cursor: String?, turns: Int = 8) -> HistoryPage {
        let starts = events.indices.filter { if case .userMessage = events[$0] { true } else { false } }
        let end = cursor.flatMap { Int($0) } ?? starts.count
        let first = max(0, end - turns)
        guard first < end else { return HistoryPage(events: events) }
        return HistoryPage(
            events: Array(events[starts[first]..<(end < starts.count ? starts[end] : events.count)]),
            beforeCursor: first == 0 ? nil : String(first))
    }

    private static func turn(_ number: Int) -> [InboundEvent] {
        let (question, answer) = topics[number % topics.count]
        let turnId = "l\(number)"
        var events: [InboundEvent] = [
            .userMessage(UserMessage(chatId: "long", text: "Day \(number): \(question)", turnId: turnId)),
        ]
        if number % 3 == 0 {
            events.append(.reasoningEnd(StreamEnd(
                chatId: "long", text: "Keep it short, and check the number before quoting it.", turnId: turnId)))
        }
        if number % 4 == 0 {
            for index in 0..<(number % 7 + 1) {
                events.append(.message(AgentMessage(chatId: "long", text: "", kind: "tool_hint", toolEvents: [
                    ToolEvent(phase: "end", callId: "\(turnId)-\(index)", name: index % 2 == 0 ? "web_search" : "web_fetch",
                              arguments: index % 2 == 0 ? ["query": .string(question)] : ["url": "https://en.wikipedia.org/wiki/Special:Random"],
                              result: ["output": "3 results"]),
                ], turnId: turnId)))
            }
        }
        events.append(.streamEnd(StreamEnd(chatId: "long", text: answer, turnId: turnId)))
        if number % 10 == 0 {
            events.append(.message(AgentMessage(chatId: "long", text: "", mediaUrls: [
                MediaItem(name: "evening.webp", url: "/api/media/demo/sunset-dark#nb-size=1920x1200"),
            ], turnId: turnId)))
        }
        events.append(.turnEnd(TurnEnd(chatId: "long", turnId: turnId, outcome: "completed")))
        return events
    }

    private static let topics: [(String, String)] = [
        ("why is the sky blue?", "Air scatters blue light about **four times** more than red, so blue reaches you from every direction."),
        ("how do tides work?", """
            The Moon pulls harder on the near side of Earth than on the far side, which stretches the oceans into two bulges.

            - **Spring tides** come when the Sun and Moon line up, at new and full moon
            - **Neap tides** come at the quarter moons, when they pull at right angles
            - Most coasts turn through both bulges, so they get two high tides a day, about 12 hours 25 minutes apart

            Coastlines matter as much as the Moon: the Bay of Fundy funnels its tide to 16 metres, while the Mediterranean barely moves.
            """),
        ("is a tomato a fruit?", "Yes, botanically. In the kitchen it's a vegetable."),
        ("compare the inner planets", """
            | Planet | Day | Year | Moons |
            |---|---|---|---|
            | Mercury | 59 d | 88 d | 0 |
            | Venus | 243 d | 225 d | 0 |
            | Earth | 24 h | 365 d | 1 |
            | Mars | 24.6 h | 687 d | 2 |

            Venus turns so slowly that its day is longer than its year.
            """),
        ("how would you check that a number is prime?", """
            Try every divisor up to its square root; a larger one would need a smaller partner.

            ```python
            def is_prime(n: int) -> bool:
                if n < 2:
                    return False
                for divisor in range(2, int(n ** 0.5) + 1):
                    if n % divisor == 0:
                        return False
                return True
            ```

            ### For large numbers
            Use **Miller–Rabin** instead. It tests a few bases and is wrong with a chance you can make as small as you like. With the first twelve primes as bases, it's exact for every 64-bit number.
            """),
        ("what should I cook tonight?", "Miso-glazed aubergine with rice. It takes **25 minutes**, and you have everything but spring onions."),
        ("tell me the story of the Antikythera mechanism", """
            In 1900, sponge divers sheltering from a storm off Antikythera found a Roman-era wreck. Among its statues was a lump of corroded bronze, about the size of a dictionary, that nobody looked at closely for two years. Then it split open and showed a gear wheel.

            It turned out to be a hand-cranked model of the sky from around the second century BC. Turning the handle moved pointers for the Sun and Moon through the zodiac. A pin riding in a slot made the Moon speed up and slow down, as it really does.

            1. The front showed the date and the positions of the Sun and Moon
            2. The back predicted eclipses with the 223-month Saros cycle
            3. A small dial tracked the four-year cycle of the games, Olympia included

            Nothing as intricate is known again for over a thousand years, until the clocks of medieval Europe. Whoever built it can't have built only one.
            """),
    ]
}
#endif
