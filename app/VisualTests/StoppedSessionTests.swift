import AppKit
import KoModel
import SidebarFeed
import SnapshotTesting
import XCTest
@testable import Kido

@MainActor final class StoppedSessionTests: VisualTestCase {
    func testStoppedHead() async throws { try await scene(.stopped) }
    func testStartingHead() async throws { try await scene(.starting) }
    func testStartingTitle() async throws { try await scene(.titleStarting) }
    func testKeyboardHead() async throws { try await scene(.keyboard) }
    func testSessionMenu() async throws { try await scene(.menu) }
    func testPointedSessionMenu() async throws { try await scene(.pointedMenu) }
    func testPalette() async throws { try await scene(.palette) }
    func testSwitchPalette() async throws { try await scene(.switchPalette) }

    private enum State { case stopped, starting, titleStarting, keyboard, menu, pointedMenu, palette, switchPalette }

    private func scene(_ state: State, testName: String = #function) async throws {
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("stopped-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        WorkingDots.visualReduceMotion = true
        defer { WorkingDots.visualReduceMotion = nil }
        for (mode, hex, foreground, appearance) in [("light", "fff9ec", "424242", NSAppearance.Name.aqua), ("dark", "171717", "c9c9c9", .darkAqua)] {
            let current = state == .menu || state == .pointedMenu || state == .titleStarting
            try configYAML(at: config, background: hex, foreground: foreground).write(to: config, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let owner = privateOwner(host: .local, runtime: runtime, start: false)
            defer { runtime.onConfigChange = {}; owner.close() }
            owner.sidebar.filter = current ? .session : .all
            owner.window.appearance = NSAppearance(named: appearance)
            owner.window.setContentSize(NSSize(width: 900, height: 520))
            owner.testBanner.isHidden = true
            owner.sidebar.isCollapsed = false
            let snapshot = fixtureSnapshot(window: 1, pane: 1, [("main", [
                .window(.init(id: .init(number: 1), children: [
                    fixtureItem(1, "kido", piLifecycle(), mark: .running),
                    fixtureItem(2, "Terminal", shellLifecycle()),
                ])),
            ])])
            owner.testReceive(snapshot)
            let place = owner.connection.id, instance = snapshot.serverInstance
            let main = SessionMenuRow.Target(place: place, instance: instance, session: snapshot.client.session)
            let notes = SessionMenuRow.Target(place: place, instance: instance, session: .init(number: 7))
            let release = SessionMenuRow.Target(place: place, instance: instance, session: .init(number: 8))
            let sections: [SessionSection] = [
                .init(target: main, name: "main", place: .local, presence: .selected, snapshot: snapshot, scope: SidebarScope(session: main.session, presentation: .selected(window: snapshot.client.window, pane: snapshot.client), windows: [snapshot.client.window]), projection: PaneProjection(snapshot)),
                .init(target: notes, name: "notes", place: .local, content: state == .starting ? .opening : .closed),
                .init(target: release, name: "release", place: .local, content: .closed),
            ]
            let list = owner.sidebar.list
            list.show(.sections([.local(place, .ready, sections)]))
            owner.window.makeKeyAndOrderFront(nil)
            let root = try XCTUnwrap(owner.window.contentView?.superview)
            root.layoutSubtreeIfNeeded()
            owner.sidebar.viewDidLayout()
            list.layoutSubtreeIfNeeded()
            switch state {
            case .titleStarting:
                owner.sidebar.updateSessionTitle("notes", hostLabel: nil, starting: true)
                root.layoutSubtreeIfNeeded()
                owner.sidebar.sessionTitle.layoutSubtreeIfNeeded()
                await mainQueueFence()
                image(familyImage(of: owner.sidebar.sessionTitle, hosts: []), mode: mode, testName: testName)
            case .stopped, .starting, .keyboard:
                if state == .keyboard {
                    let row = try XCTUnwrap(list.visualEntries.firstIndex { $0.id == .session(notes) })
                    list.table.selectRowIndexes([row], byExtendingSelection: false)
                    list.table.keyboardSelection = true
                    Sidebar.grantFocus(in: owner.window) { XCTAssertTrue(owner.window.makeFirstResponder(list.table)) }
                    let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: row, makeIfNecessary: true) as? SessionHeaderCell)
                    let event = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseEntered, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: owner.window.windowNumber, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil))
                    cell.mouseEntered(with: event)
                }
                list.layoutSubtreeIfNeeded()
                await mainQueueFence()
                image(familyImage(of: list, in: CGRect(x: 0, y: 0, width: list.bounds.width, height: min(list.bounds.height, list.table.frame.height + 12)), hosts: []), mode: mode, testName: testName)
            case .menu, .pointedMenu:
                let panel = SessionMenuPanel()
                defer { panel.close() }
                panel.appearance = NSAppearance(named: appearance)
                let rows = sessionMenuRows(groups: [.init(id: place, place: .local, directory: .init(instance: instance, sessions: [.open(id: main.session, name: "main", nodes: []), .closed(id: notes.session, name: "notes"), .closed(id: release.session, name: "release")]))], selected: main, elsewhere: [])
                panel.update(rows)
                panel.place(try XCTUnwrap(SessionMenuPanel.Anchor(title: owner.sidebar.sessionTitle, contentHeight: owner.window.contentLayoutRect.height)))
                panel.orderFront(nil)
                let content = try XCTUnwrap(panel.contentView)
                if state == .pointedMenu {
                    var views = content.subviews, row: NSView?
                    while let view = views.popLast() {
                        if view.accessibilityLabel() == "notes, stopped" { row = view; break }
                        views += view.subviews
                    }
                    let pointed = try XCTUnwrap(row)
                    pointed.mouseMoved(with: try XCTUnwrap(NSEvent.mouseEvent(with: .mouseMoved, location: pointed.convert(NSPoint(x: 40, y: 13), to: nil), modifierFlags: [], timestamp: 0, windowNumber: panel.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0)))
                }
                content.layoutSubtreeIfNeeded()
                content.display()
                await mainQueueFence()
                image(familyImage(of: content, hosts: []), mode: mode, testName: testName)
            case .palette, .switchPalette:
                let entries = [
                    PaletteEntry(id: .session(main), title: "main", detail: "Session · Local", icon: .symbol("rectangle.stack"), operation: .session(main, state: .open)),
                    PaletteEntry(id: .session(notes), title: "Session · Local › notes", detail: "stopped", icon: .symbol("rectangle.stack"), operation: .session(notes, state: .closed)),
                    PaletteEntry(id: .session(release), title: "Session · Local › release", detail: "stopped", icon: .symbol("rectangle.stack"), operation: .session(release, state: .closed)),
                ]
                let palette = PaletteView(runtime: runtime, entries: entries)
                palette.sessionEntries = { entries }
                let panel = PalettePanel(palette: palette, closed: {})
                defer { panel.close() }
                panel.appearance = NSAppearance(named: appearance)
                panel.place(over: owner)
                panel.makeKeyAndOrderFront(nil)
                if state == .switchPalette { palette.enter(.sessions) }
                _ = palette.control(palette.field, textView: NSTextView(), doCommandBy: #selector(NSResponder.moveDown(_:)))
                palette.layoutSubtreeIfNeeded()
                await mainQueueFence()
                image(familyImage(of: palette, hosts: []), mode: mode, testName: testName)
            }
        }
    }

    private func image(_ image: NSImage, mode: String, testName: String) {
        let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
        let failure = withSnapshotTesting(record: record ? .all : .never) { verifySnapshot(of: image, as: .pixels, named: mode, testName: testName) }
        if let failure, !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
    }
}
