import XCTest
@testable import Kido

final class KeptInputTests: XCTestCase {
    private let start = ContinuousClock.now
    private let prefix = Data("\u{1b}[200~".utf8)
    private let suffix = Data("\u{1b}[201~".utf8)

    func testFirstOpenUsesConnectingUntilTheFirstLinkComesUp() {
        var input = KeptInput(openingAt: start)
        let deadline = start + .seconds(2)
        XCTAssertEqual(input.linkDown(now: start + .seconds(1)), false)
        input.expired(now: deadline)
        XCTAssertEqual(input.capsule, "connecting")
        XCTAssertEqual(input.offer(Data("a".utf8), now: deadline), .refuse(beep: true))
        XCTAssertEqual(input.capsule, "connecting · input not sent")
        XCTAssertEqual(input.linkUp(now: deadline), Data())
        XCTAssertNil(input.capsule)
        input.linkDown(now: deadline)
        input.expired(now: deadline + .seconds(2))
        XCTAssertEqual(input.capsule, "reconnecting")
    }

    func testKeepsKeysInOrderAndFlushesAnOpenPaste() {
        var input = KeptInput()
        XCTAssertEqual(input.linkDown(now: start), true)
        XCTAssertEqual(input.offer(Data("a".utf8), now: start), .keep)
        XCTAssertEqual(input.offer(Data("b".utf8), now: start), .keep)
        XCTAssertEqual(input.offer(prefix, now: start), .keep)
        XCTAssertEqual(input.offer(Data("body".utf8), now: start), .keep)
        XCTAssertEqual(input.linkUp(now: start + .milliseconds(1999)), Data("ab".utf8) + prefix + Data("body".utf8))
        XCTAssertEqual(input.offer(suffix, now: start + .seconds(2)), .send)
        XCTAssertEqual(input.offer(Data("c".utf8), now: start + .seconds(2)), .send)
    }

    func testClosedSendKeepsTheWriteBeforeTheLinkEventArrives() {
        var input = KeptInput()
        let first = Data("a".utf8)
        XCTAssertEqual(input.offer(first, now: start), .send)
        XCTAssertEqual(input.linkDown(now: start), true)
        XCTAssertEqual(input.offer(first, now: start), .keep)
        XCTAssertEqual(input.linkDown(now: start + .seconds(1)), false)
        XCTAssertEqual(input.offer(Data("b".utf8), now: start + .seconds(1)), .keep)
        XCTAssertEqual(input.linkUp(now: start + .milliseconds(1999)), Data("ab".utf8))
    }

    func testClosedFlushAfterTheFirstUpgradeKeepsTheDeadlineAndReconnects() {
        var input = KeptInput(openingAt: start)
        let key = Data("a".utf8)
        XCTAssertEqual(input.offer(key, now: start), .keep)
        var linked = input
        XCTAssertEqual(linked.linkUp(now: start + .seconds(1)), key)
        input.flushClosed()
        XCTAssertEqual(input.linkDown(now: start + .seconds(1)), false)
        linked = input
        XCTAssertEqual(linked.linkUp(now: start + .milliseconds(1999)), key)
        input.expired(now: start + .seconds(2))
        XCTAssertEqual(input.capsule, "reconnecting · input not sent")
        XCTAssertEqual(input.linkUp(now: start + .seconds(2)), Data())
    }

    func testNeverFlushesAtOrAfterTheDeadline() {
        var input = KeptInput()
        input.linkDown(now: start)
        XCTAssertEqual(input.offer(Data("a".utf8), now: start), .keep)
        XCTAssertEqual(input.offer(prefix, now: start), .keep)
        XCTAssertEqual(input.linkDown(now: start + .seconds(1)), false)
        input.expired(now: start + .seconds(2))
        XCTAssertEqual(input.capsule, "reconnecting · input not sent")
        XCTAssertEqual(input.linkUp(now: start + .seconds(3)), Data())
        XCTAssertNil(input.capsule)
        XCTAssertEqual(input.offer(Data("body".utf8), now: start + .seconds(3)), .drop)
        XCTAssertEqual(input.offer(suffix, now: start + .seconds(3)), .drop)
        XCTAssertEqual(input.offer(Data("b".utf8), now: start + .seconds(3)), .send)

        input.linkDown(now: start)
        XCTAssertEqual(input.offer(Data("a".utf8), now: start), .keep)
        XCTAssertEqual(input.linkUp(now: start + .seconds(2)), Data(), "a late timer must not allow replay")
    }

    func testCapKeepsOnlyThePrefixBeforeTheFirstRefusal() {
        var input = KeptInput()
        let keys = Data(repeating: 0x61, count: 4095)
        input.linkDown(now: start)
        XCTAssertEqual(input.offer(keys, now: start), .keep)
        XCTAssertEqual(input.offer(Data("bc".utf8), now: start), .refuse(beep: true))
        XCTAssertEqual(input.offer(Data("d".utf8), now: start), .refuse(beep: false))
        XCTAssertNil(input.capsule)
        XCTAssertEqual(input.linkUp(now: start + .seconds(1)), keys)
    }

    func testRefusesAWholePasteWhenItsSuffixDoesNotFit() {
        var input = KeptInput()
        let keys = Data(repeating: 0x61, count: 4080)
        let body = Data(repeating: 0x62, count: 10)
        input.linkDown(now: start)
        XCTAssertEqual(input.offer(keys, now: start), .keep)
        XCTAssertEqual(input.offer(prefix, now: start), .keep)
        XCTAssertEqual(input.offer(body, now: start), .keep, "exactly 4096 bytes fit")
        XCTAssertEqual(input.offer(suffix, now: start), .refuse(beep: true))
        XCTAssertEqual(input.offer(Data([0x0d]), now: start), .refuse(beep: false))
        XCTAssertEqual(input.linkUp(now: start), keys)
        XCTAssertNil(input.capsule)
    }

    func testSwallowsTheRestOfARefusedPasteAcrossLinkUp() {
        var input = KeptInput()
        let keys = Data("key".utf8)
        input.linkDown(now: start)
        XCTAssertEqual(input.offer(keys, now: start), .keep)
        XCTAssertEqual(input.offer(prefix, now: start), .keep)
        XCTAssertEqual(input.offer(Data(repeating: 0x62, count: 4096), now: start), .refuse(beep: true))
        XCTAssertEqual(input.linkUp(now: start), keys)
        XCTAssertEqual(input.offer(suffix, now: start), .drop)
        XCTAssertEqual(input.offer(keys, now: start), .send)
    }

    func testDropsOnlyCompleteMouseAndFocusReports() {
        var input = KeptInput()
        input.linkDown(now: start)
        for report in ["\u{1b}[I", "\u{1b}[O", "\u{1b}[M !\"", "\u{1b}[M !é", "\u{1b}[<64;100;90M", "\u{1b}[<32;-2;3M", "\u{1b}[<0;2;-3m", "\u{1b}[32;12;10M"] {
            XCTAssertEqual(input.offer(Data(report.utf8), now: start), .drop, report)
        }
        let keys = ["\u{1b}[97;1u", "\u{1b}[1;5A", "\u{1b}OM", "\u{1b}[200~", "\u{1b}[201~", "\u{1b}[Ix", "\u{1b}[1;5M", "\u{1b}[<-1;2;3M", "\u{1b}[M !éx"]
        for key in keys { XCTAssertEqual(input.offer(Data(key.utf8), now: start), .keep, key) }
        XCTAssertEqual(input.linkUp(now: start), Data(keys.joined().utf8))
    }

    func testAPermanentlyClosedViewRefusesInputWithoutACapsule() {
        var input = KeptInput()
        input.linkDown(now: start)
        XCTAssertEqual(input.offer(Data("kept".utf8), now: start), .keep)
        input.close()
        XCTAssertEqual(input.offer(Data("\u{1b}[I".utf8), now: start), .drop)
        XCTAssertEqual(input.offer(Data("\u{1b}[<64;10;20M".utf8), now: start), .drop)
        XCTAssertEqual(input.offer(Data("key".utf8), now: start), .refuse(beep: true))
        XCTAssertEqual(input.offer(prefix + Data("paste".utf8) + suffix, now: start + .milliseconds(999)), .refuse(beep: false))
        XCTAssertEqual(input.offer(Data("key".utf8), now: start + .seconds(1)), .refuse(beep: true))
        XCTAssertNil(input.capsule)
        XCTAssertEqual(input.linkUp(now: start + .seconds(1)), Data())
    }

    func testRefusalBeepsAtMostOnceEachSecond() {
        var input = KeptInput()
        input.linkDown(now: start)
        input.expired(now: start + .seconds(2))
        XCTAssertEqual(input.capsule, "reconnecting")
        XCTAssertEqual(input.offer(Data("\u{1b}[I".utf8), now: start + .seconds(2)), .drop)
        XCTAssertEqual(input.capsule, "reconnecting")
        XCTAssertEqual(input.offer(prefix, now: start + .seconds(2)), .refuse(beep: true))
        XCTAssertEqual(input.capsule, "reconnecting · input not sent")
        XCTAssertEqual(input.offer(Data("body".utf8), now: start + .seconds(4)), .drop)
        XCTAssertEqual(input.offer(suffix, now: start + .seconds(4)), .drop)
        XCTAssertEqual(input.offer(Data("a".utf8), now: start + .seconds(4)), .refuse(beep: true))
        XCTAssertEqual(input.offer(Data("b".utf8), now: start + .milliseconds(4999)), .refuse(beep: false))
        XCTAssertEqual(input.offer(Data("c".utf8), now: start + .seconds(5)), .refuse(beep: true))
    }
}
