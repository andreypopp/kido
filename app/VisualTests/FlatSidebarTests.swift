import AppKit
import KoModel
@testable import SidebarFeed
import SnapshotTesting
import XCTest
@testable import Kido

@MainActor final class FlatSidebarTests: VisualTestCase {
    func testMockupRows() throws {
        enum State: String, CaseIterable {
            case withPane = "with-pane", childrenOpen = "children-open", selection
            case selectionFocused = "selection-focused", closeHover = "close-hover"
        }
        let previous = WorkingDots.visualReduceMotion
        let previousNow = SidebarView.visualNow
        WorkingDots.visualReduceMotion = true
        SidebarView.visualNow = 130_000_000_000
        defer { WorkingDots.visualReduceMotion = previous; SidebarView.visualNow = previousNow }
        for dark in [false, true] {
            let board = NSPasteboard(name: .init(UUID().uuidString))
            defer { board.releaseGlobally() }
            let file = FileManager.default.temporaryDirectory.appendingPathComponent("flat-\(UUID().uuidString).yaml")
            try "app: {theme: kido-\(dark ? "dark" : "light")}\n".write(to: file, atomically: true, encoding: .utf8)
            defer { try? FileManager.default.removeItem(at: file) }
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file.path, pasteboard: board))
            let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 292, height: 480), styleMask: [], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.colorSpace = .displayP3
            window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            defer { window.close() }
            let list = SidebarView(metrics: SidebarMetrics(runtime.values.sidebar))
            list.theme = runtime.chromeTheme
            list.captionDelay = 0
            list.wantsLayer = true
            list.layer?.backgroundColor = runtime.background.cgColor
            window.contentView = list
            let records: [KoSchema.ProgramRecord] = [
                .working(.init(id: "1", msg: "checking Rows.swift", promptable: true, title: "@lint")),
                .working(.init(id: "2", started: 0, title: "make test")),
                .idle(.init(id: "3", msg: "idle", promptable: true, title: "@docs")),
                .error(.init(id: "4", msg: "exit 101", title: "cargo build")),
            ]
            var snapshot = fixtureSnapshot(window: 1, pane: 10, [("kido", [
                .item(fixtureItem(0, "@ko", piLifecycle(.running(.init()), msg: "reviewing the sidebar unit"), records: records, mark: .running)),
                .window(.init(id: .init(number: 1), children: [
                    fixtureItem(10, window: 1, "@review", piLifecycle(.running(.init()), msg: "running the visual tests"), mark: .running),
                    fixtureItem(11, window: 1, "make verify", shellLifecycle(.running(.init(fullscreen: false, origin: .command(.init(command: "make verify", startedAt: 0))))), mark: .running),
                    fixtureItem(12, window: 1, "Terminal", shellLifecycle()),
                ])),
                fixtureNode(20, "Terminal", shellLifecycle()),
            ])])
            for state in State.allCases {
                if state == .childrenOpen { snapshot.client = .init(session: .init(number: 0), window: .init(number: 0), pane: .init(number: 0)) }
                list.showFixture(snapshot, expanded: state == .withPane ? [] : snapshot.sidebarRowIDs)
                list.layoutSubtreeIfNeeded()
                list.visualTable.tile()
                list.table.deselectAll(nil)
                list.table.keyboardSelection = false
                switch state {
                case .selection, .selectionFocused:
                    list.focus()
                    let index = try XCTUnwrap(list.visualRows.firstIndex { state == .selectionFocused ? $0.focused : $0.target?.pane.number == 10 })
                    list.visualTable.selectRowIndexes([index], byExtendingSelection: false)
                    XCTAssertEqual(list.table.selectedRow, index)
                    XCTAssertTrue(window.firstResponder === list.table)
                    list.table.keyboardSelection = true
                case .closeHover:
                    let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? SidebarCell)
                    let point = cell.convert(NSPoint(x: cell.visualMarkCenter.x - 6, y: cell.visualMarkCenter.y), to: nil)
                    let event = try XCTUnwrap(NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0))
                    cell.mouseEntered(with: event)
                    XCTAssertFalse(cell.close.isHidden)
                case .withPane, .childrenOpen: break
                }
                sidebarSnapshot(list, "\(dark ? "dark" : "light")-\(state.rawValue)")
                guard state == .withPane else { continue }
                var row = try XCTUnwrap(list.visualRows.first { $0.title == "make verify" })
                row.placement = .first(number: 2)
                row.started = 0
                let cell = SidebarCell(list.metrics)
                cell.theme = list.theme
                cell.appearance = window.appearance
                cell.wantsLayer = true
                cell.layer?.backgroundColor = runtime.background.cgColor
                cell.frame = NSRect(x: 0, y: 0, width: 292, height: list.metrics.height(row))
                cell.configure(row, now: 368_000_000_000)
                cell.layoutSubtreeIfNeeded()
                let bitmap = try XCTUnwrap(cell.bitmapImageRepForCachingDisplay(in: cell.bounds))
                cell.cacheDisplay(in: cell.bounds, to: bitmap)
                let source = try XCTUnwrap(bitmap.cgImage)
                let context = try XCTUnwrap(CGContext(data: nil, width: source.width * 6, height: source.height * 6, bitsPerComponent: 8, bytesPerRow: 0, space: source.colorSpace ?? CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
                context.interpolationQuality = .none
                context.draw(source, in: CGRect(x: 0, y: 0, width: source.width * 6, height: source.height * 6))
                let image = NSImage(cgImage: try XCTUnwrap(context.makeImage()), size: NSSize(width: cell.bounds.width * 6, height: cell.bounds.height * 6))
                checkSnapshot { verifySnapshot(of: image, as: .pixels, named: "\(dark ? "dark" : "light")-alignment", record: $0) }
            }
        }
    }
}
