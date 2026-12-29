import AppKit
import KoModel
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class AllSessionsTests: XCTestCase {
    func testFlatHeadMetricsAndPersistentCreate() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        XCTAssertEqual(metrics.sessionBaseHeight, 34)
        XCTAssertEqual(metrics.sessionGap, 10)
        XCTAssertEqual(metrics.locationHeight, 26)
        let cell = SessionHeaderCell(metrics)
        cell.configure(.init(target: .init(place: UUID(), instance: ServerInstance("1/1"), session: SessionID(number: 0)), name: "web", place: .local, presence: .selected, availability: .ready, disclosure: .open))
        let create = try XCTUnwrap(cell.subviews.compactMap { $0 as? ActionButton }.first { $0.accessibilityLabel() == "New Window" })
        XCTAssertFalse(create.isHidden)
    }

    func testRemoteHeadOmitsHost() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let header = SessionHeader(target: .init(place: UUID(), instance: ServerInstance("1/1"), session: SessionID(number: 0)), name: "web", place: .remote("andrey@devbox"), presence: .selected, availability: .ready, disclosure: .open)
        XCTAssertEqual(metrics.sessionHeight(header), 34)
        let cell = SessionHeaderCell(metrics)
        cell.configure(header)
        XCTAssertFalse(cell.subviews.compactMap { $0 as? NSTextField }.contains { !$0.isHidden && $0.stringValue == "andrey@devbox" })
    }

    func testRecentRemoveAndConnectAreSeparateActions() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let cell = LocationCell(metrics)
        let host = Host.remote("recent")
        cell.configure(.recent(.init(host: host, name: "recent", state: .idle)))
        var removed = 0, connected = 0
        cell.action = { action in
            switch action {
            case .removeRecent(let value): XCTAssertEqual(value, host); removed += 1
            case .connect(let value): XCTAssertEqual(value, host); connected += 1
            default: XCTFail("Unexpected action")
            }
        }
        let control = try XCTUnwrap(cell.subviews.compactMap { $0 as? ActionButton }.first { $0.accessibilityLabel() == "Remove from Recent" })
        control.invoke()
        XCTAssertEqual(removed, 1)
        XCTAssertEqual(connected, 0)
        XCTAssertTrue(cell.accessibilityPerformPress())
        XCTAssertEqual(connected, 1)
        XCTAssertEqual(removed, 1)
    }

    func testLongRecentNameReservesRemoveSlot() throws {
        let cell = LocationCell(SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        cell.frame = NSRect(x: 0, y: 0, width: 280, height: 26)
        cell.configure(.recent(.init(host: .remote("recent"), name: String(repeating: "long-host", count: 10), state: .idle)))
        cell.layoutSubtreeIfNeeded()
        let event = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseEntered, location: NSPoint(x: 12, y: 13), modifierFlags: [], timestamp: 0, windowNumber: 0, context: nil, eventNumber: 1, trackingNumber: 0, userData: nil))
        cell.mouseEntered(with: event)
        cell.layoutSubtreeIfNeeded()
        let name = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSTextField }.first)
        let close = try XCTUnwrap(cell.subviews.compactMap { $0 as? ActionButton }.first { $0.accessibilityLabel() == "Remove from Recent" })
        XCTAssertLessThanOrEqual(name.frame.maxX, close.frame.minX - cell.metrics.sessionControlGap)
    }

    func testEmptyLocalKeepsNewSessionEntry() throws {
        let local = UUID()
        let content = SidebarContent.sections([.local(local, .ready, [])])
        XCTAssertEqual(content.entries(folded: []), [.newSession(local)])
        let list = SidebarView(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        list.show(content)
        XCTAssertFalse(list.tableView(list.table, shouldSelectRow: 0))
        XCTAssertNil(list.tableView(list.table, pasteboardWriterForRow: 0))
        let cell = try XCTUnwrap(list.tableView(list.table, viewFor: nil, row: 0) as? NewSessionCell)
        var created: [UUID] = []
        list.locationAction = { if case .create(let connection) = $0 { created.append(connection) } else { XCTFail("Expected create") } }
        cell.press()
        XCTAssertEqual(created, [local])
    }

    func testLocalNewSessionAvailabilityAndEmptyGap() throws {
        let local = UUID()
        for state in [SessionMenuRow.HeaderState.recovering, .needsUser("Disconnected")] {
            XCTAssertEqual(SidebarContent.sections([.local(local, state, [])]).entries(folded: []), [])
        }
        XCTAssertEqual(SidebarContent.sections([]).entries(folded: []), [])
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let list = SidebarView(metrics: metrics)
        list.show(.sections([.local(local, .ready, [])]))
        XCTAssertEqual(list.tableView(list.table, heightOfRow: 0), metrics.newSessionHeight + 10)
    }

    func testFoldedHeadInkGaps() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let target = SessionMenuRow.Target(place: UUID(), instance: ServerInstance("1/1"), session: SessionID(number: 0))
        let cell = SessionHeaderCell(metrics)
        cell.frame = NSRect(x: 0, y: 0, width: 292, height: 34)
        let enter = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseEntered, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0, context: nil, eventNumber: 1, trackingNumber: 0, userData: nil))
        func ink(_ view: NSView) throws -> ClosedRange<CGFloat> {
            let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: Int(ceil(view.bounds.width * 2)), pixelsHigh: Int(ceil(view.bounds.height * 2)), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
            bitmap.size = view.bounds.size
            view.cacheDisplay(in: view.bounds, to: bitmap)
            var columns: [Int] = []
            for x in 0..<bitmap.pixelsWide {
                if (0..<bitmap.pixelsHigh).contains(where: { bitmap.colorAt(x: x, y: $0)?.alphaComponent ?? 0 > 0.5 }) { columns.append(x) }
            }
            return view.frame.minX + CGFloat(try XCTUnwrap(columns.min())) / 2...view.frame.minX + CGFloat(try XCTUnwrap(columns.max()) + 1) / 2
        }
        let newSession = NewSessionCell(metrics)
        newSession.frame = NSRect(x: 0, y: 0, width: 292, height: 22)
        newSession.layoutSubtreeIfNeeded()
        let newSessionButton = try XCTUnwrap(newSession.subviews.first)
        let summaries: [[SidebarRow.HiddenChild]] = [[], [.init(status: .running), .init(status: .waiting)]]
        for summary in summaries {
            cell.configure(.init(target: target, name: "kido", place: .local, presence: .unshown, availability: .ready, disclosure: .folded(summary)))
            cell.mouseEntered(with: enter)
            cell.layoutSubtreeIfNeeded()
            let create = try XCTUnwrap(cell.subviews.compactMap { $0 as? ActionButton }.first { $0.accessibilityLabel() == "New Window" })
            let open = try XCTUnwrap(cell.subviews.compactMap { $0 as? ActionButton }.first { $0.accessibilityLabel() == "Open in New Window" })
            let fold = try XCTUnwrap(cell.subviews.compactMap { $0 as? ActionButton }.first { $0.title == "›" })
            XCTAssertFalse(fold.isHidden)
            let plusInk = try ink(create), foldInk = try ink(fold), arrowInk = try ink(open)
            let name = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == "kido" })
            XCTAssertEqual(try ink(newSessionButton).lowerBound, try ink(name).lowerBound, accuracy: 0.5, "New session starts on the head name's ink")
            XCTAssertEqual(292 - plusInk.upperBound, 8, accuracy: 0.5)
            XCTAssertEqual(foldInk.lowerBound - arrowInk.upperBound, 10, accuracy: 0.5)
            cell.theme = Chrome.Theme(background: .black, foreground: .white, palette: [.white, .orange, .blue, .red, .green])
            XCTAssertEqual(try ink(fold).lowerBound - ink(open).upperBound, 10, accuracy: 0.5, "Theme changes keep the arrow aligned without layout")
            if summary.isEmpty { XCTAssertEqual(plusInk.lowerBound - foldInk.upperBound, 12, accuracy: 0.5) }
            else {
                let children = try XCTUnwrap(cell.subviews.compactMap { $0 as? SidebarChildren }.first)
                let dots = try ink(children)
                XCTAssertEqual(plusInk.lowerBound - dots.upperBound, 12, accuracy: 0.5)
                XCTAssertEqual(dots.lowerBound - foldInk.upperBound, 4, accuracy: 0.5)
                let point = NSPoint(x: dots.upperBound - 1, y: children.frame.midY)
                XCTAssertTrue(cell.hitTest(point) === cell, "The last dot folds instead of creating a window")
            }
        }
    }

    func testLocationSeparatorIsAboveContentAndCannotActivate() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let list = SidebarView(metrics: metrics)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 150), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = list
        defer { window.close() }
        let host = Host.remote("recent")
        list.show(.sections([.recent(.init(host: host, name: "recent", state: .idle))]))
        list.layoutSubtreeIfNeeded(); list.table.tile()
        var connects = 0
        list.locationAction = { if case .connect = $0 { connects += 1 } }
        let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? LocationCell)
        for (y, expected) in [(cell.gap + 0.5, 0), (cell.gap + 12, 1)] {
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: cell.convert(NSPoint(x: 12, y: y), to: nil), modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
            list.table.mouseDown(with: event)
            XCTAssertEqual(connects, expected)
        }
        let image = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 300, pixelsHigh: Int(cell.bounds.height), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
        image.size = cell.bounds.size
        cell.cacheDisplay(in: cell.bounds, to: image)
        XCTAssertGreaterThan(try XCTUnwrap(image.colorAt(x: 1, y: Int(cell.gap))).alphaComponent, 0)
        XCTAssertEqual(try XCTUnwrap(image.colorAt(x: 1, y: Int(cell.bounds.height - 1))).alphaComponent, 0)
    }

    func testFoldedSessionClusterFollowsThemeChanges() throws {
        let session = SessionID(number: 0), window = WindowID(number: 0)
        let instance = ServerInstance("1/1")
        let target = SessionMenuRow.Target(place: UUID(), instance: instance, session: session)
        let pane = KoSchema.PaneJson(command: [], cwd: "", id: .init(number: 0), label: "work", mark: .running, recordsSeen: false, started: 0, surface: .terminal(.init()), title: "work", vars: [:])
        let snapshot = Snapshot(clock: .init(now: 0, local: 0), client: .init(session: session, window: window, pane: pane.id), serverInstance: instance,
                                sessions: [.init(id: session, name: "work", nodes: [.item(Item(pane: pane), window)])])
        let section = SessionSection(target: target, name: "work", place: .local, presence: .unshown, snapshot: snapshot,
                                     scope: SidebarScope(session: session, presentation: .unselected, windows: [window]), projection: PaneProjection(snapshot))
        let list = SidebarView(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        list.frame = NSRect(x: 0, y: 0, width: 320, height: 100)
        let first = Chrome.Theme(background: .white, foreground: .black, palette: [.black, .red, .green, .orange, .blue])
        let second = Chrome.Theme(background: .black, foreground: .white, palette: [.white, .orange, .blue, .red, .green])
        list.theme = first
        list.show(.sections([.local(target.place, .ready, [section])]))
        list.toggleSession(target)
        list.layoutSubtreeIfNeeded()
        list.table.tile()
        let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? SessionHeaderCell)
        let children = try XCTUnwrap(cell.subviews.compactMap { $0 as? SidebarChildren }.first)
        XCTAssertEqual(children.content, [.init(status: .running)])
        for (theme, expected) in [(first, NSColor.green), (second, NSColor.blue)] {
            list.theme = theme
            cell.layoutSubtreeIfNeeded()
            XCTAssertEqual(children.theme, theme)
            XCTAssertTrue(list.table.view(atColumn: 0, row: 0, makeIfNecessary: false) === cell)
            let context = try XCTUnwrap(CGContext(data: nil, width: Int(children.bounds.width * 2), height: Int(children.bounds.height * 2), bitsPerComponent: 8, bytesPerRow: 0, space: try XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB)), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
            NSGraphicsContext.saveGraphicsState()
            NSGraphicsContext.current = NSGraphicsContext(cgContext: context, flipped: true)
            context.scaleBy(x: 2, y: 2)
            children.draw(children.bounds)
            NSGraphicsContext.restoreGraphicsState()
            let pixels = NSBitmapImageRep(cgImage: try XCTUnwrap(context.makeImage()))
            let color = try XCTUnwrap(pixels.colorAt(x: 6, y: pixels.pixelsHigh / 2))
            let rgb = try XCTUnwrap(expected.usingColorSpace(.sRGB))
            XCTAssertEqual(color.redComponent, rgb.redComponent, accuracy: 0.01)
            XCTAssertEqual(color.greenComponent, rgb.greenComponent, accuracy: 0.01)
            XCTAssertEqual(color.blueComponent, rgb.blueComponent, accuracy: 0.01)
        }
    }

    func testRemoteOutageIsNotRepeatedInSessionHeaders() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        for folded in [false, true] {
            let cell = SessionHeaderCell(metrics)
            cell.configure(.init(target: .init(place: UUID(), instance: ServerInstance("1/1"), session: SessionID(number: 0)), name: "remote", place: .remote("user@host"), presence: .unshown, availability: .needsUser("Disconnected"), disclosure: folded ? .folded([]) : .open))
            XCTAssertFalse(cell.subviews.contains { ($0 as? NSTextField)?.stringValue == "Disconnected" && !$0.isHidden })
            XCTAssertFalse(cell.subviews.contains { ($0 as? ActionButton)?.accessibilityLabel() == "Reconnect" && !$0.isHidden })
        }
    }

    func testLocationsKeepEmptyGroupsStableIDsAndOneOutage() throws {
        let local = UUID(), remote = UUID(), instance = ServerInstance("1/1"), session = SessionID(number: 0)
        func section(_ id: UUID, _ place: SessionMenuRow.Place, _ number: UInt32 = 0) -> SessionSection {
            let target = SessionMenuRow.Target(place: id, instance: instance, session: SessionID(number: number))
            return .init(target: target, name: "same", place: place, presence: id == local ? .selected : .unshown,
                         snapshot: Snapshot(clock: .init(now: 0, local: 0), client: .init(session: session, window: WindowID(number: 0), pane: PaneID(number: 0)), serverInstance: instance, sessions: []),
                         scope: SidebarScope(session: session, presentation: .unselected, windows: []), projection: PaneProjection(nil))
        }
        let host = Host.remote("host"), recentHost = Host.remote("recent")
        let first = section(local, .local), second = section(remote, .remote("user@host"))
        let header = LocationHeader(host: host, connection: remote, name: "user@host", state: .needsUser("Denied"))
        let recent = RecentLocation(host: recentHost, name: "recent", state: .idle)
        let third = section(remote, .remote("user@host"), 1)
        let content = SidebarContent.sections([.local(local, .ready, [first]), .location(header, [second, third]), .recent(recent)])
        let current = SidebarContent.current(.init(target: first.target, snapshot: first.snapshot, scope: nil, projection: first.projection))
        XCTAssertEqual(current.entries(folded: []), [])
        XCTAssertTrue(current.showsRuntimes)
        let remoteOnly = SidebarContent.sections([.location(header, [second, third])])
        XCTAssertEqual(remoteOnly.entries(folded: [second.target]).map(\.id), [.location(host), .session(second.target), .session(third.target)])
        let entries = content.entries(folded: [second.target])
        XCTAssertEqual(entries.map(\.id), [.session(first.target), .newSession, .location(host), .session(second.target), .session(third.target), .location(recentHost)])
        XCTAssertEqual(content.targets, [first.target, second.target, third.target])
        XCTAssertEqual(content.selected, first.target)
        XCTAssertEqual(content.availability(for: second.target), .needsUser("Denied"))
        XCTAssertEqual(SidebarContent.sections([.location(header, [])]).entries(folded: []), [.location(header)])
        XCTAssertEqual(SidebarEntry.recent(.init(host: host, name: "host", state: .connecting)).id, SidebarEntry.location(header).id)
        XCTAssertEqual(SidebarContent.sections([.local(local, .ready, [first])]).entries(folded: []), [.session(.init(target: first.target, name: "same", place: .local, presence: .selected, availability: .ready, disclosure: .open)), .newSession(local)])
        var settings = try AppConfig.defaults().config.app.sidebar
        let metrics = SidebarMetrics(settings)
        let list = SidebarView(metrics: metrics)
        list.frame = NSRect(x: 0, y: 0, width: 280, height: 400)
        list.show(content)
        list.layoutSubtreeIfNeeded()
        list.table.tile()
        for index in [2, 5] {
            let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: index, makeIfNecessary: true) as? LocationCell)
            XCTAssertEqual(cell.frame.minX, 0)
            XCTAssertEqual(cell.frame.width, list.table.bounds.width)
            XCTAssertFalse(list.tableView(list.table, shouldSelectRow: index))
            XCTAssertNil(list.tableView(list.table, pasteboardWriterForRow: index))
        }
        for index in [3, 4] {
            let sessionCell = try XCTUnwrap(list.table.view(atColumn: 0, row: index, makeIfNecessary: true) as? SessionHeaderCell)
            XCTAssertFalse(sessionCell.subviews.contains { ($0 as? NSTextField)?.stringValue == "Denied" && !$0.isHidden })
            XCTAssertFalse(sessionCell.subviews.contains { $0 is NSProgressIndicator && !$0.isHidden })
        }
        let cell = LocationCell(metrics)
        cell.configure(.connected(header))
        cell.frame = NSRect(x: 0, y: 0, width: 160, height: metrics.locationHeight(header.state))
        cell.layoutSubtreeIfNeeded()
        let reason = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == "Denied" })
        XCTAssertEqual(reason.frame.minX, metrics.locationInset)
        XCTAssertEqual(reason.maximumNumberOfLines, 1)
        let button = try XCTUnwrap(cell.subviews.compactMap { $0 as? ActionButton }.first)
        let name = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == "user@host" })
        XCTAssertLessThanOrEqual(reason.frame.maxX + 10, button.frame.minX)
        XCTAssertEqual(name.frame.minX, 12)
        XCTAssertGreaterThanOrEqual(button.frame.width, metrics.locationControl.width)
        settings.detailFontSize += 1
        cell.metrics = SidebarMetrics(settings)
        cell.layoutSubtreeIfNeeded()
        XCTAssertEqual(reason.frame.minX, cell.metrics.locationInset)
    }

    func testLocationHoverIgnoresGapAndSeparator() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let cell = LocationCell(metrics)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 280, height: 100), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = cell
        defer { window.close() }
        let host = Host.remote("hover")
        for content in [LocationCell.Content.connected(.init(host: host, connection: UUID(), name: "hover", state: .ready)), .recent(.init(host: host, name: "hover", state: .idle))] {
            cell.configure(content)
            cell.hasSeparator = true
            cell.gap = metrics.locationGap
            let height: CGFloat = if case .connected = content { metrics.locationHeight(.ready) } else { metrics.recentHeight(.idle) }
            cell.frame = NSRect(x: 0, y: 0, width: 280, height: cell.gap + height)
            cell.layoutSubtreeIfNeeded()
            let control = try XCTUnwrap(cell.subviews.compactMap { $0 as? ActionButton }.first { if case .recent = content { $0.accessibilityLabel() == "Remove from Recent" } else { $0.accessibilityLabel() == "New Session" } })
            func enter(_ y: CGFloat) throws {
                let event = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseEntered, location: cell.convert(NSPoint(x: metrics.locationInset, y: y), to: nil), modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 1, trackingNumber: 0, userData: nil))
                cell.mouseEntered(with: event)
                cell.layoutSubtreeIfNeeded()
            }
            try enter(cell.gap / 2)
            XCTAssertEqual(control.isHidden, { if case .recent = content { true } else { false } }(), "Connected + is always visible")
            try enter(cell.gap + metrics.locationHeight / 2)
            XCTAssertFalse(control.isHidden)
            if case .connected = content {
                try enter(cell.gap + metrics.locationLine / 2)
                XCTAssertFalse(control.isHidden, "Connected + stays visible over separator")
            }
        }
    }

    func testCompositionQualifiesIDsAndFoldsOnlyTheirTarget() {
        let instance = ServerInstance("1/1")
        let first = SessionMenuRow.Target(place: UUID(), instance: instance, session: SessionID(number: 0))
        let second = SessionMenuRow.Target(place: UUID(), instance: instance, session: SessionID(number: 0))
        let sections = [first, second].map {
            SessionSection(target: $0, name: "same", place: .local, presence: .unshown,
                           snapshot: Snapshot(clock: .init(now: 0, local: 0), client: .init(session: $0.session, window: WindowID(number: 0), pane: PaneID(number: 0)), serverInstance: instance, sessions: []),
                           scope: SidebarScope(session: $0.session, presentation: .unselected, windows: []), projection: PaneProjection(nil))
        }
        let content = SidebarContent.sections([.local(first.place, .ready, sections)])
        let entries = content.entries(folded: [first])
        XCTAssertEqual(entries.count, 3)
        XCTAssertEqual(Set(entries.map(\.id)).count, 3)
        XCTAssertEqual(entries.last, .newSession(first.place))
        XCTAssertEqual(content.entries(folded: [first, second]).last, .newSession(first.place))
        guard case .session(let folded) = entries[0], case .session(let open) = entries[1] else { return XCTFail("Expected session headers") }
        XCTAssertEqual(folded.disclosure, .folded([]))
        XCTAssertEqual(open.disclosure, .open)
        XCTAssertFalse(content.showsRuntimes)
        let fresh = SessionMenuRow.Target(place: first.place, instance: ServerInstance("1/2"), session: first.session)
        XCTAssertNotEqual(first, fresh)
    }

    func testHeaderNarrowWidthUsesCountThenHidesDots() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let cell = SessionHeaderCell(metrics)
        let target = SessionMenuRow.Target(place: UUID(), instance: ServerInstance("1/1"), session: SessionID(number: 0))
        let summary = Array(repeating: SidebarRow.HiddenChild(status: .waiting), count: 8)
        cell.configure(.init(target: target, name: "A long session name that must become shorter", place: .local,
                             presence: .selected, availability: .ready, disclosure: .folded(summary)))
        let children = try XCTUnwrap(cell.subviews.compactMap { $0 as? SidebarChildren }.first)
        cell.frame = NSRect(x: 0, y: 0, width: 240, height: metrics.sessionBaseHeight)
        cell.layoutSubtreeIfNeeded()
        XCTAssertEqual(children.maximumDots, 6)
        XCTAssertFalse(children.isHidden)
        cell.setFrameSize(NSSize(width: 140, height: metrics.sessionBaseHeight))
        cell.needsLayout = true
        cell.layoutSubtreeIfNeeded()
        XCTAssertEqual(children.maximumDots, 0)
        XCTAssertFalse(children.isHidden)
        cell.setFrameSize(NSSize(width: 60, height: metrics.sessionBaseHeight))
        cell.needsLayout = true
        cell.layoutSubtreeIfNeeded()
        XCTAssertTrue(children.isHidden)
    }

    func testShortHeaderNamesFitAfterHoverFoldAndZeroWidthReuse() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let target = SessionMenuRow.Target(place: UUID(), instance: ServerInstance("1/1"), session: SessionID(number: 0))
        let enter = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseEntered, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil))
        let exit = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseExited, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 320, height: 100), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        defer { window.close() }
        for title in ["kido", "website", "notes"] {
            let cell = SessionHeaderCell(metrics)
            try XCTUnwrap(window.contentView).addSubview(cell)
            defer { cell.removeFromSuperview() }
            func configure(_ name: String, folded: Bool = false) {
                cell.configure(.init(target: target, name: name, place: .local, presence: .selected, availability: .ready, disclosure: folded ? .folded([]) : .open))
                cell.layoutSubtreeIfNeeded()
            }
            func assertFits(_ phase: String) throws {
                let field = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == title })
                XCTAssertGreaterThanOrEqual(field.frame.width, field.intrinsicContentSize.width, "\(title), \(phase)")
                let measured = try XCTUnwrap(field.cell).cellSize
                XCTAssertGreaterThanOrEqual(field.frame.width, measured.width, "\(title), \(phase): cell fitting width")
            }
            cell.frame = NSRect(x: 0, y: 0, width: 320, height: metrics.sessionBaseHeight)
            configure(title)
            try assertFits("initial")
            cell.mouseEntered(with: enter)
            cell.layoutSubtreeIfNeeded()
            try assertFits("hover")
            cell.mouseExited(with: exit)
            cell.layoutSubtreeIfNeeded()
            try assertFits("hover exit")
            configure(title, folded: true)
            try assertFits("folded")
            configure(title)
            try assertFits("unfolded")
            cell.frame.size.width = 0
            configure("A different session name")
            configure(title)
            cell.frame.size.width = 320
            cell.layoutSubtreeIfNeeded()
            try assertFits("reused from zero width")
        }
    }

    func testHeaderCapitalAlignmentAndFoldedRemoteDots() throws {
        let target = SessionMenuRow.Target(place: UUID(), instance: ServerInstance("1/1"), session: SessionID(number: 0))
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        for remote in [false, true] {
            let cell = SessionHeaderCell(metrics)
            let header = SessionHeader(target: target, name: "KIDO", place: remote ? .remote("HOST") : .local, presence: .selected, availability: .ready, disclosure: .folded([.init(status: .running)]))
            cell.configure(header)
            cell.frame = NSRect(x: 0, y: 0, width: 320, height: metrics.sessionHeight(header))
            cell.layoutSubtreeIfNeeded()
            let labels = cell.subviews.compactMap { $0 as? NSTextField }
            let name = try XCTUnwrap(labels.first { $0.stringValue == "KIDO" })
            XCTAssertFalse(labels.contains { $0.stringValue == "HOST" })
            name.textColor = .black
            let bitmap = try XCTUnwrap(NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: 640, pixelsHigh: Int(cell.bounds.height * 2), bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0))
            bitmap.size = cell.bounds.size
            cell.cacheDisplay(in: cell.bounds, to: bitmap)
            func ink(_ rect: NSRect) throws -> ClosedRange<CGFloat> {
                var rows: [Int] = []
                for y in 0..<bitmap.pixelsHigh {
                    for x in max(0, Int(rect.minX * 2))..<min(bitmap.pixelsWide, Int(rect.maxX * 2)) {
                        let point = NSPoint(x: (CGFloat(x) + 0.5) / 2, y: (CGFloat(y) + 0.5) / 2)
                        if rect.contains(point), let color = bitmap.colorAt(x: x, y: y), color.alphaComponent > 0.5 { rows.append(y); break }
                    }
                }
                return CGFloat(try XCTUnwrap(rows.min())) / 2...CGFloat(try XCTUnwrap(rows.max()) + 1) / 2
            }
            let nameInk = try ink(name.frame)
            XCTAssertEqual(name.frame.minY, 8)
            XCTAssertEqual(name.frame.height, 22)
            let dots = try XCTUnwrap(cell.subviews.compactMap { $0 as? SidebarChildren }.first)
            let dotInk = try ink(dots.frame)
            XCTAssertEqual((dotInk.lowerBound + dotInk.upperBound) / 2, (nameInk.lowerBound + nameInk.upperBound) / 2, accuracy: 0.5, "dot ink \(remote)")
        }
    }

    func testHeaderNameStartsAtTheNumberColumn() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let cell = SessionHeaderCell(metrics)
        let target = SessionMenuRow.Target(place: UUID(), instance: ServerInstance("1/1"), session: SessionID(number: 0))
        cell.configure(.init(target: target, name: "Aligned", place: .local, presence: .selected, availability: .ready, disclosure: .open))
        cell.frame = NSRect(x: 0, y: 0, width: 280, height: metrics.sessionBaseHeight)
        cell.layoutSubtreeIfNeeded()
        let field = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == "Aligned" })
        let text = try XCTUnwrap(field.cell).titleRect(forBounds: field.bounds)
        XCTAssertEqual(field.convert(text, to: cell).minX, 12)
    }

    func testHeaderReconnectAndFoldAreSeparateActions() throws {
        let cell = SessionHeaderCell(SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        let target = SessionMenuRow.Target(place: UUID(), instance: ServerInstance("1/1"), session: SessionID(number: 0))
        var folds = 0
        var reconnects = 0
        cell.fold = { XCTAssertEqual($0, target); folds += 1 }
        cell.action = { actual, action in
            XCTAssertEqual(actual, target)
            if case .reconnect = action { reconnects += 1 } else { XCTFail("Expected reconnect") }
        }
        cell.configure(.init(target: target, name: "Local", place: .local, presence: .elsewhere,
                             availability: .needsUser("Disconnected"), disclosure: .open))
        let reconnect = try XCTUnwrap(cell.subviews.compactMap { $0 as? ActionButton }.first { $0.accessibilityLabel() == "Reconnect" })
        XCTAssertFalse(reconnect.isHidden)
        XCTAssertFalse(reconnect.acceptsFirstResponder)
        reconnect.invoke()
        XCTAssertEqual(reconnects, 1)
        XCTAssertEqual(folds, 0)
        XCTAssertTrue(cell.accessibilityPerformPress())
        XCTAssertEqual(folds, 1)
    }

    private func recordSnapshot(_ session: SessionID, pane: PaneID, root: WindowID, instance: ServerInstance) -> Snapshot {
        let value = KoSchema.PaneJson(command: [], cwd: "/tmp", id: pane, inbox: true, label: "Pane", mark: .running, recordsSeen: false, started: 0,
            status: .init(kind: .host(.init(pane: .koaAgent(.init(session: "agent", status: .init(since: 0, state: .idle(.init())))))), programStatus: .init(records: [.idle(.init(closeable: true, id: "record", selectable: true))], serial: 0), since: 0, title: "Pane"), surface: .terminal(.init()), title: "Pane", vars: [:])
        return Snapshot(clock: .init(now: 0, local: 0), client: .init(session: session, window: root, pane: pane), serverInstance: instance,
                        sessions: [.init(id: session, name: "session", nodes: [.item(Item(pane: value), root)])])
    }

    func testUnselectedSessionsKeepDisclosuresFromTheirOwnSnapshots() throws {
        let list = SidebarView(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        let place = UUID(), instance = ServerInstance("same-instance")
        let sections = [UInt32(1), 2].map { number in
            let session = SessionID(number: number), pane = PaneID(number: number), window = WindowID(number: number)
            let snapshot = recordSnapshot(session, pane: pane, root: window, instance: instance)
            return SessionSection(target: .init(place: place, instance: instance, session: session), name: "session", place: .local, presence: .unshown,
                                  snapshot: snapshot, scope: SidebarScope(session: session, presentation: .unselected, windows: [window]), projection: PaneProjection(snapshot))
        }
        list.show(.sections([.local(place, .ready, sections)]))
        for section in sections {
            let pane = try XCTUnwrap(section.snapshot?.client.pane)
            list.setExpanded(section.target, .pane(section.target.session, pane), true)
        }
        let records: [SessionID] = list.visualRows.compactMap { row in if case .program = row.id { row.id.session } else { nil } }
        XCTAssertEqual(records, sections.map(\.target.session))
    }

    func testQualifiedFoldsClosingAndKeyboardAcrossSections() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let list = SidebarView(metrics: metrics)
        list.captionDelay = 0
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 300), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = list
        defer { window.close() }
        let session = SessionID(number: 0), pane = PaneID(number: 1), root = WindowID(number: 1)
        let instance = ServerInstance("same-instance")
        let first = SessionMenuRow.Target(place: UUID(), instance: instance, session: session)
        let second = SessionMenuRow.Target(place: UUID(), instance: instance, session: session)
        let snapshot = recordSnapshot(session, pane: pane, root: root, instance: instance)
        let selected = SidebarScope(session: session, presentation: .selected(window: root, pane: snapshot.client), windows: [root])
        let sections = [first, second].map { target in
            SessionSection(target: target, name: "session", place: .local, presence: target == first ? .selected : .unshown,
                           snapshot: snapshot, scope: target == first ? selected : SidebarScope(session: session, presentation: .unselected, windows: [root]), projection: PaneProjection(snapshot))
        }
        let location = LocationHeader(host: .remote("keyboard"), connection: second.place, name: "keyboard", state: .ready)
        let groups: [SidebarSection] = [.local(first.place, .ready, [sections[0]]), .location(location, [sections[1]]), .recent(.init(host: .remote("recent"), name: "recent", state: .idle))]
        list.show(.sections(groups))
        let rowID = SidebarRow.ID.pane(session, pane)
        list.setExpanded(first, rowID, true)
        XCTAssertEqual(list.visualEntries.count, 8)
        let record = try XCTUnwrap(list.visualRows.first { if case .program = $0.id { true } else { false } })
        list.beginClosing(first, record)
        XCTAssertTrue(list.isClosing(first, record.id))
        XCTAssertFalse(list.isClosing(second, record.id))
        list.toggleSession(first)
        XCTAssertEqual(list.visualEntries.count, 6)
        list.show(.current(.init(target: first, snapshot: snapshot, scope: selected, projection: PaneProjection(snapshot))))
        list.show(.sections(groups))
        XCTAssertEqual(list.visualEntries.count, 6)
        XCTAssertTrue(list.isClosing(first, record.id))
        list.layoutSubtreeIfNeeded()
        XCTAssertTrue(list.runtimeSection.isHidden)
        XCTAssertEqual(list.visualScroll.frame.maxY, list.visualFilterControl.frame.minY)
        XCTAssertEqual(list.visualFilterControl.frame.maxY, list.bounds.maxY)
        list.table.deselectAll(nil)
        let down = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: 125))
        list.table.keyDown(with: down)
        XCTAssertEqual(list.table.selectedRow, 4)
        list.toggleSession(first)
        XCTAssertEqual(list.visualEntries.count, 8)
        XCTAssertTrue(list.isClosing(first, record.id))
        let remotePane = try XCTUnwrap(list.visualEntries.firstIndex { if case .pane(let target, _) = $0 { target == second } else { false } })
        let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: remotePane, makeIfNecessary: true) as? SidebarCell)
        XCTAssertEqual(cell.appearanceState, .ready)
        let outage = LocationHeader(host: location.host, connection: location.connection, name: location.name, state: .recovering)
        list.show(.sections([.local(first.place, .ready, [sections[0]]), .location(outage, [sections[1]])]))
        let dimmed = try XCTUnwrap(list.table.view(atColumn: 0, row: remotePane, makeIfNecessary: true) as? SidebarCell)
        XCTAssertEqual(dimmed.appearanceState, .outage)
        list.show(.sections(groups))
        let recovered = try XCTUnwrap(list.table.view(atColumn: 0, row: remotePane, makeIfNecessary: true) as? SidebarCell)
        XCTAssertEqual(recovered.appearanceState, .ready)
    }

    func testRuntimeRemovalMovesKeyboardSelectionToHeaderThenFilter() throws {
        let list = SidebarView(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 256, height: 360), styleMask: [], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = list
        defer { window.close() }

        let footer = list.runtimeSection
        let collapsed = footer.collapsed
        defer { footer.collapsed = collapsed }
        footer.collapsed = false
        footer.rows = ["first", "second"].map {
            .init(runtime: .init(kind: .ssh, name: $0, source: .config, state: .down), panes: 0, stopping: false)
        }
        list.layoutSubtreeIfNeeded()
        XCTAssertTrue(window.makeFirstResponder(footer))
        footer.selection = .runtime(footer.rows[0].runtime.key)
        footer.rows.removeFirst()
        XCTAssertEqual(footer.selection, .header)
        XCTAssertTrue(window.firstResponder === footer)
        footer.rows.removeAll()
        XCTAssertTrue(window.firstResponder === list.visualFilterControl)

        let up = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber,
                                               context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: 126))
        window.firstResponder?.keyDown(with: up)
        XCTAssertTrue(window.firstResponder === list.visualFilterControl)
    }

    func testLocationFilterClampsScrollWithoutASelectedSession() throws {
        let list = SidebarView(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 256, height: 360), styleMask: [], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = list
        defer { window.close() }

        let local = UUID(), remote = UUID()
        let instance = ServerInstance("1/1")
        let host = Host.remote("devbox")
        let header = LocationHeader(host: host, connection: remote, name: "devbox", state: .ready)
        let remoteSession = SessionSection(target: .init(place: remote, instance: instance, session: SessionID(number: 0)), name: "build", place: .remote("devbox"), content: .closed)
        let remoteGroup = SidebarSection.location(header, [remoteSession])
        let localSessions = (0..<30).map { number in
            SessionSection(target: .init(place: local, instance: instance, session: SessionID(number: UInt32(number))), name: "work \(number)", place: .local, content: .closed)
        }

        list.filter = .all
        list.show(.sections([.local(local, .ready, localSessions), remoteGroup]))
        list.layoutSubtreeIfNeeded()
        list.table.tile()
        list.table.scrollRowToVisible(list.table.numberOfRows - 1)
        XCTAssertGreaterThan(list.visualScroll.contentView.bounds.minY, 360)
        XCTAssertNil(list.visualTarget)

        list.filter = .location
        list.show(.sections([remoteGroup]))
        list.layoutSubtreeIfNeeded()
        list.table.tile()
        XCTAssertEqual(list.visualEntries.map(\.id), [.location(host), .session(remoteSession.target)])
        XCTAssertEqual(list.table.rows(in: list.table.visibleRect), NSRange(location: 0, length: 2), "The short location must be visible after scrolling the long list")
    }

    func testRemovingSessionClearsCaptionDeadline() throws {
        let list = SidebarView(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        list.uptime = { 100 }
        func snapshot(_ caption: String) -> Snapshot {
            let pane = PaneID(number: 1), root = WindowID(number: 1), session = SessionID(number: 0)
            let value = KoSchema.PaneJson(command: [], cwd: "/tmp", id: pane, inbox: false, label: "Pane", mark: .running, recordsSeen: false, started: 0,
                status: .init(kind: .host(.init(pane: .koaAgent(.init(session: "agent", status: .init(msg: caption, since: 0, state: .idle(.init())))))), programStatus: .init(records: [], serial: 0), since: 0, title: "Pane"), surface: .terminal(.init()), title: "Pane", vars: [:])
            return Snapshot(clock: .init(now: 0, local: 0), client: .init(session: session, window: root, pane: pane), serverInstance: ServerInstance("1/1"), sessions: [.init(id: session, name: "session", nodes: [.item(Item(pane: value), root)])])
        }
        list.showFixture(snapshot("first"))
        list.showFixture(snapshot("changed"))
        XCTAssertNotNil(list.visualCaptionDeadline)
        list.show(.sections([]))
        XCTAssertNil(list.visualCaptionDeadline)
    }

    func testEmptyCurrentContentKeepsItsMode() {
        let content = SidebarContent.current(.init(target: nil, snapshot: nil, scope: nil, projection: PaneProjection(nil)))
        XCTAssertTrue(content.showsRuntimes)
        XCTAssertEqual(content.entries(folded: []), [])
    }
}
