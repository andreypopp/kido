import AppKit
import KoClientKit
import KoModel
import SnapshotTesting
import XCTest
@testable import Kido

@MainActor final class PaneSidebarDragTests: AppWindowCase {
    private enum State { case rows, arrival, refuses, dropped }

    func testPaneDragOverAnotherWindowsRows() async throws { try await scene(.rows) }
    func testPaneDragAfterTheSpringLoad() async throws { try await scene(.arrival) }
    func testPaneDragRefusingRows() async throws { try await scene(.refuses) }
    func testPaneDragAfterTheDrop() async throws { try await scene(.dropped) }

    func testDockButtonDragOverAnotherWindowsRows() async throws {
        NSApp.appearance = NSAppearance(named: .aqua)
        try loadRuntime()
        let pane = koPane("printf '\\033]2;make test\\007'; exec /bin/sleep 60")
        let docs = koPane("printf '\\033]2;@docs\\007'; exec /bin/sleep 60")
        let float = pane.dropFirst(8).dropLast()
        _ = try await KoServer.launch(dir: directory.path)
        try await koPut(directory.path, #"[{"name":"work","windows":[{"name":"Shell","tree":{"split":"h","children":[\#(pane),\#(pane)]}},{"name":"Docs","tree":\#(docs)}],"floats":[{"pane":\#(float),"x":8,"y":4,"cols":40,"rows":10}]}]"#)
        let app = AppDelegate(runtime: runtime)
        app.testConfigureConnection = { $0.testServerDir = self.directory.path; $0.testEndpoint = .unix(self.directory.path + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        owner.window.orderFront(nil)
        owner.sidebar.list.chooseFilter(.all)
        let first = WindowID(number: 1), id = PaneID(number: 4)
        try await wait("the drag fixture is ready") {
            owner.testSession?.windows[first]?.visualGeometryReady == true && owner.testSession?.pane(id)?.window is FloatWindow
        }
        owner.window.setContentSize(NSSize(width: 1100, height: 740))
        owner.sidebar.isCollapsed = false
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        root.layoutSubtreeIfNeeded()
        let session = try XCTUnwrap(owner.testSession)
        let driver = try XCTUnwrap(session.floatLayer(of: id))
        let list = owner.sidebar.list
        try await wait("the sidebar has the other window's row") { list.visualEntries.contains { if case .pane(_, let row) = $0 { row.root == WindowID(number: 2) } else { false } } }
        let chrome = try XCTUnwrap(driver.visualChromes.first { $0.pane == id })
        let host = try XCTUnwrap(chrome.window as? FloatWindow)
        let button = host.dock
        let start = host.convertPoint(toScreen: button.convert(NSPoint(x: button.bounds.midX, y: button.bounds.midY), to: nil))
        func event(_ type: NSEvent.EventType, _ screen: NSPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: host.convertPoint(fromScreen: screen), modifierFlags: [], timestamp: 0,
                windowNumber: host.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        let index = try XCTUnwrap(list.visualEntries.firstIndex { if case .pane(_, let row) = $0 { row.root == WindowID(number: 2) } else { false } })
        let rect = list.table.rect(ofRow: index)
        let row = owner.window.convertPoint(toScreen: list.table.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil))
        session.springLoadDelay = 60
        host.sendEvent(try event(.leftMouseDown, start))
        driver.continueDrag(try event(.leftMouseDragged, row))
        XCTAssertEqual(list.paneDrag?.target, .rows(WindowID(number: 2)))
        for dark in [false, true] {
            await applyTheme(dark: dark, to: owner.window)
            root.layoutSubtreeIfNeeded()
            list.layoutSubtreeIfNeeded()
            driver.continueDrag(try event(.leftMouseDragged, row))
            XCTAssertEqual(host.alphaValue, runtime.chromeTheme.outageAlpha)
            for view in session.views where !view.isHidden || view === driver {
                for pane in view.displayedPanes where !pane.isHidden { await presentedFrame(pane) }
            }
            let image = familyImage(of: root, hosts: [host] + [driver.visualChipWindow].compactMap { $0 }, extend: true)
            checkSnapshot { verifySnapshot(of: image, as: .pixels, named: dark ? "dark" : "light", record: $0) }
        }
        driver.cancelDrag()
    }

    func testNewWindowListTailWindowed() async throws { try await newWindowListTail(.windowed) }
    func testNewWindowListTailGrouped() async throws { try await newWindowListTail(.grouped) }
    func testNewWindowListTailFloatingFullScreen() async throws { try await newWindowListTail(.floating) }
    func testNewWindowListTailWithASoleTiledPane() async throws { try await newWindowListTail(.sole) }

    func testNewWindowListTailWithAFullList() async throws { try await newWindowListTail(.full) }

    private enum TailScene { case windowed, grouped, floating, sole, full }

    private func applyTheme(dark: Bool, to window: NSWindow) async {
        guard dark else { window.appearance = NSAppearance(named: .aqua); return }
        let changed = expectation(description: "the dark theme is applied")
        let previous = runtime.onConfigChange
        runtime.onConfigChange = { previous(); changed.fulfill() }
        defer { runtime.onConfigChange = previous }
        window.appearance = NSAppearance(named: .darkAqua)
        NSApp.appearance = NSAppearance(named: .darkAqua)
        await fulfillment(of: [changed], timeout: 20)
    }

    private func newWindowListTail(_ scene: TailScene, file: StaticString = #filePath, testName: String = #function) async throws {
        NSApp.appearance = NSAppearance(named: .aqua)
        try loadRuntime()
        let pane = koPane("printf '\\033]2;make test\\007'; exec /bin/sleep 60")
        let tree = scene == .sole || scene == .floating ? pane : #"{"split":"h","children":[\#(pane),\#(pane)]}"#
        let extra = scene == .full ? (3...26).map { #",{"name":"w\#($0)","tree":\#(pane)}"# }.joined() : ""
        let floats = scene == .floating ? #","floats":[{"pane":\#(pane.dropFirst(8).dropLast()),"x":12,"y":4,"cols":24,"rows":8}]"# : ""
        let name = scene == .grouped ? "a-long-session-name-for-the-window-move" : "work"
        _ = try await KoServer.launch(dir: directory.path)
        try await koPut(directory.path, #"[{"name":"\#(name)","windows":[{"name":"Shell","tree":\#(tree)},{"name":"Docs","tree":\#(pane)}\#(extra)]\#(floats)}]"#)
        let app = AppDelegate(runtime: runtime)
        app.testConfigureConnection = { $0.testServerDir = self.directory.path; $0.testEndpoint = .unix(self.directory.path + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        owner.window.orderFront(nil)
        let first = WindowID(number: 1), id = PaneID(number: scene == .sole ? 1 : scene == .floating ? 3 : 2)
        try await wait("the source window is ready") { owner.testSession?.windows[first]?.visualGeometryReady == true }
        owner.sidebar.list.chooseFilter(scene == .grouped ? .all : .session)
        owner.window.setContentSize(NSSize(width: 1100, height: 740))
        owner.sidebar.isCollapsed = false
        let session = try XCTUnwrap(owner.testSession)
        if scene == .floating {
            try await wait("the fixture float has its saved geometry") {
                let float = owner.testModel?.layout.layout.openSessions.first?.floats.first
                return session.pane(id)?.window is FloatWindow && session.floatLayer(of: id)?.visualGeometryReady == true
                    && float?.pane == id && float?.x == 12 && float?.y == 4 && float?.cols == 24 && float?.rows == 8
            }
            owner.window.makeKeyAndOrderFront(nil)
            let entered = expectation(description: "fullscreen entered")
            let observer = NotificationCenter.default.addObserver(forName: NSWindow.didEnterFullScreenNotification, object: owner.window, queue: .main) { _ in entered.fulfill() }
            owner.window.toggleFullScreen(nil)
            await fulfillment(of: [entered], timeout: 10)
            NotificationCenter.default.removeObserver(observer)
            owner.sidebar.isCollapsed = true
            // The float stays where it is during a Dock button drag, so it must not lie under the sidebar.
            let host = try XCTUnwrap(session.pane(id)?.window as? FloatWindow)
            host.setFrameOrigin(NSPoint(x: owner.window.frame.maxX - host.frame.width - 40, y: host.frame.minY))
            try await wait("the float is clear of the sidebar") { !session.editing() }
        }
        let driver = try XCTUnwrap(scene == .floating ? session.floatLayer(of: id) : session.windows[first])
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        let list = owner.sidebar.list
        for dark in [false, true] {
            await applyTheme(dark: dark, to: owner.window)
            if scene == .full {
                let scroll = list.visualScroll
                scroll.contentView.scroll(to: .zero)
                scroll.reflectScrolledClipView(scroll.contentView)
            }
            if scene == .floating {
                owner.sidebar.dismissFloating()
                owner.window.makeKeyAndOrderFront(nil)
                owner.sidebar.focusSidebar(nil)
                XCTAssertTrue(owner.sidebar.isFloating)
            }
            root.layoutSubtreeIfNeeded()
            list.layoutSubtreeIfNeeded()
            let chrome = try XCTUnwrap(driver.visualChromes.first { $0.pane == id })
            let source = try XCTUnwrap(chrome.window)
            let dock = (source as? FloatWindow)?.dock
            let start = dock.map { $0.convert(NSPoint(x: $0.bounds.midX, y: $0.bounds.midY), to: nil) }
                ?? chrome.convert(NSPoint(x: chrome.toolbarFrame.midX, y: chrome.toolbarFrame.midY), to: nil)
            func event(_ type: NSEvent.EventType, _ screen: NSPoint) throws -> NSEvent {
                try XCTUnwrap(NSEvent.mouseEvent(with: type, location: source.convertPoint(fromScreen: screen), modifierFlags: [], timestamp: 0,
                    windowNumber: source.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
            }
            let point = source.convertPoint(toScreen: start)
            if scene == .floating { try driver.beginDock(id, event(.leftMouseDown, point), clickDocks: true) }
            else { try driver.beginDrag(id, event(.leftMouseDown, point)) }
            let rest = NSPoint(x: point.x + 12, y: point.y)
            try driver.continueDrag(event(.leftMouseDragged, rest))
            if scene != .sole { XCTAssertNotNil(list.paneDrag?.newWindow) }
            XCTAssertEqual(list.visualFilterControl.accessibilityLabel(), list.filter.label)
            if scene == .full { XCTAssertTrue(list.visualListTail.isHidden) }
            for view in session.views where !view.isHidden || view === driver {
                for pane in view.displayedPanes where !pane.isHidden { await presentedFrame(pane) }
            }
            for hover in [false, true] {
                if hover {
                    if scene == .full {
                        let scroll = list.visualScroll, clip = scroll.contentView
                        let beyondEnd = clip.bounds.offsetBy(dx: 0, dy: clip.documentRect.height)
                        clip.scroll(to: clip.constrainBoundsRect(beyondEnd).origin)
                        scroll.reflectScrolledClipView(clip)
                        XCTAssertEqual(list.visualTailFrame.height, list.metrics.filterHeight, accuracy: 1)
                    }
                    let tail = owner.window.convertToScreen(list.convert(list.visualTailFrame, to: nil))
                    let end = NSPoint(x: tail.midX, y: scene == .floating ? tail.maxY - 5 : tail.midY)
                    try driver.continueDrag(event(.leftMouseDragged, end))
                    if scene == .floating {
                        XCTAssertEqual(source.alphaValue, runtime.chromeTheme.outageAlpha)
                        let body = try XCTUnwrap(driver.visualChipBody)
                        XCTAssertEqual(body.minY, tail.maxY + 4, accuracy: 0.5)
                    }
                }
                XCTAssertEqual(list.paneDrag?.target, hover && scene != .sole ? .newWindow : nil)
                list.layoutSubtreeIfNeeded()
                let chip = [driver.visualChipWindow].compactMap { $0 }
                let image = if scene == .floating { try fullscreenHostImage(owner, root: root, overlays: chip) }
                    else { familyImage(of: root, hosts: chip, extend: true) }
                checkSnapshot { record in
                    withSnapshotTesting(record: record ? .all : .never) {
                        verifySnapshot(of: image, as: .pixels, named: "\(dark ? "dark" : "light")-\(hover ? "hover" : "rest")", file: file, testName: testName)
                    }
                }
            }
            driver.cancelDrag()
            XCTAssertEqual(list.visualFilterControl.accessibilityLabel(), list.filter.label)
        }
    }

    private func scene(_ state: State, file: StaticString = #filePath, testName: String = #function) async throws {
        NSApp.appearance = NSAppearance(named: .aqua)
        try loadRuntime()
        let pane = koPane("printf '\\033]2;make test\\007'; exec /bin/sleep 60")
        let docs = koPane("printf '\\033]2;@docs\\007'; exec /bin/sleep 60")
        _ = try await KoServer.launch(dir: directory.path)
        try await koPut(directory.path, #"[{"name":"work","windows":[{"name":"Shell","tree":{"split":"h","children":[\#(pane),\#(pane)]}},{"name":"Docs","tree":\#(docs)}]},{"name":"other","windows":[{"name":"Other","tree":\#(pane)}]}]"#)
        let app = AppDelegate(runtime: runtime)
        app.testConfigureConnection = { $0.testServerDir = self.directory.path; $0.testEndpoint = .unix(self.directory.path + "/socket") }
        let owner = try XCTUnwrap(app.open(.local))
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        owner.window.orderFront(nil)
        owner.sidebar.list.chooseFilter(.all)
        try await wait("the drag fixture is ready") { owner.testSession?.windows[WindowID(number: 1)]?.visualGeometryReady == true }
        owner.window.setContentSize(NSSize(width: 1100, height: 740))
        owner.sidebar.isCollapsed = false
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        root.layoutSubtreeIfNeeded()
        let session = try XCTUnwrap(owner.testSession)
        let driver = try XCTUnwrap(session.windows[WindowID(number: 1)])
        let source = PaneID(number: 2), destination = WindowID(number: 2)
        let chrome = try XCTUnwrap(driver.visualChromes.first { $0.pane == source })
        let start = chrome.convert(NSPoint(x: chrome.bounds.midX, y: 12), to: nil)
        func event(_ type: NSEvent.EventType, _ point: NSPoint) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: 0,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        }
        let list = owner.sidebar.list
        try await wait("both sessions have sidebar rows") { list.visualEntries.contains { if case .pane(_, let row) = $0 { row.root == WindowID(number: 3) } else { false } } }
        let index = try XCTUnwrap(list.visualEntries.firstIndex {
            if case .pane(_, let row) = $0 { return row.root == (state == .refuses ? WindowID(number: 3) : destination) }
            return false
        })
        let rect = list.table.rect(ofRow: index)
        let row = list.table.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil)
        session.springLoadDelay = state == .rows || state == .refuses ? 60 : 0.01
        try driver.beginDrag(source, event(.leftMouseDown, start))
        try driver.continueDrag(event(.leftMouseDragged, row))
        list.layoutSubtreeIfNeeded()
        for (index, entry) in list.visualEntries.enumerated() {
            switch entry {
            case .pane(let target, let row):
                let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: index, makeIfNecessary: true) as? SidebarCell)
                let own: Bool = if case .pane(_, let pane) = row.id { pane == source } else { false }
                XCTAssertEqual(cell.alphaValue, target != list.visualTarget || own ? list.theme.outageAlpha : 1)
            case .session(let header):
                let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: index, makeIfNecessary: true) as? SessionHeaderCell)
                XCTAssertEqual(cell.alphaValue, header.target == list.visualTarget ? 1 : list.theme.outageAlpha)
            default: break
            }
        }
        if state == .arrival || state == .dropped {
            try await wait("the destination spring-loads") { owner.shownWindow == destination }
            let target = try XCTUnwrap(session.windows[destination]?.visualChromes.first)
            let edge = target.convert(NSPoint(x: target.bounds.width * 0.82, y: target.bounds.midY), to: nil)
            try driver.continueDrag(event(.leftMouseDragged, edge))
            if state == .dropped {
                try driver.continueDrag(event(.leftMouseUp, edge))
                try await wait("the moved pane arrives") { owner.testModel?.selection.pane == source && owner.testNavigationIdle }
            }
        }
        for dark in [false, true] {
            await applyTheme(dark: dark, to: owner.window)
            root.layoutSubtreeIfNeeded()
            list.layoutSubtreeIfNeeded()
            if state == .rows || state == .refuses { try driver.continueDrag(event(.leftMouseDragged, row)) }
            for view in session.views where !view.isHidden {
                for pane in view.displayedPanes where !pane.isHidden { await presentedFrame(pane) }
            }
            if state == .arrival, let target = session.windows[destination]?.visualChromes.first {
                let edge = target.convert(NSPoint(x: target.bounds.width * 0.82, y: target.bounds.midY), to: nil)
                try driver.continueDrag(event(.leftMouseDragged, edge))
            }
            list.layoutSubtreeIfNeeded()
            let image = familyImage(of: root, hosts: [driver.visualChipWindow].compactMap { $0 }, extend: true)
            checkSnapshot { verifySnapshot(of: image, as: .pixels, named: dark ? "dark" : "light", record: $0, file: file, testName: testName) }
            if state == .arrival, let target = session.windows[destination]?.visualChromes.first {
                let edge = target.convert(NSPoint(x: target.bounds.maxX - 4, y: target.bounds.midY), to: nil)
                try driver.continueDrag(event(.leftMouseDragged, edge))
                let image = familyImage(of: root, hosts: [driver.visualChipWindow].compactMap { $0 }, extend: true)
                checkSnapshot { verifySnapshot(of: image, as: .pixels, named: dark ? "dark-window-edge" : "light-window-edge", record: $0, file: file, testName: testName) }
            }
        }
        driver.cancelDrag()
    }
}
