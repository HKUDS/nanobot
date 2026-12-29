import Foundation
import NanobotModel
import NanobotProtocol
import Testing
@testable import NanobotFeatures

/// A turn that broke off, and what the user says to it.
@MainActor
@Suite struct InterruptionTests {
    private let gateway = FakeGateway()
    private let waiting = RecoveryState(status: "awaiting_user", recoveryId: "r1", reason: "tool_state_unknown")

    private func topic(_ recovery: RecoveryState?) -> SessionSummary {
        SessionSummary(key: "websocket:c", chatId: "c", title: "Fix the build", recovery: recovery)
    }

    private func open(_ recovery: RecoveryState?) async -> Workspace {
        gateway.listed = [topic(recovery)]
        let workspace = Workspace(gateway: gateway)
        await workspace.sessions.load()
        await workspace.chat(for: "c").open()
        await settle()
        return workspace
    }

    @Test func aTopicAsksOnlyWhileItsTurnWaits() async {
        let workspace = await open(waiting)
        #expect(workspace.sessions.interruption(in: "c") == waiting)
        #expect(workspace.sessions.session(for: "c")?.needsAttention == true)

        // Answered in the WebUI. A listing read before that must not bring it back.
        gateway.holdsListings = true
        let old = Task { await workspace.sessions.load() }
        await settle()
        gateway.emit(.recoveryState(chatId: "c", RecoveryState(status: "recovered", recoveryId: "r1", reason: "dismissed")))
        await settle()
        #expect(workspace.sessions.interruption(in: "c") == nil)
        gateway.holdsListings = false
        gateway.releaseListings()
        await old.value
        #expect(workspace.sessions.interruption(in: "c") == nil)
        #expect(workspace.sessions.session(for: "c")?.needsAttention == false)
    }

    @Test func continuingAsksNoMoreAndRuns() async {
        let workspace = await open(waiting)
        gateway.holdsAnswers = true
        let answer = Task { await workspace.answer(waiting, in: "c", by: .continue) }
        await settle()
        #expect(workspace.sessions.interruption(in: "c") == nil, "at once")
        await workspace.answer(waiting, in: "c", by: .dismiss)
        #expect(gateway.recovered.count == 1, "one answer is enough")

        let resuming = RecoveryState(status: "resuming", recoveryId: "r1")
        gateway.emit(.recoveryState(chatId: "c", resuming))
        gateway.releaseAnswer()
        await answer.value
        await settle()
        let chat = workspace.chat(for: "c")
        #expect(chat.isWorking)
        #expect(workspace.toast == nil)

        // It breaks off once more, under the same id after a restart of the gateway.
        let again = RecoveryState(status: "awaiting_user", recoveryId: "r1", reason: "loop_guard")
        gateway.emit(.recoveryState(chatId: "c", again))
        await settle()
        #expect(!chat.isWorking)
        #expect(workspace.sessions.interruption(in: "c") == again)
    }

    @Test func aRefusedAnswerAsksAgain() async {
        let workspace = await open(waiting)
        gateway.recoverError = .timedOut
        await workspace.answer(waiting, in: "c", by: .continue)
        #expect(workspace.sessions.interruption(in: "c") == waiting)
        #expect(workspace.toast != nil)
    }

    @Test func anAnswerGivenElsewhereFirstIsNoError() async {
        let workspace = await open(waiting)
        gateway.recoverError = .rejected("recovery state is stale")
        gateway.listed = [topic(RecoveryState(status: "recovered", recoveryId: "r1"))]
        await workspace.answer(waiting, in: "c", by: .continue)
        #expect(workspace.sessions.interruption(in: "c") == nil)
        #expect(workspace.toast == nil)
    }

    @Test func aPageThatShowsTheEndOutweighsAnOlderResuming() {
        let state = RecoveryState(status: "resuming", recoveryId: "r1")
        let ended = Transcript(history: [.turnEnd(TurnEnd(chatId: "c", turnId: state.turnId, outcome: "completed"))])
        #expect(ended.represents(.recoveryState(chatId: "c", state)))
        // A message sent instead runs by itself.
        var running = Transcript()
        running.apply(.messageAccepted(MessageAccepted(chatId: "c", turnId: "t", startsTurn: true)))
        running.apply(.recoveryState(chatId: "c", RecoveryState(status: "recovered", recoveryId: "r1", reason: "superseded")))
        #expect(running.isWorking)
    }

    @Test func theNoticeSaysWhatHappened() {
        let failed = RecoveryState(
            status: "awaiting_user", recoveryId: "r", reason: "model_request_failed", failureErrorKind: "server",
            failureProvider: "acme", failureModel: " ", failureDetail: "529")
        #expect(failed.title == "Model provider service error")
        #expect(failed.explanation == "Try again later or choose another model.")
        #expect(failed.diagnostics.map(\.name) == ["Provider", "Error"])
        #expect(failed.allowsContinue)

        var saved = failed
        saved.replyPreserved = true
        #expect(saved.explanation == "Reply saved. You can continue.")
        var cut = failed
        cut.failureErrorKind = "empty_final_response_length"
        #expect(cut.explanation == nil, "its title says all")

        let lost = RecoveryState(status: "awaiting_user", recoveryId: "r", reason: "checkpoint_invalid", canContinue: false)
        #expect(lost.title == "Task recovery failed")
        #expect(!lost.allowsContinue)
        #expect(lost.explanation?.hasPrefix("The saved task could not be restored") == true)
        #expect(waiting.title == "A tool may already have run")
    }
}
