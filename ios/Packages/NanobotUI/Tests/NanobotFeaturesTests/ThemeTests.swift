import Foundation
import Testing
@testable import NanobotDesign

@Suite struct ThemeTests {
    @Test func presetsKeepTheValuesSavedOnDevices() {
        #expect(ThemePreset.allCases.map(\.rawValue) == ["default", "paper", "sunset"])
        #expect(ThemePreset.storageKey == "nanobot.themeStyle")
    }

    @Test func eachPresetComposesItsParts() {
        #expect(ThemePreset.default.theme == Theme(colors: .neutral, scene: nil, surfaces: .plain))
        #expect(ThemePreset.paper.theme == Theme(colors: .warm, scene: .paper, surfaces: .frosted))
        #expect(ThemePreset.sunset.theme == Theme(colors: .warm, scene: .sunset, surfaces: .frosted))
    }

    @MainActor
    @Test func theSceneSlowsWithoutJumping() {
        let start = Date(timeIntervalSinceReferenceDate: 1_000)
        let clock = SceneClock(now: start)
        #expect(clock.time(at: start.addingTimeInterval(10)) == 1_010)

        clock.setRate(0.5, at: start.addingTimeInterval(10))
        #expect(clock.time(at: start.addingTimeInterval(10)) == 1_010, "the picture stays where it was")
        #expect(clock.time(at: start.addingTimeInterval(20)) == 1_015, "then moves at half speed")

        clock.setRate(1, at: start.addingTimeInterval(20))
        #expect(clock.time(at: start.addingTimeInterval(22)) == 1_017)
    }

    @MainActor
    @Test func theSceneResumesWhereItPaused() {
        let start = Date(timeIntervalSinceReferenceDate: 1_000)
        let clock = SceneClock(now: start)
        clock.setRate(0, at: start.addingTimeInterval(10))
        #expect(clock.time(at: start.addingTimeInterval(600)) == 1_010, "time away doesn't count")

        clock.setRate(1, at: start.addingTimeInterval(600))
        #expect(clock.time(at: start.addingTimeInterval(601)) == 1_011)
    }

    /// Settings is about as wide as it is tall at its medium height, and tall at its large one.
    @Test func aDraggedSheetKeepsOneComposition() {
        let medium = CGSize(width: 402, height: 437)
        let large = CGSize(width: 402, height: 810)
        for size in [medium, large] {
            #expect(Stage(size: size, dark: false, upright: true, motion: nil).portrait)
        }
        #expect(!Stage(size: medium, dark: false, upright: false, motion: nil).portrait)
        #expect(!Stage(size: CGSize(width: 1024, height: 768), dark: false, upright: true, motion: nil).portrait)
    }
}
