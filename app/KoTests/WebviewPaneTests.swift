import AppKit
import KoClientKit
import KoModel
import WebKit
import XCTest
@testable import Kido

@MainActor final class WebviewPaneTests: KoTestCase {
    private func kodiffPage(pageOnly: Bool = false, _ check: (WKWebView, String, PaneChrome) throws -> Void) throws {
        let checkout = try XCTUnwrap(ProcessInfo.processInfo.environment["KO_CHECKOUT"])
        let kodiff = checkout + "/build/kodiff/bin/kodiff"
        XCTAssertTrue(FileManager.default.isExecutableFile(atPath: kodiff), "Missing kodiff build: \(kodiff)")
        let nodePath = try XCTUnwrap(ProcessInfo.processInfo.environment["KO_NODE"])
        let nodeDirectory = URL(fileURLWithPath: nodePath).deletingLastPathComponent().path
        let node = try runTool(nodePath, ["-e", "process.exit(Number(process.versions.node.split('.')[0]) >= 24 ? 0 : 1)"], env: [:])
        XCTAssertEqual(node.status, 0, "The VM needs node 24 or later")
        let dir = try stateDir()
        let lines = (1...120).map { "export const value\($0): number = \($0);" }
        let koBin = URL(fileURLWithPath: tools.ko).deletingLastPathComponent().path
        let pathEnv = "\(koBin):\(nodeDirectory):/usr/bin:/bin"
        if pageOnly {
            let repo = dir + "/repo"
            try FileManager.default.createDirectory(atPath: repo, withIntermediateDirectories: false)
            let gitEnv = ["HOME": dir, "PATH": "/usr/bin:/bin", "GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null"]
            let initRepo = try runTool("/usr/bin/git", ["-C", repo, "init", "-q"], env: gitEnv)
            XCTAssertEqual(initRepo.status, 0, "The VM needs git to create the repository")
            try (lines.joined(separator: "\n") + "\n").write(toFile: repo + "/example.ts", atomically: true, encoding: .utf8)
            _ = try server(at: dir)
            let argv = ["/usr/bin/env", "PATH=\(pathEnv)", "HOME=\(dir)", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", kodiff]
            let pane: [String: Any] = ["cwd": repo, "command": ["type": "page", "argv": argv]]
            let json = try String(decoding: JSONSerialization.data(withJSONObject: pane), as: UTF8.self)
            try put(#"{"revision":0,"layout":{"sessions":[{"name":"kodiff","windows":[{"tree":{"pane":{"new":\#(json)}}}]}]}}"#, dir: dir)
        } else {
            let patch = dir + "/worker.patch"
            try """
            diff --git a/example.ts b/example.ts
            new file mode 100644
            --- /dev/null
            +++ b/example.ts
            @@ -0,0 +1,120 @@
            \(lines.map { "+" + $0 }.joined(separator: "\n"))

            """.write(toFile: patch, atomically: true, encoding: .utf8)
            _ = try serverWithPane("export PATH='\(pathEnv)'; exec '\(kodiff)' < '\(patch)'", at: dir)
        }
        let client = try connect(dir, hello: KoHello(webview: .show)) { _ in }
        var pagePath: String?
        wait("kodiff registers and serves its page") {
            guard let row = (try? client.model())?.pane(PaneID(number: 1)) else { return false }
            switch row.surface {
            case .terminal(let terminal):
                pagePath = terminal.webview?.page?.path
                return !pageOnly && pagePath != nil && terminal.webview?.serving == true
            case .page(let page):
                pagePath = page.page.path
                return pageOnly && page.serving && row.label == "kodiff: working tree"
            }
        }
        let startupScreen = pagePath == nil ? try? output(["api", "/panes/\(PaneID(number: 1))/screen"], dir: dir) : nil
        let path = try XCTUnwrap(pagePath, "Pane screen: " + (startupScreen ?? "unavailable"))
        let board = NSPasteboard(name: .init("kodiff-worker-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let session = SessionView(runtime: runtime)
        session.client = client
        session.surface = { (try? client.model())?.pane($0)?.surface }
        let model = try client.model()
        let id = try XCTUnwrap(model.layout.layout.windows.first?.id)
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 903, height: 600), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = session
        window.orderFront(nil)
        defer { session.close(); window.close() }
        session.update(model.layout.layout.openSessions, shown: id, selected: PaneID(number: 1), marks: [:])
        let host = try XCTUnwrap(session.windows[id])
        host.isHidden = false
        XCTAssertGreaterThan(host.present(), 0)
        host.layoutSubtreeIfNeeded()
        let pane = try XCTUnwrap(session.retainedPanes.first)
        wait("the pane shows its page") { pane.webviewView != nil }
        let view = try XCTUnwrap(pane.webviewView)
        let chrome = try XCTUnwrap(view.superview as? PaneChrome)
        view.update(path: path, serving: true)
        try check(view.browser, dir, chrome)
    }

    private let split = { (page: String, terminal: String) in #""windows":[{"tree":{"split":"v","children":[\#(page),\#(terminal)]}}]"# }
    private let focusingPage = "<input><script>const input = document.querySelector('input'); input.focus(); window.focus(); addEventListener('load', () => input.focus())</script>"

    private func pageLoaded(_ owner: WindowOwner) -> Bool {
        guard let browser = owner.testSession?.pane(PaneID(number: 1))?.webviewView?.browser else { return false }
        return browser.url != nil && !browser.isHidden && !browser.isLoading
    }

    func testCreatingFromAWebviewFocusesTheNewTerminal() throws {
        let owner = try webviewOwner()
        wait("the page opens in WebKit") { pageLoaded(owner) }
        let main = try XCTUnwrap(owner.window as? OwnerWindow)
        let original = PaneID(number: 1)
        let session = try XCTUnwrap(owner.testSession)

        let menu = NSMenu()
        menu.autoenablesItems = false
        let newSession = menu.addItem(withTitle: "New Session", action: #selector(WindowOwner.newSession), keyEquivalent: "n")
        newSession.target = owner
        let newWindow = menu.addItem(withTitle: "New Window", action: #selector(PaneView.runCommand(_:)), keyEquivalent: "t")
        newWindow.representedObject = PaneCommand.newWindow(.shell)

        for key in ["t", "+", "n", "Split Down"] {
            owner.perform(.jump(try XCTUnwrap(owner.projection.placements[original])))
            wait("the page selection completes") { owner.testModel?.selection.pane == original && owner.testNavigationIdle }
            main.testInput(true)
            let pane = try XCTUnwrap(session.pane(original))
            XCTAssertTrue(main.makeFirstResponder(pane.inputResponder))
            XCTAssertTrue(OwnerWindow.focusedPane === pane)
            let selected = owner.testSelectedEvents
            if key == "+" {
                owner.sidebar.visualNewWindow.performClick(nil)
            } else if key == "Split Down" {
                let item = try XCTUnwrap(PaneCommand.menu.submenu?.items.first { $0.title == "Split Down" })
                pane.runCommand(item)
            } else {
                newWindow.target = pane
                let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0,
                                                         windowNumber: main.windowNumber, context: nil, characters: key,
                                                         charactersIgnoringModifiers: key, isARepeat: false, keyCode: key == "n" ? 45 : 17))
                XCTAssertTrue(menu.performKeyEquivalent(with: event))
            }
            wait("the selection after \(key) completes") {
                owner.testSelectedEvents > selected && owner.testNavigationIdle && owner.testModel?.selection.pane != original
            }
            let terminal = try XCTUnwrap(session.activePane)
            XCTAssertEqual(terminal.pane, owner.testModel?.selection.pane)
            XCTAssertTrue(main.firstResponder === terminal, "\(key): the new terminal is first responder at selection completion")
            XCTAssertTrue(terminal.visualSurfaceFocused, "\(key): the cursor is solid at selection completion")
            XCTAssertTrue(terminal.runtimeFocused, "\(key): the pane treatment marks the new terminal as focused")
            XCTAssertFalse(terminal.shiftedBackground, "\(key): the paper is not shifted at selection completion")
            XCTAssertFalse(owner.sidebar.list.containsFocus, "\(key): the sidebar does not draw keyboard focus")
            XCTAssertTrue(owner.sidebar.list.visualRows.contains { $0.focused && $0.target?.pane == terminal.pane },
                          "\(key): the sidebar marks the new terminal as selected")
        }
    }

    private func makeKey(_ owner: WindowOwner) async throws -> OwnerWindow {
        let window = try XCTUnwrap(owner.window as? OwnerWindow)
        activate(window)
        await waitAsync("the page loads in the key window") { self.pageLoaded(owner) && NSApp.keyWindow === window }
        return window
    }

    private func jump(_ owner: WindowOwner, to pane: PaneID) async throws -> PaneView {
        owner.perform(.jump(try XCTUnwrap(owner.projection.placements[pane])))
        await waitAsync("\(pane) has the focus") {
            owner.testNavigationIdle && owner.testModel?.selection.pane == pane && PaneView.owner(owner.window.firstResponder)?.pane == pane
        }
        return try XCTUnwrap(owner.testSession?.pane(pane))
    }

    private func reload(_ page: PaneView) async throws {
        let view = try XCTUnwrap(page.webviewView), documents = view.visualDocuments
        page.reloadPage()
        await waitAsync("the page reloads") { view.visualDocuments > documents }
        let active = try await view.browser.evaluateJavaScript("document.activeElement.tagName") as? String
        XCTAssertEqual(active, "INPUT", "the page's script focused its input")
    }

    private func key(_ characters: String, _ code: UInt16, _ flags: NSEvent.ModifierFlags = [], in window: NSWindow) throws -> NSEvent {
        try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber,
                                       context: nil, characters: characters, charactersIgnoringModifiers: characters, isARepeat: false, keyCode: code))
    }

    func testHiddenPageScriptDoesNotTakeFocusOrCommands() async throws {
        let owner = try webviewOwner(page: focusingPage, layout: { page, terminal in #""windows":[{"tree":\#(page)},{"tree":\#(terminal)}]"# })
        let window = try await makeKey(owner)
        let session = try XCTUnwrap(owner.testSession), page = PaneID(number: 1), terminal = PaneID(number: 2)
        let pagePane = try XCTUnwrap(session.pane(page))
        _ = try await jump(owner, to: terminal)
        XCTAssertTrue(pagePane.isHiddenOrHasHiddenAncestor)
        let menu = NSApp.mainMenu
        NSApp.mainMenu = AppDelegate(runtime: owner.runtime).mainMenu()
        defer { NSApp.mainMenu = menu }
        var closed: [PaneID] = []
        session.paneCommand = { command, pane in if case .close = command { closed.append(pane) } }
        let close = try key("w", 13, .command, in: window)
        func named() -> [PaneID?] {
            closed = []
            XCTAssertTrue(window.performKeyEquivalent(with: close))
            return [PaneView.owner(window.firstResponder)?.pane, session.activePane?.pane,
                    owner.sidebar.list.visualRows.first { $0.focused }?.target?.pane] + closed
        }
        try await reload(pagePane)
        XCTAssertEqual(named(), Array(repeating: terminal, count: 4), "first responder, shown window, sidebar row and Close Pane after the reload")
        owner.perform(.jump(try XCTUnwrap(owner.projection.placements[page])))
        XCTAssertEqual(named(), Array(repeating: terminal, count: 4), "before the server answers the selection")
        var answered: [PaneID?] = []
        await waitAsync("the server answers the selection") {
            guard owner.testModel?.selection.pane == page else { return false }
            answered = named()
            return true
        }
        XCTAssertEqual(answered, Array(repeating: page, count: 4), "in the turn of the answer")
        let browser = try XCTUnwrap(pagePane.webviewView?.browser)
        XCTAssertTrue(window.firstResponder === browser)
        window.sendEvent(try key("x", 7, in: window))
        var typed: String?
        let deadline = Date(timeIntervalSinceNow: 5)
        while typed != "x", Date() < deadline { typed = try await browser.evaluateJavaScript("document.activeElement.value") as? String }
        XCTAssertEqual(typed, "x", "the input that the hidden page focused gets the keys")
    }

    func testShownPageTakesFocusFromAClickAndNotFromItsScript() async throws {
        let owner = try webviewOwner(page: focusingPage, layout: split)
        let window = try await makeKey(owner)
        let page = try XCTUnwrap(owner.testSession?.pane(PaneID(number: 1)))
        let terminal = try await jump(owner, to: PaneID(number: 2))
        XCTAssertFalse(page.isHiddenOrHasHiddenAncestor)
        try await reload(page)
        XCTAssertTrue(window.firstResponder === terminal, "the page's script does not take the focus")
        let browser = try XCTUnwrap(page.webviewView?.browser)
        let click = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: browser.convert(NSPoint(x: browser.bounds.midX, y: browser.bounds.midY), to: nil),
            modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        _ = page.visualEventMonitor?(click)
        XCTAssertTrue(window.firstResponder === browser)
        await waitAsync("the click selects the page") { owner.testNavigationIdle && owner.testModel?.selection.pane == page.pane }
        try await reload(page)
        XCTAssertTrue(window.firstResponder === browser, "a page that has the focus keeps it through its reload")
    }

    func testVoiceKeysAndTheCardLeaveThePageItsFocus() async throws {
        let owner = try webviewOwner(page: focusingPage), app = AppDelegate(runtime: owner.runtime)
        // A voice chat starts only for a window of its app.
        let local = try XCTUnwrap(app.open(.local, start: false))
        defer { local.close() }
        let window = try await makeKey(owner)
        let browser = try XCTUnwrap(owner.testSession?.pane(PaneID(number: 1))?.webviewView?.browser)
        await waitAsync("the page has the keyboard") { window.firstResponder === browser }
        let menu = NSApp.mainMenu
        NSApp.mainMenu = app.mainMenu()
        defer { NSApp.mainMenu = menu; app.voice.quit() }
        let fake = FakeVoice(app.voice)
        XCTAssertTrue(window.performKeyEquivalent(with: try key("v", 9, [.command, .option], in: window)))
        let session = try XCTUnwrap(app.voice.chat?.session)
        await waitAsync("the session is live") { session.state == .live && fake.models.count == 1 }
        XCTAssertTrue(window.performKeyEquivalent(with: try key("m", 46, [.command, .option], in: window)))
        XCTAssertTrue(session.muted)
        XCTAssertTrue(window.performKeyEquivalent(with: try key(".", 47, [.command, .option], in: window)))
        let card = try XCTUnwrap(app.voice.chat?.card)
        card.orderFrontRegardless()
        card.contentView?.layoutSubtreeIfNeeded()
        func buttons(_ view: NSView) -> [NSButton] { view.subviews.flatMap { ($0 as? NSButton).map { [$0] } ?? buttons($0) } }
        let content = try XCTUnwrap(card.contentView)
        let meters = buttons(content), microphone = try XCTUnwrap(meters.first { $0.accessibilityLabel() == "Microphone" })
        let voice = try XCTUnwrap(meters.first { $0.accessibilityLabel() == "Voice" })
        await waitAsync("the card shows both") { microphone.accessibilityValue() as? String == "Muted" && voice.accessibilityValue() as? String == "Silenced" }
        XCTAssertEqual(microphone.toolTip, "Unmute (⌥⌘M)")
        XCTAssertTrue(meters.allSatisfy { $0.acceptsFirstMouse(for: nil) && $0.refusesFirstResponder })
        let point = microphone.convert(NSPoint(x: microphone.bounds.midX, y: microphone.bounds.midY), to: nil)
        func mouse(_ type: NSEvent.EventType, _ dx: CGFloat = 0) throws {
            card.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: type, location: NSPoint(x: point.x + dx, y: point.y), modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                            windowNumber: card.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)))
        }
        try mouse(.leftMouseDown)
        XCTAssertTrue(session.muted, "the action comes at mouse up")
        try mouse(.leftMouseDragged, 2)
        try mouse(.leftMouseUp, 2)
        XCTAssertFalse(session.muted, "the click reaches the meter")
        try mouse(.leftMouseDown)
        try mouse(.leftMouseDragged, 5)
        try mouse(.leftMouseUp, 5)
        XCTAssertFalse(session.muted, "a drag moves the card")
        XCTAssertTrue(NSApp.keyWindow === window && window.firstResponder === browser)

        func hit(_ x: CGFloat) -> Int { NSWindow.windowNumber(at: card.convertPoint(toScreen: NSPoint(x: x, y: card.frame.height / 2)), belowWindowWithWindowNumber: 0) }
        let screen = try XCTUnwrap(card.screen).visibleFrame, shown = card.frame.insetBy(dx: PaneCapsule.floatMargin, dy: PaneCapsule.floatMargin)
        XCTAssertEqual(NSPoint(x: shown.maxX, y: shown.maxY), NSPoint(x: screen.maxX - 16, y: screen.maxY - 16))
        // macOS shows its notifications in that corner, above the card, and an alert stays until the user closes it.
        card.setFrameOrigin(NSPoint(x: screen.midX - card.frame.width / 2, y: screen.midY - card.frame.height / 2))
        await waitAsync("the card takes clicks") { hit(card.frame.width / 2) == card.windowNumber }
        XCTAssertNotEqual(hit(PaneCapsule.floatMargin - 3), card.windowNumber, "the shadow takes no click")
        let under = card.convertPoint(toScreen: NSPoint(x: card.frame.width / 2, y: PaneCapsule.floatMargin - 3))
        XCTAssertNotEqual(NSWindow.windowNumber(at: under, belowWindowWithWindowNumber: 0), card.windowNumber, "nor where it is dense")

        await waitAsync("the meters run") { card.timer != nil }
        app.voice.system(.screenIsLocked)
        await waitAsync("a pause stops the meters") { card.timer == nil }
        app.voice.system(.screenIsUnlocked)
        await waitAsync("the meters run again") { card.timer != nil }
        app.voice.toggle()
        await waitAsync("the end stops the meters") { app.voice.chat == nil && card.timer == nil }
        XCTAssertTrue(NSApp.keyWindow === window && window.firstResponder === browser)
    }

    private enum MenuAction { case choose, escape, hide, changeWindow }
    private var otherWindow: NSWindow?
    private var menuAction: MenuAction?
    private weak var menuPage: WebviewPaneView?
    private weak var trackingMenu: NSMenu?
    private var contextMenuOpened: XCTestExpectation?
    private var contextMenuClosed: XCTestExpectation?

    @objc private func didCloseMenu(_ note: Notification) {
        guard let menu = note.object as? NSMenu, menu === trackingMenu else { return }
        trackingMenu = nil
        contextMenuClosed?.fulfill()
        contextMenuClosed = nil
    }
    private var contextMenuMouseUp: NSEvent?
    private var contextMenuKey = false
    private var contextMenuTookKey = false

    @objc private func dismissContextMenu(_ note: Notification) {
        guard let menu = note.object as? NSMenu else { return }
        trackingMenu = menu
        if menuAction != nil {
            XCTAssertEqual(menu.items.map(\.title), ["Add Comment…", "Open"])
            XCTAssertTrue(menu.items.allSatisfy { $0.keyEquivalent.isEmpty && $0.submenu == nil && $0.target === menu })
        }
        let escape = Timer(timeInterval: 0.1, target: self, selector: #selector(escapeContextMenu), userInfo: nil, repeats: false)
        RunLoop.main.add(escape, forMode: .eventTracking)
        if let contextMenuOpened { contextMenuOpened.fulfill() }
        else { XCTFail("Unexpected menu") }
        contextMenuOpened = nil
        if let up = contextMenuMouseUp { NSApp.postEvent(up, atStart: false) }
        let cancel = Timer(timeInterval: 1, target: self, selector: #selector(menuTimeout(_:)), userInfo: menu, repeats: false)
        RunLoop.main.add(cancel, forMode: .eventTracking)
    }

    @objc private func menuTimeout(_ timer: Timer) {
        guard let menu = timer.userInfo as? NSMenu, menu === trackingMenu else { return }
        XCTFail("The context menu did not close")
        menu.cancelTracking()
    }

    @objc private func escapeContextMenu() {
        // On a user's Mac, WebKit's menu over a selection made its
        // NSPopupMenuWindow key; in the guest the menu never takes key.
        if contextMenuKey, let popup = NSApp.windows.first(where: { String(describing: type(of: $0)) == "NSPopupMenuWindow" && $0.isVisible }) {
            popup.makeKey()
            contextMenuTookKey = OwnerWindow.keyWindow === popup
        }
        if let menu = trackingMenu {
            if menuAction == .choose, menu.numberOfItems == 2 {
                menu.performActionForItem(at: 1)
                menu.cancelTracking()
                return
            }
            if menuAction == .hide {
                menuPage?.isHidden = true
                return
            }
            if menuAction == .changeWindow {
                otherWindow?.makeKeyAndOrderFront(nil)
                return
            }
        }
        if let escape = NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                        windowNumber: 0, context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53) {
            NSApp.postEvent(escape, atStart: false)
        }
    }

    func testWebviewContextMenuRestoresPaneFocus() async throws { try await checkWebviewContextMenu(menuKey: false) }

    func testWebviewContextMenuThatTakesKeyRestoresPaneFocus() async throws { try await checkWebviewContextMenu(menuKey: true) }

    func testPageMenuChoice() async throws { try await checkWebviewContextMenu(menuKey: false, action: .choose) }

    func testPageMenuControlClickEscape() async throws { try await checkWebviewContextMenu(menuKey: true, action: .escape, control: true) }

    func testPageMenuHide() async throws { try await checkWebviewContextMenu(menuKey: false, action: .hide) }

    func testPageMenuChangeWindow() async throws { try await checkWebviewContextMenu(menuKey: false, action: .changeWindow) }

    func testPageMenuDuringRecordCapture() throws {
        let owner = try webviewOwner(page: "<body oncontextmenu='return false'>Ready</body>", config: "app: {webview: {keep_hidden: 2}}\n", layout: { page, _ in
            #""windows":[{"tree":\#(page)},{"tree":\#(page)}]"#
        })
        let window = try XCTUnwrap(owner.window as? OwnerWindow)
        makeKey(window)
        wait("the target page opens") { owner.testSession?.activePane?.webviewView?.finished == true }
        let snapshot = try XCTUnwrap(owner.snapshot)
        let target = snapshot.client
        let session = try XCTUnwrap(owner.testSession)
        let source = try XCTUnwrap(owner.testModel?.layout.layout.windows.last?.id)
        try XCTUnwrap(owner.testClient).select(KO_SELECT_WINDOW, source)
        owner.showWindow(source)
        wait("the outgoing page opens") { session.activePane?.pane != target.pane && session.activePane?.webviewView?.finished == true }
        let page = try XCTUnwrap(session.activePane?.webviewView)
        let browser = page.browser
        let point = browser.convert(NSPoint(x: browser.bounds.midX, y: browser.bounds.midY), to: nil)
        let down = try XCTUnwrap(NSEvent.mouseEvent(with: .rightMouseDown, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                   windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
        browser.rightMouseDown(with: down)
        XCTAssertTrue(page.visualMenuPending)
        owner.selectInitially(.init(instance: snapshot.serverInstance, session: target.session, selection: .pane(target, record: .record("wanted"))))
        XCTAssertTrue(window.covered)
        XCTAssertFalse(page.visualMenuPending)
        browser.rightMouseDown(with: down)
        XCTAssertFalse(page.visualMenuPending)
    }

    private func checkWebviewContextMenu(menuKey: Bool, action: MenuAction? = nil, control: Bool = false) async throws {
        menuAction = action
        contextMenuKey = menuKey
        contextMenuTookKey = false
        let owner = try webviewOwner(layout: split)
        let window = try XCTUnwrap(owner.window as? OwnerWindow)
        activate(window)
        let ready = XCTNSPredicateExpectation(predicate: NSPredicate { [self] _, _ in
            MainActor.assumeIsolated { pageLoaded(owner) && NSApp.keyWindow === window && window.isKeyWindow }
        }, object: nil)
        await fulfillment(of: [ready], timeout: 5)
        let page = try XCTUnwrap(owner.testSession?.pane(PaneID(number: 1)))
        let browser = try XCTUnwrap(page.webviewView?.browser)
        let terminal = try XCTUnwrap(owner.testSession?.pane(PaneID(number: 2)))
        XCTAssertTrue(window.makeFirstResponder(page.inputResponder))
        XCTAssertTrue(OwnerWindow.keyWindow === window)
        _ = try await browser.evaluateJavaScript("""
            document.body.style.margin = '0';
            document.body.innerHTML = '<div draggable="true" style="height:100vh;display:grid;place-items:center"><span>Topic</span></div>';
            const topic = document.querySelector('div');
            topic.addEventListener('mousedown', ev => { if (ev.button === 2 || ev.ctrlKey) window.topicRightClick = true; });
            topic.addEventListener('dragstart', ev => {
                window.topicDragStarted = true;
                ev.dataTransfer.effectAllowed = 'move';
                ev.dataTransfer.setData('text/plain', 'topic');
            });
            """)

        if action == .changeWindow {
            otherWindow = NSWindow(contentRect: window.frame, styleMask: .titled, backing: .buffered, defer: false)
        }
        defer { otherWindow?.orderOut(nil) }
        if action != nil {
            menuPage = page.webviewView
            let isolated = try await browser.evaluateJavaScript("typeof webkit.messageHandlers.koMenu === 'undefined' && typeof ko.contextMenu === 'function'")
            XCTAssertEqual(isolated as? Bool, true)
            _ = try await browser.evaluateJavaScript("""
                const items = [{id:'comment', title:'Add Comment…'}, {id:'open', title:'Open'}];
                topic.addEventListener('contextmenu', event => {
                    event.preventDefault();
                    window.menuEvent = event;
                    window.menuChoice = ko.contextMenu(event, items);
                    window.replayed = ko.contextMenu(event, items);
                });
                topic.dispatchEvent(new MouseEvent('contextmenu', {cancelable:true, button:2}));
                """)
            let synthetic = try javascript(browser, """
                const frame = document.body.appendChild(document.createElement('iframe'));
                return !frame.contentWindow.ko?.contextMenu && await menuChoice === null;
                """)
            XCTAssertEqual(synthetic as? Bool, true)
        }
        func centerOf(_ view: NSView) -> NSPoint { view.convert(NSPoint(x: view.bounds.midX, y: view.bounds.midY), to: nil) }
        let topic = centerOf(browser)
        func event(_ type: NSEvent.EventType, at point: NSPoint, flags: NSEvent.ModifierFlags = []) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime,
                                            windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1,
                                            pressure: type == .leftMouseDown || type == .rightMouseDown ? 1 : 0))
        }
        func click(_ view: NSView) throws {
            let point = centerOf(view)
            NSApp.sendEvent(try event(.mouseMoved, at: point))
            NSApp.postEvent(try event(.leftMouseUp, at: point), atStart: true)
            NSApp.postEvent(try event(.leftMouseDown, at: point), atStart: true)
            let down = try XCTUnwrap(NSApp.nextEvent(matching: .leftMouseDown, until: Date(), inMode: .default, dequeue: true))
            NSApp.sendEvent(down)
            if let up = NSApp.nextEvent(matching: .leftMouseUp, until: Date(), inMode: .default, dequeue: true) { NSApp.sendEvent(up) }
        }
        let opened = expectation(description: "WebKit opens its context menu")
        let closed = expectation(description: "WebKit closes its context menu")
        let center = NotificationCenter.default
        contextMenuOpened = opened
        contextMenuMouseUp = try event(control ? .leftMouseUp : .rightMouseUp, at: topic, flags: control ? .control : [])
        center.addObserver(self, selector: #selector(dismissContextMenu(_:)), name: NSMenu.didBeginTrackingNotification, object: nil)
        contextMenuClosed = closed
        center.addObserver(self, selector: #selector(didCloseMenu(_:)), name: NSMenu.didEndTrackingNotification, object: nil)
        defer {
            center.removeObserver(self, name: NSMenu.didBeginTrackingNotification, object: nil)
            center.removeObserver(self, name: NSMenu.didEndTrackingNotification, object: nil)
            contextMenuClosed = nil
            contextMenuOpened = nil
            contextMenuMouseUp = nil
        }
        if action == .choose {
            func refused(_ items: String) async throws {
                _ = try await browser.evaluateJavaScript("""
                    window.invalid = new Promise(resolve => topic.addEventListener('contextmenu', event => {
                        event.stopImmediatePropagation();
                        event.preventDefault();
                        resolve(ko.contextMenu(event, \(items)));
                    }, {capture:true, once:true})); true
                    """)
                NSApp.postEvent(try event(.rightMouseUp, at: topic), atStart: true)
                NSApp.postEvent(try event(.rightMouseDown, at: topic), atStart: true)
                XCTAssertEqual(try javascript(browser, "return await invalid === null") as? Bool, true, items)
            }
            for bad in ["[]", "[items[0],items[0]]", "[{id:'',title:'Title'}]", "[{id:'id',title:'  '}]",
                        "[{id:'id',title:'line\\nnext'}]", "[{id:'id',title:'é'.repeat(129)}]"] {
                try await refused(bad)
            }
            _ = try await browser.evaluateJavaScript("""
                const bridge=webkit.messageHandlers.koMenu,post=bridge.postMessage.bind(bridge);
                let earlier;
                bridge.postMessage=body=>{
                    if(!earlier){earlier=body;return Promise.resolve(null)}
                    post(earlier);
                    return post(body);
                };
                true
                """, contentWorld: .world(name: "koMenu"))
            try await refused("[{id:'late',title:'Earlier click'}]")
        }
        NSApp.postEvent(try event(control ? .leftMouseDown : .rightMouseDown, at: topic, flags: control ? .control : []), atStart: true)
        await fulfillment(of: [opened, closed], timeout: 5)
        await withCheckedContinuation { done in DispatchQueue.main.async { done.resume() } }

        if let action {
            let result = try javascript(browser, """
                return JSON.stringify([await menuChoice, await replayed, await ko.contextMenu(menuEvent, items)]);
                """)
            XCTAssertEqual(result as? String, action == .choose ? #"["open",null,null]"# : "[null,null,null]")
            if action == .hide {
                XCTAssertTrue(menuPage?.isHidden == true)
                return
            }
            if action == .changeWindow {
                XCTAssertTrue(otherWindow?.isKeyWindow == true)
                return
            }
        }
        XCTAssertEqual(contextMenuTookKey, menuKey, "the menu's popup window was visible and became the stored key window")
        XCTAssertTrue(OwnerWindow.keyWindow === window, "key window after the WebKit menu closes: \(String(describing: OwnerWindow.keyWindow)) (AppKit: \(String(describing: NSApp.keyWindow)))")
        XCTAssertTrue(OwnerWindow.inputWindow === window)
        XCTAssertTrue(OwnerWindow.focusedPane === page, "the page keeps the focused look after the WebKit menu closes")
        let view = try XCTUnwrap(owner.shownWindow.flatMap { owner.testSession?.windows[$0] })
        XCTAssertFalse(view.visualPaneDragging)
        let rightClick = try await browser.evaluateJavaScript("window.topicRightClick === true") as? Bool
        XCTAssertEqual(rightClick, true, "the right-click reached the draggable topic")
        try click(terminal)
        XCTAssertTrue(window.firstResponder === terminal)
        XCTAssertTrue(terminal.visualSurfaceFocused, "the terminal has a solid cursor after the WebKit menu closes")
        XCTAssertFalse(terminal.shiftedBackground, "the terminal has pure paper after the WebKit menu closes")
        let selected = XCTNSPredicateExpectation(predicate: NSPredicate { _, _ in
            MainActor.assumeIsolated { owner.testModel?.selection.pane == terminal.pane && owner.testNavigationIdle }
        }, object: nil)
        await fulfillment(of: [selected], timeout: 5)
        try click(browser)
        XCTAssertTrue(OwnerWindow.focusedPane === page)
        XCTAssertFalse(page.shiftedBackground, "the refocused page has pure paper")
        XCTAssertFalse(terminal.visualSurfaceFocused, "the terminal loses surface focus when the page is clicked")
        let dragStarted = try await browser.evaluateJavaScript("window.topicDragStarted === true") as? Bool
        XCTAssertFalse(view.visualPaneDragging)
        XCTAssertEqual(dragStarted, false, "right-clicking the topic does not start a drag")
    }

    func testKodiffHighlightsInModuleWorker() throws { try checkKodiffWorker(pageOnly: false) }

    func testKodiffPagePaneHighlightsWorkingTree() throws { try checkKodiffWorker(pageOnly: true) }

    private func checkKodiffWorker(pageOnly: Bool) throws {
        try kodiffPage(pageOnly: pageOnly) { browser, dir, _ in
            var diagnostics = "The page has not loaded"
            var highlighted = false
            wait("kodiff completes worker highlighting", within: 15) {
                guard let state = try? self.javascript(browser, """
                const pool = window.kodiff?.pool;
                const stats = pool?.getStats();
                const tokens = window.kodiff?.view.getRenderedItems().flatMap(item =>
                  [...(item.element.shadowRoot?.querySelectorAll('[data-line] span') ?? [])])
                  .filter(node => node.getAttribute('style')?.includes('--diffs-token-')) ?? [];
                return { success: !!pool && pool.isWorkingPool() && !pool.shouldUseLocalFallback() &&
                  stats.readyWorkers > 0 && !stats.workersFailed && tokens.length > 0,
                  diagnostics: JSON.stringify({ url: location.href, stats, working: pool?.isWorkingPool(),
                    fallback: pool?.shouldUseLocalFallback(), tokens: tokens.length }) };
                """) as? [String: Any] else { return false }
                diagnostics = state["diagnostics"] as? String ?? "Missing diagnostics"
                highlighted = state["success"] as? Bool == true
                return highlighted
            }
            if !highlighted {
                let screen = try? output(["api", "/panes/\(PaneID(number: 1))/screen"], dir: dir)
                diagnostics += "\nPane screen: " + (screen ?? "unavailable")
            }
            XCTAssertTrue(highlighted, diagnostics)
            print("kodiff worker check: \(diagnostics)")
        }
    }

    func testKodiffAddedRowsReachPaneEdge() throws {
        try kodiffPage { browser, _, chrome in
            var measurements: [String: Any]?
            wait("kodiff mounts an added row", within: 15) {
                measurements = try? self.javascript(browser, """
                const item = window.kodiff?.view.getRenderedItems()[0];
                const root = item?.element.shadowRoot;
                const row = root?.querySelector('[data-line-type="change-addition"][data-line]');
                if (!row) return null;
                const inspect = element => {
                  if (!element) return null;
                  const rect = element.getBoundingClientRect(), style = getComputedStyle(element);
                  return { left: rect.left, right: rect.right, width: rect.width,
                    clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
                    padding: style.padding, margin: style.margin, cssWidth: style.width,
                    scrollbarGutter: style.scrollbarGutter, scrollbarWidth: style.scrollbarWidth };
                };
                const diff = document.querySelector('#diff');
                return { innerWidth, diffRight: diff.getBoundingClientRect().right,
                  contentRight: diff.getBoundingClientRect().left + diff.clientWidth,
                  rowRight: row.getBoundingClientRect().right,
                  diagnostics: JSON.stringify({ innerWidth, devicePixelRatio,
                    font: getComputedStyle(document.documentElement).getPropertyValue('--ko-font-size'),
                    round: CSS.supports('height','round(up,19.5px,1px)'),
                    cqi: CSS.supports('width','100cqi'), lightDark: CSS.supports('color','light-dark(black,white)'),
                    colorMix: CSS.supports('color','color-mix(in srgb,black,white)'),
                    html: inspect(document.documentElement), body: inspect(document.body),
                    main: inspect(document.querySelector('main')), diff: inspect(diff),
                    host: inspect(item.element), pre: inspect(root.querySelector('[data-diff]')),
                    code: inspect(row.closest('[data-code]')), gutter: inspect(root.querySelector('[data-gutter]')),
                    content: inspect(row.closest('[data-content]')), row: inspect(row) }) };
                """) as? [String: Any]
                return measurements != nil
            }
            let value = try XCTUnwrap(measurements)
            let diagnostics = try XCTUnwrap(value["diagnostics"] as? String)
            print("kodiff row geometry: \(diagnostics)")
            let right = try XCTUnwrap(value["rowRight"] as? Double)
            let diffRight = try XCTUnwrap(value["diffRight"] as? Double)
            let innerWidth = try XCTUnwrap(value["innerWidth"] as? Double)
            XCTAssertEqual(diffRight, innerWidth, accuracy: 1, diagnostics)
            let contentRight = try XCTUnwrap(value["contentRight"] as? Double)
            XCTAssertEqual(right, contentRight, accuracy: 1, diagnostics)
            let frame = browser.convert(browser.bounds, to: chrome)
            XCTAssertEqual(frame.maxX, chrome.bounds.maxX, accuracy: 0.01,
                "Browser frame \(frame), chrome \(chrome.bounds). " + diagnostics)
            XCTAssertEqual(frame.minX, chrome.bounds.minX, accuracy: 0.01,
                "Browser frame \(frame), chrome \(chrome.bounds)")
            XCTAssertEqual(frame.minY, chrome.bounds.minY, accuracy: 0.01,
                "Browser top \(frame.minY), chrome top \(chrome.bounds.minY)")
            XCTAssertEqual(frame.maxY, chrome.bounds.maxY, accuracy: 0.01,
                "Browser bottom \(frame.maxY), chrome bottom \(chrome.bounds.maxY)")
        }
    }

    private func servedPage(_ page: String) throws -> (WebviewPaneView, OwnerWindow, DocumentServer) {
        var server: DocumentServer?
        let owner = try webviewOwner(page: page, served: { server = $0 })
        let window = try XCTUnwrap(owner.window as? OwnerWindow)
        makeKey(window)
        wait("the page opens in WebKit") { owner.testSession?.pane(PaneID(number: 1))?.webviewView?.browser.isHidden == false }
        let view = try XCTUnwrap(owner.testSession?.pane(PaneID(number: 1))?.webviewView)
        return (view, window, try XCTUnwrap(server))
    }

    private func click(_ point: NSPoint, of view: NSView) throws {
        let window = try XCTUnwrap(view.window), location = view.convert(point, to: nil)
        func event(_ type: NSEvent.EventType) throws -> NSEvent {
            try XCTUnwrap(NSEvent.mouseEvent(with: type, location: location, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                            windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
        }
        NSApp.sendEvent(try event(.mouseMoved))
        NSApp.postEvent(try event(.leftMouseUp), atStart: true)
        NSApp.postEvent(try event(.leftMouseDown), atStart: true)
        NSApp.sendEvent(try XCTUnwrap(NSApp.nextEvent(matching: .leftMouseDown, until: Date(), inMode: .default, dequeue: true)))
        if let up = NSApp.nextEvent(matching: .leftMouseUp, until: Date(), inMode: .default, dequeue: true) { NSApp.sendEvent(up) }
    }

    func testFragmentNavigationKeepsTheDocument() throws {
        let (view, window, server) = try servedPage("""
            <body style="margin:0"><a href="#start" style="display:block;height:40px">Start</a>
            <div style="height:2000px"></div><h1 id="start">Start</h1><div style="height:2000px"></div></body>
            """)
        wait("the page is finished") { view.pageView.document == .loaded }
        XCTAssertTrue(window.makeFirstResponder(view.browser))
        _ = try javascript(view.browser, """
            window.kept = 1; window.clicks = 0; window.messages = [];
            addEventListener('click', () => window.clicks++);
            window.socket = new WebSocket('/socket');
            socket.onmessage = event => messages.push(event.data);
            await new Promise(done => socket.onopen = done);
            """)
        let requests = server.requests
        func unchanged(_ step: String, at suffix: String) throws {
            _ = try javascript(view.browser, "return 1")
            XCTAssertEqual(view.pageView.document, .loaded, step)
            XCTAssertFalse(view.browser.isHidden, step)
            XCTAssertTrue(window.firstResponder === view.browser, step)
            XCTAssertEqual(try javascript(view.browser, "return window.kept === 1 && socket.readyState === 1") as? Bool, true, step)
            wait("the location after \(step)") { view.location?.hasSuffix(suffix) == true }
            XCTAssertEqual(server.requests, requests, step)
        }
        func scrolled(_ step: String) {
            wait("\(step) scrolls") { (try? self.javascript(view.browser, "return location.hash === '#start' && scrollY > 0") as? Bool) == true }
        }
        try click(NSPoint(x: 20, y: 20), of: view.browser)
        scrolled("the link")
        try unchanged("the link", at: "#start")
        _ = try javascript(view.browser, "scrollTo(0, 0)")
        try click(NSPoint(x: 20, y: 20), of: view.browser)
        scrolled("the same link")
        XCTAssertEqual(try javascript(view.browser, "return window.clicks") as? Int, 2)
        try unchanged("the same link", at: "#start")
        for (step, script, event, suffix) in [("location.hash", "location.hash = 'x'", "hashchange", "#x"),
                                              ("back", "history.back()", "popstate", "#start"),
                                              ("forward", "history.forward()", "popstate", "#x"),
                                              ("back from pushState", "history.pushState(null, '', '/pushed'); history.back()", "popstate", "#x")] {
            _ = try javascript(view.browser, "const done = new Promise(done => addEventListener('\(event)', done, {once: true})); \(script); await done")
            try unchanged(step, at: suffix)
        }
        server.push(["open"])
        wait("the socket still delivers") { (try? self.javascript(view.browser, "return messages.join()") as? String) == "open" }
    }

    private let slowPage = ##"<body><a id="part" href="#part">Part</a><a id="other" href="/other">Other</a><img src="/slow"></body>"##

    func testFragmentLinkWhileThePageLoads() throws {
        let (view, _, server) = try servedPage(slowPage)
        wait("the page waits for its image") { server.heldCount == 1 }
        XCTAssertEqual(view.pageView.document, .loading)
        _ = try javascript(view.browser, "part.click()")
        _ = try javascript(view.browser, "return 1")
        server.release()
        wait("the page finishes with the fragment") { view.pageView.document == .loaded && view.location?.hasSuffix("#part") == true }
    }

    func testALinkReplacesAPageThatStillLoads() throws {
        let (view, _, server) = try servedPage(slowPage)
        let placeholder = try XCTUnwrap(view.subviews.compactMap { $0 as? PagePlaceholder }.first)
        var errors: [String] = []
        let observations = placeholder.subviews.compactMap { $0 as? NSTextField }.map { label in
            label.observe(\.stringValue, options: .new) { _, change in
                if change.newValue?.contains("could not") == true { errors.append(change.newValue ?? "") }
            }
        }
        defer { observations.forEach { $0.invalidate() } }
        wait("the page waits for its image") { server.heldCount == 1 }
        XCTAssertEqual(view.pageView.document, .loading)
        _ = try javascript(view.browser, "other.click()")
        wait("the new page waits for its image") { server.heldCount == 2 }
        server.release()
        wait("the new page finishes") { view.pageView.document == .loaded && view.location?.hasSuffix("/other") == true }
        XCTAssertEqual(errors, [])
    }

    func testNavigationsLoadANewDocument() throws {
        let (view, _, server) = try servedPage("""
            <body><form method="get"><button>Go</button></form>
            <a id="other" href="/other#part">Other</a><a id="missing" href="/missing#part">Missing</a></body>
            """)
        wait("the page is finished") { view.pageView.document == .loaded }
        for script in ["location.reload()", "document.forms[0].requestSubmit()", "other.click()"] {
            _ = try javascript(view.browser, "window.kept = 1")
            let requests = server.requests
            _ = try javascript(view.browser, "setTimeout(() => { \(script) })")
            wait("\(script) loads a new document") {
                server.requests > requests && view.pageView.document == .loaded
                    && (try? self.javascript(view.browser, "return window.kept ?? 'gone'") as? String) == "gone"
            }
        }
        XCTAssertEqual(try javascript(view.browser, "return location.pathname + location.hash") as? String, "/other#part")
        server.reply = .http
        _ = try javascript(view.browser, "setTimeout(() => missing.click())")
        let placeholder = try XCTUnwrap(view.subviews.compactMap { $0 as? PagePlaceholder }.first)
        wait("the HTTP error shows") {
            !placeholder.isHidden && placeholder.subviews.compactMap { $0 as? NSTextField }.contains { !$0.isHidden && $0.stringValue.contains("502") }
        }
        XCTAssertEqual(view.location?.hasSuffix("/other#part"), true, view.location ?? "no location")
    }

    func testHTTPFailureCanRetry() throws { try document(.failure(.http)) }
    func testTransportFailureCanRetry() throws { try document(.failure(.transport)) }
    func testPageFirstLoadFailureCanReload() throws { try document(.failure(.http), pageOnly: true) }

    func testPageLocationReportingAndEcho() throws { try document(.location, pageOnly: true) }

    func testControlTabReachesPage() throws { try document(.keys, pageOnly: true) }

    func testPageInputFontAndEvictionWithoutTerminal() throws {
        let dir = try stateDir(), socket = dir + "/document.sock"
        let toy = try DocumentServer(path: socket, reply: .success)
        try toy.start()
        defer { toy.stop() }
        _ = try server(at: dir)
        let argv = try String(decoding: JSONEncoder().encode([tools.ko, "webview", "serve", "--socket", socket]), as: UTF8.self)
        let tree = #"{"tree":{"pane":{"new":{"command":{"type":"page","argv":\#(argv)}}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"pages","windows":[\#(tree),\#(tree)]}]}}"#, dir: dir)
        let client = try connect(dir, hello: KoHello(webview: .show), panes: 2) { _ in }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
        let session = SessionView(runtime: runtime)
        defer { session.close() }
        let value = KoSchema.Surface.page(.init(page: .init(path: "/"), serving: true))
        session.client = client
        session.surface = { _ in value }
        wait("both page bridges serve") {
            ([1, 2] as [UInt32]).allSatisfy { number in
                guard case .page(let surface)? = (try? client.model())?.pane(PaneID(number: number))?.surface else { return false }
                return surface.serving
            }
        }
        func onPage(_ pane: PaneView, _ script: String) throws -> Any {
            let view = try XCTUnwrap(pane.webviewView)
            wait("the ko page loads for \(pane.pane)") { view.browser.url?.scheme == "ko" && !view.browser.isLoading && !view.browser.isHidden }
            XCTAssertEqual(view.browser.url?.host, pane.pane.description)
            XCTAssertFalse(view.browser.configuration.websiteDataStore.isPersistent)
            return try javascript(view.browser, script)
        }
        let write = "localStorage.setItem('test-draft', 'kept')"
        let read = "return localStorage.getItem('test-draft') ?? 'missing'"
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 1), font: 0, surface: value))
        pane.pageMetric = { (session.font, session.cell ?? .zero) }
        pane.onFontKey = { session.fontKey($0) }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 600, height: 400), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = pane
        for view in pane.chromeViews { pane.addSubview(view) }
        defer { pane.dispose(); window.close() }
        pane.attach(client)
        session.updateSurface(pane)
        _ = try onPage(pane, write)
        XCTAssertTrue(window.makeFirstResponder(pane.inputResponder))
        XCTAssertTrue(pane.webviewFocused)
        XCTAssertNil(pane.surface)
        XCTAssertNil(pane.koView)
        let interrupt = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .control, timestamp: 0,
            windowNumber: window.windowNumber, context: nil, characters: "\u{03}", charactersIgnoringModifiers: "c", isARepeat: false, keyCode: 8))
        pane.keyDown(with: interrupt)
        pane.keyUp(with: interrupt)
        pane.webviewView?.doCommand(by: NSSelectorFromString("noop:"))
        pane.insertText("dropped", replacementRange: NSRange())
        pane.paste("dropped")
        XCTAssertTrue(pane.visualSent.isEmpty)
        XCTAssertNil(pane.webviewInterruptKey)
        XCTAssertNil(pane.copyMode)
        let before = pane.font
        let fontKey = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: .command, timestamp: 0,
            windowNumber: window.windowNumber, context: nil, characters: "=", charactersIgnoringModifiers: "=", isARepeat: false, keyCode: 24))
        XCTAssertTrue(pane.performKeyEquivalent(with: fontKey))
        XCTAssertEqual(pane.font, before + 1)
        XCTAssertEqual(WebviewTheme.data(pane).theme["--ko-font-size"], "\(CGFloat(pane.font) * CGFloat(runtime.values.webview.fontScale))px")
        pane.isHidden = true
        pane.releaseWebview()
        session.updateSurface(pane)
        XCTAssertNil(pane.webviewView)
        pane.keyDown(with: interrupt)
        XCTAssertTrue(pane.visualSent.isEmpty)
        pane.isHidden = false
        session.updateSurface(pane)
        XCTAssertEqual(try onPage(pane, read) as? String, "kept")
        let other = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 2), font: 0, surface: value))
        defer { other.dispose() }
        other.attach(client)
        session.updateSurface(other)
        XCTAssertEqual(try onPage(other, read) as? String, "missing")
        XCTAssertNil(pane.surface)
        pane.dispose()
        let replacement = try XCTUnwrap(PaneView(runtime: runtime, pane: pane.pane, font: 0, surface: value))
        defer { replacement.dispose() }
        replacement.attach(client)
        session.updateSurface(replacement)
        XCTAssertEqual(try onPage(replacement, read) as? String, "kept")
        replacement.releaseWebview()
        session.update([], shown: nil, selected: nil, marks: [:])
        session.updateSurface(replacement)
        XCTAssertEqual(try onPage(replacement, read) as? String, "missing")
        _ = try onPage(replacement, write)
        replacement.releaseWebview()
        let secondClient = try connect(dir, hello: KoHello(webview: .show), panes: 2) { _ in }
        session.client = secondClient
        replacement.attach(secondClient)
        session.updateSurface(replacement)
        XCTAssertEqual(try onPage(replacement, read) as? String, "missing")
    }

    func testPlaceholderStartsBlankThenSpins() throws {
        let dir = try server()
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"pages","windows":[{"tree":{"pane":{"new":{"command":{"type":"page","argv":["/bin/sleep","60"]}}}}}]}]}}"#, dir: dir)
        let client = try connect(dir, hello: KoHello(webview: .show)) { _ in }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 1), font: 0, surface: .page(.init(page: .init(path: "/"), serving: false))))
        let view = WebviewPaneView(pane: pane, client: client, dataStore: .nonPersistent())
        defer { view.close(); pane.dispose() }
        let placeholder = try XCTUnwrap(view.subviews.compactMap { $0 as? PagePlaceholder }.first)
        let spinner = try XCTUnwrap(placeholder.subviews.compactMap { $0 as? NSProgressIndicator }.first)
        XCTAssertTrue(spinner.isHidden)
        XCTAssertTrue(placeholder.subviews.compactMap { $0 as? NSTextField }.allSatisfy(\.isHidden))
        XCTAssertTrue(placeholder.subviews.compactMap { $0 as? NSButton }.allSatisfy(\.isHidden))
        wait("the delayed spinner starts") { !spinner.isHidden }
        placeholder.frame = NSRect(x: 0, y: 0, width: 600, height: 400)
        placeholder.layoutSubtreeIfNeeded()
        XCTAssertEqual(spinner.frame.size, NSSize(width: 16, height: 16))
        placeholder.update(.failed("The server closed the connection."), title: "koa", background: Chrome.defaultPaper)
        XCTAssertTrue(spinner.isHidden)
    }

    func testPagesOffCreatesNativePlaceholderWithoutBrowser() throws {
        let dir = try stateDir(), config = dir + "/config.yaml"
        try "app: {webview: {enabled: false}, window: {unfocused_shift: 10}}\n".write(toFile: config, atomically: true, encoding: .utf8)
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config, pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
        let value = KoSchema.Surface.page(.init(page: .init(path: "/"), serving: false))
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 1), font: 0, surface: value))
        defer { pane.dispose() }
        pane.updateSurface(value)
        XCTAssertNil(pane.surface)
        XCTAssertNil(pane.koView)
        XCTAssertNil(pane.webviewView)
        let placeholder = try XCTUnwrap(pane.chromeViews.compactMap { $0 as? PagePlaceholder }.first)
        XCTAssertTrue(pane.inputResponder === placeholder)
        XCTAssertTrue(placeholder.subviews.compactMap { $0 as? NSTextField }.contains { $0.stringValue == "This pane shows a page, and pages are off in Kido's configuration." })
        XCTAssertEqual(placeholder.subviews.compactMap { $0 as? NSButton }.first?.title, "Open Configuration")
        let before = placeholder.layer?.backgroundColor
        pane.shiftedBackground = true
        XCTAssertNotEqual(placeholder.layer?.backgroundColor, before)
        XCTAssertEqual(placeholder.layer?.backgroundColor, pane.paperColor.cgColor)
    }

    private enum Scenario { case failure(DocumentServer.Reply), keys, location }

    private func document(_ scenario: Scenario, pageOnly: Bool = false) throws {
        let failure: DocumentServer.Reply
        switch scenario { case .failure(let reply): failure = reply; case .keys, .location: failure = .success }
        let dir = try stateDir(), socket = dir + "/document.sock"
        let toy = try DocumentServer(path: socket, reply: failure)
        try toy.start()
        defer { toy.stop() }
        if pageOnly {
            _ = try server(at: dir)
            let argv = try String(decoding: JSONEncoder().encode([tools.ko, "webview", "serve", "--socket", socket]), as: UTF8.self)
            try put(#"{"revision":0,"layout":{"sessions":[{"name":"pages","windows":[{"tree":{"pane":{"new":{"command":{"type":"page","argv":\#(argv)}}}}}]}]}}"#, dir: dir)
        } else {
            _ = try serverWithPane("'\(tools.ko)' webview enter; exec '\(tools.ko)' webview serve --socket '\(socket)'", at: dir)
        }
        let client = try connect(dir, hello: KoHello(webview: .show)) { _ in }
        wait("the bridge serves") {
            guard let row = (try? client.model())?.pane(PaneID(number: 1)) else { return false }
            switch row.surface {
            case .terminal(let terminal): return terminal.webview?.serving == true
            case .page(let value): return pageOnly && value.serving
            }
        }
        let board = NSPasteboard(name: .init("webview-error-" + UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 1), font: 0, surface: try XCTUnwrap(client.model().pane(PaneID(number: 1))).surface))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 600, height: 400), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        let content = NSView(frame: NSRect(x: 0, y: 0, width: 600, height: 400))
        window.contentView = content
        defer { window.close() }
        let view: WebviewPaneView
        if case .location = scenario {
            pane.frame = content.bounds
            pane.attach(client)
            content.addSubview(pane)
            pane.updateSurface(.page(.init(page: .init(path: "/initial?at=a%20b"), serving: true)))
            view = try XCTUnwrap(pane.webviewView)
        } else {
            view = WebviewPaneView(pane: pane, client: client, dataStore: .nonPersistent())
            view.frame = content.bounds
            view.autoresizingMask = [.width, .height]
            content.addSubview(view)
        }
        window.orderFront(nil)
        switch scenario { case .location: break; default: view.update(path: "/", serving: true) }
        defer { view.close(); pane.releaseWebview() }
        if case .location = scenario {
            wait("the initial page loads") { !view.browser.isLoading && !view.browser.isHidden }
            XCTAssertEqual(try javascript(view.browser, "return location.pathname + location.search") as? String, "/initial?at=a%20b")
            _ = try javascript(view.browser, "window.kept = 42; history.replaceState(null, '', '/topic?at=c%20d#private')")
            wait("the location reaches the server") {
                guard case .page(let value)? = (try? client.model())?.pane(PaneID(number: 1))?.surface else { return false }
                return value.page.path == "/topic?at=c%20d"
            }
            let requests = toy.requests
            pane.updateSurface(try XCTUnwrap(client.model().pane(PaneID(number: 1))).surface)
            XCTAssertEqual(try javascript(view.browser, "return window.kept") as? Int, 42)
            XCTAssertEqual(toy.requests, requests)
            _ = try javascript(view.browser, "history.pushState(null, '', '/pushed?at=next#private')")
            wait("pushState reaches the server") {
                guard case .page(let value)? = (try? client.model())?.pane(PaneID(number: 1))?.surface else { return false }
                return value.page.path == "/pushed?at=next"
            }
            view.browser.load(URLRequest(url: URL(string: "ko://pane_1/navigated?at=last#private")!))
            wait("navigation reaches the server") {
                guard case .page(let value)? = (try? client.model())?.pane(PaneID(number: 1))?.surface else { return false }
                return !view.browser.isLoading && value.page.path == "/navigated?at=last"
            }
            view.browser.navigationDelegate = nil
            view.browser.loadHTMLString("<p>Blank</p>", baseURL: nil)
            wait("the invalid location finishes") { view.browser.url?.scheme == "about" && !view.browser.isLoading }
            view.browser.navigationDelegate = view
            view.browser.load(URLRequest(url: URL(string: "ko://pane_1/after-blank?ok=yes")!))
            wait("a valid location follows the invalid one") {
                guard case .page(let value)? = (try? client.model())?.pane(PaneID(number: 1))?.surface else { return false }
                return !view.browser.isLoading && value.page.path == "/after-blank?ok=yes"
            }
            let surface = try XCTUnwrap(client.model().pane(PaneID(number: 1))).surface
            pane.releaseWebview()
            pane.updateSurface(surface)
            let recreated = try XCTUnwrap(pane.webviewView)
            XCTAssertFalse(recreated === view)
            wait("the recreated browser loads the stored location") { !recreated.browser.isLoading && !recreated.browser.isHidden }
            XCTAssertEqual(try javascript(recreated.browser, "return location.pathname + location.search") as? String, "/after-blank?ok=yes")
            return
        }
        if case .keys = scenario {
            wait("the page loads") { !view.browser.isLoading && !view.browser.isHidden && window.firstResponder === view.browser }
            _ = try javascript(view.browser, "window.keys = []; addEventListener('keydown', e => { window.keys.push([e.key, e.ctrlKey, e.shiftKey]); e.preventDefault() }, true)")
            for (shift, flags) in [(false, NSEvent.ModifierFlags.control), (true, [.control, .shift])] {
                let event = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0,
                    windowNumber: window.windowNumber, context: nil, characters: shift ? "\u{19}" : "\t", charactersIgnoringModifiers: shift ? "\u{19}" : "\t", isARepeat: false, keyCode: 48))
                window.sendEvent(event)
            }
            wait("the page got both keys") { ((try? self.javascript(view.browser, "return window.keys.length") as? Int) ?? 0) == 2 }
            XCTAssertEqual(try javascript(view.browser, "return JSON.stringify(window.keys)") as? String, #"[["Tab",true,false],["Tab",true,true]]"#)
            XCTAssertTrue(window.firstResponder === view.browser)
            return
        }
        let placeholder = try XCTUnwrap(view.subviews.compactMap { $0 as? PagePlaceholder }.first)
        wait("the failed document shows its native error") { !placeholder.isHidden && placeholder.subviews.compactMap { $0 as? NSTextField }.contains { $0.stringValue.contains(failure == .http ? "502" : "could not") } }
        let message = try XCTUnwrap(placeholder.subviews.compactMap { $0 as? NSTextField }.first { $0.stringValue.contains(failure == .http ? "502" : "could not") })
        XCTAssertGreaterThan(toy.requests, 0)
        XCTAssertTrue(view.browser.isHidden)
        XCTAssertTrue(message.stringValue.contains(failure == .http ? "502" : "could not"), message.stringValue)
        let retry = try XCTUnwrap(placeholder.subviews.compactMap { $0 as? NSButton }.first { $0.title == "Reload" })
        XCTAssertFalse(retry.isHidden)
        toy.reply = .success
        window.makeFirstResponder(retry)
        retry.performClick(nil)
        wait("Retry loads a fresh GET") { toy.requests == 2 && !view.browser.isLoading && !view.browser.isHidden }
        XCTAssertTrue(placeholder.isHidden)
        XCTAssertTrue(retry.isHiddenOrHasHiddenAncestor)
        XCTAssertTrue(window.firstResponder === view.browser)
        XCTAssertEqual(try javascript(view.browser, "return document.body.textContent") as? String, "Ready")
        if failure == .http {
            toy.reply = .http
            XCTAssertEqual(try javascript(view.browser, "return (await fetch(location.href)).status") as? Int, 502)
            XCTAssertTrue(placeholder.isHidden)
            view.browser.evaluateJavaScript("location.reload()", completionHandler: nil)
            wait("a script reload shows its native error") { !placeholder.isHidden && !message.isHidden }
            XCTAssertTrue(message.stringValue.contains("502"), message.stringValue)
            toy.reply = .success
            let beforeRetry = toy.requests
            retry.performClick(nil)
            wait("Retry after script reload") { toy.requests > beforeRetry && !view.browser.isLoading && !view.browser.isHidden }

            window.makeFirstResponder(view)
            view.update(path: "/", serving: false)
            XCTAssertTrue(window.firstResponder === (pageOnly ? view.browser : view))
            view.update(path: "/", serving: true)
            wait("a new serving document takes focus") { !view.browser.isLoading && window.firstResponder === view.browser }

            toy.reply = .held
            if pageOnly { view.browser.load(URLRequest(url: URL(string: "ko://pane_1/held")!)) }
            else { view.update(path: "/held", serving: true) }
            wait("navigation A waits for its response") { toy.heldCount == 1 }
            toy.reply = .http
            if pageOnly { view.browser.load(URLRequest(url: URL(string: "ko://pane_1/failure")!)) }
            else { view.update(path: "/failure", serving: true) }
            wait("navigation B shows its own HTTP error") { !placeholder.isHidden && !message.isHidden && message.stringValue.contains("502") }
            XCTAssertTrue(view.browser.isHidden)
            XCTAssertFalse(retry.isHidden)

            toy.release()
            toy.reply = .held
            if pageOnly { view.browser.load(URLRequest(url: URL(string: "ko://pane_1/focus")!)) }
            else { view.update(path: "/focus", serving: true) }
            wait("the focus test document waits") { toy.heldCount == 1 }
            let elsewhere = NSButton(title: "Elsewhere", target: nil, action: nil)
            content.addSubview(elsewhere)
            window.makeFirstResponder(elsewhere)
            toy.release()
            wait("the document loads without taking focus back") { !view.browser.isLoading && !view.browser.isHidden }
            XCTAssertTrue(window.firstResponder === elsewhere)
            XCTAssertEqual(try javascript(view.browser, "return document.body.textContent") as? String, "Ready")
        }
    }
}
