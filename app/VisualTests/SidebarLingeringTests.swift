import AppKit
import KoModel
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class SidebarLingeringTests: VisualTestCase {
    func testJobRecords() throws {
        SidebarView.visualNow = 3720_000_000_000
        defer { SidebarView.visualNow = nil }
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 292, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        let list = SidebarView(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        window.contentView = list
        list.showFixture(fixtureSnapshot(window: 1, pane: 1, [("main", [
            fixtureNode(1, "parent", piLifecycle(.running(.init())), records: [
                .working(.init(id: "job/42", started: 3535_000_000_000, title: "Build app")),
                .done(.init(id: "job/43", started: 0, title: "Run tests")),
                .blocked(.init(id: "review", started: 0, title: "Review")),
                .blocked(.init(id: "review/missing/check", started: 3710_000_000_000, title: "Check guides")),
            ], serial: 1, mark: .running),
        ])]), expanded: [.pane(.init(number: 0), .init(number: 1))])
        for dark in [false, true] {
            window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            window.appearance!.performAsCurrentDrawingAppearance { list.theme = Chrome.defaultTheme }
            list.terminalDark = dark
            sidebarSnapshot(list, dark ? "dark" : "light")
        }
    }

    func testClockWidthChangeInvalidatesTitle() throws {
        defer { SidebarView.visualNow = nil }
        var child = fixtureItem(2, String(repeating: "Long title ", count: 20), piLifecycle(.running(.init()), msg: "Activity"))
        child.pane.started = 0
        child.pane.parent = .init(number: 1)
        let snapshot = fixtureSnapshot(window: 1, pane: 1, [("main", [
            fixtureNode(1, "parent", piLifecycle()), .item(child, .init(number: 2)),
        ])])
        let row = try XCTUnwrap(sidebarRows(snapshot).first { $0.started != nil })
        let cell = SidebarCell(SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        cell.frame = NSRect(x: 0, y: 0, width: 292, height: cell.metrics.height(row))
        for (before, after) in [(9, 10), (59, 60), (3599, 3600)] {
            SidebarView.visualNow = before * 1_000_000_000
            cell.configure(row, now: SidebarView.visualNow!)
            SidebarView.visualNow = after * 1_000_000_000
            cell.updateClock(now: SidebarView.visualNow!)
            XCTAssertEqual(cell.visualClockDirtyRect.minX, cell.metrics.leading(row))
            XCTAssertEqual(cell.visualClockDirtyRect.minY, cell.metrics.top)
        }
        SidebarView.visualNow = 11_000_000_000
        cell.configure(row, now: SidebarView.visualNow!)
        SidebarView.visualNow = 12_000_000_000
        cell.updateClock(now: SidebarView.visualNow!)
        XCTAssertGreaterThan(cell.visualClockDirtyRect.minX, 200)
        XCTAssertFalse(cell.visualClockDirtyRect.intersects(NSRect(x: cell.metrics.leading(row), y: cell.metrics.top + cell.metrics.titleLine, width: 200, height: 15)))
    }

    func testNestedWindowAndLingeringRows() throws {
        let window = NSWindow(contentRect: NSRect(x: -10000, y: -10000, width: 292, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        let list = SidebarView(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        window.contentView = list
        list.showFixture(fixtureSnapshot(window: 1, pane: 1, [("main", [
            fixtureNode(1, "parent", piLifecycle()), fixtureNode(2, "helper", shellLifecycle()),
            fixtureNode(3, "exit 0, on_exit", .lingering(.exited(.init(code: 0)))),
            fixtureNode(4, "exit 2, on_exit", .lingering(.exited(.init(code: 2)))),
            fixtureNode(5, "signal, on_exit", .lingering(.signaled(.init(signal: 9)))),
            fixtureNode(6, "exit 0, keep", .ended(.exited(.init(code: 0)))),
            fixtureNode(7, "exit 2, keep", .ended(.exited(.init(code: 2)))),
        ])]))
        let rows = list.visualRows.filter { $0.target != nil }
        XCTAssertEqual(rows.map(\.indent), [0, 0, 0, 0, 0, 0, 0])
        XCTAssertEqual(rows.map(\.status), [.quiet, .quiet, .endedClean, .endedFailed, .endedFailed, .done, .error])
        XCTAssertEqual(rows.map(\.indicatorDescription).suffix(5),
                       ["gone, exited", "gone, exited with code 2", "gone, killed by signal 9", "gone, completed", "gone, exited with code 2"])
        for dark in [false, true] {
            window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            sidebarSnapshot(list, dark ? "dark" : "light")
        }
    }
}
