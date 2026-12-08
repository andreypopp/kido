import AppKit
import XCTest
import KoModel
@testable import Kido

@MainActor final class NoticesTests: KoTestCase {
    func testProgramFailuresPersistStackAndKeepNewestOutput() throws {
        var entries = NoticeEntries()
        let failure = KoSchema.ProgramFailure(command: ["koa"], cut: true, exit: .exited(.init(code: 3)), output: "first\nlast\n", pane: .init(number: 1), session: .init(number: 1), title: "koa", window: .init(number: 1))
        let notice = ProgramNotice(failure: failure, time: Date(), font: .monospacedSystemFont(ofSize: 11, weight: .regular), paper: Chrome.defaultPaper, ink: Chrome.ink, log: nil)
        var ids: [UUID] = []
        for _ in 0..<4 { ids.append(entries.program(notice)) }
        XCTAssertEqual(entries.entries.count, 4)
        XCTAssertEqual(entries.visible.map(\.id), Array(ids.suffix(3)))
        XCTAssertEqual(entries.hiddenCount, 1)
        XCTAssertEqual(entries.lastOutput?.id, ids.last)
        entries.expire(now: .greatestFiniteMagnitude)
        XCTAssertEqual(entries.entries.count, 4)
        var empty = failure
        empty.output = ""
        let emptyID = entries.program(ProgramNotice(failure: empty, time: Date(), font: notice.font, paper: notice.paper, ink: notice.ink, log: nil))
        XCTAssertEqual(entries.lastOutput?.id, ids.last)
        entries.expand()
        XCTAssertEqual(entries.visible.count, 5)
        entries.dismiss(ids[0])
        XCTAssertTrue(entries.expanded)
        entries.dismiss(emptyID)
        XCTAssertFalse(entries.expanded)
        XCTAssertEqual(notice.title, "koa exited with status 3")
        XCTAssertEqual(notice.detail, "last")
        for id in ids { entries.dismiss(id) }
        XCTAssertNil(entries.lastOutput)
        _ = entries.program(notice)
        _ = entries.program(notice)
        entries.show("one", "detail", duration: 1, now: 0)
        entries.show("two", "detail", duration: 1, now: 0)
        entries.expand()
        entries.expire(now: 1)
        XCTAssertEqual(entries.entries.count, 2)
        XCTAssertFalse(entries.expanded)
    }

    func testClocksStackDedupeAndCap() throws {
        var state = NoticeEntries()
        state.show("first", "detail", duration: 5, now: 10)
        let first = try XCTUnwrap(state.entries.first?.id)
        state.show("second", "long", duration: 8, now: 11)
        XCTAssertEqual(state.deadline, 15)
        state.expire(now: 14.999)
        XCTAssertEqual(state.entries.count, 2)
        state.hover(first, inside: true, now: 14)
        XCTAssertEqual(state.entries[0].clock, .paused(remaining: 1))
        state.show("first", "detail", duration: 5, now: 20)
        XCTAssertEqual(state.entries.map(\.title), ["first"])
        XCTAssertEqual(state.entries[0].id, first)
        XCTAssertEqual(state.entries[0].clock, .paused(remaining: 5))
        state.expire(now: 100)
        XCTAssertEqual(state.entries.count, 1)
        state.hover(first, inside: false, now: 100)
        XCTAssertEqual(state.deadline, 105)
        state.show("second", "detail", duration: 8, now: 101)
        state.show("third", "detail", duration: 5, now: 102)
        state.show("fourth", "detail", duration: 5, now: 103)
        XCTAssertEqual(state.entries.map(\.title), ["second", "third", "fourth"])
        state.show("third", "detail", duration: 5, now: 104)
        XCTAssertEqual(state.entries.map(\.title), ["second", "third", "fourth"])
        XCTAssertEqual(state.entries[1].clock, .running(deadline: 109))
        state.expire(now: 108)
        XCTAssertEqual(state.entries.map(\.title), ["second", "third"])
        state.dismiss(state.entries[0].id)
        XCTAssertEqual(state.entries.map(\.title), ["third"])
        state.expire(now: 109)
        XCTAssertTrue(state.entries.isEmpty)
        XCTAssertNil(state.deadline)
    }

    func testDisconnectedNewSessionKeepsOnlyTheBanner() throws {
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close() }
        owner.down("Disconnected", "Retrying", button: nil)
        owner.newSession()
        XCTAssertTrue(owner.notices.testTransients.entries.isEmpty)
        XCTAssertEqual(owner.testBanner.testText.title, "Disconnected")
    }

    func testPersistentConfigDoesNotUseTransientCapacityOrClock() throws {
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let column = Notices(runtime: runtime)
        column.testTime = 10
        column.frame = NSRect(x: 0, y: 0, width: 240, height: 500)
        runtime.testConfigError(.init(path: "/tmp/config.yaml", problem: .init(line: 2, column: 3, message: "bad value")))
        column.showConfig()
        let config = try XCTUnwrap(column.testConfigCard)
        for index in 0..<4 { column.show("Failure \(index)", "detail") }
        XCTAssertEqual(column.testTransients.entries.count, 3)
        XCTAssertEqual(config.frame.width, 208)
        XCTAssertEqual(config.frame.minY, 16)
        column.testTime = 15
        column.testTick()
        XCTAssertTrue(column.testTransients.entries.isEmpty)
        XCTAssertTrue(column.testConfigCard === config)
        XCTAssertEqual(config.frame.minY, 16)
        XCTAssertNil(column.hitTest(NSPoint(x: 2, y: 200)))
    }

    func testDurationUsesWrappedTextAtTheCardWidth() {
        XCTAssertEqual(Notices.testDuration("One short line.", width: 360), 5)
        XCTAssertEqual(Notices.testDuration("One\nTwo\nThree", width: 360), 8)
        let text = "The runtime could not connect to the host. Check its configuration and the key that the agent holds."
        XCTAssertEqual(Notices.testDuration(text, width: 360), 5)
        XCTAssertEqual(Notices.testDuration(text, width: 180), 8)
    }
}
