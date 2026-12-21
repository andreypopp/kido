import AppKit
import GhosttyKit
import XCTest
import SnapshotTesting
import KoModel
import SidebarFeed
import PaneGeometry
@testable import Kido

let headerPaperRGB: [String: [Double]] = [
    "fffaf0": [255, 250, 240],
    "fffaf0-shifted": [247.35, 242.5, 232.8],
    "172029": [23, 32, 41],
    "172029-shifted": [29.96, 38.69, 47.42],
    "white": [255, 255, 255],
    "fff9ec-shifted": [247.35, 241.53, 228.92],
]

func assertPaperPixel(_ image: NSBitmapImageRep, x: Int, y: Int, expected: [Double], _ message: String = "",
                      file: StaticString = #filePath, line: UInt = #line) throws {
    let pixels = try XCTUnwrap(image.converting(to: .sRGB, renderingIntent: .default), file: file, line: line)
    let color = try XCTUnwrap(pixels.colorAt(x: x, y: y), file: file, line: line)
    XCTAssertEqual(color.alphaComponent, 1, accuracy: 0.001, message, file: file, line: line)
    for (value, expected) in zip([color.redComponent, color.greenComponent, color.blueComponent], expected) {
        XCTAssertEqual(value * 255, expected, accuracy: 2, message, file: file, line: line)
    }
}

@MainActor private func toolbarOverflowViews(in root: NSView) -> [NSView] {
    var descendants = root.subviews
    var result: [NSView] = []
    while let view = descendants.popLast() {
        descendants.append(contentsOf: view.subviews)
        let name = String(describing: type(of: view))
        if !view.isHiddenOrHasHiddenAncestor, !view.visibleRect.isEmpty,
           name.localizedCaseInsensitiveContains("clippeditems") || name.localizedCaseInsensitiveContains("overflow") || (view as? NSButton)?.title == "»" {
            result.append(view)
        }
    }
    return result
}

@MainActor private func checkToolbarControls(_ sidebar: Sidebar, in window: NSWindow, _ context: String,
                                            file: StaticString = #filePath, line: UInt = #line) throws -> NSButton {
    let toolbar = try XCTUnwrap(window.toolbar, file: file, line: line)
    let item = try XCTUnwrap(toolbar.visibleItems?.first { $0.itemIdentifier.rawValue == "sessionTitle" }, context, file: file, line: line)
    let host = try XCTUnwrap(item.view, file: file, line: line)
    let controls = try XCTUnwrap(sidebar.visualNewWindow.superview, file: file, line: line)
    let toggle = try XCTUnwrap(controls.subviews.compactMap { $0 as? NSButton }.first { $0.toolTip == "Toggle Sidebar" }, file: file, line: line)
    XCTAssertTrue(sidebar.sessionTitle.isDescendant(of: host), context, file: file, line: line)
    XCTAssertTrue(toggle.isDescendant(of: host), context, file: file, line: line)
    XCTAssertTrue(sidebar.visualNewWindow.isDescendant(of: host), context, file: file, line: line)
    XCTAssertFalse(toolbar.items.contains { $0.itemIdentifier.rawValue == "toggleSidebar" || $0.itemIdentifier == .flexibleSpace }, context, file: file, line: line)
    let docked = !sidebar.isCollapsed && !sidebar.isFloating
    XCTAssertFalse(host.isHiddenOrHasHiddenAncestor, context, file: file, line: line)
    XCTAssertEqual(toggle.convert(toggle.bounds, to: nil).maxX + 7, host.convert(host.bounds, to: nil).maxX, accuracy: 0.5, context, file: file, line: line)
    if docked {
        XCTAssertGreaterThan(host.bounds.width, controls.bounds.width + ceil(sidebar.sessionTitle.image?.size.width ?? 0), context, file: file, line: line)
        XCTAssertGreaterThan(sidebar.sessionTitle.cell?.titleRect(forBounds: sidebar.sessionTitle.bounds).width ?? 0, 0, context, file: file, line: line)
    }
    XCTAssertEqual(sidebar.visualNewWindow.isHidden, !docked, context, file: file, line: line)
    let chevron = try XCTUnwrap(sidebar.sessionTitle.cell).imageRect(forBounds: sidebar.sessionTitle.bounds)
    let next = docked ? sidebar.visualNewWindow as NSButton : toggle
    let gap = next.convert(next.bounds, to: nil).minX - sidebar.sessionTitle.convert(chevron, to: nil).maxX
    XCTAssertGreaterThanOrEqual(gap, -0.5, "HEAD's image-frame gap is zero: \(context)", file: file, line: line)
    for button in docked ? [toggle, sidebar.visualNewWindow as NSButton] : [toggle] {
        let owner = try XCTUnwrap(button.window, file: file, line: line)
        XCTAssertTrue(owner === window || window.styleMask.contains(.fullScreen), context, file: file, line: line)
        XCTAssertFalse(button.isHiddenOrHasHiddenAncestor, context, file: file, line: line)
        let frame = button.convert(button.bounds, to: nil)
        XCTAssertGreaterThan(frame.width, 0, context, file: file, line: line)
        XCTAssertGreaterThan(frame.height, 0, context, file: file, line: line)
        XCTAssertTrue(NSRect(origin: .zero, size: owner.frame.size).contains(frame), context, file: file, line: line)
        let root = try XCTUnwrap(owner.contentView?.superview, file: file, line: line)
        let hit = root.hitTest(root.convert(NSPoint(x: frame.midX, y: frame.midY), from: nil))
        XCTAssertTrue(hit === button || hit?.isDescendant(of: button) == true, context, file: file, line: line)
        if docked {
            let dock = window.convertToScreen(sidebar.list.convert(sidebar.list.bounds, to: nil))
            let actual = owner.convertToScreen(frame)
            XCTAssertGreaterThanOrEqual(actual.minX, dock.minX, context, file: file, line: line)
            XCTAssertLessThanOrEqual(actual.maxX, dock.maxX + 0.5, context, file: file, line: line)
        }
    }
    return toggle
}

@MainActor final class ToolbarTests: VisualTestCase {
    func testOverflowFinder() async throws {
        final class Delegate: NSObject, NSToolbarDelegate {
            func toolbarDefaultItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] { [.init("oversized")] }
            func toolbarAllowedItemIdentifiers(_ toolbar: NSToolbar) -> [NSToolbarItem.Identifier] { [.init("oversized")] }
            func toolbar(_ toolbar: NSToolbar, itemForItemIdentifier id: NSToolbarItem.Identifier, willBeInsertedIntoToolbar flag: Bool) -> NSToolbarItem? {
                guard id.rawValue == "oversized" else { return nil }
                let item = NSToolbarItem(itemIdentifier: id)
                item.label = "Oversized"
                item.menuFormRepresentation = NSMenuItem(title: item.label, action: nil, keyEquivalent: "")
                let view = NSView()
                view.translatesAutoresizingMaskIntoConstraints = false
                NSLayoutConstraint.activate([
                    view.widthAnchor.constraint(equalToConstant: 800),
                    view.heightAnchor.constraint(equalToConstant: 28),
                ])
                item.view = view
                return item
            }
        }
        let delegate = Delegate()
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 220, height: 180), styleMask: [.titled, .resizable], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.close() }
        let toolbar = NSToolbar(identifier: "OverflowFinder")
        toolbar.delegate = delegate
        toolbar.displayMode = .iconOnly
        window.toolbar = toolbar
        window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
        window.orderFront(nil)
        let root = try XCTUnwrap(window.contentView?.superview)
        root.layoutSubtreeIfNeeded()
        window.display()
        await mainQueueFence()
        withExtendedLifetime(delegate) {
            XCTAssertFalse(toolbar.items.first?.isVisible ?? true)
            let overflow = toolbarOverflowViews(in: root)
            XCTAssertFalse(overflow.isEmpty)
            for view in overflow {
                let frame = view.convert(view.bounds, to: root)
                let hit = root.hitTest(NSPoint(x: frame.midX, y: frame.midY))
                XCTAssertTrue(hit === view || hit?.isDescendant(of: view) == true)
            }
        }
    }

    func testTabUnreadLabels() throws {
        let fixture = fixtureSnapshot(window: 0, pane: 0, [("main", [
            .window(.init(id: .init(number: 0), children: [
                fixtureItem(4, "Other pane", piLifecycle(), records: [.idle(.init(id: "", label: "8"))]),
                fixtureItem(0, "Koa reference", piLifecycle(), records: [.idle(.init(id: "", label: "3"))]),
            ])),
            fixtureNode(1, "Release 0.32", piLifecycle(), records: [.idle(.init(id: "", label: "12"))]),
            fixtureNode(2, "Protocol notes for release and verification", piLifecycle(), records: [.idle(.init(id: "", label: "99+"))]),
            fixtureNode(3, "Terminal", shellLifecycle()),
        ])])
        let entries = SessionModel(fixture: fixture).navigation(fixture, activePanes: [0, 1, 2, 3].reduce(into: [:]) {
            $0[WindowID(number: $1)] = PaneID(number: $1)
        }).tabs
        XCTAssertEqual(entries.map(\.unread), ["3", "12", "99+", nil])
        XCTAssertEqual(entries.map(\.active), [true, false, false, false])
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("tab-unread-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        let board = NSPasteboard(name: .init("tab-unread-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        for (name, background, foreground) in [("light", "fff9ec", "424242"), ("dark", "171717", "c9c9c9")] {
            try configYAML(at: config, background: background, foreground: foreground).write(to: config, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let owner = privateOwner(host: .local, runtime: runtime, start: false)
            defer { owner.close() }
            owner.window.setContentSize(NSSize(width: 720, height: 360))
            owner.sidebar.isCollapsed = true
            let tabs = owner.sidebar.tabs
            tabs.entries = entries
            owner.window.display()
            tabs.layoutSubtreeIfNeeded()
            let labels = tabs.accessibilityChildren()?.compactMap { ($0 as? NSAccessibilityElement)?.accessibilityLabel() }
            XCTAssertEqual(labels?.map { $0.components(separatedBy: ", ").dropFirst().first }, ["3 unread", "12 unread", "99+ unread", nil])
            let image = try headerImage(tabs)
            checkSnapshot { verifySnapshot(of: image, as: .pixels, named: name, record: $0) }
        }
    }

    func testTabActivityMarks() throws {
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("tab-marks-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        let board = NSPasteboard(name: .init("tab-marks-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        for (name, hex) in [("light", "fffaf0"), ("dark", "172029")] {
            try configYAML(at: config, background: hex, foreground: name == "light" ? "424242" : "c9c9c9").write(to: config, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let owner = privateOwner(host: .local, runtime: runtime, start: false)
            defer { owner.close() }
            let tabs = owner.sidebar.tabs
            tabs.entries = [.init(id: WindowID(number: 0), name: "Running", active: true, status: .running),
                            .init(id: WindowID(number: 1), name: "Done", active: false, status: .done)]
            let root = try XCTUnwrap(owner.window.contentView?.superview)
            if owner.sidebar.isCollapsed { owner.sidebar.toggleSidebar(nil) }
            root.layoutSubtreeIfNeeded()
            owner.window.display()
            for mode in ["collapsed", "docked", "collapsed", "floating", "docked"] {
                if mode == "floating" { owner.sidebar.focusSidebar(nil) }
                else { owner.sidebar.toggleSidebar(nil) }
                root.layoutSubtreeIfNeeded()
                owner.window.display()
                let activity = mode != "docked"
                XCTAssertEqual(owner.sidebar.isFloating, mode == "floating")
                XCTAssertGreaterThan(tabs.labelRect(0).minX, 20)
                let labels = tabs.accessibilityChildren()?.compactMap { ($0 as? NSAccessibilityElement)?.accessibilityLabel() } ?? []
                XCTAssertTrue(labels.contains("Window: Running — running"))
                XCTAssertTrue(labels.contains("Window: Done — done"))
                let image = try headerImage(tabs)
                let pixels = try XCTUnwrap(image.cgImage(forProposedRect: nil, context: nil, hints: nil))
                var data = [UInt8](repeating: 0, count: pixels.width * pixels.height * 4)
                let context = try XCTUnwrap(CGContext(data: &data, width: pixels.width, height: pixels.height, bitsPerComponent: 8,
                                                      bytesPerRow: pixels.width * 4, space: CGColorSpace(name: CGColorSpace.sRGB)!,
                                                      bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
                context.draw(pixels, in: CGRect(x: 0, y: 0, width: pixels.width, height: pixels.height))
                var green = 0
                for pixel in stride(from: 0, to: data.count, by: 4) {
                    let red = Double(data[pixel]), greenComponent = Double(data[pixel + 1]), blue = Double(data[pixel + 2])
                    if greenComponent > 127.5 && greenComponent > red * 1.5 && greenComponent > blue * 1.5 { green += 1 }
                }
                XCTAssertEqual(green > 0, activity, "\(mode) visible marks")
                if mode != "floating" {
                    let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
                    if let failure = verifySnapshot(of: image, as: .pixels, named: "\(name)-\(mode)", record: record),
                       !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
                }
            }
        }
    }

    func testReopenKeepsTitleAndControlsInOneItem() async throws {
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        let owner = try XCTUnwrap(delegate.open(.remote("toolbar-order-\(UUID().uuidString)"), start: false))
        defer { owner.close() }
        let sidebar = owner.sidebar
        if let screen = NSScreen.main { owner.window.setFrameOrigin(NSPoint(x: screen.visibleFrame.minX + 40, y: screen.visibleFrame.minY + 40)) }
        NSApp.activate(ignoringOtherApps: true)
        owner.window.makeKeyAndOrderFront(nil)
        try await wait("order window key", within: 5) { NSApp.isActive && owner.window.isKeyWindow }
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        func click() throws {
            let toggle = try checkToolbarControls(sidebar, in: owner.window, "before order click")
            let rect = toggle.convert(toggle.bounds, to: nil)
            let point = NSPoint(x: rect.midX, y: rect.midY)
            try self.click(window: owner.window, point: point)
        }
        for width in [sidebar.minSidebarWidth, max(306, sidebar.minSidebarWidth)] {
            for name in ["main", "customer-onboarding-pipeline-refactor-experiment"] {
                sidebar.isCollapsed = false
                sidebar.splitView.setPosition(width, ofDividerAt: 0)
                sidebar.updateSession(SessionModel(sessions: [.init(id: SessionID(number: 0), name: name, window: WindowID(number: 0))], session: SessionID(number: 0)), hostLabel: nil)
                root.layoutSubtreeIfNeeded()
                owner.window.display()
                try click()
                try await wait("combined fixture collapsed", within: 5) { sidebar.isCollapsed && sidebar.list.isHiddenOrHasHiddenAncestor }
                try click()
                try await wait("order fixture reopened", within: 5) { !sidebar.isCollapsed && sidebar.list.visibleRect.width >= width - 0.5 }
                _ = try checkToolbarControls(sidebar, in: owner.window, "settled reopen dock=\(width) long=\(name != "main")")
                XCTAssertTrue(toolbarOverflowViews(in: root).isEmpty)
                if width == 306, name != "main" {
                    for draggedWidth in [CGFloat(360), 288] {
                        sidebar.splitView.setPosition(draggedWidth, ofDividerAt: 0)
                        root.layoutSubtreeIfNeeded()
                        owner.window.display()
                        await mainQueueFence()
                        _ = try checkToolbarControls(sidebar, in: owner.window, "resized dock=\(draggedWidth)")
                        XCTAssertTrue(toolbarOverflowViews(in: root).isEmpty)
                    }
                }
            }
        }
    }

    func testDockedToolbarAfterRestoredFrame() async throws {
        let suite = "restored-toolbar-\(UUID().uuidString)"
        let preferences = try XCTUnwrap(UserDefaults(suiteName: suite))
        defer { preferences.removePersistentDomain(forName: suite) }
        let board = NSPasteboard(name: .init(suite))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let screen = try XCTUnwrap(NSScreen.main)
        let saved = NSRect(x: screen.visibleFrame.minX + 40, y: screen.visibleFrame.minY + 40,
                           width: min(1440, screen.visibleFrame.width - 80), height: min(700, screen.visibleFrame.height - 80))
        WindowFrames(preferences: preferences).save(saved)
        let owner = privateOwner(host: .local, runtime: runtime, start: false, preferences: preferences)
        defer { owner.close() }
        let sidebar = owner.sidebar
        XCTAssertFalse(owner.window.isKeyWindow)
        XCTAssertEqual(owner.window.frame.size, saved.size)
        sidebar.updateSession(SessionModel(sessions: [.init(id: SessionID(number: 0), name: "customer-onboarding-pipeline-refactor-experiment", window: WindowID(number: 0))], session: SessionID(number: 0)), hostLabel: nil)
        owner.window.orderFront(nil)
        for mode in ["docked", "closed", "floating"] {
            sidebar.dismissFloating()
            sidebar.isCollapsed = mode != "docked"
            if mode == "floating" { sidebar.focusSidebar(nil) }
            for (index, width) in [CGFloat(800), saved.width, 900, saved.width, 800, saved.width].enumerated() {
                owner.window.setFrame(NSRect(x: saved.minX, y: saved.minY, width: width, height: saved.height), display: false)
                sidebar.splitView.setPosition(sidebar.minSidebarWidth, ofDividerAt: 0)
                let root = try XCTUnwrap(owner.window.contentView?.superview)
                root.layoutSubtreeIfNeeded()
                owner.window.display()
                await mainQueueFence()
                root.layoutSubtreeIfNeeded()
                var descendants = root.subviews
                while let view = descendants.popLast() {
                    descendants.append(contentsOf: view.subviews)
                    let name = String(describing: type(of: view))
                    if name == "NSTitlebarView" || name == "NSToolbarView" {
                        XCTAssertEqual(view.frame.width, owner.window.frame.width, accuracy: 0.5,
                            "\(mode) step=\(index): \(name) must follow the window")
                    }
                }
                XCTAssertFalse(owner.window.isKeyWindow)
                XCTAssertTrue(toolbarOverflowViews(in: root).isEmpty)
                _ = try checkToolbarControls(sidebar, in: owner.window, "\(mode) restored step=\(index) width=\(width)")
            }
        }
    }

    func testFloatingTitleItemOwnership() async throws {
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        for mode in SidebarFilter.allCases {
            let owner = privateOwner(host: .local, runtime: runtime, start: false)
            defer { owner.close() }
            let sidebar = owner.sidebar
            sidebar.filter = mode
            owner.window.setContentSize(NSSize(width: 900, height: 560))
            sidebar.isCollapsed = false
            sidebar.splitView.setPosition(292, ofDividerAt: 0)
            owner.window.display()
            let reopenWidth = owner.window.frame.width
            sidebar.toggleSidebar(nil)
            XCTAssertTrue(sidebar.isCollapsed)
            sidebar.toggleSidebar(nil)
            XCTAssertFalse(sidebar.isCollapsed)
            owner.window.display()
            owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
            XCTAssertEqual(owner.window.frame.width, reopenWidth, "\(mode): reopening preserves window width")
            let toolbar = try XCTUnwrap(owner.window.toolbar)
            let title = try XCTUnwrap(toolbar.items.first { $0.itemIdentifier.rawValue == "sessionTitle" })
            let titleView = try XCTUnwrap(title.view)
            let other = NSToolbar(identifier: "other-\(mode)")
            let item = try XCTUnwrap(sidebar.toolbar(other, itemForItemIdentifier: title.itemIdentifier, willBeInsertedIntoToolbar: false))
            XCTAssertFalse(item.view === titleView)
            XCTAssertTrue(sidebar.sessionTitle.isDescendant(of: titleView))
            XCTAssertTrue(title.view === titleView)
            for name in ["main", "customer-onboarding-pipeline-refactor-experiment"] {
                sidebar.updateSessionTitle(name, hostLabel: nil)
                sidebar.isCollapsed = true
                let width = owner.window.frame.width
                sidebar.focusSidebar(nil)
                XCTAssertTrue(sidebar.isFloating)
                owner.window.display()
                owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
                XCTAssertEqual(owner.window.frame.width, width)
                XCTAssertEqual(sidebar.sessionTitle.title, name)
                XCTAssertFalse(sidebar.sessionTitle.isHiddenOrHasHiddenAncestor)
                XCTAssertTrue(sidebar.sessionTitle.window === owner.window)
                sidebar.dismissFloating()
            }
        }
    }

    func testShownRenameAndToolbarToggles() async throws {
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        let screen = try XCTUnwrap(NSScreen.main)
        let owners = try (0..<2).map { index in
            try XCTUnwrap(delegate.open(.remote("shown-toolbar-\(index)-\(UUID().uuidString)"), start: false))
        }
        defer { owners.forEach { $0.close() } }
        for (index, owner) in owners.enumerated() {
            owner.window.setFrame(NSRect(x: screen.visibleFrame.minX + 20 + CGFloat(index * 24),
                y: screen.visibleFrame.minY + 20 + CGFloat(index * 24), width: 900, height: 560), display: false)
            owner.sidebar.isCollapsed = false
            owner.sidebar.updateSession(SessionModel(sessions: [.init(id: SessionID(number: 0), name: "main", window: WindowID(number: 0))], session: SessionID(number: 0)), hostLabel: nil)
            owner.sidebar.splitView.setPosition(owner.sidebar.minSidebarWidth, ofDividerAt: 0)
            owner.window.orderFront(nil)
        }
        let owner = owners[0], sidebar = owner.sidebar
        NSApp.activate(ignoringOtherApps: true)
        owner.window.makeKeyAndOrderFront(nil)
        try await wait("shown rename window key", within: 5) { NSApp.isActive && owner.window.isKeyWindow }
        sidebar.splitView.setPosition(sidebar.minSidebarWidth, ofDividerAt: 0)
        owner.window.display()
        func check(_ phase: String) throws {
            let fullscreen = owner.window.styleMask.contains(.fullScreen)
            for owner in owners where !fullscreen || owner === owners[0] {
                let sidebar = owner.sidebar
                let root = try XCTUnwrap(owner.window.contentView?.superview)
                root.layoutSubtreeIfNeeded()
                let toolbar = try XCTUnwrap(owner.window.toolbar)
                let overflow = toolbarOverflowViews(in: root)
                XCTAssertTrue(owner.window.isVisible)
                XCTAssertTrue(screen.frame.intersects(owner.window.frame))
                XCTAssertTrue(overflow.isEmpty, "\(phase): no » overflow")
                _ = try checkToolbarControls(sidebar, in: owner.window, phase)
                let title = try XCTUnwrap(toolbar.visibleItems?.first { $0.itemIdentifier.rawValue == "sessionTitle" })
                XCTAssertTrue(title.isVisible, phase)
                XCTAssertTrue(sidebar.sessionTitle.window === title.view?.window, phase)
                XCTAssertNotNil(sidebar.sessionTitle.window, phase)
            }
        }
        try check("shown-short")
        sidebar.updateSession(SessionModel(sessions: [.init(id: SessionID(number: 0), name: "customer-onboarding-pipeline-refactor-experiment", window: WindowID(number: 0))], session: SessionID(number: 0)), hostLabel: nil)
        owner.window.display()
        try check("shown-rename")
        for cycle in 0..<3 {
            for keyboard in [false, true] {
                for closed in [true, false] {
                    let phase = "cycle-\(cycle)-\(keyboard ? "shortcut" : "click")-\(closed ? "closed" : "open")"
                    owner.window.makeMain()
                    owner.window.makeKeyAndOrderFront(nil)
                    XCTAssertTrue(owner.window.isMainWindow, phase)
                    XCTAssertTrue(owner.window.isKeyWindow, phase)
                    let toggle = try checkToolbarControls(sidebar, in: owner.window, phase + " before")
                    let frame = toggle.convert(toggle.bounds, to: nil)
                    let point = NSPoint(x: frame.midX, y: frame.midY)
                    if keyboard {
                        let down = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.command, .shift], timestamp: ProcessInfo.processInfo.systemUptime,
                            windowNumber: owner.window.windowNumber, context: nil, characters: "S", charactersIgnoringModifiers: "S", isARepeat: false, keyCode: 1))
                        let up = try XCTUnwrap(NSEvent.keyEvent(with: .keyUp, location: .zero, modifierFlags: [.command, .shift], timestamp: ProcessInfo.processInfo.systemUptime,
                            windowNumber: owner.window.windowNumber, context: nil, characters: "S", charactersIgnoringModifiers: "S", isARepeat: false, keyCode: 1))
                        NSApp.sendEvent(down)
                        NSApp.sendEvent(up)
                    } else { try click(window: try XCTUnwrap(toggle.window), point: point) }
                    try await wait(phase + " final geometry", within: 5) {
                        sidebar.isCollapsed == closed && (closed ? sidebar.list.isHiddenOrHasHiddenAncestor || sidebar.list.visibleRect.isEmpty
                            : abs(sidebar.list.bounds.width - sidebar.minSidebarWidth) < 0.5 && sidebar.list.visibleRect.width >= sidebar.minSidebarWidth - 0.5)
                    }
                    try check(phase)
                }
            }
        }
        for entering in [true, false] {
            let notification: NSNotification.Name = entering ? NSWindow.didEnterFullScreenNotification : NSWindow.didExitFullScreenNotification
            let finished = expectation(description: notification.rawValue)
            let observer = NotificationCenter.default.addObserver(forName: notification, object: owner.window, queue: .main) { _ in finished.fulfill() }
            owner.window.toggleFullScreen(nil)
            await fulfillment(of: [finished], timeout: 5)
            NotificationCenter.default.removeObserver(observer)
            try check(entering ? "fullscreen" : "windowed")
        }
    }

    func testDockedTabsDoNotCoverTerminal() async throws {
        let board = NSPasteboard(name: .init("docked-band-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 0), font: 13) { _ in })
        defer { pane.dispose(); owner.close() }
        let sidebar = owner.sidebar
        owner.window.appearance = NSAppearance(named: .darkAqua)
        pane.frame = sidebar.content.bounds
        pane.autoresizingMask = [.width, .height]
        sidebar.content.addSubview(pane)
        owner.window.orderFront(nil)
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        enum Mode { case docked, collapsed, floating }
        for count in [1, 2] {
            sidebar.tabs.entries = SessionModel(session: SessionID(number: 0), windows: (0..<count).map {
                .init(id: WindowID(number: UInt32($0)), name: "Shell")
            }, window: WindowID(number: 0)).navigation(nil).tabs
            for mode in [Mode.docked, .collapsed, .docked, .floating, .docked] {
                sidebar.dismissFloating()
                sidebar.isCollapsed = mode != .docked
                if mode == .floating { sidebar.focusSidebar(nil) }
                root.layoutSubtreeIfNeeded()
                owner.window.display()
                await mainQueueFence()
                root.layoutSubtreeIfNeeded()
                let header = sidebar.tabs.visualHeader
                let visible = !header.isHiddenOrHasHiddenAncestor && header.superview != nil
                XCTAssertEqual(visible, mode != .docked, "\(count) windows \(mode): tab background visibility")
                pane.visualFeed(Data("\u{1b}[2J\u{1b}[Hfirst row".utf8))
                let content = try terminalContent(pane)
                let firstRow = pane.convert(NSRect(x: 0, y: pane.bounds.maxY - content.renderInsets.top - pane.cell.height,
                                                  width: pane.bounds.width, height: pane.cell.height), to: root)
                if mode == .docked, visible, header.isOpaque {
                    XCTAssertFalse(header.convert(header.visibleRect, to: root).intersects(firstRow),
                                   "\(count) windows \(mode): opaque tab background covers terminal first row")
                }
            }
        }
    }

    func testTopPaneClickAndSelectionReachTerminal() async throws {
        let board = NSPasteboard(name: .init("top-pane-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        var input = Data()
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 0), font: 13) { input.append($0) })
        defer { pane.dispose(); owner.close() }
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        let sidebar = owner.sidebar
        sidebar.isCollapsed = false
        sidebar.updateSessionTitle("main", hostLabel: nil)
        let chrome = PaneChrome(pane: pane.pane, runtime: runtime)
        chrome.frame = sidebar.content.bounds
        chrome.autoresizingMask = [.width, .height]
        sidebar.content.addSubview(chrome)
        pane.frame = chrome.bounds
        pane.autoresizingMask = [.width, .height]
        chrome.addSubview(pane)
        pane.chromeViews.forEach { chrome.addSubview($0) }
        pane.onFindChange = { [weak pane, weak chrome] in
            if let find = pane?.find, let chrome { chrome.addSubview(find) }
        }
        owner.window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
        NSApp.activate(ignoringOtherApps: true)
        owner.window.makeKeyAndOrderFront(nil)
        try await wait("top pane window key", within: 5) { NSApp.isActive && owner.window.isKeyWindow }
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        root.layoutSubtreeIfNeeded()
        sidebar.viewDidLayout()
        root.layoutSubtreeIfNeeded()
        chrome.content = chrome.bounds
        pane.layoutSubtreeIfNeeded()
        let openedHeight = pane.bounds.height
        XCTAssertEqual(pane.convert(pane.bounds, to: root).maxY, root.bounds.maxY, accuracy: 0.5)
        sidebar.toggleSidebar(nil)
        root.layoutSubtreeIfNeeded()
        sidebar.viewDidLayout()
        root.layoutSubtreeIfNeeded()
        XCTAssertEqual(openedHeight - pane.bounds.height, root.bounds.maxY - owner.window.contentLayoutRect.maxY, accuracy: 0.5)
        sidebar.toggleSidebar(nil)
        root.layoutSubtreeIfNeeded()
        sidebar.viewDidLayout()
        root.layoutSubtreeIfNeeded()
        XCTAssertEqual(pane.bounds.height, openedHeight, accuracy: 0.5)
        chrome.content = chrome.bounds
        pane.visualFeed(Data("\u{1b}[?1000h\u{1b}[?1006h\u{1b}[2J\u{1b}[Halpha beta\r\ngamma delta".utf8))
        let content = try terminalContent(pane)
        func point(_ column: Int) -> NSPoint {
            pane.convert(NSPoint(x: pane.cell.width * (CGFloat(column) + 0.5),
                                 y: pane.bounds.height - content.renderInsets.top - pane.cell.height * 0.5), to: nil)
        }
        func send(_ type: NSEvent.EventType, _ location: NSPoint) throws {
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: location, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: type == .leftMouseUp ? 0 : 1))
            NSApp.sendEvent(event)
        }
        XCTAssertGreaterThan(point(2).y, root.bounds.maxY - 44)
        XCTAssertTrue(root.hitTest(root.convert(point(2), from: nil)) === pane)
        let windowFrame = owner.window.frame
        try send(.leftMouseDown, point(2))
        try send(.leftMouseUp, point(2))
        try await wait("top-row mouse report", within: 5) { String(decoding: input, as: UTF8.self).contains("\u{1b}[<0;3;1M") }
        XCTAssertTrue(String(decoding: input, as: UTF8.self).contains("\u{1b}[<0;3;1m"))
        pane.visualFeed(Data("\u{1b}[?1000l\u{1b}[?1006l".utf8))
        try send(.leftMouseDown, point(0))
        try send(.leftMouseDragged, point(5))
        try send(.leftMouseUp, point(5))
        XCTAssertEqual(pane.readSelection(), "alpha")
        XCTAssertEqual(owner.window.frame, windowFrame, "terminal selection must not drag the window")
        pane.runtimeMark = .unavailable(.init(name: "buildbox", source: .config), routed: true)
        pane.needsLayout = true
        pane.layoutSubtreeIfNeeded()
        let pill = try XCTUnwrap(chrome.subviews.first { $0 is RuntimePill })
        XCTAssertFalse(pill.isHidden)
        XCTAssertEqual(pill.frame.minY, 8, accuracy: 0.5)
        let pillPoint = pill.convert(NSPoint(x: pill.bounds.midX, y: pill.bounds.midY), to: root)
        let pillHit = root.hitTest(pillPoint)
        XCTAssertTrue(pill.toolTip == nil ? pillHit === pane : pillHit === pill || pillHit?.isDescendant(of: pill) == true)
        pane.toggleCopyMode(nil)
        XCTAssertNotNil(pane.copyMode)
        pane.needsLayout = true
        pane.layoutSubtreeIfNeeded()
        let copy = try XCTUnwrap(chrome.subviews.first { ($0.subviews.first as? NSTextField)?.stringValue == "COPY" })
        XCTAssertEqual(copy.frame.minY, 8, accuracy: 0.5)
        XCTAssertTrue(root.hitTest(copy.convert(NSPoint(x: copy.bounds.midX, y: copy.bounds.midY), to: root)) === pane)
        pane.endCopy()
        pane.showFind()
        let find = try XCTUnwrap(pane.find)
        chrome.addSubview(find)
        pane.needsLayout = true
        pane.layoutSubtreeIfNeeded()
        find.layoutSubtreeIfNeeded()
        XCTAssertEqual(find.frame.minY, 8, accuracy: 0.5)
        let fieldPoint = find.field.convert(NSPoint(x: find.field.bounds.midX, y: find.field.bounds.midY), to: root)
        let fieldHit = root.hitTest(fieldPoint)
        XCTAssertTrue(fieldHit === find.field || fieldHit?.isDescendant(of: find.field) == true)
        XCTAssertTrue(owner.window.makeFirstResponder(find.field))
        find.close()
        let toolbar = PaneToolbar(runtime: runtime)
        chrome.addSubview(toolbar)
        toolbar.frame = chrome.toolbarFrame
        toolbar.alphaValue = 1
        var commands: [PaneCommand] = []
        toolbar.update(command: { commands.append($0) }, zoomed: false, canZoom: false, canDrag: false, floatState: nil, drag: { _ in })
        let split = try XCTUnwrap(toolbar.subviews.compactMap { $0 as? IconButton }.first { $0.toolTip == "Split right" })
        let splitPoint = split.convert(NSPoint(x: split.bounds.midX, y: split.bounds.midY), to: nil)
        XCTAssertTrue(root.hitTest(root.convert(splitPoint, from: nil)) === split)
        let up = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseUp, location: splitPoint, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: owner.window.windowNumber, context: nil, eventNumber: 2, clickCount: 1, pressure: 0))
        NSApp.postEvent(up, atStart: true)
        try send(.leftMouseDown, splitPoint)
        XCTAssertEqual(commands.count, 1)
        guard case .split(.right)? = commands.first else { return XCTFail("top-row toolbar click must split right") }
        let entered = expectation(description: "fullscreen entered")
        let enterObserver = NotificationCenter.default.addObserver(forName: NSWindow.didEnterFullScreenNotification, object: owner.window, queue: .main) { _ in entered.fulfill() }
        defer { NotificationCenter.default.removeObserver(enterObserver) }
        if let screen = NSScreen.main { owner.window.setFrameOrigin(NSPoint(x: screen.visibleFrame.minX + 40, y: screen.visibleFrame.minY + 40)) }
        owner.window.toggleFullScreen(nil)
        await fulfillment(of: [entered], timeout: 5)
        let fullRoot = try XCTUnwrap(owner.window.contentView?.superview)
        fullRoot.layoutSubtreeIfNeeded()
        sidebar.viewDidLayout()
        fullRoot.layoutSubtreeIfNeeded()
        XCTAssertEqual(pane.convert(pane.bounds, to: fullRoot).maxY, fullRoot.bounds.maxY, accuracy: 0.5)
        XCTAssertNil(owner.window.toolbar?.items.first { $0.itemIdentifier.rawValue == "windowTabs" })
        if let host = sidebar.sessionTitle.window, host !== owner.window {
            let paneLeft = owner.window.convertPoint(toScreen: pane.convert(NSPoint(x: pane.bounds.minX, y: pane.bounds.maxY), to: nil)).x
            XCTAssertLessThanOrEqual(host.frame.maxX, paneLeft + 0.5)
        }
        func checkFullscreenTitle(_ phase: String) throws {
            fullRoot.layoutSubtreeIfNeeded()
            sidebar.viewDidLayout()
            fullRoot.layoutSubtreeIfNeeded()
            _ = try checkToolbarControls(sidebar, in: owner.window, phase)
            let title = sidebar.sessionTitle
            let host = try XCTUnwrap(title.window)
            let frame = title.convert(title.bounds, to: nil)
            XCTAssertTrue(NSRect(origin: .zero, size: host.frame.size).contains(frame), phase)
            let hostRoot = try XCTUnwrap(host.contentView?.superview)
            let center = hostRoot.convert(NSPoint(x: frame.midX, y: frame.midY), from: nil)
            XCTAssertTrue(hostRoot.hitTest(center) === title.superview, phase)
        }
        let sidebarItem = sidebar.splitViewItems[0]
        let thickness = (sidebarItem.minimumThickness, sidebarItem.maximumThickness)
        (sidebarItem.minimumThickness, sidebarItem.maximumThickness) = (255.5, 255.5)
        defer { (sidebarItem.minimumThickness, sidebarItem.maximumThickness) = thickness }
        try checkFullscreenTitle("fullscreen docked")
        let toolbarWindow = try XCTUnwrap(sidebar.sessionTitle.window)
        XCTAssertFalse(toolbarWindow === owner.window)
        let separator = sidebar.visualSeparator
        let line = owner.window.convertToScreen(separator.convert(separator.bounds, to: nil))
        XCTAssertEqual(line.minX - owner.window.frame.minX, 255.5)
        XCTAssertEqual(line.maxY, owner.window.frame.maxY)
        XCTAssertFalse(toolbarWindow.frame.intersects(line), "the toolbar window \(toolbarWindow.frame) covers the sidebar separator \(line)")
        sidebar.toggleSidebar(nil)
        try await wait("fullscreen closed", within: 5) { sidebar.isCollapsed && sidebar.list.isHiddenOrHasHiddenAncestor }
        try checkFullscreenTitle("fullscreen closed")
        sidebar.focusSidebar(nil)
        try await wait("fullscreen floating", within: 5) { sidebar.isFloating }
        try checkFullscreenTitle("fullscreen floating")
        sidebar.toggleSidebar(nil)
        try await wait("fullscreen dock restored", within: 5) { !sidebar.isCollapsed && !sidebar.isFloating }
        try checkFullscreenTitle("fullscreen restored")
        XCTAssertEqual(pane.convert(pane.bounds, to: fullRoot).maxY, fullRoot.bounds.maxY, accuracy: 0.5)
        pane.visualFeed(Data("\u{1b}[?1000h\u{1b}[?1006h\u{1b}[2J\u{1b}[Halpha beta".utf8))
        input.removeAll()
        XCTAssertTrue(fullRoot.hitTest(fullRoot.convert(point(2), from: nil)) === pane)
        try send(.leftMouseDown, point(2))
        try send(.leftMouseUp, point(2))
        try await wait("fullscreen top-row mouse report", within: 5) { String(decoding: input, as: UTF8.self).contains("\u{1b}[<0;3;1M") }
        pane.visualFeed(Data("\u{1b}[?1000l\u{1b}[?1006l".utf8))
        try send(.leftMouseDown, point(0))
        try send(.leftMouseDragged, point(5))
        try send(.leftMouseUp, point(5))
        XCTAssertEqual(pane.readSelection(), "alpha")
        let exited = expectation(description: "fullscreen exited")
        let exitObserver = NotificationCenter.default.addObserver(forName: NSWindow.didExitFullScreenNotification, object: owner.window, queue: .main) { _ in exited.fulfill() }
        defer { NotificationCenter.default.removeObserver(exitObserver) }
        owner.window.toggleFullScreen(nil)
        await fulfillment(of: [exited], timeout: 5)
    }

    func testLongSessionTitleStartsVisible() async throws {
        let sidebar = Sidebar(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        sidebar.updateSessionTitle("customer-onboarding-pipeline-refactor-experiment", hostLabel: nil)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 560),
                              styleMask: [.titled, .closable, .miniaturizable, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.contentViewController = nil; window.close() }
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.contentViewController = sidebar
        let root = try XCTUnwrap(window.contentView?.superview)
        root.layoutSubtreeIfNeeded()
        sidebar.splitView.setPosition(292, ofDividerAt: 0)
        let toolbar = NSToolbar(identifier: "LongTitleStartsVisible")
        toolbar.delegate = sidebar
        toolbar.displayMode = .iconOnly
        window.toolbar = toolbar
        window.toolbarStyle = .unified
        window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
        window.orderFront(nil)
        for width in [CGFloat(292), sidebar.minSidebarWidth, sidebar.minSidebarWidth + 0.5, 320] {
            sidebar.splitView.setPosition(width, ofDividerAt: 0)
            root.layoutSubtreeIfNeeded()
            window.display()
            await mainQueueFence()
            root.layoutSubtreeIfNeeded()
            _ = try checkToolbarControls(sidebar, in: window, "cold width=\(width)")
            let title = try XCTUnwrap(toolbar.visibleItems?.first { $0.itemIdentifier.rawValue == "sessionTitle" })
            XCTAssertTrue(title.isVisible)
            XCTAssertTrue(sidebar.sessionTitle.window === window)
        }
    }

    func testLongSessionTitle() async throws {
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("long-title-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        let board = NSPasteboard(name: .init("long-title-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let name = "customer-onboarding-pipeline-refactor-experiment"
        let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
        for (theme, hex) in [("light", "fffaf0"), ("dark", "172029")] {
            try configYAML(at: config, background: hex).write(to: config, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let owner = privateOwner(host: .remote("buildbox"), runtime: runtime, start: false)
            defer { owner.close() }
            owner.window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
            owner.window.orderFront(nil)
            let sidebar = owner.sidebar
            let root = try XCTUnwrap(owner.window.contentView?.superview)
            var localOrigin: NSPoint?
            var programs: [NewPaneProgram] = []
            sidebar.tabs.addWindow.invoke = { programs.append(.clicked(NSApp.currentEvent)) }
            for (index, identity) in ([nil, "developer@buildbox.production.eu-west.example.net", nil] as [String?]).enumerated() {
                let origin: NSPoint
                if index == 2 {
                    origin = try XCTUnwrap(localOrigin)
                } else {
                    sidebar.dismissFloating()
                    sidebar.isCollapsed = false
                    sidebar.splitView.setPosition(320, ofDividerAt: 0)
                    sidebar.updateSessionTitle("main", hostLabel: identity)
                    root.layoutSubtreeIfNeeded()
                    owner.window.display()
                    await mainQueueFence()
                    origin = sidebar.sessionTitle.convert(sidebar.sessionTitle.textOrigin, to: nil)
                    if identity == nil { localOrigin = origin }
                }
                sidebar.updateSessionTitle(name, hostLabel: identity)
                let modes = index == 2 ? ["minimum-after-identity"] : ["wide", "minimum", "toggle-closed", "toggle-reopened", "collapsed", "floating", "collapsed-after-floating", "minimum-after-floating"]
                for mode in modes {
                    if mode == "toggle-closed" || mode == "toggle-reopened" {
                        sidebar.toggleSidebar(nil)
                        try await wait("\(mode) state", within: 5) {
                            root.layoutSubtreeIfNeeded()
                            owner.window.display()
                            return mode == "toggle-closed" ? sidebar.isCollapsed : !sidebar.isCollapsed && !sidebar.isFloating
                        }
                    } else {
                        sidebar.dismissFloating()
                        sidebar.isCollapsed = mode.hasPrefix("collapsed") || mode == "floating"
                        if mode == "floating" { sidebar.focusSidebar(nil) }
                        else if !sidebar.isCollapsed { sidebar.splitView.setPosition(mode == "wide" ? 320 : sidebar.minSidebarWidth, ofDividerAt: 0) }
                    }
                    XCTAssertTrue(owner.window.isVisible)
                    if mode == "toggle-closed" { XCTAssertTrue(sidebar.isCollapsed) }
                    if mode == "toggle-reopened" {
                        XCTAssertFalse(sidebar.isCollapsed)
                        XCTAssertFalse(sidebar.isFloating)
                    }
                    let toolbar = try XCTUnwrap(owner.window.toolbar)
                    let item = try XCTUnwrap(toolbar.items.first { $0.itemIdentifier.rawValue == "sessionTitle" })
                    let toggle = try XCTUnwrap(sidebar.visualNewWindow.superview?.subviews.compactMap { $0 as? NSButton }.first { $0.toolTip == "Toggle Sidebar" })
                    let plus = sidebar.visualNewWindow
                    let docked = !sidebar.isCollapsed && !sidebar.isFloating
                    try await wait("title layout \(theme)-\(index)-\(mode)", within: 5) {
                        root.layoutSubtreeIfNeeded()
                        owner.window.display()
                        guard item.isVisible, sidebar.sessionTitle.window === owner.window else { return false }
                        let title = sidebar.sessionTitle.convert(sidebar.sessionTitle.bounds, to: nil)
                        return title.width > 20 && (!sidebar.isCollapsed || title.width <= 200)
                    }
                    _ = try checkToolbarControls(sidebar, in: owner.window, mode)
                    let overflow = toolbarOverflowViews(in: root)
                    XCTAssertTrue(overflow.isEmpty, "no » overflow button: \(mode), \(overflow)")
                    if mode == "toggle-reopened" {
                        XCTAssertEqual(sidebar.list.bounds.width, sidebar.minSidebarWidth, accuracy: 0.5)
                    }
                    XCTAssertTrue(item.isVisible, "title must stay out of overflow: \(mode)")
                    XCTAssertTrue(sidebar.sessionTitle.window === owner.window)
                    let text = sidebar.sessionTitle.convert(sidebar.sessionTitle.textOrigin, to: nil)
                    XCTAssertEqual(text.x, origin.x, accuracy: 0.5, mode)
                    XCTAssertEqual(text.y, origin.y, accuracy: 0.5, mode)
                    XCTAssertEqual(sidebar.sessionTitle.toolTip, identity.map { "\(name) — \($0)" } ?? name)
                    XCTAssertEqual(sidebar.tabs.isHidden, docked)
                    XCTAssertEqual(plus.isHidden, !docked)
                    let title = sidebar.sessionTitle.convert(sidebar.sessionTitle.bounds, to: nil)
                    let titleHit = root.hitTest(root.convert(NSPoint(x: title.midX, y: title.midY), from: nil))
                    XCTAssertTrue(titleHit === sidebar.sessionTitle.superview)
                    let toggleRect = toggle.convert(toggle.bounds, to: nil)
                    if sidebar.isCollapsed {
                        XCTAssertLessThanOrEqual(title.width, 200)
                    } else {
                        let anchor = docked ? plus : toggle
                        let image = try XCTUnwrap(sidebar.sessionTitle.cell?.imageRect(forBounds: sidebar.sessionTitle.bounds))
                        let chevron = sidebar.sessionTitle.convert(image, to: nil)
                        XCTAssertGreaterThanOrEqual(anchor.convert(anchor.bounds, to: nil).minX - chevron.maxX, -0.5, mode)
                    }
                    if docked {
                        let plusRect = plus.convert(plus.bounds, to: nil)
                        XCTAssertEqual(plusRect.maxX + 6, toggleRect.minX, accuracy: 0.5)
                        XCTAssertNil(toolbar.items.first { $0.itemIdentifier.rawValue == "windowTabs" })
                        let pane = sidebar.content.convert(sidebar.content.bounds, to: root)
                        XCTAssertEqual(pane.maxY, root.bounds.maxY, accuracy: 0.5)
                        let titlebar = try XCTUnwrap(root.subviews.first { String(describing: type(of: $0)) == "NSTitlebarContainerView" })
                        XCTAssertLessThanOrEqual(titlebar.frame.maxX, sidebar.list.convert(sidebar.list.bounds, to: root).maxX + 0.5)
                        if index == 0, mode == "wide" {
                            for flags in [NSEvent.ModifierFlags(), .option] {
                                let point = NSPoint(x: plusRect.midX, y: plusRect.midY)
                                try click(window: owner.window, point: point, modifiers: flags)
                            }
                            XCTAssertEqual(programs, [.shell, .agent])
                        }
                    }
                    if identity != nil {
                        let titleCell = try XCTUnwrap(sidebar.sessionTitle.cell)
                        let drawnName = titleCell.titleRect(forBounds: sidebar.sessionTitle.bounds)
                        let chevron = titleCell.imageRect(forBounds: sidebar.sessionTitle.bounds)
                        XCTAssertLessThan(drawnName.width, (sidebar.sessionTitle.title as NSString).size(withAttributes: [.font: try XCTUnwrap(sidebar.sessionTitle.font)]).width, "remote name must truncate")
                        XCTAssertEqual(sidebar.sessionTitle.font?.pointSize, 14)
                        XCTAssertEqual(sidebar.sessionTitle.frame.height, 28)
                        XCTAssertEqual(drawnName.height, 22)
                        XCTAssertEqual(chevron.minX - drawnName.maxX, 6, accuracy: 0.01, "chevron follows the name's ink")
                    }
                    if identity == nil {
                        let image = try XCTUnwrap(sidebar.sessionTitle.cell?.imageRect(forBounds: sidebar.sessionTitle.bounds))
                        XCTAssertGreaterThan(image.width, 0)
                        XCTAssertGreaterThanOrEqual(image.minX, sidebar.sessionTitle.bounds.minX)
                        XCTAssertLessThanOrEqual(image.maxX, sidebar.sessionTitle.bounds.maxX)
                    }
                    if index < 2, ["wide", "minimum", "collapsed", "floating"].contains(mode) {
                        let image = try croppedImage(root, to: NSRect(x: root.bounds.minX, y: root.bounds.maxY - 44, width: root.bounds.width, height: 44))
                        let failure = withSnapshotTesting(record: record ? .all : .never) {
                            verifySnapshot(of: image, as: .pixels, named: "\(theme)-\(identity == nil ? "local" : "remote")-\(mode)")
                        }
                        if let failure, !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
                    }
                }
            }
        }
    }

    func testShortSessionTitleAfterIdentityChanges() async throws {
        let board = NSPasteboard(name: .init("short-title-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close() }
        owner.window.orderFront(nil)
        let sidebar = owner.sidebar
        sidebar.isCollapsed = false
        sidebar.splitView.setPosition(320, ofDividerAt: 0)
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        sidebar.isCollapsed = true
        var localX: CGFloat?
        var localGap: CGFloat?
        for identity in [nil, "developer@buildbox", nil] as [String?] {
            sidebar.updateSessionTitle("main", hostLabel: identity)
            root.layoutSubtreeIfNeeded()
            owner.window.display()
            await mainQueueFence()
            let title = sidebar.sessionTitle
            XCTAssertEqual(title.font?.pointSize, 14)
            XCTAssertEqual(title.cell?.titleRect(forBounds: title.bounds).height, 22)
            _ = try checkToolbarControls(sidebar, in: owner.window, identity ?? "local")
            if identity == nil {
                let x = title.convert(title.textOrigin, to: nil).x
                if let localX { XCTAssertEqual(x, localX, accuracy: 0.5) }
                else { localX = x }
                let image = try XCTUnwrap(title.cell).imageRect(forBounds: title.bounds)
                let gap = image.minX - (try XCTUnwrap(title.cell)).titleRect(forBounds: title.bounds).maxX
                let toggle = try XCTUnwrap(sidebar.visualNewWindow.superview?.subviews.first { ($0 as? NSButton)?.toolTip == "Toggle Sidebar" })
                XCTAssertEqual(toggle.convert(toggle.bounds, to: nil).minX - title.convert(image, to: nil).maxX, 0, accuracy: 0.5, "short local title matches HEAD gap")
                XCTAssertEqual(gap, 6, accuracy: 0.01, "chevron must follow the short title's ink")
                if let localGap { XCTAssertEqual(gap, localGap, accuracy: 0.5) }
                else { localGap = gap }
            }
        }
    }

    func testFlatSessionStrip() async throws {
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("flat-title-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        let board = NSPasteboard(name: .init("flat-title-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        for (theme, hex) in [("light", "fffaf0"), ("dark", "172029")] {
            try configYAML(at: config, background: hex, foreground: theme == "light" ? "424242" : "C9C9C9").write(to: config, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let owner = privateOwner(host: .local, runtime: runtime, start: false)
            defer { owner.close() }
            owner.window.orderFront(nil)
            let sidebar = owner.sidebar
            let root = try XCTUnwrap(owner.window.contentView?.superview)
            sidebar.tabs.entries = SessionModel(session: SessionID(number: 0), windows: ["@ko", "@review", "Terminal", "npm run dev"].enumerated().map { .init(id: WindowID(number: UInt32($0.offset)), name: $0.element) }, window: WindowID(number: 1)).navigation(nil).tabs
            for (identity, host) in [("local", nil), ("remote", "andrey@devbox")] as [(String, String?)] {
                sidebar.updateSessionTitle("kido", hostLabel: host)
                for closed in [false, true] {
                    sidebar.isCollapsed = closed
                    root.layoutSubtreeIfNeeded()
                    owner.window.display()
                    await mainQueueFence()
                    XCTAssertEqual(sidebar.sessionTitle.theme, runtime.chromeTheme)
                    XCTAssertEqual(sidebar.sessionTitle.font, NSFont.systemFont(ofSize: 14, weight: .semibold))
                    let image = try croppedImage(root, to: NSRect(x: 0, y: root.bounds.maxY - 52, width: root.bounds.width, height: 52))
                    checkSnapshot { verifySnapshot(of: image, as: .pixels, named: "\(theme)-\(identity)-\(closed ? "closed-7B" : "current-3A")", record: $0) }
                }
            }
        }
    }

    func testSessionTitleInk() throws {
        let title = Sidebar.SessionTitleButton(frame: NSRect(x: 0, y: 0, width: 180, height: 28))
        title.title = "xx"
        title.isBordered = false
        title.theme = Chrome.Theme(background: .black, foreground: .white, palette: [.white, .orange, .blue, .red, .green])
        for host in [nil, "host"] as [String?] {
            title.hostLabel = host
            let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 360, pixelsHigh: 56, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
            bitmap.size = title.bounds.size
            title.cacheDisplay(in: title.bounds, to: bitmap)
            func ink(_ rect: NSRect) throws -> NSRect {
                var points: [NSPoint] = []
                for y in 0..<bitmap.pixelsHigh {
                    for x in 0..<bitmap.pixelsWide where rect.contains(NSPoint(x: (CGFloat(x) + 0.5) / 2, y: (CGFloat(y) + 0.5) / 2)) {
                        if bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0 > 0.5 { points.append(NSPoint(x: x, y: y)) }
                    }
                }
                let left = try XCTUnwrap(points.map(\.x).min())
                let right = try XCTUnwrap(points.map(\.x).max()) + 1
                let top = try XCTUnwrap(points.map(\.y).min())
                let bottom = try XCTUnwrap(points.map(\.y).max()) + 1
                return NSRect(x: left / 2, y: top / 2, width: (right - left) / 2, height: (bottom - top) / 2)
            }
            let cell = try XCTUnwrap(title.cell)
            let name = try ink(cell.titleRect(forBounds: title.bounds))
            let chevron = try ink(cell.imageRect(forBounds: title.bounds))
            XCTAssertEqual(chevron.minX - name.maxX, 6, accuracy: 0.5)
            XCTAssertEqual(chevron.midY, name.midY, accuracy: 0.5, "Chevron follows lowercase ink")
        }
    }

    func testRemoteSessionTitleHeight() async throws {
        let board = NSPasteboard(name: .init("title-height-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close() }
        owner.window.orderFront(nil)
        let sidebar = owner.sidebar
        sidebar.updateSessionTitle("main", hostLabel: "developer@buildbox")
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        for fullscreen in [false, true] {
            if fullscreen {
                let entered = expectation(description: "fullscreen entered")
                let observer = NotificationCenter.default.addObserver(forName: NSWindow.didEnterFullScreenNotification, object: owner.window, queue: .main) { _ in entered.fulfill() }
                owner.window.toggleFullScreen(nil)
                await fulfillment(of: [entered], timeout: 5)
                NotificationCenter.default.removeObserver(observer)
            }
            for mode in ["docked", "closed", "floating"] {
                sidebar.dismissFloating()
                sidebar.isCollapsed = mode != "docked"
                if mode == "floating" { sidebar.focusSidebar(nil) }
                root.layoutSubtreeIfNeeded()
                sidebar.viewDidLayout()
                owner.window.display()
                await mainQueueFence()
                let item = try XCTUnwrap(sidebar.sessionTitle.superview?.superview)
                var previousStrip: CGFloat?
                for identity in [nil, "developer@buildbox", nil] as [String?] {
                    sidebar.updateSessionTitle("main", hostLabel: identity)
                    root.layoutSubtreeIfNeeded()
                    item.window?.contentView?.superview?.layoutSubtreeIfNeeded()
                    owner.window.display()
                    await mainQueueFence()
                    let frame = item.convert(item.bounds, to: nil)
                    let visible = item.convert(item.visibleRect, to: nil)
                    let parent = try XCTUnwrap(item.superview)
                    let parentFrame = parent.convert(parent.visibleRect, to: nil)
                    let context = "\(fullscreen ? "fullscreen" : "windowed") \(mode), \(identity ?? "local")"
                    XCTAssertEqual(item.frame.height, 28, accuracy: 0.5, context)
                    let title = sidebar.sessionTitle
                    XCTAssertEqual(title.frame.height, 28, accuracy: 0.5, context)
                    XCTAssertEqual(title.convert(title.bounds, to: item).midY, item.bounds.midY, accuracy: 0.5, context)
                    let controls = try XCTUnwrap(sidebar.visualNewWindow.superview)
                    XCTAssertEqual(controls.frame.height, 28, accuracy: 0.5, context)
                    XCTAssertEqual(controls.frame.midY, item.bounds.midY, accuracy: 0.5, context)
                    for button in controls.subviews {
                        XCTAssertEqual(button.frame.height, 28, accuracy: 0.5, context)
                        XCTAssertEqual(button.frame.midY, controls.bounds.midY, accuracy: 0.5, context)
                    }
                    XCTAssertTrue(visible.insetBy(dx: -0.5, dy: -0.5).contains(frame), "\(context): visible \(visible), host \(frame)")
                    XCTAssertTrue(parentFrame.insetBy(dx: -0.5, dy: -0.5).contains(frame), "\(context): parent \(parentFrame), host \(frame)")
                    let toolbarWindow = try XCTUnwrap(item.window)
                    let strip = mode != "closed" ? sidebar.list.safeAreaInsets.top : toolbarWindow === owner.window
                        ? owner.window.frame.height - owner.window.contentLayoutRect.maxY : toolbarWindow.frame.height
                    NSLog("Session title risk: %@; host=%@; visible=%@; parent=%@; strip=%.1f", context, NSStringFromRect(frame), NSStringFromRect(visible), NSStringFromRect(parentFrame), strip)
                    if let previousStrip { XCTAssertEqual(strip, previousStrip, accuracy: 0.5, "\(context): strip must not grow") }
                    previousStrip = strip
                }
            }
        }
        let exited = expectation(description: "fullscreen exited")
        let observer = NotificationCenter.default.addObserver(forName: NSWindow.didExitFullScreenNotification, object: owner.window, queue: .main) { _ in exited.fulfill() }
        owner.window.toggleFullScreen(nil)
        await fulfillment(of: [exited], timeout: 5)
        NotificationCenter.default.removeObserver(observer)
    }

    func testSessionTitle() async throws {
        let owner = try XCTUnwrap(delegate.open(.remote("buildbox"), start: false))
        defer { owner.close() }
        let tabs = owner.sidebar.tabs
        XCTAssertNil(owner.sidebar.sessionTitle.hostLabel)
        XCTAssertEqual(owner.sidebar.sessionTitle.font?.pointSize, 14)
        XCTAssertEqual(owner.sidebar.sessionTitle.cell?.titleRect(forBounds: owner.sidebar.sessionTitle.bounds).height, 22)
        tabs.entries = SessionModel(session: SessionID(number: 0), windows: [.init(id: WindowID(number: 0), name: "Shell"), .init(id: WindowID(number: 1), name: "Editor")], window: WindowID(number: 0)).navigation(nil).tabs
        owner.window.display()
        let root = try XCTUnwrap(owner.window.contentView?.superview)
        var selections = 0
        tabs.select = { _ in selections += 1 }
        XCTAssertFalse(owner.window(owner.window, willUseFullScreenPresentationOptions: [.fullScreen, .autoHideToolbar]).contains(.autoHideToolbar))
        let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
        for (name, text) in [("remote", "dev@buildbox"), ("long", "developer@buildbox.production.eu-west.example.net"), ("local", "")] {
            owner.sidebar.updateSession(SessionModel(sessions: [.init(id: SessionID(number: 0), name: "main", window: WindowID(number: 0))], session: SessionID(number: 0)), hostLabel: text.isEmpty ? nil : text)
            for mode in ["docked", "collapsed", "floating"] {
                owner.sidebar.dismissFloating()
                owner.sidebar.isCollapsed = mode != "docked"
                root.layoutSubtreeIfNeeded()
                owner.sidebar.viewDidLayout()
                if mode == "floating" { owner.sidebar.focusSidebar(nil) }
                root.layoutSubtreeIfNeeded()
                owner.window.display()
                await mainQueueFence()
                if mode == "docked" {
                    XCTAssertNil(owner.window.toolbar?.items.first { $0.itemIdentifier.rawValue == "windowTabs" })
                    XCTAssertNil(tabs.window)
                } else {
                    XCTAssertTrue(owner.window.toolbar?.items.first { $0.itemIdentifier.rawValue == "windowTabs" }?.view === tabs.superview)
                    XCTAssertEqual(tabs.frame.height, 28)
                    XCTAssertGreaterThan(tabs.frame.width, 85)
                }
                XCTAssertEqual(tabs.theme.background.paper, owner.sidebar.list.theme.paper)
                XCTAssertEqual(owner.sidebar.content.convert(owner.sidebar.content.bounds, to: nil).maxY,
                               mode == "docked" ? root.bounds.maxY : owner.window.contentLayoutRect.maxY)
                tabs.needsLayout = true
                tabs.layoutSubtreeIfNeeded()
                tabs.needsDisplay = true
                let point = tabs.convert(NSPoint(x: 4, y: 22), to: nil)
                if mode != "docked" { XCTAssertTrue(root.hitTest(root.convert(point, from: nil)) === tabs) }
                XCTAssertEqual(selections, 0)
                XCTAssertEqual(tabs.isHidden, mode == "docked")
                if let failure = verifySnapshot(of: try headerImage(tabs), as: .pixels, named: "\(name)-\(mode)", record: record),
                   !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
            }
        }
    }

    func testBandTabMockupStates() async throws {
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("band-states-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        let board = NSPasteboard(name: .init("band-states-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        for (hex, foreground) in [("fff9ec", "424242"), ("171717", "c9c9c9")] {
            try configYAML(at: config, background: hex, foreground: foreground).write(to: config, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let owner = privateOwner(host: .local, runtime: runtime, start: false)
            defer { owner.close() }
            owner.window.setContentSize(NSSize(width: 1050, height: 500))
            owner.sidebar.isCollapsed = true
            owner.sidebar.updateSessionTitle("main", hostLabel: nil)
            let tabs = owner.sidebar.tabs
            owner.window.orderFront(nil)
            for transferred in [false, true] {
                if transferred {
                    let entered = expectation(description: "fullscreen entered")
                    let observer = NotificationCenter.default.addObserver(forName: NSWindow.didEnterFullScreenNotification, object: owner.window, queue: .main) { _ in entered.fulfill() }
                    owner.window.toggleFullScreen(nil)
                    await fulfillment(of: [entered], timeout: 5)
                    NotificationCenter.default.removeObserver(observer)
                }
                for state in ["six", "eleven", "hover"] {
                    tabs.mouseExited(with: NSEvent())
                    let count = state == "eleven" ? 11 : 6
                    let names = ["@ko", "@review", "Terminal", "npm run dev", "Build", "Docs"]
                    let marks: [SidebarRow.Status] = [.working, .waiting, .quiet, .running, .error, .done]
                    tabs.entries = (0..<count).map { .init(id: WindowID(number: UInt32($0)), name: names[$0 % 6], active: $0 == 0, status: marks[$0 % 6]) }
                    owner.window.display()
                    tabs.layoutSubtreeIfNeeded()
                    await mainQueueFence()
                    if state == "hover" {
                        let width = tabs.labelRect(1).minX - tabs.labelRect(0).minX
                        let point = tabs.convert(NSPoint(x: width - 14, y: 18), to: nil)
                        tabs.mouseMoved(with: try XCTUnwrap(NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [], timestamp: 0, windowNumber: tabs.window!.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0)))
                    }
                    tabs.layoutSubtreeIfNeeded()
                    tabs.refreshHeader()
                    let backing = tabs.visualHeader
                    let root = try XCTUnwrap(backing.superview)
                    let crop = backing.convert(backing.bounds, to: root)
                    let bitmap = try XCTUnwrap(root.bitmapImageRepForCachingDisplay(in: crop))
                    root.cacheDisplay(in: crop, to: bitmap)
                    let image = NSImage(size: crop.size)
                    image.addRepresentation(bitmap)
                    checkSnapshot { verifySnapshot(of: image, as: .pixels, named: "\(hex)-\(transferred ? "fullscreen" : "windowed")-\(state)", record: $0) }
                }
            }
            let exited = expectation(description: "fullscreen exited")
            let observer = NotificationCenter.default.addObserver(forName: NSWindow.didExitFullScreenNotification, object: owner.window, queue: .main) { _ in exited.fulfill() }
            owner.window.toggleFullScreen(nil)
            await fulfillment(of: [exited], timeout: 5)
            NotificationCenter.default.removeObserver(observer)
        }
    }

    func testDraggedTabOccludesNeighbourInk() throws {
        let window = fullscreenHeader(width: 700)
        defer { window.close(); WindowTabs.visualReduceMotion = nil }
        WindowTabs.visualReduceMotion = true
        let tabs = WindowTabs(frame: NSRect(x: 0, y: 8, width: 700, height: 36))
        window.contentView!.addSubview(tabs)
        tabs.entries = (0..<3).map { .init(id: WindowID(number: UInt32($0)), name: $0 == 1 ? "MMMMMMMMMMMM" : "", active: false, status: .quiet) }
        func send(_ type: NSEvent.EventType, x: CGFloat) throws {
            let point = tabs.convert(NSPoint(x: x, y: 18), to: nil)
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 0))
            if type == .leftMouseDown { tabs.mouseDown(with: event) }
            else { tabs.mouseDragged(with: event) }
        }
        try send(.leftMouseDown, x: 14)
        try send(.leftMouseDragged, x: 114)
        let region = NSRect(x: 240, y: 8, width: 70, height: 20)
        func capture() throws -> NSBitmapImageRep {
            let image = try XCTUnwrap(tabs.bitmapImageRepForCachingDisplay(in: region))
            tabs.cacheDisplay(in: region, to: image)
            return image
        }
        let actual = try capture()
        tabs.entries[1] = .init(id: WindowID(number: 1), name: "", active: false, status: .quiet)
        let empty = try capture()
        var differing = 0
        for y in 0..<actual.pixelsHigh {
            for x in 0..<actual.pixelsWide where actual.colorAt(x: x, y: y) != empty.colorAt(x: x, y: y) { differing += 1 }
        }
        XCTAssertEqual(differing, 0, "The neighbour's label must not show through the dragged cell")
    }

    func testBandFootLine() async throws {
        let board = NSPasteboard(name: .init("band-foot-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close() }
        for floating in [false, true] {
            owner.sidebar.isCollapsed = true
            if floating { owner.sidebar.focusSidebar(nil) }
            owner.window.display()
            await mainQueueFence()
            let tabs = owner.sidebar.tabs
            tabs.refreshHeader()
            let backing = tabs.visualHeader
            let expectedLeft = floating ? try XCTUnwrap(owner.sidebar.headerDivider(in: owner.window)) : 0
            XCTAssertEqual(backing.frame.minX, expectedLeft, accuracy: 0.5)
            XCTAssertEqual(backing.frame.maxX, try XCTUnwrap(backing.superview).bounds.maxX, accuracy: 0.5)
            let image = try XCTUnwrap(backing.bitmapImageRepForCachingDisplay(in: backing.bounds))
            backing.cacheDisplay(in: backing.bounds, to: image)
            let color = try XCTUnwrap(tabs.theme.background.line.usingColorSpace(.sRGB))
            let rgb = [color.redComponent, color.greenComponent, color.blueComponent].map { Double($0 * 255) }
            for x in [1, image.pixelsWide - 2] {
                try assertPaperPixel(image, x: x, y: image.pixelsHigh - 1, expected: rgb)
            }
        }
    }

    func testBandTabGeometryAndHover() throws {
        let window = fullscreenHeader(width: 758)
        defer { window.close() }
        let tabs = WindowTabs(frame: NSRect(x: 0, y: 8, width: 758, height: 36))
        window.contentView!.addSubview(tabs)
        for count in [6, 11] {
            tabs.entries = SessionModel(session: SessionID(number: 0), windows: (0..<count).map { .init(id: WindowID(number: UInt32($0)), name: "Window \($0 + 1)") }, window: WindowID(number: 0)).navigation(nil).tabs
            tabs.layoutSubtreeIfNeeded()
            let width = count == 6 ? CGFloat(730) / 6 : 85
            XCTAssertEqual(tabs.labelRect(1).minX - tabs.labelRect(0).minX, width, accuracy: 0.001)
            for index in 0..<count {
                XCTAssertEqual(tabs.labelRect(index).minX - CGFloat(index) * width, count == 6 ? 27 : 14, accuracy: 0.001)
            }
            for (x, expected) in [(width - 14, true), (CGFloat(17), false)] {
                let point = tabs.convert(NSPoint(x: x, y: 18), to: nil)
                let event = try XCTUnwrap(NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0))
                tabs.mouseMoved(with: event)
                tabs.layoutSubtreeIfNeeded()
                XCTAssertEqual(!tabs.closeButton.isHidden, expected)
            }
        }
    }

    func testFullHeightBandRisk() async throws {
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("band-risk-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        let board = NSPasteboard(name: .init("band-risk-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        for (hex, foreground) in [("fff9ec", "424242"), ("171717", "c9c9c9")] {
            try configYAML(at: config, background: hex, foreground: foreground).write(to: config, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let owner = privateOwner(host: .remote("band-risk-\(UUID().uuidString)"), runtime: runtime, start: false)
            defer { owner.close() }
            owner.sidebar.isCollapsed = true
            let tabs = owner.sidebar.tabs
            tabs.entries = SessionModel(session: SessionID(number: 0), windows: [.init(id: WindowID(number: 0), name: "Shell"), .init(id: WindowID(number: 1), name: "Editor")], window: WindowID(number: 0)).navigation(nil).tabs
            owner.window.orderFront(nil)
            for fullscreen in [false, true] {
                if fullscreen {
                    let entered = expectation(description: "fullscreen entered")
                    let observer = NotificationCenter.default.addObserver(forName: NSWindow.didEnterFullScreenNotification, object: owner.window, queue: .main) { _ in entered.fulfill() }
                    owner.window.toggleFullScreen(nil)
                    await fulfillment(of: [entered], timeout: 5)
                    NotificationCenter.default.removeObserver(observer)
                }
                owner.window.display()
                await mainQueueFence()
                tabs.refreshHeader()
                let backing = tabs.visualHeader
                let band = try XCTUnwrap(tabs.visualActiveBand)
                let host = try XCTUnwrap(tabs.window)
                let stripHeight = host === owner.window ? host.frame.height - host.contentLayoutRect.maxY : host.frame.height
                XCTAssertEqual(backing.bounds.height, stripHeight, accuracy: 0.5)
                XCTAssertEqual(band.height, stripHeight, accuracy: 0.5)
                XCTAssertEqual(band.minX, tabs.convert(tabs.bounds, to: backing).minX, accuracy: 0.5)
                let root = try XCTUnwrap(backing.superview)
                root.displayIfNeeded()
                let crop = backing.convert(backing.bounds, to: root)
                let bitmap = try XCTUnwrap(root.bitmapImageRepForCachingDisplay(in: crop))
                root.cacheDisplay(in: crop, to: bitmap)
                let scale = CGFloat(bitmap.pixelsHigh) / crop.height
                let color = try XCTUnwrap(runtime.chromeTheme.band.usingColorSpace(.sRGB))
                let rgb = [color.redComponent, color.greenComponent, color.blueComponent].map { Double($0 * 255) }
                for y in [CGFloat(1), stripHeight - 3] {
                    try assertPaperPixel(bitmap, x: Int((band.minX + 3) * scale), y: Int(y * scale), expected: rgb, "full-height active band")
                }
                NSLog("Band risk %@ fullscreen=%@: strip=%.1f, item=%.1f, band=%@", hex, String(fullscreen), stripHeight, tabs.bounds.height, NSStringFromRect(band))
                let image = NSImage(size: crop.size)
                image.addRepresentation(bitmap)
                if let failure = verifySnapshot(of: image, as: .pixels, named: "\(hex)-\(fullscreen ? "fullscreen" : "windowed")", record: false) { XCTFail(failure) }
            }
            let exited = expectation(description: "fullscreen exited")
            let observer = NotificationCenter.default.addObserver(forName: NSWindow.didExitFullScreenNotification, object: owner.window, queue: .main) { _ in exited.fulfill() }
            owner.window.toggleFullScreen(nil)
            await fulfillment(of: [exited], timeout: 5)
            NotificationCenter.default.removeObserver(observer)
        }
    }

    func testHeaderBackground() async throws {
        final class ShadowStandIn: NSView {
            override func draw(_ rect: NSRect) {
                NSGradient(starting: NSColor(calibratedWhite: 0, alpha: 0.2), ending: .clear)!.draw(in: bounds, angle: 0)
            }
        }
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("header-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        let board = NSPasteboard(name: .init("header-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        for hex in ["fffaf0", "172029"] {
            try configYAML(at: config, background: hex).write(to: config, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let owner = privateOwner(host: .remote("header-\(UUID().uuidString)"), runtime: runtime, start: false)
            defer { owner.close() }
            owner.sidebar.tabs.entries = SessionModel(session: SessionID(number: 0), windows: [.init(id: WindowID(number: 0), name: "Shell")], window: WindowID(number: 0)).navigation(nil).tabs
            let root = try XCTUnwrap(owner.window.contentView?.superview)
            let rgb = headerPaperRGB[hex]!
            let shifted = headerPaperRGB["\(hex)-shifted"]!
            let windowedShadow = ShadowStandIn()
            owner.window.contentView?.addSubview(windowedShadow)
            let header = fullscreenHeader(width: 900)
            header.titlebarAppearsTransparent = true
            defer { header.close() }
            let transferredTabs = WindowTabs(frame: NSRect(x: 200, y: 8, width: 700, height: 36))
            transferredTabs.sidebar = owner.sidebar
            transferredTabs.theme = owner.sidebar.tabs.theme
            let headerContent = try XCTUnwrap(header.contentView)
            headerContent.addSubview(transferredTabs)
            let paintedBackground = transferredTabs.visualHeader
            XCTAssertTrue(paintedBackground.isOpaque)
            XCTAssertNil(paintedBackground.hitTest(.zero))
            XCTAssertTrue(header.titlebarAppearsTransparent)
            header.setFrame(NSRect(x: owner.window.frame.minX, y: owner.window.frame.maxY - 52, width: 900, height: 52), display: false)
            let transferredShadow = ShadowStandIn()
            headerContent.addSubview(transferredShadow, positioned: .below, relativeTo: transferredTabs)
            final class Gap { var value: CGFloat? }
            let gap = Gap()
            for mode in ["docked", "docked-wide", "collapsed", "floating"] {
                owner.sidebar.dismissFloating()
                owner.sidebar.isCollapsed = !mode.hasPrefix("docked")
                if mode.hasPrefix("docked") { owner.sidebar.splitView.setPosition(mode == "docked-wide" ? 320 : 256, ofDividerAt: 0) }
                if mode == "floating" { owner.sidebar.focusSidebar(nil) }
                owner.window.display()
                await mainQueueFence()
                if mode.hasPrefix("docked") {
                    let terminal = owner.sidebar.terminalHost.convert(owner.sidebar.terminalHost.bounds, to: owner.sidebar.splitView)
                    XCTAssertEqual(terminal.minX, 0)
                    XCTAssertEqual(terminal.width, owner.sidebar.splitView.bounds.width)
                }
                let sidebarEdge = owner.sidebar.list.convert(owner.sidebar.list.bounds, to: root).maxX
                let tabsRect = mode.hasPrefix("docked")
                    ? NSRect(x: sidebarEdge + 8, y: root.bounds.maxY - 44, width: root.bounds.maxX - sidebarEdge - 8, height: 36)
                    : owner.sidebar.tabs.convert(owner.sidebar.tabs.bounds, to: root)
                header.setFrame(NSRect(x: owner.window.frame.minX, y: owner.window.frame.maxY - 52,
                    width: owner.sidebar.hasPaneHeader ? root.bounds.width : sidebarEdge, height: 52), display: false)
                transferredTabs.isHidden = !owner.sidebar.hasPaneHeader
                windowedShadow.frame = NSRect(x: sidebarEdge, y: 0, width: 12, height: owner.window.contentView!.bounds.height)
                transferredTabs.frame = NSRect(x: tabsRect.minX, y: 8, width: tabsRect.width, height: 36)
                transferredShadow.frame = NSRect(x: sidebarEdge, y: 0, width: 12, height: headerContent.bounds.height)
                windowedShadow.isHidden = mode == "collapsed"
                transferredShadow.isHidden = mode != "floating"
                XCTAssertEqual(owner.sidebar.list.layer?.cornerRadius, mode == "floating" ? 18 - 1 / owner.window.backingScaleFactor : 0, "inner clipping follows the card shape")
                XCTAssertEqual(owner.sidebar.list.layer?.borderWidth, 0, "the separate card edge owns the outline")
                transferredTabs.refreshHeader()
                header.display()
                if mode == "floating" {
                    let tabs = owner.sidebar.tabs
                    let host = try XCTUnwrap(tabs.superview)
                    host.postsFrameChangedNotifications = true
                    let laidOut = expectation(description: "floating tabs follow the sidebar edge")
                    laidOut.assertForOverFulfill = false
                    let finishLayout: @MainActor @Sendable () -> Void = {
                        let edge = owner.sidebar.list.convert(owner.sidebar.list.bounds, to: root).maxX
                        let left = tabs.convert(tabs.bounds, to: root).minX
                        if abs((owner.sidebar.list.superview?.bounds.width ?? 0) - 320) < 0.5, let first = gap.value, abs(left - edge - first) < 0.5 {
                            laidOut.fulfill()
                        }
                    }
                    let observation = NotificationCenter.default.addObserver(forName: NSView.frameDidChangeNotification, object: host, queue: .main) { _ in
                        MainActor.assumeIsolated { finishLayout() }
                    }
                    defer { NotificationCenter.default.removeObserver(observation) }
                    for width in [CGFloat(256), 320] {
                        gap.value = tabs.convert(tabs.bounds, to: root).minX - owner.sidebar.list.convert(owner.sidebar.list.bounds, to: root).maxX
                        owner.sidebar.splitView.setPosition(width, ofDividerAt: 0)
                        root.layoutSubtreeIfNeeded()
                        owner.sidebar.viewDidLayout()
                        transferredTabs.refreshHeader()
                        var glass = owner.sidebar.list.superview
                        while let view = glass, !(view is NSGlassEffectView) { glass = view.superview }
                        let liveGlass = try XCTUnwrap(glass)
                        let edge = liveGlass.convert(NSPoint(x: liveGlass.bounds.maxX, y: liveGlass.bounds.maxY), to: nil)
                        let convertedEdge = header.convertPoint(fromScreen: owner.window.convertPoint(toScreen: edge)).x
                        XCTAssertEqual(paintedBackground.frame.minX, convertedEdge, accuracy: 0.5, "floating fullscreen backing must start at the live glass edge at width \(width)")
                        header.display()
                        let image = try XCTUnwrap(headerContent.bitmapImageRepForCachingDisplay(in: headerContent.bounds))
                        headerContent.cacheDisplay(in: headerContent.bounds, to: image)
                        let pixels = try XCTUnwrap(image.converting(to: .sRGB, renderingIntent: .default))
                        let scale = CGFloat(pixels.pixelsWide) / headerContent.bounds.width
                        try assertPaperPixel(pixels, x: Int(20 * scale), y: 10, expected: headerPaperRGB["white"]!, "floating fullscreen left stand-in must remain uncovered")
                        try assertPaperPixel(pixels, x: pixels.pixelsWide - Int(20 * scale), y: 10, expected: rgb)
                    }
                    finishLayout()
                    await fulfillment(of: [laidOut], timeout: 0.3)
                    root.layoutSubtreeIfNeeded()
                    owner.window.display()
                    var parent = owner.sidebar.list.superview
                    while let view = parent, !(view is NSGlassEffectView) { parent = view.superview }
                    let glass = try XCTUnwrap(parent as? NSGlassEffectView)
                    XCTAssertNotNil(glass.layer?.mask as? CAShapeLayer)

                }
                let hostImage = try XCTUnwrap(headerContent.bitmapImageRepForCachingDisplay(in: headerContent.bounds))
                headerContent.cacheDisplay(in: headerContent.bounds, to: hostImage)
                let hostPixels = try XCTUnwrap(hostImage.converting(to: .sRGB, renderingIntent: .default))
                if mode.hasPrefix("docked") {
                    XCTAssertEqual(headerContent.bounds.width, sidebarEdge, accuracy: 0.5)
                    XCTAssertTrue(transferredTabs.isHidden)
                    XCTAssertEqual(paintedBackground.bounds.width, 0, accuracy: 0.5, "no fullscreen band beyond the sidebar")
                }
                if mode == "collapsed" { XCTAssertEqual(paintedBackground.frame, headerContent.bounds) }
                try assertPaperPixel(hostPixels, x: 20, y: 10, expected: mode == "collapsed" ? rgb : headerPaperRGB["white"]!, "fullscreen sidebar region must remain uncovered")
                if mode == "docked" || mode == "floating" {
                    let sidebarRect = owner.sidebar.list.convert(owner.sidebar.list.bounds, to: root)
                    if mode == "floating" {
                        let tabs = owner.sidebar.tabs
                        XCTAssertEqual(tabs.convert(tabs.bounds, to: root).minX, sidebarRect.maxX + (try XCTUnwrap(gap.value)), accuracy: 0.5)
                        XCTAssertEqual(tabs.entries.count, 1)
                        XCTAssertEqual(tabs.entries.first?.active, true)
                        XCTAssertEqual(tabs.effectiveAppearance.name, owner.window.effectiveAppearance.name)
                    }
                    let corners = NSRect(x: sidebarRect.minX, y: sidebarRect.maxY - 80, width: sidebarRect.width + 24, height: 80)
                    let bitmap = try XCTUnwrap(root.bitmapImageRepForCachingDisplay(in: corners))
                    root.cacheDisplay(in: corners, to: bitmap)
                    let image = NSImage(size: corners.size)
                    image.addRepresentation(bitmap)
                    let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
                    if let failure = verifySnapshot(of: image, as: .pixels, named: mode == "docked" ? "windowed-corners-\(hex)" : "windowed-floating-corners-\(hex)", record: record),
                       !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
                }
                // This white native-host stand-in pins uncovered geometry, not composited Liquid Glass.
                let snapshot = NSImage(size: headerContent.bounds.size)
                snapshot.addRepresentation(hostImage)
                let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
                if let failure = verifySnapshot(of: snapshot, as: .pixels, named: "fullscreen-\(hex)-\(mode)", record: record),
                   !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
                for (name, view, tabs) in [("windowed", root, owner.sidebar.tabs), ("transferred", headerContent, transferredTabs)] where tabs.window != nil && !tabs.isHidden {
                    let image = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
                    view.cacheDisplay(in: view.bounds, to: image)
                    let scale = CGFloat(image.pixelsHigh) / view.bounds.height
                    let rect = tabs.convert(tabs.bounds, to: view)
                    let x = Int((rect.minX + 3) * scale)
                    let y = Int((view.bounds.maxY - rect.midY) * scale)
                    let inside = try XCTUnwrap(image.colorAt(x: x, y: y))
                    let outside = try XCTUnwrap(image.colorAt(x: x, y: Int((view.bounds.maxY - rect.minY + 2) * scale)))
                    XCTAssertEqual(inside.redComponent, outside.redComponent, accuracy: 2 / 255, "\(hex) \(name) \(mode) shadow red continuity")
                    XCTAssertEqual(inside.greenComponent, outside.greenComponent, accuracy: 2 / 255, "\(hex) \(name) \(mode) shadow green continuity")
                    XCTAssertEqual(inside.blueComponent, outside.blueComponent, accuracy: 2 / 255, "\(hex) \(name) \(mode) shadow blue continuity")
                }
                for backing in [owner.sidebar.tabs.visualHeader, paintedBackground] where !backing.bounds.isEmpty {
                    XCTAssertEqual(backing.isHidden, mode.hasPrefix("docked"))
                    if backing.isHidden { continue }
                    let image = try XCTUnwrap(backing.bitmapImageRepForCachingDisplay(in: backing.bounds))
                    backing.cacheDisplay(in: backing.bounds, to: image)
                    let scale = CGFloat(image.pixelsHigh) / backing.bounds.height
                    for y in [CGFloat(3), backing.bounds.midY, backing.bounds.height - 3] {
                        try assertPaperPixel(image, x: image.pixelsWide - Int(40 * scale), y: Int(y * scale), expected: rgb, "\(hex) \(mode) strip paper")
                    }
                }
                let terminal = owner.sidebar.terminalHost
                let terminalImage = try XCTUnwrap(terminal.bitmapImageRepForCachingDisplay(in: terminal.bounds))
                terminal.cacheDisplay(in: terminal.bounds, to: terminalImage)
                let terminalScale = CGFloat(terminalImage.pixelsHigh) / terminal.bounds.height
                try assertPaperPixel(terminalImage, x: terminalImage.pixelsWide - Int(40 * terminalScale), y: Int(26 * terminalScale), expected: mode.hasPrefix("docked") ? rgb : shifted, "\(hex) \(mode) terminal background")
                let paper = owner.sidebar.content
                let paperImage = try XCTUnwrap(paper.bitmapImageRepForCachingDisplay(in: paper.bounds))
                paper.cacheDisplay(in: paper.bounds, to: paperImage)
                let paperPixels = try XCTUnwrap(paperImage.converting(to: .sRGB, renderingIntent: .default))
                for point in [(paperPixels.pixelsWide / 2, paperPixels.pixelsHigh / 2), (paperPixels.pixelsWide - 2, paperPixels.pixelsHigh - 2)] {
                    try assertPaperPixel(paperPixels, x: point.0, y: point.1, expected: headerPaperRGB[hex]!, "\(hex) \(mode) paper below band stays pure")
                }
                XCTAssertFalse(owner.window.isVisible)
            }
        }
    }

    func testLiveConfigFile() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("live-config-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("config.yaml")
        let board = NSPasteboard(name: .init("live-config-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file.path, pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { runtime.onConfigChange = {}; owner.close() }
        func reload(_ edit: () throws -> Void) async throws {
            let changed = expectation(description: "config reload")
            runtime.onConfigChange = { owner.updateAppearance(); changed.fulfill() }
            try edit()
            await fulfillment(of: [changed], timeout: 3)
        }
        for atomic in [false, true] {
            try await reload { try "app: {sidebar: {font_size: 16}}\n".write(to: file, atomically: atomic, encoding: .utf8) }
            XCTAssertEqual(runtime.values.sidebar.fontSize, 16)
            XCTAssertNil(runtime.configError)
            try await reload { try "app: {sidebar: {font_size: bad}}\n".write(to: file, atomically: atomic, encoding: .utf8) }
            XCTAssertEqual(runtime.values.sidebar.fontSize, 16)
            XCTAssertTrue(runtime.configError?.problem.message.contains("font_size") == true)
        }
        try await reload { try "app: {sidebar: {font_size: 20}}\n".write(to: file, atomically: true, encoding: .utf8) }
        XCTAssertNil(runtime.configError)
        XCTAssertEqual(runtime.values.sidebar.fontSize, 20)
        let events = runtime.visualWatchEvents, scheduled = runtime.visualReloadsScheduled
        try "swap".write(to: directory.appendingPathComponent("editor-swap"), atomically: true, encoding: .utf8)
        try await wait("unrelated directory event handled", within: 3) { runtime.visualWatchEvents > events }
        XCTAssertEqual(runtime.visualReloadsScheduled, scheduled)
        try await reload { try FileManager.default.removeItem(at: file) }
        XCTAssertEqual(runtime.values.sidebar.fontSize, 14)
    }

    func testSymlinkConfigReplacement() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("linked-config-\(UUID().uuidString)")
        let targetDirectory = FileManager.default.temporaryDirectory.appendingPathComponent("target-config-\(UUID().uuidString)")
        for path in [directory, targetDirectory] { try FileManager.default.createDirectory(at: path, withIntermediateDirectories: true) }
        defer { for path in [directory, targetDirectory] { try? FileManager.default.removeItem(at: path) } }
        let file = directory.appendingPathComponent("config.yaml")
        let target = targetDirectory.appendingPathComponent("target.yaml")
        try "app: {sidebar: {font_size: 12}}\n".write(to: target, atomically: false, encoding: .utf8)
        try FileManager.default.createSymbolicLink(at: file, withDestinationURL: target)
        let board = NSPasteboard(name: .init("linked-config-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file.path, pasteboard: board))
        func reload(_ edit: () throws -> Void) async throws {
            let changed = expectation(description: "symlink target reload")
            runtime.onConfigChange = { changed.fulfill() }
            try edit()
            await fulfillment(of: [changed], timeout: 3)
        }
        try await reload { try FileManager.default.moveItem(at: target, to: targetDirectory.appendingPathComponent("old.yaml")) }
        XCTAssertEqual(runtime.values.sidebar.fontSize, 14)
        try await reload { try "app: {sidebar: {font_size: 16}}\n".write(to: target, atomically: false, encoding: .utf8) }
        XCTAssertEqual(runtime.values.sidebar.fontSize, 16)
        try await reload { try "app: {sidebar: {font_size: 18}}\n".write(to: target, atomically: false, encoding: .utf8) }
        XCTAssertEqual(runtime.values.sidebar.fontSize, 18)
        runtime.onConfigChange = {}
    }

    func testConfigDirectoryCreatedAfterLaunch() async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("missing-config-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let file = directory.appendingPathComponent("new/config.yaml")
        let board = NSPasteboard(name: .init("missing-config-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file.path, pasteboard: board))
        let changed = expectation(description: "directory and config created")
        runtime.onConfigChange = { changed.fulfill() }
        try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
        try "app: {sidebar: {font_size: 16}}\n".write(to: file, atomically: false, encoding: .utf8)
        await fulfillment(of: [changed], timeout: 3)
        XCTAssertEqual(runtime.values.sidebar.fontSize, 16)
        runtime.onConfigChange = {}
    }

    func testSidebarDefaultLight() async throws { try await sidebarPaper(hex: "fff9ec", appearance: .aqua) }
    func testSidebarDefaultDark() async throws { try await sidebarPaper(hex: "171717", appearance: .darkAqua) }

    private func sidebarPaper(hex: String, appearance: NSAppearance.Name, testName: String = #function) async throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent("contrast-\(UUID().uuidString)")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        let config = directory.appendingPathComponent("config.yaml")
        try "app: {theme: \(appearance == .aqua ? "kido-light" : "kido-dark")}\n".write(to: config, atomically: false, encoding: .utf8)
        let board = NSPasteboard(name: .init("paper-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close() }
        XCTAssertEqual(owner.sidebar.list.effectiveAppearance.name, appearance)
        let color = try XCTUnwrap(owner.sidebar.listBackground?.usingColorSpace(.sRGB))
        let rgb = [color.redComponent, color.greenComponent, color.blueComponent].map { Int(($0 * 255).rounded()) }
        XCTAssertEqual(rgb, hex == "fff9ec" ? [255, 249, 236] : [23, 23, 23])
        let list = owner.sidebar.list
        list.showFixture(sidebarFixture())
        for pane in [PaneID(number: 936), PaneID(number: 934)] {
            XCTAssertEqual(list.visualRows.first { $0.target?.pane == pane }?.status, .working)
        }
        for floating in [false, true] {
            owner.sidebar.dismissFloating()
            owner.sidebar.isCollapsed = floating
            if floating { owner.sidebar.focusSidebar(nil) }
            else { owner.sidebar.splitView.setPosition(256, ofDividerAt: 0) }
            let root = try XCTUnwrap(owner.window.contentView?.superview)
            root.layoutSubtreeIfNeeded()
            owner.sidebar.viewDidLayout()
            owner.window.display()
            await mainQueueFence()
            XCTAssertEqual(list.visualTable.effectiveAppearance.name, appearance)
            let cell = try XCTUnwrap(list.visualTable.view(atColumn: 0, row: 0, makeIfNecessary: true) as? SidebarCell)
            XCTAssertEqual(cell.theme.ink, runtime.foreground)
            XCTAssertEqual(cell.alphaValue, 1)
            XCTAssertEqual(list.alphaValue, 1)
            for item in owner.window.toolbar?.items ?? [] where item.itemIdentifier.rawValue == "sessionTitle" {
                XCTAssertEqual(item.view?.effectiveAppearance.name, appearance)
            }
            if floating { XCTAssertEqual(owner.sidebar.tabs.effectiveAppearance.name, appearance) }
            else { XCTAssertNil(owner.window.toolbar?.items.first { $0.itemIdentifier.rawValue == "windowTabs" }) }
            let rect = list.convert(list.bounds, to: root)
            let bitmap = try XCTUnwrap(root.bitmapImageRepForCachingDisplay(in: rect))
            root.cacheDisplay(in: rect, to: bitmap)
            let image = NSImage(size: rect.size)
            image.addRepresentation(bitmap)
            do {
                let expected: [Double] = hex == "fff9ec" ? [255, 249, 236] : [23, 23, 23]
                let scale = CGFloat(bitmap.pixelsHigh) / rect.height
                for x in [24, rect.width / 2, rect.width - 24] {
                    try assertPaperPixel(bitmap, x: Int(x * scale), y: bitmap.pixelsHigh - Int(30 * scale), expected: expected,
                                         "pure sidebar paper, \(floating ? "floating" : "docked")")
                }
            }
            let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
            if let failure = verifySnapshot(of: image, as: .pixels, named: floating ? "floating" : "docked", record: record, testName: testName),
               !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
        }
    }

    func testLiveHeaderTheme() async throws {
        XCTAssertEqual(ghostty_init(UInt(CommandLine.argc), CommandLine.unsafeArgv), GHOSTTY_SUCCESS)
        let board = NSPasteboard(name: .init("live-header-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close() }
        owner.sidebar.isCollapsed = false
        owner.window.display()
        await mainQueueFence()
        XCTAssertNil(owner.window.toolbar?.items.first { $0.itemIdentifier.rawValue == "windowTabs" })
        owner.sidebar.isCollapsed = true
        owner.window.display()
        await mainQueueFence()
        let tabs = owner.sidebar.tabs
        let header = fullscreenHeader(width: 900)
        defer { header.close() }
        for transferred in [false, true] {
            if transferred {
                header.setFrame(NSRect(x: owner.window.frame.minX, y: owner.window.frame.maxY - 52, width: 900, height: 52), display: false)
                header.contentView!.addSubview(tabs)
                tabs.frame = NSRect(x: 300, y: 8, width: 592, height: 36)
            }
            for (index, theme) in [("fffaf0", NSAppearance.Name.aqua), ("172029", .darkAqua), ("fffaf0", .aqua)].enumerated() {
                let (hex, appearance) = theme
                let changed = expectation(description: "Ghostty config reload \(hex)")
                runtime.onConfigChange = { [weak owner] in owner?.updateAppearance(); changed.fulfill() }
                let config = try XCTUnwrap(ghostty_config_new())
                let text = "background = #\(hex)\nforeground = #\(hex == "fffaf0" ? "424242" : "c9c9c9")\n"
                ghostty_config_load_string(config, text, UInt(text.utf8.count), "/live-header")
                ghostty_config_finalize(config)
                ghostty_app_update_config(runtime.app, config)
                ghostty_config_free(config)
                await fulfillment(of: [changed], timeout: 3)
                XCTAssertEqual(owner.window.appearance?.name, appearance, "\(hex) main window")
                XCTAssertEqual(tabs.effectiveAppearance.name, appearance, "\(hex) tabs transferred=\(transferred)")
                XCTAssertEqual(tabs.window?.appearance?.name, appearance, "\(hex) host transferred=\(transferred)")
                let hostView = try XCTUnwrap(tabs.window?.contentView)
                let view = transferred ? hostView : try XCTUnwrap(hostView.superview)
                let image = try XCTUnwrap(view.bitmapImageRepForCachingDisplay(in: view.bounds))
                view.cacheDisplay(in: view.bounds, to: image)
                let expected = headerPaperRGB[hex]!
                if transferred {
                    XCTAssertNil(owner.sidebar.headerDivider(in: header))
                    try assertPaperPixel(image, x: 20, y: 10, expected: expected)
                    let snapshot = NSImage(size: view.bounds.size)
                    snapshot.addRepresentation(image)
                    let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
                    if let failure = verifySnapshot(of: snapshot, as: .pixels, named: "fullscreen-switch-\(index % 2)-\(hex)", record: record),
                       !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
                }
                let pixels = try XCTUnwrap(image.converting(to: .sRGB, renderingIntent: .default))
                let scale = CGFloat(pixels.pixelsHigh) / view.bounds.height
                // The trailing 28pt tab-strip slot contains the new-window plus.
                for y in [CGFloat(3), 26, 49] {
                    try assertPaperPixel(pixels, x: pixels.pixelsWide - Int(40 * scale), y: Int(y * scale), expected: expected)
                }
            }
        }
    }

    func testHeaderShiftReload() async throws {
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("header-shift-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        let board = NSPasteboard(name: .init("header-shift-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        for hex in ["fffaf0", "172029"] {
            try configYAML(at: config, background: hex).write(to: config, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let owner = privateOwner(host: .local, runtime: runtime, start: false)
            defer { runtime.onConfigChange = {}; owner.close() }
            owner.sidebar.isCollapsed = true
            for shift in [10, 3] {
                let changed = expectation(description: "header shift-only reload")
                runtime.onConfigChange = { owner.updateAppearance(); changed.fulfill() }
                try configYAML(at: config, background: hex, unfocusedShift: shift).write(to: config, atomically: true, encoding: .utf8)
                await fulfillment(of: [changed], timeout: 3)
                owner.window.display()
                let expected = headerPaperRGB[hex]!
                let root = try XCTUnwrap(owner.window.contentView?.superview)
                let image = try XCTUnwrap(root.bitmapImageRepForCachingDisplay(in: root.bounds))
                root.cacheDisplay(in: root.bounds, to: image)
                let pixels = try XCTUnwrap(image.converting(to: .sRGB, renderingIntent: .default))
                let scale = CGFloat(pixels.pixelsHigh) / root.bounds.height
                try assertPaperPixel(pixels, x: pixels.pixelsWide - Int(40 * scale), y: Int(26 * scale), expected: expected, "\(hex) shift-only reload repaints band")
                XCTAssertEqual(owner.sidebar.tabs.theme.background.paper, runtime.background)
                XCTAssertEqual(owner.sidebar.content.layer?.backgroundColor, runtime.background.cgColor)
            }
        }
    }

    func testOrphanedTab() throws {
        var snapshot = fixtureSnapshot(window: 1, pane: 1, [("s", [fixtureNode(1, "", shellLifecycle(.unknown))])])
        snapshot.mapItems { $0.pane.parent = PaneID(number: 0) }
        let model = SessionModel(session: SessionID(number: 0), windows: [.init(id: WindowID(number: 1), name: "Child")], window: WindowID(number: 1))
        XCTAssertEqual(model.navigation(snapshot).tabs.map(\.id), [WindowID(number: 1)], "orphan child must retain a tab")
    }

    func testWindowSelectionTargetsSession() {
        let model = SessionModel(session: SessionID(number: 3), windows: [.init(id: WindowID(number: 7), name: "w")], window: WindowID(number: 7))
        XCTAssertEqual(model.select(.number(1)), Navigation.selectWindow(SessionID(number: 3), WindowID(number: 7)), "selection must target the tab's session")
        let lone = KoSchema.Window(cols: 80, focus: PaneID(number: 0), id: WindowID(number: 0), name: "w", rows: 24,
                                     tree: .leaf(KoSchema.Leaf(cols: 80, pane: PaneID(number: 0), rows: 24)), vars: [:])
        XCTAssertNil(PaneCommand.window(.number(1)).action(PaneID(number: 0), in: lone, session: KoSchema.OpenSession(floats: [], id: SessionID(number: 0), name: "s", vars: [:], windows: [lone]), new: KoSchema.CreatePane(), cell: .zero))
        XCTAssertEqual(model.select(.next), .switchWindow(next: true))
        XCTAssertEqual(model.select(.previous), .switchWindow(next: false))
        XCTAssertEqual(SessionModel().select(.next), .switchWindow(next: true))
        XCTAssertEqual(SessionModel().select(.previous), .switchWindow(next: false))
        XCTAssertNil(SessionModel().select(.number(1)))
        XCTAssertEqual(model.select(.last), model.select(.number(1)))
        let menus = SessionMenus()
        var commands: [Navigation] = []
        menus.send = { commands.append($0) }
        menus.update(model)
        let key = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0,
            windowNumber: 0, context: nil, characters: "1", charactersIgnoringModifiers: "1", isARepeat: false, keyCode: 18)!
        XCTAssertTrue(menus.window.performKeyEquivalent(with: key))
        XCTAssertEqual(commands, [model.select(.number(1))!])
    }

    func testWindowShortcutsNavigate() {
        let menus = SessionMenus()
        var requests: [Navigation] = []
        menus.send = { requests.append($0) }
        menus.update(SessionModel())
        for (key, next) in [("}", true), ("{", false)] {
            let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0,
                windowNumber: 0, context: nil, characters: key, charactersIgnoringModifiers: key, isARepeat: false, keyCode: 0)!
            XCTAssertTrue(menus.window.performKeyEquivalent(with: event))
            XCTAssertEqual(requests.last, .switchWindow(next: next))
        }
        XCTAssertEqual(requests.count, 2)
        let view = NSApp.mainMenu?.items.first { $0.title == "View" }?.submenu
        XCTAssertFalse(view?.items.contains { $0.title.contains("Window in Sidebar") } == true)
        XCTAssertFalse(view?.items.contains { ["j", "k"].contains($0.keyEquivalent) && $0.keyEquivalentModifierMask == [.command, .control] } == true)
        let lone = KoSchema.Window(cols: 80, focus: PaneID(number: 0), id: WindowID(number: 0), name: "w", rows: 24,
                                     tree: .leaf(KoSchema.Leaf(cols: 80, pane: PaneID(number: 0), rows: 24)), vars: [:])
        XCTAssertNil(PaneCommand.newWindow(.shell).action(PaneID(number: 0), in: lone, session: KoSchema.OpenSession(floats: [], id: SessionID(number: 0), name: "s", vars: [:], windows: [lone]), new: KoSchema.CreatePane(), cell: .zero))
    }

    func testSessionShortcutsNavigateOnce() {
        let menus = SessionMenus()
        var commands: [Navigation] = []
        menus.send = { commands.append($0) }
        menus.update(SessionModel())
        for (key, code, next) in [("]", UInt16(30), true), ("[", UInt16(33), false)] {
            let event = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [.command, .option], timestamp: 0,
                windowNumber: 0, context: nil, characters: key, charactersIgnoringModifiers: key, isARepeat: false, keyCode: code)!
            XCTAssertTrue(menus.session.performKeyEquivalent(with: event))
            XCTAssertEqual(commands.last, .switchSession(next: next))
        }
        XCTAssertEqual(commands, [.switchSession(next: true), .switchSession(next: false)])
    }

    func testOfflineDismissesFloatingSidebar() throws {
        let owner = try XCTUnwrap(delegate.open(.local, start: false))
        defer { owner.close() }
        let sidebar = owner.sidebar
        sidebar.isCollapsed = true
        sidebar.focusSidebar(nil)
        XCTAssertTrue(sidebar.isFloating)
        owner.down("Disconnected", "", button: "Reconnect")
        XCTAssertFalse(sidebar.isFloating, "offline must remove floating Outside blocker")
        XCTAssertTrue(sidebar.isCollapsed)
        sidebar.dismissFloating()
    }

    func testPaneToolbarTooltipsAndDisabledGrip() throws {
        let board = NSPasteboard(name: .init("toolbar-rules-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let toolbar = PaneToolbar(runtime: runtime)
        toolbar.update(command: { _ in }, zoomed: true, canZoom: true, canDrag: false, floatState: .cannotFloat, drag: { _ in })
        let buttons = toolbar.subviews.compactMap { $0 as? IconButton }
        for button in buttons { XCTAssertEqual(button.toolTip, button.accessibilityLabel()) }
        let grip = try XCTUnwrap(buttons.first { $0.accessibilityLabel() == "Drag pane" })
        XCTAssertFalse(grip.isHidden)
        XCTAssertFalse(grip.isEnabled)
        XCTAssertEqual(grip.alphaValue, 0.35)
        toolbar.update(command: { _ in }, zoomed: false, canZoom: true, canDrag: true, floatState: .dock, drag: { _ in })
        XCTAssertEqual(buttons.first { $0.accessibilityLabel() == "Dock pane" }?.toolTip, "Dock pane")
    }

    func testToolbarHitRegions() throws {
        final class DragWindow: NSWindow {
            var drags: [NSEvent] = []
            override func performDrag(with event: NSEvent) { drags.append(event) }
        }
        @MainActor final class Counter: NSObject {
            var presses = 0
            @objc func press(_ sender: Any?) { presses += 1 }
        }
        let counter = Counter()
        let sidebar = Sidebar(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        let window = DragWindow(contentRect: NSRect(x: 0, y: 0, width: 900, height: 560),
                                  styleMask: [.titled, .resizable, .fullSizeContentView], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        defer { window.contentViewController = nil; window.close() }
        window.titleVisibility = .hidden
        window.titlebarAppearsTransparent = true
        window.contentViewController = sidebar
        let toolbar = NSToolbar(identifier: "ToolbarHitRegions")
        toolbar.delegate = sidebar
        toolbar.displayMode = .iconOnly
        window.toolbar = toolbar
        window.toolbarStyle = .unified
        let root = try XCTUnwrap(window.contentView?.superview)
        root.layoutSubtreeIfNeeded()
        sidebar.splitView.setPosition(256, ofDividerAt: 0)
        for width in [900, 800] {
            window.setContentSize(NSSize(width: width, height: 560))
            for collapsed in [false, true] {
                sidebar.isCollapsed = collapsed
                root.layoutSubtreeIfNeeded()
                sidebar.viewDidLayout()
                root.layoutSubtreeIfNeeded()
                for id in ["sessionTitle", "toggleSidebar"] {
                    let item = try XCTUnwrap(toolbar.items.first { $0.itemIdentifier.rawValue == "sessionTitle" })
                    XCTAssertFalse(item.isHidden)
                    if item.isHidden { continue }
                    let button = id == "sessionTitle" ? sidebar.sessionTitle : try XCTUnwrap(sidebar.visualNewWindow.superview?.subviews.first { ($0 as? NSButton)?.toolTip == "Toggle Sidebar" } as? NSButton)
                    let cell = try XCTUnwrap(button.cell)
                    XCTAssertFalse(button.isBordered)
                    let host = try XCTUnwrap(button.superview)
                    XCTAssertTrue(button.isDescendant(of: try XCTUnwrap(item.view)))
                    let buttonFrame = button.convert(button.bounds, to: nil)
                    let frame = id == "sessionTitle" ? host.convert(host.bounds, to: nil) : buttonFrame
                    var testedClick = false
                    XCTAssertGreaterThanOrEqual(frame.height, 28)
                    for y in stride(from: frame.minY + 0.5, through: frame.maxY - 0.5, by: 1) {
                        for x in stride(from: frame.minX + 0.5, through: frame.maxX - 0.5, by: 1) {
                            let point = NSPoint(x: x, y: y)
                            let target = try XCTUnwrap(root.hitTest(root.convert(point, from: nil)))
                            XCTAssertTrue(target === button || target.isDescendant(of: button) || target === button.superview,
                                          "\(id) collapsed=\(collapsed) point=\(point) target=\(type(of: target)) button=\(button.frame) host=\(host.frame) visible=\(item.isVisible)")
                            let event = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: point,
                                modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil,
                                eventNumber: 1, clickCount: 1, pressure: 1))
                            if id == "sessionTitle" {
                                XCTAssertTrue(target === host)
                                if !testedClick, target === host {
                                    let action = button.action, oldTarget = button.target
                                    let before = counter.presses
                                    button.target = counter
                                    button.action = #selector(Counter.press(_:))
                                    target.mouseDown(with: event)
                                    target.mouseUp(with: try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseUp, location: point,
                                        modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil,
                                        eventNumber: 2, clickCount: 1, pressure: 0)))
                                    XCTAssertEqual(counter.presses, before + 1)
                                    let drags = window.drags.count
                                    let dragged = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDragged, location: NSPoint(x: point.x + 10, y: point.y),
                                        modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil,
                                        eventNumber: 3, clickCount: 1, pressure: 1))
                                    target.mouseDown(with: event)
                                    target.mouseDragged(with: dragged)
                                    target.mouseUp(with: try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseUp, location: dragged.locationInWindow,
                                        modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil,
                                        eventNumber: 4, clickCount: 1, pressure: 0)))
                                    XCTAssertEqual(window.drags.count, drags + 1)
                                    XCTAssertTrue(window.drags.last === event)
                                    XCTAssertEqual(counter.presses, before + 1, "a title drag must not open the menu")
                                    button.target = oldTarget
                                    button.action = action
                                    testedClick = true
                                }
                            } else {
                                XCTAssertEqual(cell.hitTest(for: event, in: button.bounds, of: button), [.contentArea, .trackableArea])
                            }
                        }
                    }
                }
            }
        }
    }
}
