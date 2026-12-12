import AppKit
import KoModel
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class AllSessionsTests: XCTestCase {
    func testFoldedSessionClusterFollowsThemeChanges() throws {
        let session = SessionID(number: 0), window = WindowID(number: 0)
        let instance = ServerInstance("1/1")
        let target = SessionMenuRow.Target(place: UUID(), instance: instance, session: session)
        let pane = KoSchema.PaneJson(command: [], cwd: "", id: .init(number: 0), label: "work", mark: .running, recordsSeen: false, started: 0, surface: .terminal(.init()), title: "work", vars: [:])
        let snapshot = Snapshot(clock: .init(now: 0, local: 0), client: .init(session: session, window: window, pane: pane.id), serverInstance: instance,
                                sessions: [.init(id: session, name: "work", nodes: [.item(Item(pane: pane, window: window))])])
        let section = SessionSection(target: target, name: "work", place: .local, presence: .unshown, snapshot: snapshot,
                                     scope: SidebarScope(session: session, presentation: .unselected, windows: [window]), projection: PaneProjection(snapshot))
        let list = SidebarView(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        list.frame = NSRect(x: 0, y: 0, width: 320, height: 100)
        let first = Chrome.Theme(background: .white, foreground: .black, palette: [.black, .red, .green, .orange, .blue])
        let second = Chrome.Theme(background: .black, foreground: .white, palette: [.white, .orange, .blue, .red, .green])
        list.theme = first
        list.show(.all([.local(.ready, [section])]))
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
        let content = SidebarContent.all([.local(.ready, [first]), .location(header, [second, third]), .recent(recent)])
        let entries = content.entries(folded: [second.target])
        XCTAssertEqual(entries.map(\.id), [.session(first.target), .location(host), .session(second.target), .session(third.target), .location(recentHost)])
        XCTAssertEqual(content.targets, [first.target, second.target, third.target])
        XCTAssertEqual(content.selected, first.target)
        XCTAssertEqual(content.availability(for: second.target), .needsUser("Denied"))
        XCTAssertEqual(SidebarContent.all([.location(header, [])]).entries(folded: []), [.location(header)])
        XCTAssertEqual(SidebarEntry.recent(.init(host: host, name: "host", state: .connecting)).id, SidebarEntry.location(header).id)
        XCTAssertEqual(SidebarContent.all([.local(.ready, [first])]).entries(folded: []), [.session(.init(target: first.target, name: "same", place: .local, presence: .selected, availability: .ready, disclosure: .open))])
        var settings = try AppConfig.defaults().config.app.sidebar
        let metrics = SidebarMetrics(settings)
        let list = SidebarView(metrics: metrics)
        list.frame = NSRect(x: 0, y: 0, width: 280, height: 400)
        list.show(content)
        list.layoutSubtreeIfNeeded()
        list.table.tile()
        for index in [1, 4] {
            let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: index, makeIfNecessary: true) as? LocationCell)
            XCTAssertEqual(cell.frame.minX, 0)
            XCTAssertEqual(cell.frame.width, list.table.bounds.width)
            XCTAssertFalse(list.tableView(list.table, shouldSelectRow: index))
            XCTAssertNil(list.tableView(list.table, pasteboardWriterForRow: index))
        }
        for index in [2, 3] {
            let sessionCell = try XCTUnwrap(list.table.view(atColumn: 0, row: index, makeIfNecessary: true) as? SessionHeaderCell)
            XCTAssertFalse(sessionCell.subviews.contains { ($0 as? NSTextField)?.stringValue == "Denied" && !$0.isHidden })
            XCTAssertFalse(sessionCell.subviews.contains { $0 is NSProgressIndicator && !$0.isHidden })
        }
        let cell = LocationCell(metrics)
        cell.configure(.connected(header))
        cell.frame = NSRect(x: 0, y: 0, width: 160, height: metrics.locationHeight(header.state))
        cell.layoutSubtreeIfNeeded()
        let reason = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == "Denied" })
        XCTAssertEqual(reason.frame.minX, metrics.locationNameX)
        XCTAssertEqual(reason.maximumNumberOfLines, 1)
        let button = try XCTUnwrap(cell.subviews.compactMap { $0 as? ActionButton }.first)
        let name = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == "user@host" })
        XCTAssertLessThanOrEqual(name.frame.maxX, button.frame.minX)
        XCTAssertGreaterThanOrEqual(button.frame.width, metrics.locationControl.width)
        settings.detailFontSize += 1
        cell.metrics = SidebarMetrics(settings)
        cell.layoutSubtreeIfNeeded()
        XCTAssertEqual(reason.frame.minX, cell.metrics.locationNameX)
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
            cell.gap = metrics.locationGap
            let height: CGFloat = if case .connected = content { metrics.locationHeight(.ready) } else { metrics.recentHeight(.idle) }
            cell.frame = NSRect(x: 0, y: 0, width: 280, height: cell.gap + height)
            cell.layoutSubtreeIfNeeded()
            let control = try XCTUnwrap(cell.subviews.compactMap { $0 as? ActionButton }.first)
            func enter(_ y: CGFloat) throws {
                let event = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseEntered, location: cell.convert(NSPoint(x: metrics.locationNameX, y: y), to: nil), modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 1, trackingNumber: 0, userData: nil))
                cell.mouseEntered(with: event)
                cell.layoutSubtreeIfNeeded()
            }
            try enter(cell.gap / 2)
            XCTAssertTrue(control.isHidden, "Gap is not a hover target")
            try enter(cell.gap + metrics.locationHeight / 2)
            XCTAssertFalse(control.isHidden)
            if case .connected = content {
                try enter(cell.bounds.maxY - metrics.locationLineGap - metrics.locationLine / 2)
                XCTAssertTrue(control.isHidden, "Separator is not a hover target")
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
        let content = SidebarContent.all([.local(.ready, sections)])
        let entries = content.entries(folded: [first])
        XCTAssertEqual(entries.count, 2)
        XCTAssertEqual(Set(entries.map(\.id)).count, 2)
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
        cell.frame = NSRect(x: 0, y: 0, width: 240, height: metrics.sessionLocalHeight)
        cell.layoutSubtreeIfNeeded()
        XCTAssertEqual(children.maximumDots, 6)
        XCTAssertFalse(children.isHidden)
        cell.setFrameSize(NSSize(width: 100, height: metrics.sessionLocalHeight))
        cell.needsLayout = true
        cell.layoutSubtreeIfNeeded()
        XCTAssertEqual(children.maximumDots, 0)
        XCTAssertFalse(children.isHidden)
        cell.setFrameSize(NSSize(width: 60, height: metrics.sessionLocalHeight))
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
            cell.frame = NSRect(x: 0, y: 0, width: 320, height: metrics.sessionLocalHeight)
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
        var settings = try AppConfig.defaults().config.app.sidebar
        let metrics = SidebarMetrics(settings)
        for remote in [false, true] {
            let cell = SessionHeaderCell(metrics)
            let header = SessionHeader(target: target, name: "KIDO", place: remote ? .remote("HOST") : .local, presence: .selected, availability: .ready, disclosure: .folded([.init(status: .running)]))
            cell.configure(header)
            cell.frame = NSRect(x: 0, y: 0, width: 320, height: metrics.sessionHeight(header))
            cell.layoutSubtreeIfNeeded()
            let labels = cell.subviews.compactMap { $0 as? NSTextField }
            let name = try XCTUnwrap(labels.first { $0.stringValue == "KIDO" })
            let identity = try XCTUnwrap(labels.first { $0.stringValue == (remote ? "HOST" : "") })
            name.textColor = .black
            identity.textColor = .black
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
            let center = cell.bounds.midY
            if remote {
                let identityInk = try ink(identity.frame)
                XCTAssertEqual((nameInk.lowerBound + identityInk.upperBound) / 2, center, accuracy: 0.5, "remote ink")
            } else {
                XCTAssertEqual((nameInk.lowerBound + nameInk.upperBound) / 2, center, accuracy: 0.5, "local ink")
            }
            let dots = try XCTUnwrap(cell.subviews.compactMap { $0 as? SidebarChildren }.first)
            let dotInk = try ink(dots.frame)
            XCTAssertEqual((dotInk.lowerBound + dotInk.upperBound) / 2, (nameInk.lowerBound + nameInk.upperBound) / 2, accuracy: 0.5, "dot ink \(remote)")
            XCTAssertEqual(dots.frame.minX, name.frame.maxX + 8, accuracy: 0.5)
        }
    }

    func testHeaderNameStartsAtTheNumberColumn() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let cell = SessionHeaderCell(metrics)
        let target = SessionMenuRow.Target(place: UUID(), instance: ServerInstance("1/1"), session: SessionID(number: 0))
        cell.configure(.init(target: target, name: "Aligned", place: .local, presence: .selected, availability: .ready, disclosure: .open))
        cell.frame = NSRect(x: 0, y: 0, width: 280, height: metrics.sessionLocalHeight)
        cell.layoutSubtreeIfNeeded()
        let field = try XCTUnwrap(cell.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue == "Aligned" })
        let text = try XCTUnwrap(field.cell).titleRect(forBounds: field.bounds)
        XCTAssertEqual(field.convert(text, to: cell).minX, 10)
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
        let value = KoSchema.PaneJson(command: [], cwd: "/tmp", id: pane, inbox: true, label: "Pane", mark: .running, recordsSeen: false, started: 0,
            status: .init(kind: .host(.init(pane: .koaAgent(.init(session: "agent", status: .init(since: 0, state: .idle(.init())))))), programStatus: .init(records: [.idle(.init(closeable: true, id: "record", selection: .offered))], serial: 0), since: 0, title: "Pane"), surface: .terminal(.init()), title: "Pane", vars: [:])
        let snapshot = Snapshot(clock: .init(now: 0, local: 0), client: .init(session: session, window: root, pane: pane), serverInstance: instance,
                                sessions: [.init(id: session, name: "session", nodes: [.item(Item(pane: value, window: root))])])
        let selected = SidebarScope(session: session, presentation: .selected(window: root, pane: snapshot.client), windows: [root])
        let sections = [first, second].map { target in
            SessionSection(target: target, name: "session", place: .local, presence: target == first ? .selected : .unshown,
                           snapshot: snapshot, scope: target == first ? selected : SidebarScope(session: session, presentation: .unselected, windows: [root]), projection: PaneProjection(snapshot))
        }
        let location = LocationHeader(host: .remote("keyboard"), connection: second.place, name: "keyboard", state: .ready)
        let groups: [SidebarSection] = [.local(.ready, [sections[0]]), .location(location, [sections[1]]), .recent(.init(host: .remote("recent"), name: "recent", state: .idle))]
        list.show(.all(groups))
        let rowID = SidebarRow.ID.pane(session, pane)
        list.setExpanded(first, rowID, true)
        XCTAssertEqual(list.visualEntries.count, 7)
        let record = try XCTUnwrap(list.visualRows.first { if case .program = $0.id { true } else { false } })
        list.beginClosing(first, record)
        XCTAssertTrue(list.isClosing(first, record.id))
        XCTAssertFalse(list.isClosing(second, record.id))
        list.toggleSession(first)
        XCTAssertEqual(list.visualEntries.count, 5)
        list.show(.current(.init(target: first, snapshot: snapshot, scope: selected, projection: PaneProjection(snapshot))))
        list.show(.all(groups))
        XCTAssertEqual(list.visualEntries.count, 5)
        XCTAssertTrue(list.isClosing(first, record.id))
        list.layoutSubtreeIfNeeded()
        XCTAssertTrue(list.runtimeSection.isHidden)
        XCTAssertEqual(list.visualScroll.frame.maxY, list.bounds.maxY)
        list.table.deselectAll(nil)
        let down = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: 125))
        list.table.keyDown(with: down)
        XCTAssertEqual(list.table.selectedRow, 3)
        list.toggleSession(first)
        XCTAssertEqual(list.visualEntries.count, 7)
        XCTAssertTrue(list.isClosing(first, record.id))
        let remotePane = try XCTUnwrap(list.visualEntries.firstIndex { if case .pane(let target, _) = $0 { target == second } else { false } })
        let cell = try XCTUnwrap(list.table.view(atColumn: 0, row: remotePane, makeIfNecessary: true) as? SidebarCell)
        XCTAssertEqual(cell.appearanceState, .ready)
        let outage = LocationHeader(host: location.host, connection: location.connection, name: location.name, state: .recovering)
        list.show(.all([.local(.ready, [sections[0]]), .location(outage, [sections[1]])]))
        let dimmed = try XCTUnwrap(list.table.view(atColumn: 0, row: remotePane, makeIfNecessary: true) as? SidebarCell)
        XCTAssertEqual(dimmed.appearanceState, .outage)
        list.show(.all(groups))
        let recovered = try XCTUnwrap(list.table.view(atColumn: 0, row: remotePane, makeIfNecessary: true) as? SidebarCell)
        XCTAssertEqual(recovered.appearanceState, .ready)
    }

    func testRemovingSessionClearsCaptionDeadline() throws {
        let list = SidebarView(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        list.uptime = { 100 }
        func snapshot(_ caption: String) -> Snapshot {
            let pane = PaneID(number: 1), root = WindowID(number: 1), session = SessionID(number: 0)
            let value = KoSchema.PaneJson(command: [], cwd: "/tmp", id: pane, inbox: false, label: "Pane", mark: .running, recordsSeen: false, started: 0,
                status: .init(kind: .host(.init(pane: .koaAgent(.init(session: "agent", status: .init(msg: caption, since: 0, state: .idle(.init())))))), programStatus: .init(records: [], serial: 0), since: 0, title: "Pane"), surface: .terminal(.init()), title: "Pane", vars: [:])
            return Snapshot(clock: .init(now: 0, local: 0), client: .init(session: session, window: root, pane: pane), serverInstance: ServerInstance("1/1"), sessions: [.init(id: session, name: "session", nodes: [.item(Item(pane: value, window: root))])])
        }
        list.showFixture(snapshot("first"))
        list.showFixture(snapshot("changed"))
        XCTAssertNotNil(list.visualCaptionDeadline)
        list.show(.all([]))
        XCTAssertNil(list.visualCaptionDeadline)
    }

    func testEmptyCurrentContentKeepsItsMode() {
        let content = SidebarContent.current(.init(target: nil, snapshot: nil, scope: nil, projection: PaneProjection(nil)))
        XCTAssertTrue(content.showsRuntimes)
        XCTAssertEqual(content.entries(folded: []), [])
    }
}
