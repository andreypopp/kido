import AppKit
import KoModel
@testable import SidebarFeed
import SnapshotTesting
import XCTest
@testable import Kido

@MainActor final class FloatingCardInsetTests: AppWindowCase {
    func testDockedFirstRowAlignsWithPaneHeader() async throws {
        let owner = try sidebarOwner()
        let sidebar = owner.sidebar
        sidebar.isCollapsed = false
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        defer { NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        owner.window.makeKeyAndOrderFront(nil)
        try await wait("sidebar owner key", within: 5) { NSApp.isActive && owner.window.isKeyWindow }
        let snapshot = fixtureSnapshot(window: 1, pane: 10, [("main", [fixtureNode(10, window: 1, "Terminal", shellLifecycle())])])
        let directory = try koServerDir()
        let config = directory + "/all.yaml"
        try "app: {sidebar: {sessions: all}}\n".write(toFile: config, atomically: true, encoding: .utf8)
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let allRuntime = try XCTUnwrap(GhosttyRuntime(configFile: config, pasteboard: board))
        let list = sidebar.list
        func firstRowTop(allSessions: Bool) async throws -> CGFloat {
            await mainQueueFence()
            owner.window.layoutIfNeeded()
            list.layoutSubtreeIfNeeded()
            list.table.tile()
            let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: 0, makeIfNecessary: false))
            let gap = if allSessions { try XCTUnwrap(cell as? SessionHeaderCell).gap } else { try XCTUnwrap(cell as? SidebarCell).gap }
            return cell.convert(NSPoint(x: cell.bounds.minX, y: cell.bounds.minY + gap), to: nil).y
        }
        func checkDocked() async throws {
            for allSessions in [true, false] {
                sidebar.updateAppearance(runtime: allSessions ? allRuntime : runtime)
                if allSessions {
                    let target = SessionMenuRow.Target(place: owner.connection.id, instance: snapshot.serverInstance, session: snapshot.client.session)
                    list.show(.all([.local(owner.connection.id, .ready, [.init(target: target, name: "main", place: .local, content: .closed)])]))
                } else {
                    list.showFixture(snapshot)
                }
                let rowTop = try await firstRowTop(allSessions: allSessions)
                let paneTop = sidebar.content.convert(sidebar.content.bounds, to: nil).maxY
                let label = "fullscreen=\(owner.window.styleMask.contains(.fullScreen)) allSessions=\(allSessions) pane y=\(owner.window.frame.height - paneTop) row y=\(owner.window.frame.height - rowTop)"
                XCTAssertLessThanOrEqual(list.safeAreaInsets.top, list.convert(sidebar.content.bounds, from: sidebar.content).minY + Chrome.paneHeaderHeight + 0.5, label)
                XCTAssertEqual(paneTop - rowTop, Chrome.paneHeaderHeight, accuracy: 0.5, label)
            }
        }
        func toggleFullscreen(_ notification: Notification.Name) async {
            let transition = expectation(description: notification.rawValue)
            let observer = NotificationCenter.default.addObserver(forName: notification, object: owner.window, queue: .main) { _ in transition.fulfill() }
            defer { NotificationCenter.default.removeObserver(observer) }
            owner.window.toggleFullScreen(nil)
            await fulfillment(of: [transition], timeout: 10)
        }
        try await checkDocked()
        sidebar.toggleSidebar(nil)
        try await wait("sidebar collapsed", within: 5) { sidebar.isCollapsed && (list.isHiddenOrHasHiddenAncestor || list.visibleRect.isEmpty) }
        sidebar.focusSidebar(nil)
        try await wait("sidebar floated", within: 5) { sidebar.isFloating && !list.visibleRect.isEmpty }
        let floatingRowTop = try await firstRowTop(allSessions: false)
        XCTAssertEqual(list.convert(list.bounds, to: nil).maxY - floatingRowTop, list.safeAreaInsets.top + 8, accuracy: 0.5)
        sidebar.toggleSidebar(nil)
        try await wait("sidebar docked", within: 5) { !sidebar.isCollapsed && !sidebar.isFloating && !list.visibleRect.isEmpty }
        try await checkDocked()
        await toggleFullscreen(NSWindow.didEnterFullScreenNotification)
        try await checkDocked()
        await toggleFullscreen(NSWindow.didExitFullScreenNotification)
        try await checkDocked()
    }

    func testSidebarEdgeIgnoresKeyboardFocus() async throws {
        try await start()
        let owner = try sidebarOwner()
        defer { owner.close() }
        let sidebar = owner.sidebar
        owner.window.setContentSize(NSSize(width: 900, height: 560))
        owner.window.makeKeyAndOrderFront(nil)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("edge-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: file) }
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        for dark in [false, true] {
            try "app: {theme: kido-\(dark ? "dark" : "light")}\n".write(to: file, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file.path, pasteboard: board))
            owner.window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            sidebar.updateAppearance(runtime: runtime)
            for floating in [false, true] {
                sidebar.dismissFloating()
                sidebar.isCollapsed = floating
                sidebar.list.showFixture(fixtureSnapshot(window: 1, pane: 10, [("main", [
                    .window(.init(id: WindowID(number: 1), children: [fixtureItem(10, "Focused", shellLifecycle())])),
                ])]))
                sidebar.focusSidebar(nil)
                try await settle()
                let root = try XCTUnwrap(owner.window.contentView?.superview)
                root.layoutSubtreeIfNeeded()
                sidebar.viewDidLayout()
                XCTAssertTrue(sidebar.list.containsFocus)
                func capture() throws -> NSBitmapImageRep {
                    let bitmap = try XCTUnwrap(root.bitmapImageRepForCachingDisplay(in: root.bounds))
                    root.cacheDisplay(in: root.bounds, to: bitmap)
                    return bitmap
                }
                let focused = try capture()
                let card = sidebar.visualCard.convert(sidebar.visualCard.bounds, to: root)
                let points = [NSPoint(x: card.minX + 0.75, y: card.midY), NSPoint(x: card.maxX - 0.75, y: card.midY), NSPoint(x: card.midX, y: card.minY + 0.75)]
                owner.window.makeFirstResponder(nil)
                let unfocused = try capture()
                for point in points {
                    let x = Int((point.x - root.bounds.minX) * CGFloat(focused.pixelsWide) / root.bounds.width)
                    let y = Int((root.bounds.maxY - point.y) * CGFloat(focused.pixelsHigh) / root.bounds.height)
                    XCTAssertEqual(focused.colorAt(x: x, y: y), unfocused.colorAt(x: x, y: y), "Sidebar edge: floating=\(floating) dark=\(dark) point=\(point)")
                }
                let source = try XCTUnwrap(focused.cgImage)
                let scale = CGFloat(focused.pixelsWide) / root.bounds.width
                let cropRect = CGRect(x: (card.minX - root.bounds.minX) * scale, y: (root.bounds.maxY - card.maxY) * scale, width: card.width * scale, height: card.height * scale)
                let crop = NSImage(cgImage: try XCTUnwrap(source.cropping(to: cropRect)), size: card.size)
                let directory = URL(fileURLWithPath: (ProcessInfo.processInfo.environment["TEST_RUNNER_SNAPSHOT_ARTIFACTS"] ?? "/tmp/kido-sidebar-edge") + "/FloatingCardInsetTests")
                try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                let bitmap = try XCTUnwrap(NSBitmapImageRep(data: try XCTUnwrap(crop.tiffRepresentation)))
                try XCTUnwrap(bitmap.representation(using: .png, properties: [:])).write(to: directory.appendingPathComponent("\(floating ? "floating" : "docked")-\(dark ? "dark" : "light").png"))
            }
        }
    }

    func testFocusedHierarchyTint() async throws {
        try await start()
        let owner = try sidebarOwner()
        defer { owner.close() }
        let sidebar = owner.sidebar
        owner.window.setContentSize(NSSize(width: 900, height: 560))
        owner.window.makeKeyAndOrderFront(nil)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("hierarchy-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: file) }
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        for dark in [false, true] {
            try "app: {theme: kido-\(dark ? "dark" : "light")}\n".write(to: file, atomically: true, encoding: .utf8)
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file.path, pasteboard: board))
            owner.window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            sidebar.updateAppearance(runtime: runtime)
            for floating in [false, true] {
                sidebar.dismissFloating()
                sidebar.isCollapsed = floating
                for selected in [false, true] {
                    if floating { sidebar.dismissFloating() }
                    let snapshot = fixtureSnapshot(window: 1, pane: 10, [("main", [
                        .window(.init(id: WindowID(number: 1), children: [
                            fixtureItem(10, "Focused agent", piLifecycle(), records: [
                                .working(.init(id: "agent", title: "Review layout")),
                                .idle(.init(id: "agent/check", selectable: true, title: "Check nested rows")),
                                .idle(.init(id: "job", title: "Preview service")),
                            ]),
                            fixtureItem(11, "Sibling pane", shellLifecycle()),
                        ])),
                        .window(.init(id: WindowID(number: 2), children: [fixtureItem(12, "Other window", shellLifecycle())])),
                    ])])
                    sidebar.list.showFixture(snapshot, expanded: snapshot.sidebarRowIDs, shown: selected ? [snapshot.client.pane: .record("agent/check")] : [:])
                    if floating { sidebar.focusSidebar(nil) }
                    owner.window.makeFirstResponder(nil)
                    try await settle()
                    let root = try XCTUnwrap(owner.window.contentView?.superview)
                    root.layoutSubtreeIfNeeded()
                    sidebar.viewDidLayout()
                    XCTAssertEqual(sidebar.list.visualRows.map(\.focus), selected
                        ? [.within, .within, .selected, .within, .none, .none]
                        : [.selected, .within, .within, .within, .none, .none])
                    let card = sidebar.visualCard.convert(sidebar.visualCard.bounds, to: root)
                    let crop = NSRect(x: max(0, card.minX - 4), y: card.minY, width: card.width + 8, height: card.height)
                    let image = familyImage(of: root, in: crop, hosts: [])
                    checkSnapshot { verifySnapshot(of: image, as: .pixels, named: "\(floating ? "floating" : "docked")-\(selected ? "record" : "pane")-\(dark ? "dark" : "light")", record: $0) }
                }
            }
        }
    }

    func testFloatingRowsStayInsideCard() async throws {
        try await start()
        let owner = try sidebarOwner()
        defer { owner.close() }
        let sidebar = owner.sidebar
        sidebar.content.subviews.forEach { $0.removeFromSuperview() }
        owner.window.setContentSize(NSSize(width: 900, height: 560))
        owner.window.makeKeyAndOrderFront(nil)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("margin-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: file) }
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        for fullscreen in [false, true] {
            if fullscreen {
                sidebar.dismissFloating()
                let entered = expectation(description: "fullscreen entered")
                let observer = NotificationCenter.default.addObserver(forName: NSWindow.didEnterFullScreenNotification, object: owner.window, queue: .main) { _ in entered.fulfill() }
                owner.window.toggleFullScreen(nil)
                await fulfillment(of: [entered], timeout: 10)
                NotificationCenter.default.removeObserver(observer)
            }
            for dark in [false, true] {
                try "app: {theme: kido-\(dark ? "dark" : "light")}\n".write(to: file, atomically: true, encoding: .utf8)
                let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file.path, pasteboard: board))
                owner.window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
                owner.window.backgroundColor = runtime.background
                sidebar.updateAppearance(runtime: runtime)
                sidebar.content.wantsLayer = true
                sidebar.content.layer?.backgroundColor = runtime.background.cgColor
                sidebar.updateSessionTitle("main", hostLabel: nil)
                sidebar.dismissFloating()
                for keyboardFocus in [false, true] {
                    sidebar.dismissFloating()
                    sidebar.list.showFixture(fixtureSnapshot(window: 1, pane: 10, [("main", [])]))
                    sidebar.isCollapsed = true
                    sidebar.focusSidebar(nil)
                    try await settle()
                    if !keyboardFocus { owner.window.makeFirstResponder(nil) }
                    let root = try XCTUnwrap(owner.window.contentView?.superview)
                    root.layoutSubtreeIfNeeded()
                    sidebar.viewDidLayout()
                    func capture() throws -> NSBitmapImageRep {
                        let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(root.bounds.width * 2), pixelsHigh: Int(root.bounds.height * 2), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
                        bitmap.size = root.bounds.size
                        root.cacheDisplay(in: root.bounds, to: bitmap)
                        return bitmap
                    }
                    let paper = try capture()
                    let snapshot = fixtureSnapshot(window: 1, pane: 10, [("main", [
                        .window(.init(id: WindowID(number: 1), children: [
                            fixtureItem(10, "Focused", shellLifecycle()),
                            fixtureItem(11, "Sibling", shellLifecycle()),
                        ])),
                        .window(.init(id: WindowID(number: 2), children: [fixtureItem(12, "Plain", shellLifecycle())])),
                    ])])
                    sidebar.list.showFixture(snapshot)
                    sidebar.list.layoutSubtreeIfNeeded()
                    sidebar.list.visualTable.tile()
                    XCTAssertEqual(sidebar.list.visualRows.count, 3)
                    XCTAssertEqual(sidebar.list.visualRows.filter(\.grouped).count, 2)
                    XCTAssertEqual(sidebar.list.visualRows.filter(\.focused).count, 1)
                    let rows = try capture()
                    func difference(x: Int, y: Int) throws -> CGFloat {
                        let before = try XCTUnwrap(paper.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB))
                        let after = try XCTUnwrap(rows.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB))
                        return zip([before.redComponent, before.greenComponent, before.blueComponent], [after.redComponent, after.greenComponent, after.blueComponent]).map { abs($0 - $1) }.max() ?? 0
                    }
                    var changed = 0
                    let strip = Int(sidebar.tabs.visualHeader.bounds.height * 2)
                    for y in strip..<rows.pixelsHigh {
                        for x in 0..<13 where try difference(x: x, y: y) > 1.0 / 255 { changed += 1 }
                    }
                    XCTAssertEqual(changed, 0, "Rows must not paint the margin: fullscreen=\(fullscreen) dark=\(dark)")
                    let sibling = try XCTUnwrap(sidebar.list.visualTable.view(atColumn: 0, row: 1, makeIfNecessary: true) as? SidebarCell)
                    let middle = sibling.convert(NSPoint(x: 0, y: sibling.bounds.midY), to: root)
                    let y = Int((root.bounds.maxY - middle.y) * 2)
                    var firstInk: Int?
                    for x in 0..<24 where try difference(x: x, y: y) > 0.08 { firstInk = x; break }
                    let card = sidebar.visualCard.convert(sidebar.visualCard.bounds, to: root)
                    XCTAssertEqual(CGFloat(try XCTUnwrap(firstInk)) / 2, card.minX + 0.5, accuracy: 0.01, "Grouped bar starts inside the hairline")
                    print("ROW MARGIN fullscreen=\(fullscreen) dark=\(dark) changed=\(changed) groupedStart=\(CGFloat(try XCTUnwrap(firstInk)) / 2) card=\(card) list=\(sidebar.list.convert(sidebar.list.bounds, to: root))")
                    XCTAssertEqual(sidebar.list.convert(sidebar.list.bounds, to: root), card.insetBy(dx: 0.5, dy: 0.5))
                    let cornerX = Int((card.minX + 1.25) * 2)
                    let cornerY = Int((root.bounds.maxY - card.maxY + 3.25) * 2)
                    XCTAssertLessThanOrEqual(try difference(x: cornerX, y: cornerY), 1.0 / 255, "Rows are clipped at the rounded corner")
                    guard changed == 0, keyboardFocus else { continue }
                    let left: CGFloat = fullscreen ? 9 : 0
                    let crop = NSRect(x: left, y: root.bounds.maxY - 180, width: 900 - left, height: 180)
                    let hosts = [sidebar.sessionTitle.window, sidebar.tabs.window].compactMap { $0 }.filter { $0 !== owner.window }
                    let windows = hosts.enumerated().filter { index, window in !hosts.prefix(index).contains { $0 === window } }.map(\.element)
                    sidebar.sessionTitle.mouseExited(with: NSEvent())
                    let captured = familyImage(of: root, in: crop, hosts: windows)
                    let source = try XCTUnwrap(captured.cgImage(forProposedRect: nil, context: nil, hints: nil))
                    let context = try XCTUnwrap(CGContext(data: nil, width: source.width * 3, height: source.height * 3, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
                    context.interpolationQuality = .none
                    context.draw(source, in: CGRect(x: 0, y: 0, width: source.width * 3, height: source.height * 3))
                    let image = NSImage(cgImage: try XCTUnwrap(context.makeImage()), size: NSSize(width: crop.width * 3, height: crop.height * 3))
                    checkSnapshot { verifySnapshot(of: image, as: .pixels, named: "\(fullscreen ? "fullscreen" : "windowed")-\(dark ? "dark" : "light")-floating", record: $0) }
                }
            }
        }
    }

    func testFloatingCardEdgePaper() async throws {
        try await start()
        let owner = try sidebarOwner()
        defer { owner.close() }
        let sidebar = owner.sidebar
        sidebar.content.subviews.forEach { $0.removeFromSuperview() }
        owner.window.setContentSize(NSSize(width: 900, height: 560))
        owner.window.makeKeyAndOrderFront(nil)
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("edge-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: file) }
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        for fullscreen in [false, true] {
            if fullscreen {
                sidebar.dismissFloating()
                let entered = expectation(description: "fullscreen entered")
                let observer = NotificationCenter.default.addObserver(forName: NSWindow.didEnterFullScreenNotification, object: owner.window, queue: .main) { _ in entered.fulfill() }
                owner.window.toggleFullScreen(nil)
                await fulfillment(of: [entered], timeout: 10)
                NotificationCenter.default.removeObserver(observer)
            }
            for dark in [false, true] {
                try "app: {theme: kido-\(dark ? "dark" : "light")}\n".write(to: file, atomically: true, encoding: .utf8)
                let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file.path, pasteboard: board))
                owner.window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
                owner.window.backgroundColor = runtime.background
                sidebar.updateAppearance(runtime: runtime)
                sidebar.content.wantsLayer = true
                sidebar.content.layer?.backgroundColor = runtime.background.cgColor
                sidebar.list.showFixture(sidebarFixture())
                sidebar.updateSessionTitle("main", hostLabel: nil)
                sidebar.dismissFloating()
                sidebar.isCollapsed = false
                try await settle()
                let dockRoot = try XCTUnwrap(owner.window.contentView?.superview)
                dockRoot.layoutSubtreeIfNeeded()
                sidebar.viewDidLayout()
                let dockEdge = sidebar.list.convert(sidebar.list.bounds, to: dockRoot).maxX
                let dockArea = NSRect(x: dockEdge + 2, y: dockRoot.bounds.maxY - 80, width: 24, height: 1)
                let dockBitmap = try XCTUnwrap(dockRoot.bitmapImageRepForCachingDisplay(in: dockArea))
                dockRoot.cacheDisplay(in: dockArea, to: dockBitmap)
                let near = try XCTUnwrap(dockBitmap.colorAt(x: 0, y: 0)?.usingColorSpace(.deviceRGB))
                let far = try XCTUnwrap(dockBitmap.colorAt(x: dockBitmap.pixelsWide - 1, y: 0)?.usingColorSpace(.deviceRGB))
                XCTAssertEqual(near.redComponent, far.redComponent, accuracy: 1.0 / 255, "Docked pane has no sidebar shadow")
                let dockNative = sidebar.splitView.subviews.filter { String(describing: type(of: $0)) == "_NSSplitViewShadowView" }
                print("DOCK SHADOW fullscreen=\(fullscreen) dark=\(dark) pixels=\(near.redComponent)/\(far.redComponent) native=\(dockNative.map { "\($0.frame) hidden=\($0.isHidden)" })")
                sidebar.isCollapsed = true
                sidebar.focusSidebar(nil)
                try await settle()
                let root = try XCTUnwrap(owner.window.contentView?.superview)
                root.layoutSubtreeIfNeeded()
                sidebar.viewDidLayout()
                sidebar.tabs.refreshHeader()
                let card = sidebar.visualCard.convert(sidebar.visualCard.bounds, to: root)
                XCTAssertEqual(card.minX, 6, accuracy: 0.5)
                XCTAssertEqual(card.minY, 6, accuracy: 0.5)
                XCTAssertEqual(card.maxX, sidebar.list.convert(sidebar.list.bounds, to: root).maxX, accuracy: 0.5)
                XCTAssertEqual(root.bounds.maxY - card.maxY, 6 + (fullscreen ? sidebar.tabs.visualHeader.bounds.height : 0), accuracy: 0.5)
                let shadow = try XCTUnwrap(root.subviews.compactMap { $0 as? SidebarShadow }.first)
                XCTAssertFalse(shadow.isHidden)
                XCTAssertEqual(shadow.card.size, card.size)
                func checkPixels() throws {
                    for offset in stride(from: -2.5, through: 5.5, by: 1) {
                        let area = NSRect(x: card.maxX, y: card.maxY + offset - 0.25, width: 4, height: 0.5)
                        let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 8, pixelsHigh: 1, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
                        bitmap.size = area.size
                        root.cacheDisplay(in: area, to: bitmap)
                        let edge = try XCTUnwrap(bitmap.colorAt(x: 0, y: 0)?.usingColorSpace(.deviceRGB))
                        let paper = try XCTUnwrap(bitmap.colorAt(x: offset > 0 ? 6 : 2, y: 0)?.usingColorSpace(.deviceRGB))
                        for (actual, expected) in zip([edge.redComponent, edge.greenComponent, edge.blueComponent], [paper.redComponent, paper.greenComponent, paper.blueComponent]) {
                            XCTAssertEqual(actual, expected, accuracy: 2.0 / 255, "No hard edge beside the card: fullscreen=\(fullscreen) dark=\(dark) offset=\(offset)")
                        }
                    }
                }
                if fullscreen {
                    try XCTExpectFailure("NSSplitView's own drawing leaves a line beside the floating card in full screen.", failingBlock: checkPixels)
                } else {
                    try checkPixels()
                }
                let native = sidebar.splitView.subviews.filter { String(describing: type(of: $0)) == "_NSSplitViewShadowView" }
                print("CARD EDGE fullscreen=\(fullscreen) dark=\(dark) dividerStyle=\(sidebar.splitView.dividerStyle.rawValue) dividerThickness=\(sidebar.splitView.dividerThickness) nativeShadow=\(native.map { "\($0.frame) hidden=\($0.isHidden)" })")
                XCTAssertTrue(sidebar.visualSeparator.isHidden)
                guard fullscreen else { continue }
                let crop = NSRect(x: 0, y: root.bounds.maxY - 140, width: 900, height: 140)
                let hosts = [sidebar.sessionTitle.window, sidebar.tabs.window].compactMap { $0 }.filter { $0 !== owner.window }
                let windows = hosts.enumerated().filter { index, window in !hosts.prefix(index).contains { $0 === window } }.map(\.element)
                sidebar.sessionTitle.mouseExited(with: NSEvent())
                let captured = familyImage(of: root, in: crop, hosts: windows)
                let source = try XCTUnwrap(captured.cgImage(forProposedRect: nil, context: nil, hints: nil))
                let context = try XCTUnwrap(CGContext(data: nil, width: source.width * 3, height: source.height * 3, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
                context.interpolationQuality = .none
                context.draw(source, in: CGRect(x: 0, y: 0, width: source.width * 3, height: source.height * 3))
                let image = NSImage(cgImage: try XCTUnwrap(context.makeImage()), size: NSSize(width: 2700, height: 420))
                checkSnapshot { verifySnapshot(of: image, as: .pixels, named: "fullscreen-\(dark ? "dark" : "light")-floating", record: $0) }
            }
        }
    }

    func testStripFeedbackCrops() async throws {
        try await start()
        let owner = try sidebarOwner()
        defer { owner.close() }
        owner.window.setContentSize(NSSize(width: 900, height: 560))
        owner.window.makeKeyAndOrderFront(nil)
        let sidebar = owner.sidebar
        sidebar.content.subviews.forEach { $0.removeFromSuperview() }
        sidebar.tabs.entries = [.init(id: WindowID(number: 0), name: "HHH", active: true, status: .working), .init(id: WindowID(number: 1), name: "HHH", active: false, status: .done)]
        let file = FileManager.default.temporaryDirectory.appendingPathComponent("strip-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: file) }
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        for fullscreen in [false, true] {
            if fullscreen {
                sidebar.dismissFloating()
                let entered = expectation(description: "fullscreen entered")
                let observer = NotificationCenter.default.addObserver(forName: NSWindow.didEnterFullScreenNotification, object: owner.window, queue: .main) { _ in entered.fulfill() }
                owner.window.toggleFullScreen(nil)
                await fulfillment(of: [entered], timeout: 10)
                NotificationCenter.default.removeObserver(observer)
            }
            for dark in [false, true] {
                try "app: {theme: kido-\(dark ? "dark" : "light")}\n".write(to: file, atomically: true, encoding: .utf8)
                let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file.path, pasteboard: board))
                owner.window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
                owner.window.backgroundColor = runtime.background
                sidebar.updateAppearance(runtime: runtime)
                sidebar.content.wantsLayer = true
                sidebar.content.layer?.backgroundColor = runtime.background.cgColor
                sidebar.list.showFixture(sidebarFixture())
                for state in ["closed-local", "closed-remote", "open", "floating"] {
                    sidebar.dismissFloating()
                    sidebar.isCollapsed = state != "open"
                    if state == "floating" { sidebar.focusSidebar(nil) }
                    try await settle()
                    sidebar.updateSessionTitle("Hxxx", hostLabel: state == "closed-remote" ? "xxx@devbox" : nil)
                    let root = try XCTUnwrap(owner.window.contentView?.superview)
                    root.layoutSubtreeIfNeeded()
                    sidebar.viewDidLayout()
                    sidebar.tabs.layoutSubtreeIfNeeded()
                    sidebar.tabs.refreshHeader()
                    func ink(_ view: NSView, in region: NSRect? = nil) throws -> ClosedRange<CGFloat> {
                        let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(view.bounds.width * 2), pixelsHigh: Int(view.bounds.height * 2), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
                        bitmap.size = view.bounds.size
                        view.cacheDisplay(in: view.bounds, to: bitmap)
                        let rect = region ?? view.bounds
                        var ys: [Int] = []
                        let threshold = 0.5 * view.alphaValue * ((view as? NSButton)?.contentTintColor?.alphaComponent ?? 1)
                        for y in 0..<bitmap.pixelsHigh {
                            for x in 0..<bitmap.pixelsWide where rect.contains(NSPoint(x: (CGFloat(x) + 0.5) / 2, y: (CGFloat(y) + 0.5) / 2)) {
                                if bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0 > threshold { ys.append(y) }
                            }
                        }
                        return CGFloat(try XCTUnwrap(ys.min(), "no ink \(view) \(rect)")) / 2...CGFloat(try XCTUnwrap(ys.max()) + 1) / 2
                    }
                    let strip = sidebar.tabs.visualHeader
                    let stripWindow = try XCTUnwrap(strip.window)
                    let stripMiddle = stripWindow.convertPoint(toScreen: strip.convert(NSPoint(x: strip.bounds.midX, y: strip.bounds.midY), to: nil)).y
                    func screenMiddle(_ view: NSView, _ ink: ClosedRange<CGFloat>) throws -> CGFloat {
                        let middle = (ink.lowerBound + ink.upperBound) / 2
                        let y = view.isFlipped ? middle : view.bounds.maxY - middle
                        return try XCTUnwrap(view.window).convertPoint(toScreen: view.convert(NSPoint(x: view.bounds.midX, y: y), to: nil)).y
                    }
                    let title = sidebar.sessionTitle
                    try await wait("strip title layout \(fullscreen)-\(dark)-\(state)", within: 5) {
                        sidebar.updateSessionTitle("Hxxx", hostLabel: state == "closed-remote" ? "xxx@devbox" : nil)
                        guard let window = title.window, let titleRoot = window.contentView?.superview else { return false }
                        titleRoot.layoutSubtreeIfNeeded()
                        window.display()
                        return title.bounds.width >= title.intrinsicContentSize.width - 0.5
                    }
                    let nameRect = try XCTUnwrap(title.cell).titleRect(forBounds: title.bounds)
                    let capitals = try ink(title, in: NSRect(x: nameRect.minX, y: 0, width: 9, height: title.bounds.height))
                    let nameMiddle = (capitals.lowerBound + capitals.upperBound) / 2
                    XCTAssertEqual(nameMiddle, title.bounds.midY, accuracy: 0.5, "session capitals \(state)")
                    XCTAssertEqual(try screenMiddle(title, capitals), stripMiddle, accuracy: 0.5, "session capitals/strip \(state)")
                    let chevronRect = try XCTUnwrap(title.cell).imageRect(forBounds: title.bounds)
                    let lowercase = try ink(title, in: NSRect(x: nameRect.minX + 11, y: 0, width: max(0, nameRect.width - 11), height: title.bounds.height))
                    let chevron = try ink(title, in: chevronRect.insetBy(dx: -0.5, dy: -1))
                    XCTAssertEqual((lowercase.lowerBound + lowercase.upperBound) / 2, (chevron.lowerBound + chevron.upperBound) / 2, accuracy: 0.5, "chevron/lowercase \(state)")
                    if state == "closed-remote" {
                        let hostInk = try ink(title, in: NSRect(x: chevronRect.maxX + 8, y: 0, width: max(0, title.bounds.width - chevronRect.maxX - 8), height: title.bounds.height))
                        let hostX = try ink(title, in: NSRect(x: chevronRect.maxX + 8, y: 0, width: 18, height: title.bounds.height))
                        XCTAssertEqual(hostX.upperBound, lowercase.upperBound, accuracy: 0.5, "host/name baseline")
                        XCTAssertGreaterThan(hostInk.upperBound, hostX.upperBound)
                    }
                    for control in [sidebar.visualToggle, sidebar.tabs.addWindow, sidebar.visualNewWindow] where !control.isHiddenOrHasHiddenAncestor {
                        let bounds = try ink(control)
                        XCTAssertEqual((bounds.lowerBound + bounds.upperBound) / 2, control.bounds.midY, accuracy: 0.5, "control \(control.accessibilityLabel() ?? "") \(state)")
                        XCTAssertEqual(try screenMiddle(control, bounds), stripMiddle, accuracy: 0.5, "control/strip \(control.accessibilityLabel() ?? "") \(state)")
                    }
                    let tabs = sidebar.tabs
                    if !tabs.isHiddenOrHasHiddenAncestor {
                        let label = tabs.labelRect(0)
                        let tabTitle = try ink(tabs, in: label)
                        XCTAssertEqual((tabTitle.lowerBound + tabTitle.upperBound) / 2, tabs.bounds.midY, accuracy: 0.5, "tab capitals \(state)")
                        XCTAssertEqual(try screenMiddle(tabs, tabTitle), stripMiddle, accuracy: 0.5, "tab capitals/strip \(state)")
                        let number = try ink(tabs, in: NSRect(x: 14, y: 0, width: label.minX - 20, height: tabs.bounds.height))
                        XCTAssertEqual(number.upperBound, tabTitle.upperBound, accuracy: 0.5, "tab baseline \(state)")
                        let mark = try ink(tabs, in: NSRect(x: label.maxX + 6, y: 0, width: 18, height: tabs.bounds.height))
                        XCTAssertEqual((mark.lowerBound + mark.upperBound) / 2, tabs.bounds.midY, accuracy: 0.5, "tab working dot \(state)")
                        let tabWindow = try XCTUnwrap(tabs.window)
                        let point = tabs.convert(NSPoint(x: label.maxX + 14, y: tabs.bounds.midY), to: nil)
                        tabs.mouseMoved(with: try XCTUnwrap(NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [], timestamp: 0, windowNumber: tabWindow.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0)))
                        tabs.layoutSubtreeIfNeeded()
                        XCTAssertFalse(tabs.closeButton.isHidden)
                        let closeInk = try ink(tabs.closeButton)
                        XCTAssertEqual((closeInk.lowerBound + closeInk.upperBound) / 2, tabs.closeButton.bounds.midY, accuracy: 0.5, "tab close \(state)")
                        tabs.mouseExited(with: NSEvent())
                        tabs.layoutSubtreeIfNeeded()
                    }
                    let lights = try [NSWindow.ButtonType.closeButton, .miniaturizeButton, .zoomButton].compactMap { button -> String? in
                        let view = try XCTUnwrap(owner.window.standardWindowButton(button))
                        if fullscreen || view.isHiddenOrHasHiddenAncestor { return nil }
                        let drawn = try ink(view)
                        return "\(view.frame):\((drawn.lowerBound + drawn.upperBound) / 2)"
                    }
                    print("STRIP INK \(fullscreen) \(dark) \(state) height=\(sidebar.tabs.visualHeader.bounds.height) title=\(title.frame) trafficLights=\(lights)")
                    let crop = NSRect(x: 0, y: root.bounds.maxY - 140, width: 900, height: 140)
                    let toolbarWindows = [title.window, sidebar.tabs.window].compactMap { $0 }.filter { $0 !== owner.window }
                    let hosts = toolbarWindows.enumerated().filter { index, window in !toolbarWindows.prefix(index).contains { $0 === window } }.map(\.element)
                    title.mouseExited(with: NSEvent())
                    let captured = familyImage(of: root, in: crop, hosts: hosts)
                    let source = try XCTUnwrap(captured.cgImage(forProposedRect: nil, context: nil, hints: nil))
                    let context = try XCTUnwrap(CGContext(data: nil, width: source.width * 3, height: source.height * 3, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
                    context.interpolationQuality = .none
                    context.draw(source, in: CGRect(x: 0, y: 0, width: source.width * 3, height: source.height * 3))
                    let image = NSImage(cgImage: try XCTUnwrap(context.makeImage()), size: NSSize(width: 2700, height: 420))
                    checkSnapshot { verifySnapshot(of: image, as: .pixels, named: "\(fullscreen ? "fullscreen" : "windowed")-\(dark ? "dark" : "light")-\(state)", record: $0) }
                }
            }
        }
    }

    func testFloatingCardInset() async throws {
        try await start()
        let owner = try sidebarOwner()
        defer { owner.window.close() }
        let sidebar = owner.sidebar
        owner.window.setContentSize(NSSize(width: 900, height: 560))
        owner.window.makeKeyAndOrderFront(nil)
        for fullscreen in [false, true] {
            if fullscreen {
                sidebar.dismissFloating()
                let entered = expectation(description: "fullscreen entered")
                let observer = NotificationCenter.default.addObserver(forName: NSWindow.didEnterFullScreenNotification, object: owner.window, queue: .main) { _ in entered.fulfill() }
                owner.window.toggleFullScreen(nil)
                await fulfillment(of: [entered], timeout: 10)
                NotificationCenter.default.removeObserver(observer)
            }
            sidebar.isCollapsed = true
            sidebar.focusSidebar(nil)
            try await settle()
            let root = try XCTUnwrap(owner.window.contentView?.superview)
            root.layoutSubtreeIfNeeded()
            sidebar.viewDidLayout()
            let card = sidebar.visualCard.convert(sidebar.visualCard.bounds, to: root)
            let content = try XCTUnwrap(owner.window.contentView)
            let bounds = content.convert(content.bounds, to: root)
            let list = sidebar.list.convert(sidebar.list.bounds, to: root)
            print("COMPACT PROBE safe=\(sidebar.list.safeAreaInsets) tabs=\(sidebar.tabs.bounds) header=\(sidebar.tabs.visualHeader.frame) title=\(sidebar.sessionTitle.frame) CARD fullscreen=\(fullscreen) root=\(root.bounds) content=\(bounds) card=\(card) list=\(list)")
            XCTAssertEqual(card.minX - bounds.minX, 6, accuracy: 0.5)
            XCTAssertEqual(card.minY - bounds.minY, 6, accuracy: 0.5)
            XCTAssertEqual(bounds.maxY - card.maxY, 6 + (fullscreen ? sidebar.tabs.visualHeader.bounds.height : 0), accuracy: 0.5)
            XCTAssertEqual(card.maxX, list.maxX, accuracy: 0.5)
        }
    }

}

@MainActor final class FlatSidebarTests: VisualTestCase {
    func testSessionTitleInkAlignment() throws {
        let title = Sidebar.SessionTitleButton(frame: NSRect(x: 0, y: 0, width: 280, height: 28))
        title.title = "xxx"
        for remote in [false, true] {
            title.hostLabel = remote ? "xxx" : nil
            let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 560, pixelsHigh: 56, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
            bitmap.size = title.bounds.size
            title.cacheDisplay(in: title.bounds, to: bitmap)
            func ink(_ rect: NSRect) throws -> ClosedRange<CGFloat> {
                var ys: [Int] = []
                for y in 0..<56 {
                    for x in 0..<560 where rect.contains(NSPoint(x: (CGFloat(x) + 0.5) / 2, y: (CGFloat(y) + 0.5) / 2)) {
                        if bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0 > 0.5 { ys.append(y) }
                    }
                }
                return CGFloat(try XCTUnwrap(ys.min())) / 2...CGFloat(try XCTUnwrap(ys.max()) + 1) / 2
            }
            let nameRect = try XCTUnwrap(title.cell).titleRect(forBounds: title.bounds)
            let chevronRect = try XCTUnwrap(title.cell).imageRect(forBounds: title.bounds)
            let name = try ink(nameRect.insetBy(dx: -1, dy: -2))
            let chevron = try ink(chevronRect.insetBy(dx: -1, dy: -2))
            XCTAssertEqual((name.lowerBound + name.upperBound) / 2, (chevron.lowerBound + chevron.upperBound) / 2, accuracy: 0.5, "lowercase/chevron remote=\(remote)")
            XCTAssertEqual(chevronRect.minX - nameRect.maxX, 6, accuracy: 0.5)
            if remote {
                let host = try ink(NSRect(x: chevronRect.maxX + 6, y: 0, width: 150, height: 28))
                XCTAssertEqual(host.upperBound, name.upperBound, accuracy: 0.5, "remote/name baseline")
            }
        }
    }

    func testTrailingInkAlignment() throws {
        let defaults = try AppConfig.defaults().config.app.sidebar
        for settings in [defaults, .init(detailFontSize: 13, fontSize: 18, sessions: .current)] {
            let metrics = SidebarMetrics(settings)
            for dark in [false, true] {
                let file = FileManager.default.temporaryDirectory.appendingPathComponent("ink-\(UUID().uuidString).yaml")
                try "app: {theme: kido-\(dark ? "dark" : "light")}\n".write(to: file, atomically: true, encoding: .utf8)
                defer { try? FileManager.default.removeItem(at: file) }
                let board = NSPasteboard(name: .init(UUID().uuidString))
                defer { board.releaseGlobally() }
                let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file.path, pasteboard: board))
                let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 292, height: 150), styleMask: [], backing: .buffered, defer: false)
                window.isReleasedWhenClosed = false
                window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
                defer { window.close() }
                let list = SidebarView(metrics: metrics)
                let snapshot = fixtureSnapshot(window: 1, pane: 10, [("kido", [
                    fixtureNode(10, "H", piLifecycle(.running(.init())), records: [
                        .done(.init(id: "check", title: "HH")),
                        .idle(.init(id: "dot", title: "HH")),
                        .working(.init(id: "working", promptable: true, started: 0, title: "HH")),
                    ]),
                ])])
                list.showFixture(snapshot, expanded: snapshot.sidebarRowIDs)
                let host = NSView(frame: NSRect(x: 0, y: 0, width: 292, height: 150))
                window.contentView = host
                var cells: [SidebarCell] = []
                let rows = list.visualRows.filter { $0.title == "HH" && $0.target == nil }
                XCTAssertEqual(rows.count, 3)
                for (index, original) in rows.enumerated() {
                    var row = original
                    row.started = 0
                    row.disclosure = .branch(expanded: false, hidden: Array(repeating: .init(status: .running), count: 8))
                    let cell = SidebarCell(metrics)
                    cell.theme = runtime.chromeTheme
                    cell.frame = NSRect(x: 0, y: CGFloat(index * 44), width: 292, height: 44)
                    host.addSubview(cell)
                    cell.configure(row, now: 368_000_000_000)
                    cell.layoutSubtreeIfNeeded()
                    cells.append(cell)
                }
                func middle(_ bitmap: NSBitmapImageRep, rect: NSRect, size: NSSize) throws -> CGFloat {
                    let scale = CGFloat(bitmap.pixelsHigh) / size.height
                    var ys: [Int] = []
                    for y in 0..<bitmap.pixelsHigh {
                        for x in 0..<bitmap.pixelsWide where rect.contains(NSPoint(x: (CGFloat(x) + 0.5) / scale, y: (CGFloat(y) + 0.5) / scale)) {
                            if bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0 > 0.5 { ys.append(y) }
                        }
                    }
                    return CGFloat(try XCTUnwrap(ys.min(), "No ink in \(rect), image \(size)") + XCTUnwrap(ys.max()) + 1) / (2 * scale)
                }
                for (cell, row) in zip(cells, rows) {
                    let bitmap = try XCTUnwrap(cell.bitmapImageRepForCachingDisplay(in: cell.bounds))
                    cell.cacheDisplay(in: cell.bounds, to: bitmap)
                    let title = try middle(bitmap, rect: cell.visualTitleRect, size: cell.bounds.size)
                    let clock = try middle(bitmap, rect: NSRect(x: cell.clockRect.minX, y: 0, width: ("0" as NSString).size(withAttributes: [.font: metrics.code]).width, height: 25), size: cell.bounds.size)
                    XCTAssertEqual(clock, title, accuracy: 0.5, "clock/title \(cell.clock): \(clock)/\(title)")
                    if row.status != .quiet {
                        let mark = try middle(bitmap, rect: NSRect(x: cell.visualMarkCenter.x - metrics.markWidth(row.status) / 2 - 0.5, y: 0, width: metrics.markWidth(row.status) + 1, height: 25), size: cell.bounds.size)
                        XCTAssertEqual(mark, title, accuracy: 0.5, "mark/title: \(mark)/\(title)")
                        XCTAssertEqual(clock, mark, accuracy: 0.5, "clock/mark: \(clock)/\(mark)")
                    }
                    let children = cell.children
                    let childBitmap = try XCTUnwrap(children.bitmapImageRepForCachingDisplay(in: children.bounds))
                    children.cacheDisplay(in: children.bounds, to: childBitmap)
                    let dots = try middle(childBitmap, rect: NSRect(x: 0, y: 0, width: 6, height: 12), size: children.bounds.size)
                    let digits = try middle(childBitmap, rect: NSRect(x: children.countTextOrigin.x + ("+" as NSString).size(withAttributes: [.font: metrics.code]).width, y: 0, width: 20, height: 12), size: children.bounds.size)
                    XCTAssertEqual(digits, dots, accuracy: 0.5, "folded digits/dots: \(digits)/\(dots)")
                    XCTAssertEqual(children.frame.minY + digits, title, accuracy: 0.5, "folded digits/title")
                    XCTAssertEqual(children.frame.minY + dots, title, accuracy: 0.5, "folded dots/title")
                    print("FOLDED INK size=\(settings.fontSize) digits=\(children.frame.minY + digits) dots=\(children.frame.minY + dots) title=\(title)")
                    for expanded in [false, true] {
                        var fixture = row
                        fixture.started = 0
                        fixture.disclosure = .branch(expanded: expanded, hidden: Array(repeating: .init(status: .quiet), count: 3))
                        cell.configure(fixture, now: 368_000_000_000)
                        cell.layoutSubtreeIfNeeded()
                        let bitmap = try XCTUnwrap(cell.bitmapImageRepForCachingDisplay(in: cell.bounds))
                        cell.cacheDisplay(in: cell.bounds, to: bitmap)
                        let title = try middle(bitmap, rect: cell.visualTitleRect, size: cell.bounds.size)
                        let chevron = try middle(bitmap, rect: NSRect(x: cell.visualChevronRect.minX, y: 0, width: cell.visualChevronRect.width, height: 25), size: cell.bounds.size)
                        if settings.fontSize == defaults.fontSize, row.status == .working {
                            let source = try XCTUnwrap(bitmap.cgImage)
                            let scale = CGFloat(bitmap.pixelsHigh) / cell.bounds.height
                            let crop = try XCTUnwrap(source.cropping(to: CGRect(x: 0, y: 0, width: source.width, height: Int(25 * scale))))
                            let directory = URL(fileURLWithPath: ProcessInfo.processInfo.environment["TEST_RUNNER_SNAPSHOT_ARTIFACTS"] ?? "/tmp")
                            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
                            try XCTUnwrap(NSBitmapImageRep(cgImage: crop).representation(using: .png, properties: [:])).write(to: directory.appendingPathComponent("align-fixed-\(dark ? "dark" : "light")-\(expanded ? "expanded" : "collapsed").png"))
                        }
                        let label = "size=\(settings.fontSize) dark=\(dark) expanded=\(expanded) status=\(row.status)"
                        XCTAssertEqual(chevron, title, accuracy: 0.5, "chevron/title \(label): \(chevron)/\(title)")
                        if row.status != .quiet {
                            let status = try middle(bitmap, rect: NSRect(x: cell.visualMarkCenter.x - 4, y: 0, width: 8, height: cell.bounds.height), size: cell.bounds.size)
                            XCTAssertEqual(status, title, accuracy: 0.5, "status/title \(label): \(status)/\(title)")
                        }
                        XCTAssertEqual(children.circleCount, 3)
                        for index in 0..<children.circleCount {
                            let rect = NSRect(x: children.frame.minX + CGFloat(index * 10) - 0.5, y: 0, width: 7, height: 25)
                            let child = try middle(bitmap, rect: rect, size: cell.bounds.size)
                            XCTAssertEqual(child, title, accuracy: 0.5, "child[\(index)]/title \(label): \(child)/\(title)")
                        }
                    }
                    var original = row
                    original.started = 0
                    original.disclosure = .branch(expanded: false, hidden: Array(repeating: .init(status: .running), count: 8))
                    cell.configure(original, now: 368_000_000_000)
                    cell.layoutSubtreeIfNeeded()
                }
                let header = SessionHeaderCell(metrics)
                header.frame = NSRect(x: 0, y: 0, width: 292, height: metrics.sessionBaseHeight)
                header.theme = runtime.chromeTheme
                host.addSubview(header)
                header.configure(.init(target: .init(place: UUID(), instance: ServerInstance("visual"), session: SessionID(number: 1)), name: "HH", place: .local, presence: .selected, availability: .ready, disclosure: .folded(Array(repeating: .init(status: .quiet), count: 3))))
                header.layoutSubtreeIfNeeded()
                let fold = try XCTUnwrap(header.subviews.compactMap { $0 as? SidebarTextButton }.first { $0.title == "›" })
                let summary = try XCTUnwrap(header.subviews.compactMap { $0 as? SidebarChildren }.first)
                let name = try XCTUnwrap(header.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == "HH" })
                let headerCenter = name.frame.minY + name.firstBaselineOffsetFromTop - metrics.sessionNameFont.capHeight / 2
                let foldBitmap = try XCTUnwrap(fold.bitmapImageRepForCachingDisplay(in: fold.bounds))
                fold.cacheDisplay(in: fold.bounds, to: foldBitmap)
                let foldCenter = fold.frame.minY + (try middle(foldBitmap, rect: fold.bounds, size: fold.bounds.size))
                print("HEADER INK size=\(settings.fontSize) dark=\(dark) fold=\(foldCenter) center=\(headerCenter)")
                XCTAssertEqual(foldCenter, headerCenter, accuracy: 0.5, "header fold/center size=\(settings.fontSize) dark=\(dark): \(foldCenter)/\(headerCenter)")
                let summaryBitmap = try XCTUnwrap(summary.bitmapImageRepForCachingDisplay(in: summary.bounds))
                summary.cacheDisplay(in: summary.bounds, to: summaryBitmap)
                for index in 0..<3 {
                    let dot = summary.frame.minY + (try middle(summaryBitmap, rect: NSRect(x: CGFloat(index * 10), y: 0, width: 6, height: summary.bounds.height), size: summary.bounds.size))
                    XCTAssertEqual(dot, headerCenter, accuracy: 0.5, "header child[\(index)]/center: \(dot)/\(headerCenter)")
                }
                header.removeFromSuperview()
                let tabs = WindowTabs(frame: NSRect(x: 0, y: 0, width: 292, height: 36))
                host.addSubview(tabs)
                var tabCenters: [CGFloat] = []
                for status in [SidebarRow.Status.running, .working, .done] {
                    tabs.entries = [.init(id: WindowID(number: 0), name: "HH", active: true, status: status)]
                    let bitmap = try XCTUnwrap(tabs.bitmapImageRepForCachingDisplay(in: tabs.bounds))
                    tabs.cacheDisplay(in: tabs.bounds, to: bitmap)
                    let label = tabs.labelRect(0)
                    tabCenters.append(try middle(bitmap, rect: NSRect(x: label.maxX + 6, y: 0, width: 18, height: 36), size: tabs.bounds.size))
                }
                for value in tabCenters { XCTAssertEqual(value, try XCTUnwrap(tabCenters.first), accuracy: 0.5, "tab mark middles") }
                let tabBitmap = try XCTUnwrap(tabs.bitmapImageRepForCachingDisplay(in: tabs.bounds))
                tabs.cacheDisplay(in: tabs.bounds, to: tabBitmap)
                XCTAssertEqual(try middle(tabBitmap, rect: tabs.labelRect(0), size: tabs.bounds.size), tabs.bounds.midY, accuracy: 0.5, "tab capitals on strip middle")
                func bottom(_ rect: NSRect) throws -> CGFloat {
                    var ys: [Int] = []
                    let scale = CGFloat(tabBitmap.pixelsHigh) / tabs.bounds.height
                    for y in 0..<tabBitmap.pixelsHigh {
                        for x in 0..<tabBitmap.pixelsWide where rect.contains(NSPoint(x: (CGFloat(x) + 0.5) / scale, y: (CGFloat(y) + 0.5) / scale)) {
                            if tabBitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0 > 0.5 { ys.append(y) }
                        }
                    }
                    return CGFloat(try XCTUnwrap(ys.max()) + 1) / scale
                }
                XCTAssertEqual(try bottom(NSRect(x: 14, y: 0, width: tabs.labelRect(0).minX - 20, height: 36)), try bottom(tabs.labelRect(0)), accuracy: 0.5, "tab number/title baseline")
                let point = tabs.convert(NSPoint(x: tabs.labelRect(0).maxX + 14, y: tabs.bounds.midY), to: nil)
                tabs.mouseMoved(with: try XCTUnwrap(NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: 0, pressure: 0)))
                tabs.layoutSubtreeIfNeeded()
                XCTAssertFalse(tabs.closeButton.isHidden)
                let close = tabs.closeButton
                let closeBitmap = try XCTUnwrap(close.bitmapImageRepForCachingDisplay(in: close.bounds))
                close.cacheDisplay(in: close.bounds, to: closeBitmap)
                XCTAssertEqual(try middle(closeBitmap, rect: close.bounds, size: close.bounds.size), close.bounds.midY, accuracy: 0.5, "tab close ink")
                tabs.removeFromSuperview()
                host.wantsLayer = true
                host.layer?.backgroundColor = runtime.background.cgColor
                let bitmap = try XCTUnwrap(host.bitmapImageRepForCachingDisplay(in: host.bounds))
                host.cacheDisplay(in: host.bounds, to: bitmap)
                let source = try XCTUnwrap(bitmap.cgImage)
                let context = try XCTUnwrap(CGContext(data: nil, width: source.width * 6, height: source.height * 6, bitsPerComponent: 8, bytesPerRow: 0, space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
                context.interpolationQuality = .none
                context.draw(source, in: CGRect(x: 0, y: 0, width: source.width * 6, height: source.height * 6))
                let image = NSImage(cgImage: try XCTUnwrap(context.makeImage()), size: NSSize(width: 1752, height: 900))
                checkSnapshot { verifySnapshot(of: image, as: .pixels, named: "\(Int(settings.fontSize))-\(dark ? "dark" : "light")-trailing-ink", record: $0) }
            }
        }
    }

    func testMockupRows() throws {
        enum State: String, CaseIterable {
            case withPane = "with-pane", childrenOpen = "children-open", selection
            case selectionFocused = "selection-focused", closeHover = "close-hover"
        }
        let previousNow = SidebarView.visualNow
        SidebarView.visualNow = 130_000_000_000
        defer { SidebarView.visualNow = previousNow }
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
                fixtureNode(0, "@ko", piLifecycle(.running(.init()), msg: "reviewing the sidebar unit"), records: records, mark: .running),
                .window(.init(id: .init(number: 1), children: [
                    fixtureItem(10, "@review", piLifecycle(.running(.init()), msg: "running the visual tests"), mark: .running),
                    fixtureItem(11, "make verify", shellLifecycle(.running(.init(fullscreen: false, origin: .command(.init(command: "make verify", startedAt: 0))))), mark: .running),
                    fixtureItem(12, "Terminal", shellLifecycle()),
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
