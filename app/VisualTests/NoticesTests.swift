import AppKit
import GhosttyKit
import KoClientKit
import KoModel
import KoClient
import SnapshotTesting
import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class NoticesTests: VisualTestCase {
    private func routingFixture() async throws -> (AppDelegate, WindowOwner, String) {
        let dir = try await koLaunched()
        let board = NSPasteboard(name: .init(UUID().uuidString))
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        let owner = try XCTUnwrap(app.open(.local, start: false))
        owner.connection.testEndpoint = .unix(dir + "/socket")
        owner.connection.testServerDir = dir
        owner.begin(.launch)
        addTeardownBlock { @MainActor in app.owners.forEach { $0.close() }; board.releaseGlobally() }
        try await wait("routing owner ready") { owner.connection.model?.panes.isEmpty == false && owner.testClient != nil }
        return (app, owner, dir)
    }

    func testFailureRoutesToCapturedSessionAfterItsKoWindowIsRemoved() async throws {
        let (_, owner, dir) = try await routingFixture()
        let connection = owner.connection
        let client = try XCTUnwrap(owner.testClient)
        let before = try client.model()
        let session = try XCTUnwrap(before.layout.layout.openSessions.first)
        let surviving = try XCTUnwrap(session.windows.first?.id)
        let gate = URL(fileURLWithPath: dir).appendingPathComponent("window-failure-gate")
        XCTAssertEqual(mkfifo(gate.path, 0o600), 0)
        let command = "read line < '\(gate.path)'; printf 'last\\n'; exit 3"
        let edited = try client.edit(.addWindow(.init(after: surviving, new: .init(command: .page(.init(argv: ["/bin/sh", "-c", command])), fixedTitle: "Page window"), session: session.id)))
        guard case .window(let made) = edited.target else { return XCTFail("Expected a new ko window") }
        let pane = try XCTUnwrap(edited.snapshot.layout.window(made.window)?.panes.first)
        owner.perform(.jump(.init(session: session.id, window: made.window, pane: pane)))
        try await wait("page ko window shown") { owner.shownWindow == made.window }
        let route = connection.programFailed
        var delayed: [KoSchema.ProgramFailure] = []
        var logs: [String] = []
        connection.log = { logs.append($0) }
        connection.programFailed = { delayed.append($0) }
        try await Task.detached { try Data("go\n".utf8).write(to: gate) }.value
        try await wait("ko window removed before routing") {
            delayed.count == 1 && owner.alive && owner.shownWindow == surviving
                && connection.model?.layout.layout.window(made.window) == nil
        }
        XCTAssertTrue(owner.notices.testTransients.entries.isEmpty)
        let failure = try XCTUnwrap(delayed.first)
        XCTAssertEqual(failure.session, session.id)
        XCTAssertEqual(failure.window, made.window)
        route(failure)
        XCTAssertEqual(owner.notices.testTransients.entries.map(\.title), ["Page window exited with status 3"])
        XCTAssertEqual(delayed.count, 1)
        XCTAssertEqual(logs.count, 1)
        XCTAssertTrue(logs[0].hasSuffix("last\n"))
    }

    func testFailureWithItsWholeSessionGoneOnlyLogs() async throws {
        let (app, other, dir) = try await routingFixture()
        let connection = other.connection
        let client = try XCTUnwrap(other.testClient)
        let gate = URL(fileURLWithPath: dir).appendingPathComponent("session-failure-gate")
        XCTAssertEqual(mkfifo(gate.path, 0o600), 0)
        let command = "read line < '\(gate.path)'; printf 'last\\n'; exit 3"
        let edited = try client.edit(.addSession(.init(name: "page-only", new: .init(command: .page(.init(argv: ["/bin/sh", "-c", command])), fixedTitle: "Only page"))))
        guard case .session(let made) = edited.target else { return XCTFail("Expected a new session") }
        try await wait("page-only session listed in directory") { connection.model?.layout.layout.session(made.session) != nil }
        let owner = try XCTUnwrap(app.open(.local, initialTarget: .init(instance: ServerInstance(try client.model().instance), session: made.session)))
        try await wait("page-only session shown") { owner.currentSession?.id == made.session && owner.testClient != nil }
        let route = connection.programFailed
        var delayed: [KoSchema.ProgramFailure] = []
        var logs: [String] = []
        connection.log = { logs.append($0) }
        connection.programFailed = { delayed.append($0) }
        try await Task.detached { try Data("go\n".utf8).write(to: gate) }.value
        try await wait("whole session and native owner gone before routing") {
            delayed.count == 1 && !owner.alive && app.owners.count == 1
                && connection.model?.layout.layout.session(made.session) == nil
        }
        let failure = try XCTUnwrap(delayed.first)
        XCTAssertEqual(failure.session, made.session)
        route(failure)
        XCTAssertEqual(app.owners.count, 1)
        XCTAssertTrue(other.notices.testTransients.entries.isEmpty)
        XCTAssertEqual(delayed.count, 1)
        XCTAssertEqual(logs.count, 1)
        XCTAssertTrue(logs[0].hasSuffix("last\n"))
    }

    func testProgramNoticeStackExpandsScrollsAndReturnsToThree() throws {
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
        let notices = Notices(runtime: runtime)
        notices.frame = NSRect(x: 0, y: 0, width: 800, height: 100)
        notices.testTime = 0
        runtime.testConfigError(.init(path: "/tmp/config.yaml", problem: .init(line: 1, column: 1, message: "bad value")))
        notices.showConfig()
        let failure = KoSchema.ProgramFailure(command: ["koa"], cut: false, exit: .exited(.init(code: 3)), output: "last", pane: .init(number: 7), session: .init(number: 1), title: "koa", window: .init(number: 2))
        let notice = ProgramNotice(failure: failure, time: Date(), font: .monospacedSystemFont(ofSize: 11, weight: .regular), paper: runtime.background, ink: runtime.foreground, log: nil)
        for _ in 0..<4 { notices.showProgram(notice) }
        let more = try XCTUnwrap(notices.subviews.compactMap { $0 as? NSButton }.first { $0.title == "1 more" })
        more.performClick(nil)
        XCTAssertTrue(notices.testTransients.expanded)
        let cg = try XCTUnwrap(CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: -1000, wheel2: 0, wheel3: 0))
        notices.scrollWheel(with: try XCTUnwrap(NSEvent(cgEvent: cg)))
        notices.layoutSubtreeIfNeeded()
        let oldest = try XCTUnwrap(notices.testCards.first)
        XCTAssertLessThanOrEqual(oldest.frame.maxY, notices.bounds.maxY)
        XCTAssertGreaterThanOrEqual(oldest.frame.minY, notices.bounds.minY)
        let first = try XCTUnwrap(notices.testTransients.entries.first?.id)
        notices.dismiss(first)
        XCTAssertFalse(notices.testTransients.expanded)
        XCTAssertEqual(notices.testTransients.entries.count, 3)
        XCTAssertNil(more.superview)
    }

    func testPageFailureReachesTheDirectoryOnceBeforeRemoval() async throws {
        let dir = try await koLaunched()
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        owner.connection.testServerDir = dir
        addTeardownBlock { @MainActor in owner.close() }
        owner.start()
        try await wait("owner ready") { owner.connection.model?.panes.isEmpty == false && owner.testClient != nil }
        let client = try XCTUnwrap(owner.testClient)
        let model = try client.model()
        let window = try XCTUnwrap(model.layout.layout.windows.first?.id)
        let gate = URL(fileURLWithPath: dir).appendingPathComponent("page-exit-gate")
        XCTAssertEqual(mkfifo(gate.path, 0o600), 0)
        var received: [KoSchema.ProgramFailure] = []
        owner.connection.programFailed = { failure in received.append(failure); owner.showProgramFailure(failure) }
        let command = "read line < '\(gate.path)'; printf 'first\\nlast\\n'; exit 3"
        let edited = try client.edit(.addFloat(.init(cols: 40, new: .init(command: .page(.init(argv: ["/bin/sh", "-c", command])), fixedTitle: "Failing page"), rows: 10, window: window, x: 0, y: 0)))
        guard case .pane(let created) = edited.target else { return XCTFail("Expected a new page pane") }
        try await Task.detached { try Data("go\n".utf8).write(to: gate) }.value
        try await wait("failure and removal") { received.count == 1 && owner.connection.model?.panes.contains { $0.id == created.pane } == false }
        XCTAssertEqual(received[0].title, "Failing page")
        XCTAssertEqual(received[0].command, ["/bin/sh", "-c", command])
        XCTAssertEqual(received[0].output, "first\nlast\n")
        XCTAssertEqual(received[0].window, window)
        XCTAssertEqual(owner.notices.testTransients.entries.last?.title, "Failing page exited with status 3")
        XCTAssertNotNil(owner.notices.lastOutput)
    }

    func testProgramOutputCopiesRawOutputAndDismissesItsCard() throws {
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
        let notices = Notices(runtime: runtime)
        notices.frame = NSRect(x: 0, y: 0, width: 800, height: 600)
        notices.testTime = 0
        let failure = KoSchema.ProgramFailure(command: ["koa", "--resume"], cut: true, exit: .exited(.init(code: 127)), output: "one\ntwo\n", pane: .init(number: 7), session: .init(number: 1), title: "koa", window: .init(number: 2))
        let notice = ProgramNotice(failure: failure, time: Date(), font: .monospacedSystemFont(ofSize: 11, weight: .regular), paper: runtime.background, ink: runtime.foreground, log: nil)
        notices.showProgram(notice)
        notices.testTime = 100000
        notices.testTick()
        XCTAssertEqual(notices.testTransients.entries.count, 1)
        let id = try XCTUnwrap(notices.lastOutput)
        let sheet = ProgramOutput(notice) { notices.dismiss(id) }
        let parent = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 600), styleMask: [.titled], backing: .buffered, defer: false)
        parent.isReleasedWhenClosed = false
        parent.appearance = NSAppearance(named: .darkAqua)
        defer { parent.close() }
        sheet.present(on: parent)
        XCTAssertEqual(sheet.window?.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]), .darkAqua)
        let root = try XCTUnwrap(sheet.window?.contentView)
        let scroll = try XCTUnwrap(root.subviews.flatMap { [$0] + $0.subviews }.compactMap { $0 as? NSScrollView }.first)
        XCTAssertEqual(scroll.superview?.layer?.borderWidth, 0.5)
        XCTAssertEqual(scroll.frame.minX, 0.5)
        let text = try XCTUnwrap(scroll.documentView as? NSTextView)
        XCTAssertTrue(text.isSelectable)
        XCTAssertFalse(text.isEditable)
        XCTAssertFalse(text.isHorizontallyResizable)
        XCTAssertGreaterThanOrEqual(text.frame.width, scroll.contentSize.width)
        XCTAssertTrue(text.string.hasPrefix("… the earlier output is cut\n"))
        sheet.copyOutput()
        XCTAssertEqual(NSPasteboard.general.string(forType: .string), failure.output)
        let close = try XCTUnwrap(sheet.window?.contentView?.subviews.compactMap { $0 as? NSButton }.first { $0.title == "Close" })
        close.performClick(nil)
        XCTAssertNil(notices.lastOutput)
        XCTAssertTrue(notices.testTransients.entries.isEmpty)
    }

    private let move = ("Could not move the window", "window_3 is gone.")
    private let split = ("Could not split the pane", "The window is zoomed.")
    private let long = ("Could not open a window in gpu-1", "ssh: connect to host gpu-1.lab port 22: Operation timed out after 30 seconds. The runtime runs ssh in BatchMode, so a host that asks for a password fails at once; check the host, its ssh config and the key that the agent holds. The link stays failed until the next start.")

    private func fixture(_ side: String) async throws -> WindowOwner {
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("notices-\(UUID().uuidString).yaml")
        try "app: {theme: kido-\(side)}\n".write(to: config, atomically: true, encoding: .utf8)
        let board = NSPasteboard(name: .init(UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
        let dir = try koServerDir()
        _ = try await KoServer.launch(dir: dir)
        let pane = koPane("printf 'buildbox ~/src/kido\\r\\n$ make verify\\r\\ncargo build --locked ........... ok\\r\\ncargo test -p ko_server ........ running\\r\\n'; " + rawScript)
        try await koPut(dir, #"[{"name":"main","windows":[{"name":"make verify","tree":{"split":"h","children":[\#(pane),{"split":"v","children":[\#(pane),\#(pane)]}]}}]}]"#)
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        owner.connection.testServerDir = dir
        owner.notices.testTime = 0
        owner.window.setContentSize(NSSize(width: 1100, height: 740))
        owner.sidebar.isCollapsed = false
        owner.sidebar.splitView.setPosition(292, ofDividerAt: 0)
        owner.updateAppearance()
        owner.start()
        addTeardownBlock { @MainActor in owner.close(); board.releaseGlobally(); try? FileManager.default.removeItem(at: config) }
        try await wait("notice fixture connected") { owner.testSession?.windows.values.contains { !$0.isHidden && !$0.displayedPanes.isEmpty && $0.visualGeometryReady } == true }
        return owner
    }

    private func ready(_ owner: WindowOwner) async throws {
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        try await wait("pane geometry") {
            owner.testSession?.windows.values.filter { !$0.isHidden }.allSatisfy { $0.visualGeometryReady && $0.displayedPanes.allSatisfy(\.visualReady) } == true
        }
        for pane in owner.testSession?.windows.values.filter({ !$0.isHidden }).flatMap(\.displayedPanes) ?? [] {
            (try terminalContent(pane)).scroller.isHidden = true
            await presentedFrame(pane)
        }
        CATransaction.flush()
    }

    func testProgramFailureMockupStates() async throws {
        for side in ["light", "dark"] {
            let owner = try await fixture(side)
            let failure = KoSchema.ProgramFailure(command: ["koa", "--resume"], cut: true, exit: .exited(.init(code: 127)), output: "Error: Cannot find module '@earendil-works/pi-coding-agent'\nRequire stack:\n- /opt/homebrew/lib/koa/koa.js\n", pane: .init(number: 7), session: .init(number: 1), title: "koa", window: .init(number: 2))
            let notice = ProgramNotice(failure: failure, time: Date(timeIntervalSince1970: 0), font: .monospacedSystemFont(ofSize: 11, weight: .regular), paper: owner.runtime.background, ink: owner.runtime.foreground, log: URL(fileURLWithPath: "/tmp/ko/log"))
            for (name, count) in [("single", 1), ("three-overflow", 4), ("no-output", 1)] {
                for entry in owner.notices.testTransients.entries { owner.notices.dismiss(entry.id) }
                for index in 0..<count {
                    var payload = failure
                    payload.title = count == 1 ? "koa" : "koa \(index + 1)"
                    if name == "no-output" { payload.output = "" }
                    owner.notices.showProgram(ProgramNotice(failure: payload, time: notice.time, font: notice.font, paper: notice.paper, ink: notice.ink, log: notice.log))
                }
                try await ready(owner)
                let root = try XCTUnwrap(owner.window.contentView?.superview)
                let image = try croppedImage(root, to: root.convert(owner.sidebar.content.bounds, from: owner.sidebar.content))
                checkSnapshot { verifySnapshot(of: image, as: .pixels, named: "\(side)-\(name)", record: $0) }
            }
            let output = ProgramOutput(notice) {}
            let window = try XCTUnwrap(output.window)
            output.present(on: owner.window)
            XCTAssertEqual(window.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]), owner.window.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]))
            let view = try XCTUnwrap(window.contentView)
            view.wantsLayer = true
            window.effectiveAppearance.performAsCurrentDrawingAppearance { view.layer?.backgroundColor = window.backgroundColor.cgColor }
            view.layoutSubtreeIfNeeded()
            checkSnapshot { verifyWindowView(view, named: "\(side)-output-cut", record: $0) }
            owner.window.endSheet(window)
            window.orderOut(nil)
            owner.close()
        }
    }

    func testMockupStates() async throws {
        let anchors: Set<String> = ["light-config", "dark-floating", "light-fullscreen-docked", "dark-fullscreen-floating"]
        for side in ["light", "dark"] {
            let owner = try await fixture(side)
            let error = ConfigError(path: owner.runtime.home + "/.config/ko/config.yaml", problem: .init(line: 14, column: 5, message: "runtimes: gpu-1: unknown field \"prot\""))
            for state in ["transient", "two", "long", "config", "config-transient", "columns", "float", "banner", "none", "fullscreen-docked", "fullscreen-floating", "floating", "collapsed", "fullscreen-collapsed"] {
                for entry in owner.notices.testTransients.entries { owner.notices.dismiss(entry.id) }
                owner.runtime.testConfigError(nil)
                if !owner.testBanner.isHidden {
                    owner.testBanner.isHidden = true
                    owner.focusSelected()
                }
                owner.sidebar.dismissFloating()
                owner.sidebar.isCollapsed = state == "collapsed" || state == "floating" || state == "fullscreen-floating" || state == "fullscreen-collapsed"
                if state == "floating" || state == "fullscreen-floating" { owner.sidebar.focusSidebar(nil); owner.focusSelected() }
                let leaves = try XCTUnwrap(owner.testSession?.windows.values.first(where: { !$0.isHidden })).displayedPanes.map(\.pane).sorted { $0.number < $1.number }
                XCTAssertEqual(leaves.count, 3)
                let pane = leaves.map { #"{"pane":"\#($0)"}"# }
                let tree: String = switch state {
                case "columns": #"{"split":"h","children":[\#(pane[0]),\#(pane[1]),\#(pane[2])]}"#
                case "float": #"{"split":"h","children":[\#(pane[0]),\#(pane[1])]}"#
                default: #"{"split":"h","children":[\#(pane[0]),{"split":"v","children":[\#(pane[1]),\#(pane[2])]}]}"#
                }
                let floats = state == "float" ? #", "floats":[{"pane":"\#(leaves[2])","x":50,"y":33,"cols":40,"rows":12}]"# : ""
                if ["columns", "float", "banner"].contains(state) {
                    let dir = try XCTUnwrap(owner.connection.testServerDir)
                    let current = try JSONDecoder().decode(KoSchema.Snapshot.self, from: Data(try await ko(["api", "/layout"], dir: dir).utf8))
                    let session = try XCTUnwrap(current.layout.openSessions.first)
                    let window = try XCTUnwrap(session.windows.first)
                    let applied = try await ko(layoutPut(#"{"revision":\#(current.revision),"layout":{"sessions":[{"id":"\#(session.id)","name":"main","windows":[{"id":"\#(window.id)","name":"make verify","tree":\#(tree)\#(floats)}]}]}}"#, dir: dir), dir: dir)
                    guard let snapshot = try? JSONDecoder().decode(KoSchema.Snapshot.self, from: Data(applied.utf8)) else {
                        XCTFail(applied)
                        return
                    }
                    try await wait("new notice layout", within: 5) { (owner.testModel?.layout.revision ?? -1) >= snapshot.revision }
                }
                try await ready(owner)
                if ["config", "config-transient", "banner", "fullscreen-docked", "fullscreen-floating", "floating", "collapsed", "fullscreen-collapsed"].contains(state) { owner.runtime.testConfigError(error) }
                switch state {
                case "two": owner.notices.show(split.0, split.1); owner.notices.show(move.0, move.1)
                case "long": owner.notices.show(long.0, long.1)
                case "transient", "float": owner.notices.show(split.0, split.1)
                case "config-transient", "columns", "fullscreen-docked", "fullscreen-floating", "floating", "collapsed", "fullscreen-collapsed": owner.notices.show(move.0, move.1)
                default: break
                }
                if state == "banner" { owner.down("Disconnected from local", "Reconnecting…", button: "Start") }
                owner.notices.layoutSubtreeIfNeeded()
                let cards = owner.notices.testCards + (owner.notices.testConfigCard.map { [$0] } ?? [])
                for card in cards {
                    XCTAssertEqual(card.frame.width, 360)
                    XCTAssertEqual(owner.notices.bounds.maxX - card.frame.maxX, 16)
                }
                if let anchored = owner.notices.testConfigCard ?? owner.notices.testCards.last { XCTAssertEqual(anchored.frame.minY, 16) }
                if state == "float" {
                    let float = try XCTUnwrap(owner.testSession?.windows.values.first(where: { !$0.isHidden })?.displayedPanes.first { $0.pane == leaves[2] })
                    let card = try XCTUnwrap(cards.first)
                    let floatScreen = try XCTUnwrap(float.window).convertToScreen(float.convert(float.bounds, to: nil))
                    let cardScreen = try XCTUnwrap(card.window).convertToScreen(card.convert(card.bounds, to: nil))
                    XCTAssertFalse(floatScreen.intersection(cardScreen).isEmpty, "\(side): float=\(floatScreen) card=\(cardScreen) paneArea=\(owner.sidebar.content.bounds)")
                }
                try await ready(owner)
                let root = try XCTUnwrap(owner.window.contentView?.superview)
                XCTAssertFalse(owner.sidebar.content.subviews.contains { $0 is Notices }, "the column is in its own window")
                XCTAssertEqual(owner.notices.window is NoticesWindow, true)
                if !cards.isEmpty { XCTAssertTrue(owner.notices.window?.parent === owner.window) }
                XCTAssertEqual(Set(owner.notices.subviews.map(ObjectIdentifier.init)), Set(cards.map(ObjectIdentifier.init)))
                for card in cards {
                    XCTAssertEqual(card.accessibilityChildren()?.compactMap { $0 as? NSAccessibilityElement }.filter { $0.accessibilityRole() == .staticText }.count, 2)
                }
                let name = "\(side)-\(state)"
                let crop = anchors.contains(name) ? nil : root.convert(owner.sidebar.content.bounds, from: owner.sidebar.content)
                if state.hasPrefix("fullscreen-") {
                    let image = try fullscreenHostImage(owner, root: root, crop: crop)
                    checkSnapshot { verifySnapshot(of: image, as: .pixels, named: name, record: $0) }
                } else if let crop {
                    let image = try croppedImage(root, to: crop)
                    checkSnapshot { verifySnapshot(of: image, as: .pixels, named: name, record: $0) }
                } else {
                    checkSnapshot { verifyWindowView(root, named: name, record: $0) }
                }
            }
            owner.close()
        }
    }

    func testUnownedNewWindowShowsOneCard() async throws {
        let owner = try await fixture("light")
        owner.testEditor { _ in throw KoError(code: KO_ERR_INVALID, detail: "window refused") }
        owner.newWindow()
        try await wait("new window refusal") { owner.notices.testTransients.entries.count == 1 }
        XCTAssertEqual(owner.notices.testTransients.entries.first?.title, "Could not open a window")
        XCTAssertEqual(owner.notices.testTransients.entries.first?.detail, "window refused")
    }

    func testConfigErrorKeepsPaneGeometryAndStaysAboveBanner() async throws {
        let owner = try await fixture("light")
        try await ready(owner)
        let pane = try XCTUnwrap(owner.testSession?.windows.values.first(where: { !$0.isHidden })?.displayedPanes.first)
        owner.window.makeFirstResponder(pane)
        let contentFrame = owner.sidebar.content.frame
        let paneFrame = pane.frame
        try "app: {font: {size: wrong}}\n".write(toFile: owner.runtime.configFile, atomically: true, encoding: .utf8)
        try await wait("config notice") { owner.notices.testConfigCard != nil }
        owner.window.contentView?.superview?.layoutSubtreeIfNeeded()
        XCTAssertEqual(owner.sidebar.content.frame, contentFrame)
        XCTAssertEqual(pane.frame, paneFrame)
        XCTAssertTrue(owner.window.firstResponder === pane)
        owner.down("Disconnected", "Retrying", button: nil)
        XCTAssertNotNil(owner.notices.testConfigCard)
        XCTAssertTrue(owner.notices.window?.parent === owner.window, "the notices are a child of the main window, over the banner")
    }

    func testCardClicksKeepPaneFocusIncludingFloatingSidebarOutside() async throws {
        let owner = try await fixture("light")
        owner.window.setFrameOrigin(NSPoint(x: -10000, y: -10000))
        owner.window.orderFront(nil)
        let pane = try XCTUnwrap(owner.testSession?.windows.values.first(where: { !$0.isHidden })?.displayedPanes.first)
        owner.window.makeFirstResponder(pane)
        let focused = owner.testModel?.current?.window.focus
        let error = ConfigError(path: owner.runtime.home + "/.config/ko/config.yaml", problem: .init(line: 14, column: 5, message: "bad field"))
        var opened: [URL] = []
        owner.notices.testOpenFile = { opened.append($0) }
        for floating in [false, true] {
            if floating { owner.sidebar.isCollapsed = true; owner.sidebar.focusSidebar(nil); owner.window.makeFirstResponder(pane) }
            owner.notices.show(split.0, split.1)
            try click(try XCTUnwrap(owner.notices.testCards.first), in: owner)
            XCTAssertTrue(owner.notices.testTransients.entries.isEmpty)
            XCTAssertTrue(owner.window.firstResponder === pane)
            XCTAssertEqual(owner.testModel?.current?.window.focus, focused)
            XCTAssertEqual(owner.sidebar.isFloating, floating)
            owner.runtime.testConfigError(error)
            let config = try XCTUnwrap(owner.notices.testConfigCard)
            try click(config, in: owner, at: NSPoint(x: 40, y: 12))
            XCTAssertNotNil(owner.notices.testConfigCard)
            XCTAssertTrue(owner.window.firstResponder === pane)
            XCTAssertEqual(owner.testModel?.current?.window.focus, focused)
            XCTAssertEqual(owner.sidebar.isFloating, floating)
            let openedBefore = opened.count
            for button in config.subviews.compactMap({ $0 as? NSButton }).sorted(by: { $0.title > $1.title }) {
                XCTAssertFalse(button.acceptsFirstResponder)
                try click(button, in: owner)
                XCTAssertTrue(owner.window.firstResponder === pane)
                XCTAssertEqual(owner.testModel?.current?.window.focus, focused)
                XCTAssertEqual(owner.sidebar.isFloating, floating)
                if button.title == "Open config" {
                    XCTAssertEqual(opened.count, openedBefore + 1)
                    XCTAssertEqual(opened.last?.path, error.path)
                    XCTAssertTrue(owner.notices.testConfigCard === config)
                } else {
                    XCTAssertNil(owner.notices.testConfigCard)
                    XCTAssertNil(owner.runtime.visibleConfigError)
                }
            }
            owner.runtime.testConfigError(nil)
        }
    }

    private func click(_ card: NSView, in owner: WindowOwner, at point: NSPoint? = nil) throws {
        let point = card.convert(point ?? NSPoint(x: card.bounds.midX, y: card.bounds.midY), to: nil)
        let overlay = try XCTUnwrap(card.window)
        let root = try XCTUnwrap(overlay.contentView?.superview)
        let hit = try XCTUnwrap(root.hitTest(root.convert(point, from: nil)))
        XCTAssertTrue(hit === card)
        let down = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: overlay.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        let up = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseUp, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: overlay.windowNumber, context: nil, eventNumber: 2, clickCount: 1, pressure: 0))
        NSApp.postEvent(up, atStart: true)
        NSApp.postEvent(down, atStart: true)
        let event = try XCTUnwrap(NSApp.nextEvent(matching: .leftMouseDown, until: Date(timeIntervalSinceNow: 1), inMode: .default, dequeue: true))
        overlay.sendEvent(event)
        if let event = NSApp.nextEvent(matching: .leftMouseUp, until: Date(), inMode: .default, dequeue: true) { overlay.sendEvent(event) }
    }
}
