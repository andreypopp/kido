import AppKit
import GhosttyKit
import KoClient
import KoClientKit
import KoModel
import PromptMarkdown
import XCTest
import SnapshotTesting
import SidebarFeed
import PaneGeometry
@testable import Kido

@MainActor final class PaletteTests: VisualTestCase {
    func testMovePaneRootRow() async throws { try await movePaneScene(.root) }
    func testMovePaneWindowStep() async throws { try await movePaneScene(.move(.window(pane: PaneID(number: 1)))) }
    func testMovePanePlaceStep() async throws { try await movePaneScene(.move(.place(pane: PaneID(number: 1), window: WindowID(number: 2)))) }

    private func movePaneScene(_ mode: PaletteMode, file: StaticString = #filePath, testName: String = #function) async throws {
        NSApp.appearance = NSAppearance(named: .aqua)
        defer { NSApp.appearance = nil }
        let dir = try koServerDir()
        _ = try await KoServer.launch(dir: dir)
        let pane = koPane("printf '\\033]2;make test\\007'; exec /bin/sleep 60")
        let docs = koPane("printf '\\033]2;@docs\\007'; exec /bin/sleep 60")
        try await koPut(dir, #"[{"name":"work","windows":[{"name":"Shell","tree":{"split":"h","children":[\#(pane),\#(pane)]}},{"name":"Docs","tree":\#(docs)},{"name":"Zoomed","tree":{"split":"h","children":[\#(pane),\#(docs)]}}]}]"#)
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let app = AppDelegate(runtime: runtime)
        let owner = try XCTUnwrap(app.open(.local, start: false))
        defer { app.owners.forEach { $0.close() }; app.connections.forEach { $0.close() } }
        owner.connection.testServerDir = dir
        owner.start()
        try await wait("the palette fixture is ready") { owner.testSession?.pane(PaneID(number: 1)) != nil && owner.testModel?.layout.layout.windows.count == 3 }
        let client = try XCTUnwrap(owner.testClient)
        _ = try client.edit(.toggleZoom(.init(pane: PaneID(number: 4))))
        try await wait("the third window is zoomed") { owner.testModel?.layout.layout.window(WindowID(number: 3))?.effectiveZoom != nil }
        let responder = try XCTUnwrap(owner.testSession?.pane(PaneID(number: 1)))
        let entries = PaletteEntry.commands(app.mainMenu(), owner: owner, responder: responder)
        let palette = PaletteView(runtime: runtime, entries: entries)
        palette.rootEntries = { entries }
        palette.moveEntries = { PaletteEntry.moveStep($0, owner: owner) }
        palette.moveNumber = { window in owner.navigation.windows.firstIndex { $0.id == window }.map { $0 + 1 } }
        let panel = PalettePanel(palette: palette, closed: {})
        defer { panel.close() }
        palette.enter(mode)
        for dark in [false, true] {
            if dark {
                let changed = expectation(description: "the palette's dark theme is applied")
                let previous = runtime.onConfigChange
                runtime.onConfigChange = { previous(); palette.themeChanged(); changed.fulfill() }
                NSApp.appearance = NSAppearance(named: .darkAqua)
                await fulfillment(of: [changed], timeout: 20)
                runtime.onConfigChange = previous
            }
            panel.appearance = palette.appearance
            palette.layoutSubtreeIfNeeded()
            checkSnapshot { verifySnapshot(of: palette, as: .pixels, named: dark ? "dark" : "light", record: $0, file: file, testName: testName) }
        }
    }

    @MainActor private final class ThemeFixture {
        let directory: URL
        let conf: URL
        let runtime: GhosttyRuntime
        let app: AppDelegate
        let previous: NSMenu?
        init(text: String = "", path: String? = nil) throws {
            directory = URL(fileURLWithPath: path ?? "/tmp/kt-" + UUID().uuidString.prefix(8))
            conf = directory.appendingPathComponent("config.yaml")
            try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
            try text.write(to: conf, atomically: false, encoding: .utf8)
            runtime = try XCTUnwrap(GhosttyRuntime(configFile: conf.path, pasteboard: NSPasteboard(name: .init("theme-" + UUID().uuidString))))
            app = AppDelegate(runtime: runtime)
            previous = NSApp.mainMenu
            NSApp.mainMenu = app.mainMenu()
        }
        func open() throws -> PalettePanel { app.showThemes(); return try XCTUnwrap(app.palettePanel) }
        func close() {
            app.closePalette()
            app.owners.forEach { $0.close() }
            runtime.pasteboard.releaseGlobally()
            NSApp.mainMenu = previous
            try? FileManager.default.removeItem(at: directory)
        }
    }
    private func themeCommand(_ panel: PalettePanel, _ selector: Selector) throws {
        let editor = try XCTUnwrap(panel.firstResponder as? NSTextView)
        editor.doCommand(by: selector)
    }
    private func themeTable(_ panel: PalettePanel) throws -> PaletteList {
        try XCTUnwrap(panel.palette.subviews.first?.subviews.compactMap { $0 as? NSScrollView }.first?.documentView as? PaletteList)
    }
    private func themeChange(_ runtime: GhosttyRuntime, _ action: () throws -> Void, matches: @escaping () -> Bool, line: UInt = #line) async throws {
        let changed = expectation(description: "theme config change at \(line)")
        let previous = runtime.onConfigChange
        var completed = false
        runtime.onConfigChange = {
            previous()
            if !completed, matches() { completed = true; changed.fulfill() }
        }
        defer { runtime.onConfigChange = previous }
        try action()
        if !completed, matches() { completed = true; changed.fulfill() }
        await fulfillment(of: [changed], timeout: 5)
    }

    func testThemeEventsPreviewSaveAndClose() async throws {
        let fixture = try ThemeFixture()
        defer { fixture.close() }
        let runtime = fixture.runtime, app = fixture.app
        let owner = try XCTUnwrap(app.open(.local, start: false))
        var input: [Data] = []
        let panes = try (0..<2).map { index in
            try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: index), font: 13, input: { input.append($0) }))
        }
        for pane in panes { owner.sidebar.content.addSubview(pane) }
        owner.window.makeFirstResponder(panes[0])
        defer { panes.forEach { $0.dispose(); $0.removeFromSuperview() } }
        let panel = try fixture.open(), palette = panel.palette
        let table = try themeTable(panel)
        let rows = try XCTUnwrap(palette.theme?.rows)
        XCTAssertNil(palette.error)
        XCTAssertEqual(table.selectedRow, 0)
        XCTAssertEqual(runtime.themeOverride, .none)
        let before = runtime.visualThemeApplies
        try await themeChange(runtime, {
            try themeCommand(panel, #selector(NSResponder.moveDown(_:)))
            try themeCommand(panel, #selector(NSResponder.moveDown(_:)))
            try themeCommand(panel, #selector(NSResponder.moveDown(_:)))
        }, matches: { runtime.background == rows[3].background })
        XCTAssertEqual(runtime.visualThemeApplies - before, 1)
        XCTAssertEqual(panes.map(\.paperColor), [runtime.background, runtime.background])
        XCTAssertEqual(owner.window.backgroundColor, runtime.background)
        XCTAssertEqual(palette.appearance?.name, runtime.background.isDark ? .darkAqua : .aqua)
        let selected = table.selectedRow
        let point = table.convert(NSPoint(x: 70, y: table.rect(ofRow: 4).midY), to: nil)
        let hover = try XCTUnwrap(NSEvent.mouseEvent(with: .mouseMoved, location: point, modifierFlags: [], timestamp: 0, windowNumber: panel.windowNumber, context: nil, eventNumber: 1, clickCount: 0, pressure: 0))
        try await themeChange(runtime, { table.mouseMoved(with: hover) }, matches: { runtime.background == rows[4].background })
        XCTAssertEqual(table.selectedRow, selected)
        let exited = try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseExited, location: point, modifierFlags: [], timestamp: 0, windowNumber: panel.windowNumber, context: nil, eventNumber: 2, trackingNumber: 0, userData: nil))
        try await themeChange(runtime, { table.mouseExited(with: exited) }, matches: { runtime.background == rows[selected].background })
        try themeCommand(panel, #selector(NSResponder.insertNewline(_:)))
        XCTAssertEqual(palette.mode, .theme(.save(rows[selected])))
        panel.sendEvent(try key(panel, "ignored"))
        XCTAssertEqual(palette.field.stringValue, "Use for…")
        try themeCommand(panel, #selector(NSResponder.insertTab(_:)))
        try themeCommand(panel, #selector(NSResponder.insertBacktab(_:)))
        try themeCommand(panel, #selector(NSResponder.moveDown(_:)))
        let expected = KoSchema.ThemePair(light: "kido-light", dark: rows[selected].value)
        XCTAssertTrue(try XCTUnwrap(palette.theme).foot(rows[selected]).contains("light: \(expected.light), dark: \(expected.dark)"))
        try themeCommand(panel, #selector(NSResponder.insertNewline(_:)))
        XCTAssertNil(app.palettePanel)
        XCTAssertEqual(AppConfig.pair(try AppConfig.load(fixture.conf.path).theme), expected)
        XCTAssertEqual(runtime.themeOverride, .none)
        XCTAssertTrue(input.isEmpty, "Theme mode must not send keys to a pane")
        try await themeChange(runtime, {}, matches: { runtime.background == rows[0].background })
        for close in 0..<3 {
            let next = try fixture.open()
            let base = runtime.background
            try await themeChange(runtime, { try themeCommand(next, #selector(NSResponder.moveDown(_:))) }, matches: { runtime.background != base })
            try await themeChange(runtime, {
                if close == 0 { try themeCommand(next, #selector(NSResponder.cancelOperation(_:))); XCTAssertEqual(next.palette.mode, .root); app.closePalette() }
                else if close == 1 { XCTAssertTrue(next.performKeyEquivalent(with: try key(next, "p", code: 35, modifiers: .command))) }
                else { app.closePalette(.moved) }
            }, matches: { runtime.background == base })
            XCTAssertEqual(runtime.themeOverride, .none)
        }
    }

    func testThemeMenuShortcutEndsPreview() async throws {
        let fixture = try ThemeFixture()
        defer { fixture.close() }
        fixture.app.togglePalette()
        let root = try XCTUnwrap(fixture.app.palettePanel)
        let rootResult = root.performKeyEquivalent(with: try key(root, "K", code: 40, modifiers: [.command, .shift]))
        XCTAssertEqual(root.palette.mode, .connect)
        fixture.app.closePalette()
        let panel = try fixture.open()
        let row = try XCTUnwrap(panel.palette.theme?.rows[1])
        let base = fixture.runtime.background
        try await themeChange(fixture.runtime, { try themeCommand(panel, #selector(NSResponder.moveDown(_:))) }, matches: { fixture.runtime.background == row.background })
        try await themeChange(fixture.runtime, {
            XCTAssertEqual(panel.performKeyEquivalent(with: try key(panel, "K", code: 40, modifiers: [.command, .shift])), rootResult)
        }, matches: { fixture.runtime.background == base })
        XCTAssertEqual(panel.palette.mode, .connect)
        XCTAssertEqual(fixture.runtime.themeOverride, .none)
        XCTAssertEqual(fixture.runtime.background, base)
    }

    func testThemeUserFilesErrorsAndBack() async throws {
        let fixture = try ThemeFixture(text: "# keep\n")
        defer { fixture.close() }
        let themes = fixture.directory.appendingPathComponent("themes")
        try FileManager.default.createDirectory(at: themes, withIntermediateDirectories: true)
        for name in ["user10", "user2", "kido-light", ".hidden", "bad:name", "\u{7f}hidden", "\u{85}hidden"] {
            try "background = #123456\nforeground = white\n".write(to: themes.appendingPathComponent(name), atomically: false, encoding: .utf8)
        }
        try "invalid-field = huh\n".write(to: themes.appendingPathComponent("broken"), atomically: false, encoding: .utf8)
        try FileManager.default.createSymbolicLink(at: themes.appendingPathComponent("link"), withDestinationURL: themes.appendingPathComponent("user2"))
        try FileManager.default.createDirectory(at: themes.appendingPathComponent("folder"), withIntermediateDirectories: true)
        let panel = try fixture.open(), palette = panel.palette
        let rows = try XCTUnwrap(palette.theme?.rows)
        XCTAssertEqual(Array(rows.prefix(ThemePaths.bundled.count)).map(\.value), ThemePaths.bundled)
        XCTAssertEqual(Array(rows.dropFirst(ThemePaths.bundled.count)).map(\.name), ["broken", "link", "user2", "user10"])
        let broken = try XCTUnwrap(rows.firstIndex { $0.name == "broken" })
        palette.choose(broken)
        XCTAssertEqual(palette.mode, .theme(.pick))
        palette.field.stringValue = "user2"
        palette.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
        let row = try XCTUnwrap(palette.shown.first?.entry.theme)
        fixture.runtime.flushTheme()
        try themeCommand(panel, #selector(NSResponder.insertNewline(_:)))
        try themeCommand(panel, #selector(NSResponder.cancelOperation(_:)))
        XCTAssertEqual(palette.field.stringValue, "user2")
        XCTAssertEqual(palette.selectedEntry?.theme?.value, row.value)
        try themeCommand(panel, #selector(NSResponder.insertNewline(_:)))
        try themeCommand(panel, #selector(NSResponder.moveDown(_:)))
        try themeCommand(panel, #selector(NSResponder.moveDown(_:)))
        XCTAssertEqual(palette.theme?.radio, 2)
        try themeCommand(panel, #selector(NSResponder.insertNewline(_:)))
        XCTAssertEqual(AppConfig.pair(try AppConfig.load(fixture.conf.path).theme), .init(light: row.value, dark: row.value))
        fixture.app.closePalette()
        let readonly = try fixture.open()
        try FileManager.default.setAttributes([.posixPermissions: 0o400], ofItemAtPath: fixture.conf.path)
        readonly.palette.field.stringValue = "user10"
        readonly.palette.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
        try await themeChange(fixture.runtime, { fixture.runtime.flushTheme() }, matches: { fixture.runtime.themeOverride == .preview("user10") })
        try themeCommand(readonly, #selector(NSResponder.insertNewline(_:)))
        try themeCommand(readonly, #selector(NSResponder.insertNewline(_:)))
        XCTAssertNotNil(fixture.app.palettePanel)
        XCTAssertTrue(readonly.palette.error?.lowercased().contains("permission denied") == true)
        let applied = "user10"
        XCTAssertEqual(fixture.runtime.themeOverride, .session(applied))
        readonly.palette.field.stringValue = ""
        readonly.palette.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
        try await themeChange(fixture.runtime, { fixture.runtime.flushTheme() }, matches: { fixture.runtime.background == rows[0].background })
        XCTAssertEqual(fixture.runtime.themeOverride, .preview(rows[0].value))
        try await themeChange(fixture.runtime, {
            try themeCommand(readonly, #selector(NSResponder.cancelOperation(_:)))
        }, matches: { fixture.runtime.background == rows.first { $0.value == applied }?.background })
        XCTAssertEqual(fixture.runtime.themeOverride, .session(applied))
        XCTAssertEqual(fixture.runtime.background, rows.first { $0.value == applied }?.background)
        fixture.app.closePalette()
        try FileManager.default.setAttributes([.posixPermissions: 0o600], ofItemAtPath: fixture.conf.path)
        try await themeChange(fixture.runtime, {
            try "app: {theme: {light: absent, dark: kido-dark}}\n".write(to: fixture.conf, atomically: true, encoding: .utf8)
        }, matches: { fixture.runtime.configError?.path.hasSuffix("/absent") == true })
        let missing = try fixture.open()
        XCTAssertTrue(missing.palette.error?.contains("theme file not found") == true)
        try FileManager.default.removeItem(at: themes.appendingPathComponent("user2"))
        try await themeChange(fixture.runtime, {
            missing.palette.field.stringValue = "user2"
            missing.palette.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
            fixture.runtime.flushTheme()
        }, matches: { missing.palette.shown.first?.entry.theme?.problem == .missing })
        XCTAssertEqual(missing.palette.shown.first?.entry.theme?.problem, .missing)
        try themeCommand(missing, #selector(NSResponder.insertNewline(_:)))
        XCTAssertEqual(missing.palette.mode, .theme(.pick))
        fixture.runtime.flushTheme()
        XCTAssertEqual(fixture.runtime.themeOverride, .none)
    }

    func testThemeSessionOnly() async throws {
        let fixture = try ThemeFixture(text: "# unchanged\n")
        defer { fixture.close() }
        let bytes = try Data(contentsOf: fixture.conf)
        for readonly in [false, true] {
            try FileManager.default.setAttributes([.posixPermissions: readonly ? 0o400 : 0o600], ofItemAtPath: fixture.conf.path)
            let panel = try fixture.open(), palette = panel.palette
            let rows = try XCTUnwrap(palette.theme?.rows)
            try await themeChange(fixture.runtime, {
                for _ in 0..<4 { try themeCommand(panel, #selector(NSResponder.moveDown(_:))) }
            }, matches: { fixture.runtime.background == rows[4].background })
            try themeCommand(panel, #selector(NSResponder.insertNewline(_:)))
            for _ in 0..<3 { try themeCommand(panel, #selector(NSResponder.moveDown(_:))) }
            XCTAssertEqual(palette.theme?.radio, 3)
            XCTAssertTrue(try XCTUnwrap(palette.theme).foot(rows[4]).hasPrefix("applies until quit; "))
            try themeCommand(panel, #selector(NSResponder.insertNewline(_:)))
            XCTAssertNil(fixture.app.palettePanel)
            XCTAssertNil(palette.error)
            XCTAssertEqual(try Data(contentsOf: fixture.conf), bytes)
            XCTAssertEqual(fixture.runtime.themeOverride, .session(rows[4].value))
            XCTAssertEqual(fixture.runtime.background, rows[4].background)
            let next = try fixture.open()
            try await themeChange(fixture.runtime, {
                for _ in 0..<2 { try themeCommand(next, #selector(NSResponder.moveDown(_:))) }
            }, matches: { fixture.runtime.background == rows[2].background })
            try await themeChange(fixture.runtime, {
                try themeCommand(next, #selector(NSResponder.cancelOperation(_:)))
            }, matches: { fixture.runtime.background == rows[4].background })
            XCTAssertEqual(fixture.runtime.themeOverride, .session(rows[4].value))
            fixture.app.closePalette()
        }
    }

    func testThemeUnlistedAndSaveRevalidation() async throws {
        let external = URL(fileURLWithPath: "/tmp/kt-external-" + UUID().uuidString)
        try "background = blue\nforeground = white\n".write(to: external, atomically: false, encoding: .utf8)
        defer { try? FileManager.default.removeItem(at: external) }
        let text = "app: {theme: absent}\n"
        let fixture = try ThemeFixture(text: text)
        defer { fixture.close() }
        let themes = fixture.directory.appendingPathComponent("themes")
        try FileManager.default.createDirectory(at: themes, withIntermediateDirectories: true)
        let file = themes.appendingPathComponent("gone")
        try "background = red\n".write(to: file, atomically: false, encoding: .utf8)
        let panel = try fixture.open(), palette = panel.palette
        XCTAssertNotNil(palette.error)
        XCTAssertTrue(palette.shown.allSatisfy { $0.entry.shortcut.isEmpty })
        palette.field.stringValue = "gone"
        palette.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
        try themeCommand(panel, #selector(NSResponder.insertNewline(_:)))
        guard case .theme(.save) = palette.mode else { return XCTFail("Expected save step") }
        try FileManager.default.removeItem(at: file)
        try themeCommand(panel, #selector(NSResponder.insertNewline(_:)))
        XCTAssertEqual(palette.mode, .theme(.pick))
        XCTAssertEqual(palette.shown.first?.entry.theme?.problem, .missing)
        XCTAssertEqual(try String(contentsOf: fixture.conf, encoding: .utf8), text)
        fixture.runtime.flushTheme()
        XCTAssertEqual(fixture.runtime.themeOverride, .none)
    }

    func testThemeLivePanes() async throws {
        let fixture = try ThemeFixture()
        defer { fixture.close() }
        let owner = try XCTUnwrap(fixture.app.open(.local, start: false))
        let directory = try koServerDir()
        _ = try await KoServer.launch(dir: directory)
        try await koPut(directory, #"[{"name":"main","windows":[{"name":"w","tree":{"split":"h","children":[\#(koPane()),\#(koPane())]}}]}]"#)
        addTeardownBlock { @MainActor in owner.close() }
        owner.connection.testServerDir = directory
        let ready = expectation(description: "two live panes")
        var completed = false
        let menuChanged = owner.menuChanged
        let check = {
            if !completed, owner.stressState.2?.windows.values.flatMap(\.displayedPanes).count == 2 { completed = true; ready.fulfill() }
        }
        owner.menuChanged = { menuChanged(); check() }
        owner.snapshotReceived = check
        owner.start()
        await fulfillment(of: [ready], timeout: 10)
        let panes = try XCTUnwrap(owner.stressState.2).windows.values.flatMap(\.displayedPanes)
        XCTAssertEqual(panes.count, 2)
        let panel = try fixture.open()
        let row = try XCTUnwrap(panel.palette.theme?.rows[2])
        try await themeChange(fixture.runtime, {
            try themeCommand(panel, #selector(NSResponder.moveDown(_:)))
            try themeCommand(panel, #selector(NSResponder.moveDown(_:)))
        }, matches: { fixture.runtime.background == row.background })
        XCTAssertEqual(panes.map(\.paperColor), panes.map { $0.shiftedBackground ? fixture.runtime.unfocusedPaper : fixture.runtime.background })
        XCTAssertEqual(owner.window.backgroundColor, fixture.runtime.chromeTheme.paper)
    }

    func testThemeClickExternalReloadAndNoWrite() async throws {
        let fixture = try ThemeFixture()
        defer { fixture.close() }
        let menu = try XCTUnwrap(NSApp.mainMenu?.items.first { $0.title == "View" }?.submenu?.items.first { $0.action == #selector(AppDelegate.showThemes) })
        XCTAssertEqual(menu.keyEquivalent, "")
        fixture.app.togglePalette()
        XCTAssertTrue(fixture.app.palettePanel?.palette.shown.contains { $0.entry.title == menu.title } == true)
        fixture.app.closePalette()
        let panel = try fixture.open(), table = try themeTable(panel)
        func click(_ row: Int) throws {
            let point = table.convert(NSPoint(x: 70, y: table.rect(ofRow: row).midY), to: nil)
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: point, modifierFlags: [], timestamp: 0, windowNumber: panel.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
            table.mouseDown(with: event)
        }
        let rows = try XCTUnwrap(panel.palette.theme?.rows)
        try click(2)
        XCTAssertEqual(panel.palette.mode, .theme(.save(rows[2])))
        try click(2)
        let both = KoSchema.ThemePair(light: rows[2].value, dark: rows[2].value)
        XCTAssertEqual(AppConfig.pair(try AppConfig.load(fixture.conf.path).theme), both)
        try await themeChange(fixture.runtime, {}, matches: { fixture.runtime.background == rows[2].background })
        let next = try fixture.open()
        try await themeChange(fixture.runtime, { try themeCommand(next, #selector(NSResponder.moveDown(_:))) }, matches: { fixture.runtime.background == rows[3].background })
        let filePair = KoSchema.ThemePair(light: rows[0].value, dark: rows[1].value)
        let scheduled = fixture.runtime.visualReloadsScheduled
        try await themeChange(fixture.runtime, { try AppConfig.setTheme(fixture.conf.path, filePair) }, matches: { fixture.runtime.background == rows[3].background && fixture.runtime.visualReloadsScheduled > scheduled })
        XCTAssertEqual(next.palette.theme?.pair, both, "marks are a snapshot of the file at entry")
        next.palette.field.stringValue = "no-such-theme"
        next.palette.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
        XCTAssertTrue(next.palette.shown.isEmpty)
        XCTAssertEqual(fixture.runtime.themeOverride, .preview(rows[3].value))
        try await themeChange(fixture.runtime, { fixture.app.closePalette() }, matches: { fixture.runtime.background == rows[0].background })
        let unchanged = try fixture.open()
        let attrs = try FileManager.default.attributesOfItem(atPath: fixture.conf.path)
        try themeCommand(unchanged, #selector(NSResponder.insertNewline(_:)))
        try themeCommand(unchanged, #selector(NSResponder.insertNewline(_:)))
        XCTAssertNil(fixture.app.palettePanel)
        XCTAssertEqual(fixture.runtime.themeOverride, .none)
        XCTAssertEqual(try FileManager.default.attributesOfItem(atPath: fixture.conf.path)[.systemFileNumber] as? NSNumber, attrs[.systemFileNumber] as? NSNumber)
    }

    func testThemeSnapshots() async throws {
        let home = try XCTUnwrap(ProcessInfo.processInfo.environment["HOME"])
        let expected = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("build/bundle/visual/home").path
        guard home == expected else { throw XCTSkip("Theme snapshots need the private visual-test HOME") }
        for dark in [false, true] {
            NSApp.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
            for state in ["theme", "theme-filtered", "theme-preview", "theme-save", "theme-save-session", "theme-err-write", "theme-err-file"] {
                let name = dark ? "solarized-dark" : "solarized-light"
                let resource = Bundle.main.resourceURL!.appendingPathComponent("ghostty/themes/" + name)
                let broken = state == "theme-err-file"
                let contents = broken ? try Data(contentsOf: resource) : nil
                if broken { try FileManager.default.removeItem(at: resource) }
                defer { if let contents { try? contents.write(to: resource) } }
                let pair = KoSchema.ThemePair(light: dark ? "kido-light" : name, dark: dark ? name : "kido-dark")
                let fixture = try ThemeFixture(text: broken ? themeYAML(pair) : "", path: home + "/.config/ko")
                defer { fixture.close() }
                let panel = try fixture.open(), palette = panel.palette
                let initial = try XCTUnwrap(palette.theme?.rows[dark ? 1 : 0])
                try await themeChange(fixture.runtime, {}, matches: { fixture.runtime.background == initial.background })
                if state == "theme-filtered" {
                    panel.sendEvent(try key(panel, "sol"))
                } else if ["theme-preview", "theme-save", "theme-save-session", "theme-err-write"].contains(state) {
                    let row = dark ? 5 : 4
                    let wanted = try XCTUnwrap(palette.theme?.rows[row])
                    try await themeChange(fixture.runtime, {
                        let table = try themeTable(panel)
                        let moves = (row - table.selectedRow + palette.shown.count) % palette.shown.count
                        for _ in 0..<moves { try themeCommand(panel, #selector(NSResponder.moveDown(_:))) }
                    }, matches: { fixture.runtime.background == wanted.background })
                    if state != "theme-preview" { try themeCommand(panel, #selector(NSResponder.insertNewline(_:))) }
                    if state == "theme-save-session" {
                        for _ in 0..<3 { try themeCommand(panel, #selector(NSResponder.moveDown(_:))) }
                        func redraw(_ view: NSView) {
                            view.needsDisplay = true
                            view.subviews.forEach(redraw)
                        }
                        redraw(palette)
                    }
                    if state == "theme-err-write" {
                        try FileManager.default.setAttributes([.posixPermissions: 0o400], ofItemAtPath: fixture.conf.path)
                        try themeCommand(panel, #selector(NSResponder.insertNewline(_:)))
                    }
                }
                if state == "theme-filtered" { fixture.runtime.flushTheme() }
                try await drain(fixture.runtime)
                image(palette, "\(dark && state != "theme-filtered" ? "dark" : "light")-\(state)")
            }
        }
    }

    private func image(_ palette: PaletteView, _ name: String) {
        palette.layoutSubtreeIfNeeded()
        let record = ProcessInfo.processInfo.environment["KIDO_VISUAL_RECORD"] == "1"
        if let failure = verifySnapshot(of: palette, as: .pixels, named: name, record: record, testName: "palette"),
           !record || !failure.hasPrefix("Record mode is on.") { XCTFail(failure) }
    }

    @MainActor private final class PromptProbe {
        var recorded: [WindowOwner.PromptRequest] = []
        var candidates: [KoSchema.Candidate] = []
        var reply: Result<WindowOwner.PromptReply, Error>?
        var sends: [WindowOwner.PromptRequest] { recorded.filter { if case .send = $0 { true } else { false } } }
        func install(_ owner: WindowOwner) {
            owner.testPrompt = { [self] request, done in
                recorded.append(request)
                switch request {
                case .resolve: done(.success(.candidates(candidates)))
                case .send: if let reply { done(reply) }
                }
            }
        }
    }

    @MainActor private final class PromptFixture {
        let runtime: GhosttyRuntime
        let app: AppDelegate
        let owner: WindowOwner
        let probe = PromptProbe()
        private let previousMenu: NSMenu?
        let snapshot: Snapshot
        var source: PromptSource
        init(_ test: VisualTestCase, configFile: String? = nil) throws {
            previousMenu = NSApp.mainMenu
            runtime = try XCTUnwrap(GhosttyRuntime(configFile: configFile, pasteboard: NSPasteboard(name: .init("prompt-" + UUID().uuidString))))
            app = AppDelegate(runtime: runtime)
            owner = try XCTUnwrap(app.open(.local, start: false))
            snapshot = sidebarFixture()
            owner.testReceiveDirectoryAndWindow(snapshot)
            let session = try XCTUnwrap(snapshot.sessions.first)
            source = PromptSource(owner: owner, connection: owner.connection, instance: snapshot.serverInstance, session: session.id, window: WindowID(number: 0), pane: PaneID(number: 0), windowName: "app")
            probe.candidates = [
                KoSchema.Candidate(session: session.id, target: .init(pane: PaneID(number: 0), record: ""), title: "near", window: source.window),
                KoSchema.Candidate(session: session.id, target: .init(pane: PaneID(number: 502), record: ""), title: "far", window: WindowID(number: 2)),
            ]
            probe.install(owner)
            NSApp.mainMenu = app.mainMenu()
        }
        // A private server whose one session has a window of the given panes, for the owner to start.
        func startServer(_ test: VisualTestCase, _ panes: [String]) async throws -> String {
            let dir = try test.koServerDir()
            _ = try await KoServer.launch(dir: dir)
            let tree = panes.count == 1 ? panes[0] : #"{"split":"h","children":[\#(panes.joined(separator: ","))]}"#
            try await test.koPut(dir, #"[{"name":"main","windows":[{"name":"w","tree":\#(tree)}]}]"#)
            owner.connection.testServerDir = dir
            owner.connection.start()
            test.addTeardownBlock { @MainActor [owner] in owner.close() }
            return dir
        }

        // The core's answer to a request, past the probe.
        func real(_ request: WindowOwner.PromptRequest, _ done: @escaping @MainActor (Result<WindowOwner.PromptReply, Error>) -> Void) {
            let hook = owner.testPrompt
            owner.testPrompt = nil
            owner.prompt(request, done: done)
            owner.testPrompt = hook
        }
        func open(_ selection: String? = nil) throws -> PalettePrompt {
            var source = source
            source.quote = selection
            app.togglePalette()
            app.palettePanel?.palette.enter(.prompt(source))
            return try XCTUnwrap(app.palettePanel?.palette.prompt)
        }
        func close() { app.closePalette(); owner.close(); runtime.pasteboard.releaseGlobally(); NSApp.mainMenu = previousMenu }
    }

    func testPaletteSnapshots() async throws {
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("palette-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        let previous = NSApp.mainMenu
        defer { NSApp.mainMenu = previous }
        for (theme, background, foreground) in [("light", "fff9ec", "424242"), ("dark", "171717", "c9c9c9")] {
            try configYAML(at: config, background: background, foreground: foreground).write(to: config, atomically: true, encoding: .utf8)
            let board = NSPasteboard(name: .init("palette-" + UUID().uuidString))
            defer { board.releaseGlobally() }
            let runtime = try XCTUnwrap(GhosttyRuntime(configFile: config.path, pasteboard: board))
            let suite = "palette-" + UUID().uuidString
            let preferences = try XCTUnwrap(UserDefaults(suiteName: suite))
            defer { preferences.removePersistentDomain(forName: suite) }
            var recent = RecentHosts()
            let now = Date()
            recent.add(.remote("devbox-old"), at: now.addingTimeInterval(-21 * 86400))
            recent.add(.remote("dev@buildbox"), at: now.addingTimeInterval(-86400))
            recent.add(.remote("devbox"), at: now.addingTimeInterval(-7200))
            preferences.set(try JSONEncoder().encode(recent), forKey: "recentHosts")
            let app = AppDelegate(runtime: runtime, routes: WindowRoutes(preferences: preferences))
            let owner = try XCTUnwrap(app.open(.local, start: false))
            owner.window.setFrame(NSRect(origin: owner.window.frame.origin, size: NSSize(width: 1100, height: 740)), display: false)
            let remote = try XCTUnwrap(app.open(.remote("devbox"), start: false))
            defer { app.closePalette(); owner.close(); remote.close() }
            let initialSnapshot = sidebarFixture { snapshot in
                snapshot.mapItems { if $0.pane.label == "pi-ui" { $0.fixtureLifecycle = piLifecycle(.waiting(.init()), session: "session-905"); $0.pane.mark = .waiting } }
                snapshot.sessions = [snapshot.sessions[0]]
            }
            owner.testReceiveDirectoryAndWindow(initialSnapshot)
            owner.sidebar.focusSidebar(nil)
            NSApp.mainMenu = app.mainMenu()
            // AppKit does not add its automatic full-screen item to an unordered test window's menu.
            let view = try XCTUnwrap(NSApp.mainMenu?.items.first { $0.title == "View" }?.submenu)
            view.autoenablesItems = false
            let fullScreen = view.addItem(withTitle: "Enter Full Screen", action: #selector(NSWindow.toggleFullScreen(_:)), keyEquivalent: "f")
            fullScreen.keyEquivalentModifierMask = [.command, .control]
            fullScreen.target = owner.window
            app.togglePalette()
            let panel = try XCTUnwrap(app.palettePanel)
            let palette = panel.palette
            func query(_ text: String) {
                palette.field.stringValue = text
                palette.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
                (palette.field.currentEditor() as? NSTextView)?.setSelectedRange(NSRange(location: text.utf16.count, length: 0))
            }
            image(palette, "\(theme)-root")
            query("kapp"); image(palette, "\(theme)-filtered")
            query("kido"); image(palette, "\(theme)-match-run")
            query("ren"); image(palette, "\(theme)-filtered2")
            query("zzqq"); image(palette, "\(theme)-nomatch")
            palette.enter(.connect); image(palette, "\(theme)-connect")
            query("dev"); image(palette, "\(theme)-connect-typing")
            query("me@dev box")
            palette.choose(0)
            XCTAssertNotNil(palette.error)
            image(palette, "\(theme)-connect-invalid")
            app.routes.clearRecent()
            palette.enter(.root); palette.enter(.connect)
            image(palette, "\(theme)-connect-none")
            let session = try XCTUnwrap(owner.snapshot?.sessions.first)
            palette.enter(.sessionName(.create(owner, try XCTUnwrap(owner.snapshot).serverInstance))); image(palette, "\(theme)-new-session")
            palette.sessionName(""); image(palette, "\(theme)-new-session-error")
            palette.enter(.sessionName(.rename(.init(place: owner.connection.id, instance: try XCTUnwrap(owner.snapshot).serverInstance, session: session.id), original: session.name))); image(palette, "\(theme)-rename")
            owner.testReceiveDirectoryAndWindow(sidebarFixture())
            query("visa"); palette.sessionName("visa"); image(palette, "\(theme)-rename-error")
            query("umbrella"); palette.sessionName("umbrella"); image(palette, "\(theme)-rename-error2")
            app.routes.connect(.remote("devbox-old"))
            app.routes.connect(.remote("dev@buildbox"))
            app.routes.connect(.remote("devbox"))
            owner.testReceiveDirectoryAndWindow(initialSnapshot)
            palette.enter(.root)
            query("")
            let selectedAgent = try XCTUnwrap(palette.shown.firstIndex { $0.entry.title == "@kido-app" })
            for _ in 0..<selectedAgent { _ = palette.control(palette.field, textView: NSTextView(), doCommandBy: #selector(NSResponder.moveDown(_:))) }
            image(palette, "\(theme)-root-agent")
            let probe = PromptProbe()
            let near = KoSchema.Candidate(session: session.id, target: .init(pane: PaneID(number: 0), record: ""), title: "kido-app", window: WindowID(number: 0))
            probe.candidates = [near,
                KoSchema.Candidate(session: session.id, target: .init(pane: PaneID(number: 3), record: ""), title: "sidebar-mockup", window: WindowID(number: 2)),
                KoSchema.Candidate(session: session.id, target: .init(pane: PaneID(number: 4), record: ""), title: "pi-ui", window: WindowID(number: 3))]
            probe.install(owner)
            let source = PromptSource(owner: owner, connection: owner.connection, instance: try XCTUnwrap(owner.snapshot).serverInstance, session: session.id, window: try XCTUnwrap(near.window), pane: PaneID(number: 0), windowName: "app")
            let typed = "Look at the failing e2e test in the build log.\nIt reports failed where completed is expected.\nFind the cause and propose a fix."
            let q1 = "--- FAIL: TestRunChildOutcome (2.03s)\n    run_test.go:88: outcome = \"failed\", want \"completed\""
            let q2 = "M lib/run.ml\nM lib/reap.ml"
            for state in ["prompt", "prompt-typing", "prompt-quote", "prompt-markdown", "prompt-twoquotes", "prompt-picker", "prompt-draft", "prompt-sending", "prompt-refused", "prompt-unknown", "prompt-invalid", "prompt-paneclosed"] {
                palette.enter(.root)
                owner.connection.testPromptDrafts = [:]
                var source = source
                if state == "prompt-quote" { source.quote = q1 }
                if state == "prompt-draft" { owner.connection.testPromptDrafts[PromptDraft.Key(instance: source.instance, target: near.target)] = PromptDraft(text: typed) }
                palette.enter(.prompt(source))
                let prompt = try XCTUnwrap(palette.prompt)
                XCTAssertNotNil(prompt.target, "the first visible prompt already has its resolved target")
                if state == "prompt-markdown" {
                    prompt.type("# Failing e2e\nThe run outcome is **failed** where `completed` is expected, see `run_test.go:88`.\nIs `Run.effective_outcome` reading a *stale* pane?\n\n" + q1.components(separatedBy: "\n").map { "> " + $0 }.joined(separator: "\n"))
                } else if state == "prompt-twoquotes" {
                    let beforeCaret = "Both of these look related.\n\n" + q1.components(separatedBy: "\n").map { "> " + $0 }.joined(separator: "\n") + "\n\n"
                    prompt.type(beforeCaret + "\n" + q2.components(separatedBy: "\n").map { "> " + $0 }.joined(separator: "\n"))
                    prompt.textView.setSelectedRange(NSRange(location: beforeCaret.utf16.count, length: 0))
                    prompt.scroll.contentView.scroll(to: .zero)
                    prompt.scroll.reflectScrolledClipView(prompt.scroll.contentView)
                } else if !["prompt", "prompt-quote", "prompt-draft", "prompt-paneclosed"].contains(state) { prompt.type(typed) }
                switch state {
                case "prompt-picker": panel.makeFirstResponder(prompt.targetButton)
                case "prompt-sending": probe.reply = nil; prompt.sendComposed()
                case "prompt-refused": probe.reply = .failure(KoError(code: KO_ERR_REFUSED, detail: "Inbox refused the prompt: agent is busy with an external editor.")); prompt.sendComposed()
                case "prompt-unknown": probe.reply = .failure(KoError(code: KO_ERR_UNKNOWN, detail: "Socket closed while sending.")); prompt.sendComposed()
                case "prompt-invalid": probe.reply = .failure(KoError(code: KO_ERR_INVALID, detail: "@kido-app is no longer an agent. Choose another target.")); prompt.sendComposed()
                case "prompt-paneclosed": prompt.sourceChanged(gone: true)
                default: break
                }
                image(palette, "\(theme)-\(state)")
            }
            app.closePalette()
            owner.close()
            remote.close()
            app.routes.connect(.remote("devbox-old"))
            app.routes.connect(.remote("dev@buildbox"))
            app.routes.connect(.remote("devbox"))
            app.togglePalette()
            let noWindow = try XCTUnwrap(app.palettePanel)
            XCTAssertEqual(noWindow.palette.shown.compactMap { row -> String? in
                if case .command = row.entry.id { row.entry.title } else { nil }
            }, ["New Session", "Connect to Local Host", "Connect to Remote Host…", "Pair Server…",
                "Show Windows from the Current Session", "Show Windows from the Current Location", "Show All Windows", "Theme…",
                "Start Voice Chat", "Add OpenAI Key…"])
            image(noWindow.palette, "\(theme)-nowindow")
        }
    }

    func testPromptRecordTargets() throws {
        let config = FileManager.default.temporaryDirectory.appendingPathComponent("prompt-records-\(UUID().uuidString).yaml")
        defer { try? FileManager.default.removeItem(at: config) }
        for (theme, background, foreground) in [("light", "fff9ec", "424242"), ("dark", "171717", "c9c9c9")] {
            try configYAML(at: config, background: background, foreground: foreground).write(to: config, atomically: true, encoding: .utf8)
            let fixture = try PromptFixture(self, configFile: config.path)
            defer { fixture.close() }
            let root = fixture.probe.candidates[0]
            let child = KoSchema.Candidate(session: root.session, target: .init(pane: root.target.pane, record: "agents/reviewer"), title: "reviewer", window: root.window)
            let nested = KoSchema.Candidate(session: root.session, target: .init(pane: root.target.pane, record: "agents/reviewer/agents/impl"), title: "impl", window: root.window)
            fixture.probe.candidates = [root, child, nested, fixture.probe.candidates[1]]
            fixture.source.preselect = .init(pane: root.target.pane, record: "agents/reviewer/jobs/j1")
            let prompt = try fixture.open()
            let palette = try XCTUnwrap(fixture.app.palettePanel?.palette)
            XCTAssertEqual(prompt.target, child)
            XCTAssertEqual(prompt.targetButton.label.string, "Prompt @reviewer in @near, this window")
            let items = try XCTUnwrap(prompt.targetButton.menu?.items)
            XCTAssertEqual(items[2].title, "@reviewer")
            XCTAssertEqual(items[2].indentationLevel, 1)
            XCTAssertEqual(items[3].title, "@impl")
            XCTAssertEqual(items[3].indentationLevel, 2)
            XCTAssertEqual(items[2].state, .on)
            fixture.app.palettePanel?.makeFirstResponder(prompt.targetButton)
            image(palette, "\(theme)-subagent-picker")
            prompt.type("Review the failing test.")
            image(palette, "\(theme)-job-owner")
            fixture.app.closePalette()
            XCTAssertEqual(fixture.owner.connection.testPromptDrafts[PromptDraft.Key(instance: fixture.source.instance, target: child.target)]?.text, "Review the failing test.")
            XCTAssertNil(fixture.owner.connection.testPromptDrafts[PromptDraft.Key(instance: fixture.source.instance, target: root.target)])
            let restored = try fixture.open()
            XCTAssertEqual(restored.target, child)
            XCTAssertEqual(restored.textView.string, "Review the failing test.")
            image(try XCTUnwrap(fixture.app.palettePanel?.palette), "\(theme)-subagent-draft")
            fixture.probe.reply = .failure(KoError(code: KO_ERR_INVALID, detail: "record agents/reviewer of pane_0 accepts no prompt"))
            restored.sendComposed()
            XCTAssertEqual(restored.status.stringValue, "@reviewer is no longer running. Choose another agent.")
            image(try XCTUnwrap(fixture.app.palettePanel?.palette), "\(theme)-subagent-invalid")
            restored.type(" Retry")
            fixture.probe.reply = .failure(KoError(code: KO_ERR_NO_SERVER, detail: "Server is not connected"))
            restored.sendComposed()
            XCTAssertEqual(restored.status.stringValue, "Server is not connected")
        }
    }

    func testPromptDraftsPickerQuotesAndKeys() throws {
        let fixture = try PromptFixture(self)
        let (app, owner, probe, snapshot) = (fixture.app, fixture.owner, fixture.probe, fixture.snapshot)
        let a = probe.candidates[0], b = probe.candidates[1]
        probe.candidates = [b, a]
        defer { fixture.close() }
        var prompt = try fixture.open()
        XCTAssertEqual(prompt.target, a, "the closest agent is chosen before the first session candidate")
        XCTAssertEqual(probe.recorded.first, .resolve(from: fixture.source.pane))
        XCTAssertEqual(prompt.targetButton.menu?.items.map(\.title), ["This window", "@near  this window", "Session main", "@far  window window_2"])
        XCTAssertEqual(prompt.targetButton.menu?.items[1].state, .on)
        prompt.type("Explain")
        let initialHeight = try XCTUnwrap(app.palettePanel).frame.height
        let top = try XCTUnwrap(app.palettePanel).frame.maxY
        let panel = try XCTUnwrap(app.palettePanel)
        try sendKey(panel, "\r", code: 36, modifiers: .shift)
        XCTAssertEqual(prompt.textView.string, "Explain\n")
        prompt.type("two\nthree\nfour\nfive\nsix")
        XCTAssertEqual(panel.frame.height - initialHeight, 5 * 18, accuracy: 0.5)
        XCTAssertEqual(panel.frame.maxY, top, accuracy: 0.5)
        prompt.type("\nseven")
        XCTAssertEqual(panel.frame.height - initialHeight, 5 * 18, accuracy: 0.5)
        XCTAssertTrue(prompt.scroll.hasVerticalScroller)
        try sendKey(panel, "\t", code: 48)
        XCTAssertTrue(panel.firstResponder === prompt.targetButton)
        try sendKey(panel, String(UnicodeScalar(NSRightArrowFunctionKey)!), code: 124)
        XCTAssertEqual(prompt.target, b)
        XCTAssertTrue(owner.connection.testPromptDrafts.isEmpty, "without B's draft the text transfers, not duplicates")
        try sendKey(panel, String(UnicodeScalar(NSLeftArrowFunctionKey)!), code: 123)
        XCTAssertEqual(prompt.target, a)
        try sendKey(panel, "\u{19}", code: 48, modifiers: .shift)
        XCTAssertTrue(panel.firstResponder === prompt.textView)
        try sendKey(panel, String(UnicodeScalar(NSUpArrowFunctionKey)!), code: 126)
        XCTAssertEqual(prompt.target, a, "Up moves the caret, not the target")
        XCTAssertLessThan(prompt.textView.selectedRange().location, prompt.textView.string.utf16.count)
        try sendKey(panel, "\u{19}", code: 48, modifiers: .shift)
        XCTAssertTrue(panel.firstResponder === prompt.send)
        try sendKey(panel, "\t", code: 48)
        XCTAssertTrue(panel.firstResponder === prompt.textView)
        try sendKey(panel, "\t", code: 48)
        XCTAssertTrue(panel.firstResponder === prompt.targetButton)
        try sendKey(panel, "\t", code: 48)
        XCTAssertTrue(panel.firstResponder === prompt.send)
        try sendKey(panel, "\u{19}", code: 48, modifiers: .shift)
        XCTAssertTrue(panel.firstResponder === prompt.targetButton, "Shift-Tab from Send must focus the picker")
        let text = prompt.textView.string
        try sendKey(panel, "\u{1b}", code: 53)
        XCTAssertNil(app.palettePanel)
        prompt = try fixture.open("second")
        let once = appendQuote(to: text, selection: "second").text
        XCTAssertEqual(prompt.textView.string, once)
        app.closePalette(.moved)
        prompt = try fixture.open("second")
        let twice = appendQuote(to: once, selection: "second").text
        XCTAssertEqual(prompt.textView.string, twice, "each new selection appends, including duplicates")
        app.closePalette()
        prompt = try fixture.open()
        XCTAssertEqual(prompt.textView.string, twice)
        let keyB = PromptDraft.Key(instance: snapshot.serverInstance, target: b.target)
        owner.connection.testPromptDrafts[keyB] = PromptDraft(text: "B's saved text\n\n> B quote")
        prompt.chooseTarget(0)
        XCTAssertEqual(prompt.textView.string, "B's saved text\n\n> B quote")
        XCTAssertEqual(owner.connection.testPromptDrafts.count, 2)
        prompt.chooseTarget(1)
        XCTAssertEqual(prompt.textView.string, twice)
        probe.reply = .success(.sent)
        let sending = try XCTUnwrap(app.palettePanel)
        try sendKey(sending, "\r", code: 36)
        XCTAssertEqual(probe.sends.last, .send(from: fixture.source.pane, to: a.target, text: twice))
        XCTAssertNil(app.palettePanel)
        XCTAssertNil(owner.connection.testPromptDrafts[PromptDraft.Key(instance: snapshot.serverInstance, target: a.target)])
    }

    func testPromptFailuresNoCandidateAndSourceClosed() throws {
        let fixture = try PromptFixture(self)
        let (app, owner, probe) = (fixture.app, fixture.owner, fixture.probe)
        let board = fixture.runtime.pasteboard
        let a = probe.candidates[0]
        defer { fixture.close() }
        var prompt = try fixture.open()
        prompt.type("Explain")
        probe.reply = .failure(KoError(code: KO_ERR_REFUSED, detail: "Busy"))
        prompt.sendComposed()
        XCTAssertEqual(prompt.status.stringValue, "Busy")
        XCTAssertFalse(prompt.retry.isHidden)
        prompt.retry.performClick(nil)
        XCTAssertEqual(probe.sends.count, 2, "Retry sends again after a refusal")
        probe.reply = .failure(KoError(code: KO_ERR_INVALID, detail: "Gone"))
        prompt.sendComposed()
        XCTAssertEqual(prompt.status.stringValue, "Gone")
        XCTAssertTrue(prompt.targetButton.isEnabled)
        prompt.chooseTarget(1)
        XCTAssertEqual(prompt.status.stringValue, "")
        XCTAssertTrue(prompt.send.isEnabled)
        probe.reply = .failure(KoError(code: KO_ERR_UNKNOWN, detail: "Socket closed."))
        prompt.sendComposed()
        XCTAssertFalse(prompt.textView.isEditable)
        XCTAssertTrue(prompt.send.isHidden)
        XCTAssertEqual(prompt.status.stringValue, "Socket closed. It may have arrived; not resent.")
        let sent = probe.sends.count
        prompt.newline(shift: false)
        XCTAssertEqual(probe.sends.count, sent)
        prompt.copyPrompt.performClick(nil)
        XCTAssertEqual(board.string(forType: .string), "Explain")
        app.closePalette()
        prompt = try fixture.open()
        prompt.chooseTarget(1)
        XCTAssertEqual(prompt.textView.string, "Explain", "unknown delivery keeps the target's draft")
        prompt.sourceChanged(gone: true)
        XCTAssertEqual(prompt.status.stringValue, "Source pane closed; agents resolved earlier stay available.")
        prompt.chooseTarget(0)
        XCTAssertTrue(prompt.targetButton.label.string.contains("in window app (pane closed)"))
        probe.reply = .failure(KoError(code: KO_ERR_INVALID, detail: "Gone"))
        prompt.sendComposed()
        XCTAssertEqual(probe.sends.last, .send(from: a.target.pane, to: a.target, text: "Explain"))
        app.closePalette()
        owner.connection.testPromptDrafts = [:]
        probe.candidates = []
        prompt = try fixture.open()
        XCTAssertEqual(prompt.targetButton.label.string, "No agent in this window or session")
        XCTAssertFalse(prompt.targetButton.isEnabled)
        XCTAssertFalse(prompt.textView.isEditable)
        XCTAssertFalse(prompt.send.isEnabled)
        let panel = try XCTUnwrap(app.palettePanel)
        try sendKey(panel, "\u{1b}", code: 53)
        XCTAssertNil(app.palettePanel)
        XCTAssertTrue(owner.connection.testPromptDrafts.isEmpty)
        probe.candidates = [a]
        prompt = try fixture.open()
        prompt.type("late")
        var late: (@MainActor (Result<WindowOwner.PromptReply, Error>) -> Void)?
        owner.testPrompt = { _, done in late = done }
        prompt.sendComposed()
        let savedPanel = try XCTUnwrap(app.palettePanel)
        savedPanel.palette.enter(.connect)
        late?(.success(.sent))
        XCTAssertTrue(app.palettePanel === savedPanel, "a late delivery cannot close another mode")
        XCTAssertEqual(savedPanel.palette.mode, .connect)
        XCTAssertEqual(owner.connection.testPromptDrafts[prompt.key!]?.text, "late", "a late reply cannot clear the kept draft")
    }

    func testPromptQuoteReachesFieldWithCaret() throws {
        let fixture = try PromptFixture(self)
        defer { fixture.close() }
        let prompt = try fixture.open("alpha\nbeta")
        XCTAssertEqual(prompt.textView.string, "\n> alpha\n> beta")
        XCTAssertEqual(prompt.textView.selectedRange(), NSRange(location: 0, length: 0))
        XCTAssertTrue(prompt.send.isEnabled, "a quote alone can be sent")
    }

    func testPromptFieldClickAfterPickerFocus() throws {
        let fixture = try PromptFixture(self)
        defer { fixture.close() }
        let prompt = try fixture.open()
        let panel = try XCTUnwrap(fixture.app.palettePanel)
        panel.palette.layoutSubtreeIfNeeded()
        try sendKey(panel, "\t", code: 48)
        XCTAssertTrue(panel.firstResponder === prompt.targetButton)
        let point = prompt.textView.convert(NSPoint(x: 24, y: 9), to: nil)
        XCTAssertTrue(panel.contentView?.hitTest(point) === prompt.textView, "a click in the prompt field must reach the text view")
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: panel.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
            panel.sendEvent(event)
        }
        if panel.isKeyWindow {
            XCTAssertTrue(panel.firstResponder === prompt.textView, "clicking the empty prompt field must move focus from the picker to the text view")
        }
    }

    func testPromptStandardTextEditingKeys() throws {
        let fixture = try PromptFixture(self)
        defer { fixture.close() }
        let prompt = try fixture.open()
        let panel = try XCTUnwrap(fixture.app.palettePanel)
        let edit = try XCTUnwrap(NSApp.mainMenu?.items.first { $0.title == "Edit" }?.submenu)
        for (title, action, key, modifiers) in [
            ("Undo", Selector(("undo:")), "z", NSEvent.ModifierFlags.command),
            ("Redo", Selector(("redo:")), "Z", [.command, .shift]),
            ("Cut", #selector(NSText.cut(_:)), "x", .command),
            ("Copy", #selector(NSText.copy(_:)), "c", .command),
            ("Paste", #selector(NSText.paste(_:)), "v", .command),
            ("Select All", #selector(NSText.selectAll(_:)), "a", .command),
        ] {
            let matches = edit.items.filter { $0.title == title }
            XCTAssertEqual(matches.count, 1, title)
            let item = try XCTUnwrap(matches.first)
            XCTAssertNil(item.target, title)
            XCTAssertEqual(item.action, action, title)
            XCTAssertEqual(item.keyEquivalent, key, title)
            XCTAssertEqual(item.keyEquivalentModifierMask, modifiers, title)
        }
        prompt.type("one two")
        prompt.textView.undoManager?.removeAllActions()
        try sendKey(panel, "a", code: 0, modifiers: .command)
        XCTAssertEqual(prompt.textView.selectedRange(), NSRange(location: 0, length: 7), "Cmd-A must select all through the standard Edit menu")
        prompt.textView.setSelectedRange(NSRange(location: 7, length: 0))
        try sendKey(panel, "!", code: 18, modifiers: .shift)
        XCTAssertEqual(prompt.textView.string, "one two!")
        try sendKey(panel, "z", code: 6, modifiers: .command)
        XCTAssertEqual(prompt.textView.string, "one two", "Cmd-Z must undo typing")
        try sendKey(panel, "Z", code: 6, modifiers: [.command, .shift])
        XCTAssertEqual(prompt.textView.string, "one two!", "Shift-Cmd-Z must redo typing")
        try sendKey(panel, String(UnicodeScalar(NSLeftArrowFunctionKey)!), code: 123, modifiers: [.option, .function, .numericPad])
        XCTAssertEqual(prompt.textView.selectedRange(), NSRange(location: 4, length: 0), "Option-Left must reach NSTextView's word navigation")
        try sendKey(panel, "\u{7f}", code: 51, modifiers: .command)
        XCTAssertEqual(prompt.textView.string, "two!", "Cmd-Backspace must delete to the start of the line")
        prompt.textView.setMarkedText("か", selectedRange: NSRange(location: 1, length: 0), replacementRange: NSRange(location: NSNotFound, length: 0))
        let marked = prompt.textView.markedRange(), selection = prompt.textView.selectedRange()
        let attributes = try XCTUnwrap(prompt.textView.textStorage?.attributes(at: marked.location, effectiveRange: nil))
        prompt.textDidChange(Notification(name: NSText.didChangeNotification))
        XCTAssertTrue(prompt.textView.hasMarkedText())
        XCTAssertEqual(prompt.textView.selectedRange(), selection)
        XCTAssertEqual(prompt.textView.textStorage?.attributes(at: marked.location, effectiveRange: nil) as NSDictionary?, attributes as NSDictionary)
        prompt.textView.unmarkText()
        XCTAssertTrue(prompt.textView.string.hasPrefix("か"))
    }

    func testSidebarPaneCommandShortcuts() async throws {
        let fixture = try PromptFixture(self)
        defer { fixture.close() }
        let owner = fixture.owner
        _ = try await fixture.startServer(self, [koPane("exec cat")])
        owner.start()
        try await wait("pane ready") { owner.testSession?.activePane != nil }
        let previousDelegate = NSApp.delegate
        NSApp.delegate = fixture.app
        defer { NSApp.delegate = previousDelegate }
        let paneCount = { owner.testSession?.windows.values.flatMap(\.displayedPanes).count ?? 0 }
        let focusSidebar = { (floating: Bool) in
            owner.sidebar.isCollapsed = floating
            try sendKey(owner.window, "s", code: 1, modifiers: .command)
            XCTAssertTrue(owner.sidebar.list.containsFocus)
            XCTAssertEqual(owner.sidebar.isFloating, floating)
        }
        for floating in [true, false] {
            try focusSidebar(floating)
            let old = try XCTUnwrap(owner.testSession?.activePane)
            let count = owner.sidebar.tabs.entries.count
            try sendKey(owner.window, "t", code: 17, modifiers: .command)
            try await wait("sidebar Cmd-T creates a tab") { owner.sidebar.tabs.entries.count == count + 1 }
            try await wait("new tab's pane receives terminal focus") {
                owner.testSession?.activePane !== old && owner.window.firstResponder === owner.testSession?.activePane
            }
            XCTAssertFalse(owner.sidebar.isFloating)
            try focusSidebar(floating)
            let split = try XCTUnwrap(owner.testSession?.activePane)
            let panes = paneCount()
            try sendKey(owner.window, "d", code: 2, modifiers: .command)
            try await wait("sidebar Cmd-D splits the current pane") { paneCount() == panes + 1 }
            try await wait("new split's pane receives terminal focus") {
                owner.testSession?.activePane !== split && owner.window.firstResponder === owner.testSession?.activePane
            }
            XCTAssertFalse(owner.sidebar.isFloating)
        }
        for index in 0..<paneCount() {
            let pane = try XCTUnwrap(owner.testSession?.activePane).pane
            owner.testReceiveDirectoryAndWindow(withLifecycle(try XCTUnwrap(owner.snapshot), pane: pane,
                .live(.host(.init(pane: .terminal(KoSchema.Shell(phase: .unknown, report: nil))))), mark: .none_))
            try focusSidebar(index.isMultiple(of: 2))
            try sendKey(owner.window, "w", code: 13, modifiers: .command)
            XCTAssertEqual(owner.preparedAlert?.alert.informativeText, "A program is still running in this pane. Closing the pane will end it.")
            owner.respondToAlert(.alertFirstButtonReturn)
            try await wait("sidebar Cmd-W closes the active pane") { owner.testSession?.pane(pane) == nil }
            XCTAssertNil(owner.preparedAlert)
            XCTAssertFalse(owner.sidebar.isFloating)
            if paneCount() > 0 {
                try await wait("remaining active pane receives terminal focus") {
                    owner.testSession?.activePane != nil && owner.window.firstResponder === owner.testSession?.activePane
                }
            }
        }
        XCTAssertNil(owner.testSession?.activePane)
    }

    func testStandardEditMenuPreservesPaneSelectAll() async throws {
        let fixture = try PromptFixture(self)
        defer { fixture.close() }
        let owner = fixture.owner
        let feed = NSTemporaryDirectory() + "kpp-feed-" + UUID().uuidString
        FileManager.default.createFile(atPath: feed, contents: nil)
        addTeardownBlock { try? FileManager.default.removeItem(atPath: feed) }
        _ = try await fixture.startServer(self, [koPane("printf 'pane selection fixture\\r\\n'; exec tail -f " + SSH.quote(feed))])
        owner.start()
        try await wait("pane ready") { owner.testSession?.pane(PaneID(number: 1)) != nil }
        let pane = try XCTUnwrap(owner.testSession?.pane(PaneID(number: 1)))
        try await wait("pane text") { self.surfaceText(pane).contains("pane selection fixture") }
        owner.window.makeFirstResponder(pane)
        XCTAssertFalse(pane.hasSelection)
        try sendKey(owner.window, "a", code: 0, modifiers: .command)
        XCTAssertTrue(pane.hasSelection, "Ghostty select_all must win before the standard Edit menu")
        XCTAssertTrue(pane.readSelection().contains("pane selection fixture"))
        try sendKey(owner.window, "c", code: 8, modifiers: .command)
        try await wait("Cmd-C uses Ghostty's clipboard binding") { fixture.runtime.pasteboard.string(forType: .string)?.contains("pane selection fixture") == true }
        fixture.runtime.pasteboard.clearContents()
        fixture.runtime.pasteboard.setString("pane paste probe", forType: .string)
        try sendKey(owner.window, "v", code: 9, modifiers: .command)
        try await wait("Cmd-V uses Ghostty's paste binding") { self.surfaceText(pane).contains("pane paste probe") }
        try sendKey(owner.window, "a", code: 0, modifiers: .command)
        let previousDelegate = NSApp.delegate
        NSApp.delegate = fixture.app
        defer { NSApp.delegate = previousDelegate }
        let shell = try XCTUnwrap(NSApp.mainMenu?.items.first { $0.title == "Shell" }?.submenu)
        let explicit = NSMenuItem(title: "Pane leak probe", action: #selector(PaneView.runCommand(_:)), keyEquivalent: "b")
        explicit.target = pane
        explicit.representedObject = PaneCommand.split(.right)
        shell.addItem(explicit)
        let onCommand = pane.onCommand
        var commands = 0
        pane.onCommand = { _ in commands += 1 }
        defer { pane.onCommand = onCommand }
        try await wait("current session ready") { owner.currentSession != nil }
        let session = try XCTUnwrap(owner.currentSession)
        let position = try XCTUnwrap(PaneProjection(owner.snapshot).placements[pane.pane])
        let source = try XCTUnwrap(owner.promptSource(position, quote: nil))
        let keyUp = try XCTUnwrap(NSEvent.keyEvent(with: .keyUp, location: .zero, modifierFlags: .command, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: owner.window.windowNumber, context: nil, characters: "a", charactersIgnoringModifiers: "a", isARepeat: false, keyCode: 0))
        XCTAssertTrue(keyUp.window === owner.window)
        let beforeMonitor = pane.visualKeyUps
        _ = pane.visualEventMonitor?(keyUp)
        XCTAssertEqual(pane.visualKeyUps, beforeMonitor + 1, "the registered monitor works while the palette is closed")
        for mode in [PaletteMode.root, .connect, .sessionName(.rename(.init(place: owner.connection.id, instance: source.instance, session: session.id), original: session.name)), .prompt(source)] {
            fixture.app.togglePalette()
            let panel = try XCTUnwrap(fixture.app.palettePanel)
            panel.palette.enter(mode)
            let selection = pane.readSelection()
            let keys = pane.visualKeyEvents, bindings = pane.visualBindingQueries, bindingActions = pane.visualBindingActions, text = pane.visualTextInputs, ups = pane.visualKeyUps, actions = pane.visualMenuCommands
            try sendKey(panel, "x", code: 7)
            try sendKey(panel, "a", code: 0, modifiers: .command)
            try sendKey(panel, "b", code: 11, modifiers: .command)
            _ = owner.window.performKeyEquivalent(with: try key(owner.window, "a", code: 0, modifiers: .command))
            owner.window.sendEvent(try key(owner.window, "x", code: 7))
            XCTAssertTrue(pane.visualEventMonitor?(keyUp) === keyUp, "palette blocks the pane key-up monitor")
            XCTAssertEqual(pane.visualKeyEvents, keys, "palette mode leaked a pane key")
            XCTAssertEqual(pane.visualBindingQueries, bindings, "palette mode leaked a Ghostty binding query")
            XCTAssertEqual(pane.visualBindingActions, bindingActions, "palette mode leaked a Ghostty binding action")
            XCTAssertEqual(pane.visualTextInputs, text, "palette mode leaked text input")
            XCTAssertEqual(pane.visualKeyUps, ups, "palette mode leaked a key-up")
            XCTAssertEqual(pane.visualMenuCommands, actions, "palette mode leaked an explicitly targeted menu action")
            XCTAssertEqual(commands, 0)
            XCTAssertEqual(pane.readSelection(), selection, "palette keys must not change the pane selection")
            fixture.app.closePalette()
        }
        fixture.app.togglePalette()
        try owner.testClient?.focus(true)
        let payload = Data("palette OSC52".utf8).base64EncodedString()
        let osc52 = try FileHandle(forWritingTo: URL(fileURLWithPath: feed))
        defer { try? osc52.close() }
        try osc52.write(contentsOf: Data("\u{1b}]52;c;\(payload)\u{7}".utf8))
        try await wait("OSC52 writes the private pasteboard while the palette is open") { fixture.runtime.pasteboard.string(forType: .string) == "palette OSC52" }
    }

    func testStandardEditMenuSupportsSearch() throws {
        let fixture = try PromptFixture(self)
        defer { fixture.close() }
        fixture.app.togglePalette()
        let panel = try XCTUnwrap(fixture.app.palettePanel)
        let searchEditor = try XCTUnwrap(panel.firstResponder as? NSTextView)
        for character in "abc" { try sendKey(panel, String(character)) }
        searchEditor.undoManager?.removeAllActions()
        try sendKey(panel, "a", code: 0, modifiers: .command)
        XCTAssertEqual(searchEditor.selectedRange(), NSRange(location: 0, length: 3))
        try sendKey(panel, "x", code: 7)
        XCTAssertEqual(searchEditor.string, "x")
        try sendKey(panel, "z", code: 6, modifiers: .command)
        XCTAssertEqual(searchEditor.string, "abc", "palette search supports standard Undo")
    }

    func testPromptResolveIsAtomicAndBounded() async throws {
        let fixture = try PromptFixture(self)
        let (app, owner) = (fixture.app, fixture.owner)
        defer { fixture.close() }
        var replies: [(@MainActor (Result<WindowOwner.PromptReply, Error>) -> Void)] = []
        owner.testPrompt = { _, done in replies.append(done) }
        let candidates = fixture.probe.candidates
        let result: Result<WindowOwner.PromptReply, Error> = .success(.candidates(candidates))
        var source = fixture.source
        source.quote = "selected text"
        let draftKey = PromptDraft.Key(instance: source.instance, target: candidates[0].target)
        owner.connection.testPromptDrafts[draftKey] = PromptDraft(text: "one\ntwo\nthree")
        app.togglePalette()
        var panel = try XCTUnwrap(app.palettePanel)
        let height = panel.frame.height
        panel.palette.enter(.prompt(source))
        panel.palette.enter(.prompt(source))
        XCTAssertEqual(replies.count, 1)
        XCTAssertEqual(panel.palette.mode, .root)
        XCTAssertEqual(panel.frame.height, height)
        XCTAssertNil(panel.palette.prompt)
        replies[0](result)
        let prepared = try XCTUnwrap(panel.palette.prompt)
        XCTAssertEqual(prepared.textView.string, appendQuote(to: "one\ntwo\nthree", selection: "selected text").text)
        XCTAssertEqual(prepared.preferredHeight, 170, accuracy: 0.5)
        app.closePalette()
        for cancellation in ["mode", "closed", "instance"] {
            owner.testReceiveDirectoryAndWindow(fixture.snapshot)
            app.togglePalette()
            panel = try XCTUnwrap(app.palettePanel)
            panel.palette.enter(.prompt(source))
            let reply = try XCTUnwrap(replies.last)
            switch cancellation {
            case "mode": panel.palette.enter(.connect)
            case "closed": app.closePalette()
            default: owner.testReceiveDirectoryAndWindow(sidebarFixture { $0.serverInstance = ServerInstance("77777/1") })
            }
            reply(result)
            XCTAssertNil(app.palettePanel?.palette.prompt, cancellation)
            if cancellation == "mode" { XCTAssertEqual(panel.palette.mode, .connect) }
            if cancellation == "closed" { XCTAssertNil(app.palettePanel) }
            app.closePalette()
        }
        owner.testReceiveDirectoryAndWindow(fixture.snapshot)
        owner.connection.testPromptDrafts[draftKey] = PromptDraft(text: "one\ntwo\nthree")
        let timeout = PalettePrompt.resolveTimeout
        PalettePrompt.resolveTimeout = 0.05
        defer { PalettePrompt.resolveTimeout = timeout }
        app.togglePalette()
        panel = try XCTUnwrap(app.palettePanel)
        panel.palette.enter(.prompt(source))
        let late = try XCTUnwrap(replies.last)
        try await wait("resolve timeout") { panel.palette.prompt?.status.stringValue == "kido did not reply" }
        let failed = try XCTUnwrap(panel.palette.prompt)
        late(result)
        XCTAssertEqual(failed.status.stringValue, "kido did not reply")
        let count = replies.count
        var retried = 0
        failed.resolved = { retried += 1 }
        failed.retry.performClick(nil)
        failed.retry.performClick(nil)
        XCTAssertEqual(replies.count, count + 1)
        late(result)
        XCTAssertEqual(failed.status.stringValue, "kido did not reply")
        let retryLate = try XCTUnwrap(replies.last)
        try await wait("retry timeout") { retried == 1 }
        retryLate(result)
        XCTAssertNil(failed.target, "a late retry reply cannot restore a timed-out attempt")
        failed.retry.performClick(nil)
        try XCTUnwrap(replies.last)(result)
        XCTAssertEqual(failed.target, candidates[0])
        XCTAssertEqual(failed.textView.string, appendQuote(to: "one\ntwo\nthree", selection: "selected text").text)
        app.closePalette()
        app.togglePalette()
        panel = try XCTUnwrap(app.palettePanel)
        panel.palette.enter(.prompt(source))
        let afterClose = try XCTUnwrap(replies.last)
        owner.close()
        afterClose(result)
        XCTAssertNil(app.palettePanel?.palette.prompt)
    }

    func testPromptDraftRoundTripWithDelayedResolve() async throws {
        let fixture = try PromptFixture(self)
        let (app, owner) = (fixture.app, fixture.owner)
        defer { fixture.close() }
        let agent = "stty raw -echo; printf '\\033]7501;state=working:app=claude-code\\007'; " + rawEchoScript
        _ = try await fixture.startServer(self, [koPane("exec /bin/zsh -f -c " + SSH.quote(agent))])
        owner.start()
        try await wait("live agent") { owner.canPrompt && PaneView.owner(owner.window.firstResponder) != nil }
        let pane = try XCTUnwrap(PaneView.owner(owner.window.firstResponder))
        let delegate = NSApp.delegate
        NSApp.delegate = app
        defer { NSApp.delegate = delegate }
        var release: (() -> Void)?
        owner.testPrompt = { value, done in
            fixture.real(value) { result in release = { done(result) } }
        }
        app.updateMenu(owner, responder: pane)
        try sendKey(owner.window, "o", code: 31, modifiers: .command)
        let typedEarly = app.palettePanel?.palette.prompt != nil
        XCTAssertNil(app.palettePanel, "a closed palette stays closed until the real resolve reply")
        try sendKey(owner.window, "o", code: 31, modifiers: .command)
        if typedEarly { app.palettePanel?.palette.prompt?.type("one draft for this agent") }
        try await wait("real resolve reply") { release != nil }
        release?()
        try await wait("ready prompt") { app.palettePanel?.palette.prompt?.target != nil }
        let first = try XCTUnwrap(app.palettePanel?.palette.prompt)
        if !typedEarly { first.type("one draft for this agent") }
        let key = try XCTUnwrap(first.key)
        try sendKey(app.palettePanel, "\u{1b}", code: 53)
        owner.testPrompt = nil
        app.togglePalette()
        let panel = try XCTUnwrap(app.palettePanel)
        let index = try XCTUnwrap(panel.palette.shown.firstIndex { if case .pane(let position) = $0.entry.id { return position.pane == key.target.pane }; return false })
        for _ in 0..<index { _ = panel.palette.control(panel.palette.field, textView: NSTextView(), doCommandBy: #selector(NSResponder.moveDown(_:))) }
        try sendKey(panel, "o", code: 31, modifiers: .command)
        try await wait("same target ready") { panel.palette.prompt?.target != nil }
        XCTAssertEqual(panel.palette.prompt?.key, key)
        XCTAssertEqual(panel.palette.prompt?.textView.string, "one draft for this agent", "pane Cmd-O and agent-row Cmd-O must share the draft")
        let raw = "# Heading\nAsk about `value`.\n\n> quote\n> more\n\noutside"
        let ready = try XCTUnwrap(panel.palette.prompt)
        ready.textView.setSelectedRange(NSRange(location: 0, length: ready.textView.string.utf16.count))
        ready.type(raw)
        var sent: String?
        var reply: Result<WindowOwner.PromptReply, Error>?
        owner.testPrompt = { value, done in
            if case .send(_, _, let text) = value { sent = text }
            fixture.real(value) { result in reply = result; done(result) }
        }
        do { try sendKey(panel, "\r", code: 36) }
        catch { return XCTFail("sendKey: \(String(reflecting: type(of: error))): \(error)") }
        do { try await wait("real server answers the paste") { reply != nil } }
        catch { return XCTFail("wait for paste reply: \(String(reflecting: type(of: error))): \(error)") }
        do {
            guard case .sent = try XCTUnwrap(reply).get() else { return XCTFail("The paste did not return sent") }
        } catch { return XCTFail("reply.get(): \(String(reflecting: type(of: error))): \(error)") }
        XCTAssertNil(app.palettePanel)
        XCTAssertEqual(sent, raw, "the real prompt RPC receives the field's exact raw markdown")
    }

    func testPromptShortcutMenuAndQuote() async throws {
        let fixture = try PromptFixture(self)
        let (app, owner, probe) = (fixture.app, fixture.owner, fixture.probe)
        defer { fixture.close() }
        let dir = try await fixture.startServer(self, [
            koPane("printf 'alpha beta\\r\\n'; exec /bin/cat"),
            koPane("printf '\\033]7501;state=working:app=claude-code\\007'; exec /bin/cat"),
            koPane("printf '\\033]7501;state=working:app=claude-code\\007\\033]0;second\\007'; exec /bin/cat"),
        ])
        owner.start()
        try await wait("source pane and agent are ready") { owner.currentSession != nil && (owner.snapshot?.promptPanes.filter(\.agent).count ?? 0) == 2 && PaneView.owner(owner.window.firstResponder) != nil }
        let pane = try XCTUnwrap(PaneView.owner(owner.window.firstResponder))
        try await wait("the panes have their layout size") {
            pane.visualReady && owner.testSession?.windows.values.contains { !$0.isHidden && $0.visualGeometryReady } == true
        }
        let delegate = NSApp.delegate
        NSApp.delegate = app
        defer { app.closePalette(); NSApp.delegate = delegate }
        let session = try XCTUnwrap(owner.currentSession)
        let near = KoSchema.Candidate(session: session.id, target: .init(pane: PaneID(number: 2), record: ""), title: "near", window: WindowID(number: 1))
        let second = KoSchema.Candidate(session: session.id, target: .init(pane: PaneID(number: 3), record: ""), title: "second", window: near.window)
        probe.candidates = [near, second]; probe.install(owner)
        owner.window.makeFirstResponder(pane)
        app.updateMenu(owner, responder: pane)
        let edit = try XCTUnwrap(NSApp.mainMenu?.items.first { $0.title == "Edit" }?.submenu)
        let promptItem = try XCTUnwrap(edit.items.first { $0.action == #selector(PaneView.promptSelectionItem(_:)) })
        XCTAssertEqual(promptItem.title, "Prompt…")
        XCTAssertTrue(promptItem.isEnabled)
        func commandO() throws {
            app.updateMenu(owner, responder: owner.window.firstResponder)
            try sendKey(owner.window, "o", code: 31, modifiers: .command)
        }
        try commandO()
        var prompt = try XCTUnwrap(app.palettePanel?.palette.prompt)
        XCTAssertEqual(prompt.source.pane, pane.pane)
        XCTAssertTrue(prompt.textView.string.isEmpty)
        XCTAssertEqual(prompt.target, near)
        app.closePalette()
        var selection = ghostty_selection_s(top_left: ghostty_point_s(tag: GHOSTTY_POINT_SCREEN, coord: GHOSTTY_POINT_COORD_EXACT, x: 0, y: 0), bottom_right: ghostty_point_s(tag: GHOSTTY_POINT_SCREEN, coord: GHOSTTY_POINT_COORD_EXACT, x: 9, y: 0), rectangle: false)
        XCTAssertTrue(ghostty_surface_set_selection(try XCTUnwrap(pane.surface), &selection))
        XCTAssertEqual(pane.readSelection(), "alpha beta")
        try commandO()
        prompt = try XCTUnwrap(app.palettePanel?.palette.prompt)
        XCTAssertTrue(prompt.textView.string.contains("> alpha beta"))
        XCTAssertEqual(promptItem.title, "Prompt with Selection…")
        prompt.type("draft")
        app.closePalette()
        owner.connection.testPromptDrafts[PromptDraft.Key(instance: try XCTUnwrap(owner.snapshot).serverInstance, target: second.target)] = PromptDraft(text: "second draft")
        let agentPane = try XCTUnwrap(owner.testSession?.pane(second.target.pane))
        owner.window.makeFirstResponder(agentPane)
        try commandO()
        XCTAssertEqual(app.palettePanel?.palette.prompt?.target, second, "an agent's own pane wins over an earlier agent in the same window")
        XCTAssertEqual(app.palettePanel?.palette.prompt?.textView.string, "second draft")
        app.closePalette()
        owner.window.makeFirstResponder(pane)
        app.togglePalette()
        let panel = try XCTUnwrap(app.palettePanel)
        let palette = panel.palette
        palette.field.stringValue = try XCTUnwrap(palette.shown.first { if case .pane(let position) = $0.entry.id { position.pane == second.target.pane } else { false } }?.entry.title)
        palette.controlTextDidChange(Notification(name: NSControl.textDidChangeNotification))
        try sendKey(panel, "o", code: 31, modifiers: .command)
        prompt = try XCTUnwrap(palette.prompt)
        XCTAssertEqual(prompt.source.pane, second.target.pane)
        XCTAssertEqual(prompt.target, second)
        XCTAssertEqual(prompt.textView.string, "second draft", "root ⌘O uses the same target draft")
        try sendKey(panel, "o", code: 31, modifiers: .command)
        XCTAssertTrue(palette.prompt === prompt, "⌘O in Prompt mode is ignored")
        app.closePalette()
        owner.window.makeFirstResponder(pane)
        app.togglePalette()
        let root = try XCTUnwrap(app.palettePanel?.palette)
        let row = try XCTUnwrap(root.shown.first { $0.entry.title == promptItem.title }?.entry)
        XCTAssertFalse(root.selectedEntry?.agent == true)
        try sendKey(app.palettePanel, "o", code: 31, modifiers: .command)
        XCTAssertEqual(app.palettePanel?.palette.prompt?.source.pane, pane.pane, "root ⌘O on a non-agent uses the anchor pane")
        root.enter(.root)
        root.chooseEntry(row, false)
        XCTAssertEqual(app.palettePanel?.palette.prompt?.source.pane, pane.pane)
        app.closePalette()
        owner.window.makeFirstResponder(pane)
        pane.toggleCopyMode(nil)
        try await wait("copy mode entered") { if case .cursor = pane.copyMode { true } else { false } }
        try sendKey(owner.window, "p", code: 35)
        XCTAssertNil(app.palettePanel, "p without a copy selection opens nothing")
        try sendKey(owner.window, "v", code: 9)
        XCTAssertTrue(ghostty_surface_set_selection(try XCTUnwrap(pane.surface), &selection))
        try sendKey(owner.window, "p", code: 35)
        XCTAssertTrue(app.palettePanel?.palette.prompt?.textView.string.contains("> alpha beta") == true)
        app.closePalette()
        try commandO()
        XCTAssertTrue(app.palettePanel?.palette.prompt?.textView.string.contains("> alpha beta") == true)
        probe.reply = .success(.sent)
        try XCTUnwrap(app.palettePanel?.palette.prompt).sendComposed()
        XCTAssertNil(app.palettePanel)
        XCTAssertNil(pane.copyMode)
        XCTAssertFalse(pane.hasSelection)
        XCTAssertTrue(owner.window.firstResponder === pane)
        owner.connection.testPromptDrafts = [:]
        probe.recorded = []
        let liveSnapshot = try XCTUnwrap(owner.snapshot)
        owner.testReceiveDirectoryAndWindow(sidebarFixture { $0.sessions = [] })
        owner.window.makeFirstResponder(pane)
        try commandO()
        XCTAssertNil(app.palettePanel)
        XCTAssertFalse(promptItem.isEnabled)
        pane.toggleCopyMode(nil)
        try await wait("copy mode for no-agent entries") { if case .cursor = pane.copyMode { true } else { false } }
        try sendKey(owner.window, "v", code: 9)
        XCTAssertTrue(ghostty_surface_set_selection(try XCTUnwrap(pane.surface), &selection))
        try sendKey(owner.window, "p", code: 35)
        XCTAssertNil(app.palettePanel)
        try commandO()
        XCTAssertNil(app.palettePanel)
        let contextEvent = try XCTUnwrap(NSEvent.mouseEvent(with: .rightMouseDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: owner.window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
        let context = try XCTUnwrap(pane.menu(for: contextEvent))
        let contextPrompt = try XCTUnwrap(context.items.first { $0.action == #selector(PaneView.promptSelectionItem(_:)) })
        XCTAssertFalse(pane.validateMenuItem(contextPrompt))
        context.update()
        XCTAssertFalse(contextPrompt.isEnabled)
        XCTAssertTrue(NSApp.sendAction(try XCTUnwrap(contextPrompt.action), to: contextPrompt.target, from: contextPrompt))
        XCTAssertNil(app.palettePanel)
        XCTAssertTrue(probe.recorded.isEmpty)
        app.togglePalette()
        XCTAssertFalse(app.palettePanel?.palette.shown.contains { $0.entry.title == promptItem.title } == true)
        let noAgentPanel = try XCTUnwrap(app.palettePanel)
        try sendKey(noAgentPanel, "o", code: 31, modifiers: .command)
        XCTAssertEqual(noAgentPanel.palette.mode, .root)
        XCTAssertTrue(probe.recorded.isEmpty)
        app.closePalette()
        owner.testReceiveDirectoryAndWindow(liveSnapshot)
        pane.endCopy()
        owner.window.makeFirstResponder(pane)
        try commandO()
        let closingSource = try XCTUnwrap(app.palettePanel?.palette.prompt)
        closingSource.type("closed source")
        try await ko(["api", "-X", "DELETE", "/panes/" + pane.pane.description], dir: dir)
        try await wait("source close reaches Prompt mode") { closingSource.sourceGone }
        XCTAssertEqual(closingSource.status.stringValue, "Source pane closed; agents resolved earlier stay available.")
        XCTAssertTrue(closingSource.targetButton.label.string.contains("(pane closed)"))
        closingSource.sendComposed()
        XCTAssertEqual(probe.sends.last, .send(from: near.target.pane, to: near.target, text: "closed source"))

        XCTAssertNil(app.palettePanel)
    }

    func testPromptDraftPruningAndEmptyDeletion() throws {
        let fixture = try PromptFixture(self)
        let (app, owner, probe, snapshot) = (fixture.app, fixture.owner, fixture.probe, fixture.snapshot)
        let candidate = probe.candidates[0]
        probe.candidates = [candidate]
        defer { fixture.close() }
        var prompt = try fixture.open()
        prompt.type("saved")
        app.palettePanel?.palette.mouseDown(with: try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: 0, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)))
        XCTAssertEqual(owner.connection.testPromptDrafts.count, 1, "click outside keeps the draft")
        prompt = try fixture.open()
        XCTAssertEqual(prompt.textView.string, "saved")
        prompt.textView.selectAll(nil)
        prompt.textView.insertText("", replacementRange: prompt.textView.selectedRange())
        app.closePalette()
        XCTAssertTrue(owner.connection.testPromptDrafts.isEmpty, "deleting the text removes the draft")
        prompt = try fixture.open()
        prompt.type("server")
        owner.testReceiveDirectoryAndWindow(sidebarFixture { $0.serverInstance = ServerInstance("4243/1791000001") })
        XCTAssertNil(app.palettePanel)
        XCTAssertTrue(owner.connection.testPromptDrafts.isEmpty, "an instance change removes even the open draft")
        owner.testReceiveDirectoryAndWindow(snapshot)
        prompt = try fixture.open()
        prompt.type("agent")
        app.closePalette(.moved)
        XCTAssertEqual(owner.connection.testPromptDrafts.count, 1)
        let editor = sidebarFixture { snapshot in
            snapshot.sessions[0].openNodes[0].group.children[0].fixtureLifecycle = snapshot.sessions[0].openNodes[1].group.children[1].lifecycle
            snapshot.sessions[0].openNodes[0].group.children[0].pane.mark = snapshot.sessions[0].openNodes[1].group.children[1].pane.mark
        }
        owner.testReceiveDirectoryAndWindow(editor)
        XCTAssertFalse(editor.promptPanes.first { $0.pane == candidate.target.pane }!.agent)
        XCTAssertEqual(owner.connection.testPromptDrafts.count, 1, "an external editor keeps the draft while its pane exists")
        owner.testReceiveDirectoryAndWindow(snapshot)
        prompt = try fixture.open()
        XCTAssertEqual(prompt.textView.string, "agent", "the draft returns when the same pane reports an agent again")
        app.closePalette()
        var removed = snapshot
        removed.sessions[0].openNodes[0].group.children.removeAll { $0.id == candidate.target.pane }
        owner.testReceiveDirectoryAndWindow(removed)
        XCTAssertTrue(owner.connection.testPromptDrafts.isEmpty, "a killed agent pane drops its draft")
        owner.testReceiveDirectoryAndWindow(snapshot)
        prompt = try fixture.open()
        prompt.type("owner")
        owner.close()
        XCTAssertFalse(owner.connection.testPromptDrafts.isEmpty, "Local drafts remain without a window")
        owner.connection.close()
        XCTAssertTrue(owner.connection.testPromptDrafts.isEmpty, "connection end drops its drafts")
    }

    func testPromptMenuTitles() throws {
        let fixture = try PromptFixture(self)
        let app = fixture.app
        defer { fixture.close() }
        let edit = try XCTUnwrap(NSApp.mainMenu?.items.first { $0.title == "Edit" }?.submenu)
        let item = try XCTUnwrap(edit.items.first { $0.action == #selector(PaneView.promptSelectionItem(_:)) })
        app.updatePromptMenu(edit, responder: nil)
        XCTAssertEqual(item.title, "Prompt…")
        XCTAssertFalse(item.isEnabled)
    }

    func testPaletteListsAnchorPanesAndUnopenedRecentHosts() throws {
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init("palette-" + UUID().uuidString))))
        let app = AppDelegate(runtime: runtime)
        let local = try XCTUnwrap(app.open(.local, start: false)), remote = try XCTUnwrap(app.open(.remote("devbox"), start: false))
        let previous = NSApp.mainMenu
        defer { app.closePalette(); local.close(); remote.close(); NSApp.mainMenu = previous }
        NSApp.mainMenu = app.mainMenu()
        let connecting = try XCTUnwrap(app.paletteEntries(owner: local, responder: nil).first { $0.title == "New Session…" })
        XCTAssertEqual(connecting.check(), "Not available now")
        let snapshot = sidebarFixture { snapshot in
            snapshot.sessions[0].openNodes[0].group.children[0].pane.status?.programStatus = .init(records: [
                .working(.init(app: "pi", id: "")), .working(.init(id: "review", title: "Review palette"))], serial: 1)
        }
        XCTAssertFalse(sidebarRows(snapshot).contains { $0.title == "Review palette" })
        XCTAssertTrue(sidebarRows(snapshot).contains { $0.title == "main-watch" })
        XCTAssertNotNil(PaneProjection(snapshot).placements[PaneID(number: 936)])
        local.testReceive(snapshot)
        remote.testReceiveDirectoryAndWindow(sidebarFixture { snapshot in
            snapshot.sessions[0].openName = "remote-main"
            snapshot.sessions = [snapshot.sessions[0]]
        })
        app.routes.connect(.remote("devbox")); app.routes.connect(.remote("devbox-old"))
        func panes(_ owner: WindowOwner?) -> [PaletteEntry] {
            app.paletteEntries(owner: owner, responder: nil).filter { if case .pane = $0.id { true } else { false } }
        }
        XCTAssertEqual(panes(local).map(\.title), ["@working-on-kido", "main-watch", "@kido-app", "Terminal", "@sidebar-mockup", "@pi-ui", "@pi-ui-perf", "@main", "@main", "@video", "Terminal", "@household"])
        let entries = app.paletteEntries(owner: remote, responder: nil)
        XCTAssertEqual(panes(remote).map(\.title), ["@working-on-kido", "main-watch", "@kido-app", "Terminal", "@sidebar-mockup", "@pi-ui", "@pi-ui-perf"])
        XCTAssertEqual(panes(remote).map(\.detail), Array(repeating: "devbox › remote-main", count: 7))
        XCTAssertEqual(panes(local).first?.detail, "main")
        XCTAssertEqual(panes(nil).map(\.title), [])
        XCTAssertEqual(entries.filter { if case .symbol("globe") = $0.icon { true } else { false } }.map(\.title), ["devbox-old"])
        let nonSessionEntries = entries.filter { if case .session = $0.id { false } else { true } }
        XCTAssertEqual(nonSessionEntries[7].id, .host(.remote("devbox-old")))
        XCTAssertEqual(nonSessionEntries[8].title, "New Session…")
        XCTAssertTrue(entries.contains { $0.title == "Rename Session…" })
        XCTAssertTrue(entries.contains { $0.title == "Close Session" })
        let pane = try XCTUnwrap(panes(remote).first)
        XCTAssertNil(pane.check())
        if case .run(let jump) = pane.operation { jump() }
        XCTAssertTrue(remote.notices.testTransients.entries.isEmpty)
        remote.testReceiveDirectoryAndWindow(sidebarFixture { $0.sessions = [] })
        XCTAssertEqual(pane.check(), "That pane is gone")
        XCTAssertEqual(panes(remote).map(\.title), [])

        let second = try XCTUnwrap(app.open(.local, start: false, initialTarget: .init(instance: snapshot.serverInstance, session: try XCTUnwrap(snapshot.sessions.last).id)))
        defer { second.close() }
        var secondSnapshot = snapshot
        secondSnapshot.client = try XCTUnwrap(PaneProjection(snapshot).placements.values.first { $0.session == snapshot.sessions.last?.id })
        second.testReceive(secondSnapshot)
        let secondPane = try XCTUnwrap(panes(second).first)
        if case .run(let jump) = secondPane.operation { jump() }
        XCTAssertTrue(local.notices.testTransients.entries.isEmpty)
        XCTAssertTrue(second.notices.testTransients.entries.isEmpty)
    }

    func testPaletteKeyTogglesAndRestoresFocus() async throws {
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init("palette-" + UUID().uuidString))))
        let app = AppDelegate(runtime: runtime)
        let owner = try XCTUnwrap(app.open(.local, start: false))
        let dir = try koServerDir()
        _ = try await KoServer.launch(dir: dir)
        try await koPut(dir, #"[{"name":"main","windows":[{"name":"w","tree":\#(koPane())}]}]"#)
        owner.connection.testServerDir = dir
        owner.start()
        try await wait("the pane is shown") { owner.testBanner.isHidden && owner.testSession?.activePane != nil }
        let pane = try XCTUnwrap(owner.testSession?.activePane)
        let previous = NSApp.mainMenu, delegate = NSApp.delegate
        NSApp.mainMenu = app.mainMenu()
        NSApp.delegate = app
        defer {
            app.closePalette(); owner.close()
            NSApp.mainMenu = previous; NSApp.delegate = delegate
        }
        for modifiers: NSEvent.ModifierFlags in [.command, [.command, .shift]] {
            owner.window.makeFirstResponder(pane)
            let opening = try key(owner.window, "p", code: 35, modifiers: modifiers)
            if modifiers == .command { XCTAssertTrue(NSApp.mainMenu?.performKeyEquivalent(with: opening) == true) }
            else { XCTAssertTrue(pane.performKeyEquivalent(with: opening)) }
            try await wait("palette opened from a pane", within: 1) { app.palettePanel != nil }
            let panel = try XCTUnwrap(app.palettePanel)
            XCTAssertTrue(panel.canBecomeKey)
            XCTAssertNotNil(panel.firstResponder as? NSTextView)
            owner.window.makeFirstResponder(owner.window)
            let event = try key(panel, "p", code: 35, modifiers: modifiers)
            // NSApplication calls this before the field editor; the background app cannot make a window key.
            XCTAssertTrue(panel.performKeyEquivalent(with: event))
            XCTAssertNil(app.palettePanel)
            XCTAssertTrue(owner.window.firstResponder === pane)
        }
        for modifiers: NSEvent.ModifierFlags in [.command, [.command, .shift]] {
            owner.sidebar.focusSidebar(nil)
            let prior = try XCTUnwrap(owner.window.firstResponder)
            let event = try key(owner.window, modifiers.contains(.shift) ? "P" : "p", code: 35, modifiers: modifiers)
            XCTAssertTrue(NSApp.mainMenu?.performKeyEquivalent(with: event) == true)
            let panel = try XCTUnwrap(app.palettePanel)
            owner.window.makeFirstResponder(owner.window)
            XCTAssertTrue(panel.performKeyEquivalent(with: event))
            XCTAssertTrue(owner.window.firstResponder === prior)
        }
        owner.close()
        for modifiers: NSEvent.ModifierFlags in [.command, [.command, .shift]] {
            let event = try key(nil, modifiers.contains(.shift) ? "P" : "p", code: 35, modifiers: modifiers)
            XCTAssertTrue(NSApp.mainMenu?.performKeyEquivalent(with: event) == true)
            let panel = try XCTUnwrap(app.palettePanel)
            XCTAssertTrue(panel.performKeyEquivalent(with: event))
            XCTAssertNil(app.palettePanel)
        }
    }

    func testPaletteClosesOnKeyWindowChangeWithoutStealingFocus() throws {
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init("palette-" + UUID().uuidString))))
        let app = AppDelegate(runtime: runtime)
        let a = try XCTUnwrap(app.open(.local, start: false)), b = try XCTUnwrap(app.open(.remote("devbox"), start: false))
        defer { app.closePalette(); a.close(); b.close() }
        a.sidebar.focusSidebar(nil)
        b.sidebar.focusSidebar(nil)
        let aFocus = a.window.firstResponder, bFocus = b.window.firstResponder
        app.togglePalette()
        NotificationCenter.default.post(name: NSWindow.didBecomeKeyNotification, object: b.window)
        XCTAssertNil(app.palettePanel)
        XCTAssertTrue(b.window.firstResponder === bFocus)
        XCTAssertTrue(a.window.firstResponder === aFocus)
    }

    func testPaletteRefreshesWhileOpen() throws {
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init("palette-" + UUID().uuidString))))
        let app = AppDelegate(runtime: runtime)
        let owner = try XCTUnwrap(app.open(.local, start: false))
        defer { app.closePalette(); owner.close() }
        owner.testReceiveDirectoryAndWindow(sidebarFixture())
        app.togglePalette()
        let palette = try XCTUnwrap(app.palettePanel?.palette)
        let stale = try XCTUnwrap(palette.shown.first { $0.entry.title == "@kido-app" }?.entry)
        owner.testReceiveDirectoryAndWindow(sidebarFixture { $0.serverInstance = ServerInstance("4243/1791000001") })
        XCTAssertEqual(stale.check(), "That pane is gone")
        let rebuilt = try XCTUnwrap(palette.shown.first { $0.entry.title == "@kido-app" }?.entry)
        XCTAssertNil(rebuilt.check())
        owner.testReceiveDirectoryAndWindow(sidebarFixture { $0.sessions = [] })
        XCTAssertFalse(palette.shown.contains { $0.entry.title == "@kido-app" })
        XCTAssertEqual(stale.check(), "That pane is gone")
        palette.chooseEntry(stale, false)
        XCTAssertEqual(palette.error, "That pane is gone")
        XCTAssertTrue(owner.notices.testTransients.entries.isEmpty, "a gone pane sends no jump")
    }

    func testPaletteModesAndKeys() throws {
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init("palette-" + UUID().uuidString))))
        let app = AppDelegate(runtime: runtime)
        let previousMenu = NSApp.mainMenu
        NSApp.mainMenu = app.mainMenu()
        defer { NSApp.mainMenu = previousMenu }
        var opened: [Kido.Host] = []
        app.routes.ready(isDefaultLaunch: true) { host, _ in opened.append(host) }
        defer { app.closePalette() }
        app.togglePalette()
        let panel = try XCTUnwrap(app.palettePanel)
        XCTAssertTrue(panel.performKeyEquivalent(with: try key(panel, "K", code: 40, modifiers: [.command, .shift])))
        let palette = panel.palette
        let editor = try XCTUnwrap(panel.firstResponder as? NSTextView)
        XCTAssertEqual(palette.mode, .connect)
        panel.sendEvent(try key(panel, "dev"))
        panel.sendEvent(try key(panel, "\u{7f}", code: 51))
        XCTAssertEqual(palette.field.stringValue, "de")
        XCTAssertEqual(palette.mode, .connect)
        editor.selectAll(nil)
        panel.sendEvent(try key(panel, "me@dev box"))
        panel.sendEvent(try key(panel, "\r", code: 36))
        XCTAssertNotNil(palette.error)
        XCTAssertEqual(palette.field.stringValue, "me@dev box")
        XCTAssertTrue(opened.isEmpty)
        editor.selectAll(nil); panel.sendEvent(try key(panel, "devbox"))
        XCTAssertNil(palette.error)
        panel.sendEvent(try key(panel, "\r", code: 36))
        XCTAssertEqual(opened, [.remote("devbox")])
        XCTAssertNil(app.palettePanel)
        app.connectRemoteHost()
        let again = try XCTUnwrap(app.palettePanel)
        XCTAssertEqual(again.palette.shown.map(\.entry.title), ["devbox", "Paste a pairing code: Pair Server…", "Clear Recent Hosts"])
        let table = try XCTUnwrap(again.palette.subviews.first?.subviews.compactMap { $0 as? NSScrollView }.first?.documentView as? NSTableView)
        again.sendEvent(try key(again, "\u{e}", code: 45, modifiers: .control, ignoring: "n"))
        XCTAssertEqual(table.selectedRow, 1)
        again.sendEvent(try key(again, "\u{10}", code: 35, modifiers: .control, ignoring: "p"))
        XCTAssertEqual(table.selectedRow, 0)
        again.sendEvent(try key(again, String(UnicodeScalar(NSDownArrowFunctionKey)!), code: 125))
        XCTAssertEqual(table.selectedRow, 1)
        again.sendEvent(try key(again, String(UnicodeScalar(NSUpArrowFunctionKey)!), code: 126))
        XCTAssertEqual(table.selectedRow, 0)
        again.sendEvent(try key(again, "\r", code: 36))
        XCTAssertEqual(opened, [.remote("devbox"), .remote("devbox")])
        app.connectRemoteHost()
        let clear = try XCTUnwrap(app.palettePanel)
        clear.palette.choose(2)
        XCTAssertTrue(app.routes.recent.isEmpty)
        clear.sendEvent(try key(clear, "\u{7f}", code: 51))
        XCTAssertEqual(clear.palette.mode, .root)
        XCTAssertEqual(clear.palette.shown.map(\.entry.title), ["New Session", "Switch to Session…", "Connect to Local Host", "Connect to Remote Host…", "Pair Server…",
                                                                "Show Windows from the Current Session", "Show Windows from the Current Location", "Show All Windows", "Theme…",
                                                                "Start Voice Chat", "Add OpenAI Key…"])
        clear.sendEvent(try key(clear, "\u{1b}", code: 53))
        XCTAssertNil(app.palettePanel)
    }

    func testCommandsRunAgainstCurrentMenuState() throws {
        final class Target: NSObject, NSMenuItemValidation {
            var enabled = true
            func validateMenuItem(_ menuItem: NSMenuItem) -> Bool { enabled }
            var calls = 0
            @objc func closeWindow() { calls += 1 }
        }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init("palette-" + UUID().uuidString))))
        let app = AppDelegate(runtime: runtime)
        let owner = try XCTUnwrap(app.open(.local, start: false))
        let previous = NSApp.mainMenu
        defer { app.closePalette(); owner.close(); NSApp.mainMenu = previous }
        let target = Target()
        let menu = NSMenu(title: "File")
        let item = menu.addItem(withTitle: "Close Window", action: #selector(Target.closeWindow), keyEquivalent: "")
        item.target = target
        NSApp.mainMenu = menu
        target.enabled = false
        app.togglePalette()
        XCTAssertEqual(app.palettePanel?.palette.shown.map(\.entry.title), ["Switch to Session…"])
        app.closePalette()
        target.enabled = true
        app.togglePalette()
        let palette = try XCTUnwrap(app.palettePanel?.palette)
        XCTAssertEqual(palette.shown.map(\.entry.title), ["Switch to Session…", "Close Window"])
        target.enabled = false
        palette.choose(1)
        XCTAssertEqual(palette.error, "Not available now")
        XCTAssertEqual(target.calls, 0)
        XCTAssertNotNil(app.palettePanel)
    }

    func testCloseSessionConfirmsAndKills() async throws {
        let dir = try koServerDir()
        _ = try await KoServer.launch(dir: dir)
        let agent = koPane("printf '\\033]7501;state=working:app=claude-code\\007hello\\r\\n'; exec /bin/cat")
        try await koPut(dir, #"[{"name":"main","windows":[{"name":"w","tree":\#(agent)}]},{"name":"survivor","windows":[{"name":"w","tree":\#(koPane())}]}]"#)
        let board = NSPasteboard(name: .init("kp-" + UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let app = AppDelegate(runtime: runtime)
        let owner = try XCTUnwrap(app.open(.local, start: false))
        let previous = NSApp.mainMenu
        defer { NSApp.mainMenu = previous }
        owner.connection.testServerDir = dir
        addTeardownBlock { @MainActor in app.closePalette(); owner.close(); board.releaseGlobally() }
        owner.start()
        let first = SessionID(number: 1), survivor = SessionID(number: 2)
        try await wait("two sessions and a working agent") { owner.snapshot?.sessions.count == 2 && closeScope(PaneProjection(owner.snapshot), target: .session(first)).ask }
        owner.perform(.selectSession(first))
        try await wait("selected session") { owner.navigation.session == first && PaneView.owner(owner.window.firstResponder) != nil }
        let pane = try XCTUnwrap(PaneView.owner(owner.window.firstResponder))
        NSApp.mainMenu = app.mainMenu()
        app.togglePalette()
        let listed = try XCTUnwrap(app.palettePanel?.palette)
        XCTAssertNil(app.current)
        app.paletteStateChanged()
        for title in ["Rename Session…", "Close Session", "Close Window"] {
            XCTAssertTrue(listed.shown.contains { $0.entry.title == title }, title)
        }
        XCTAssertNotNil(listed.shown.first { $0.entry.title == "Prompt…" })
        XCTAssertTrue(ghostty_surface_binding_action(try XCTUnwrap(pane.surface), "select_all", 10))
        try await wait("pane selection") { pane.hasSelection }
        app.paletteStateChanged()
        XCTAssertNotNil(listed.shown.first { $0.entry.title == "Prompt with Selection…" })
        app.closePalette()
        let originalSnapshot = try XCTUnwrap(owner.snapshot)
        app.renameSession()
        let stalePanel = try XCTUnwrap(app.palettePanel)
        owner.testReceiveDirectoryAndWindow(sidebarFixture { $0.serverInstance = ServerInstance("77777/1") })
        stalePanel.palette.sessionName("must-not-rename")
        XCTAssertEqual(stalePanel.palette.error, "That session is gone")
        owner.testReceiveDirectoryAndWindow(originalSnapshot)
        XCTAssertEqual(try XCTUnwrap(owner.testClient).model().layout.layout.openSessions.first?.name, originalSnapshot.sessions.first { $0.id == first }?.name)
        app.closePalette()
        app.renameSession()
        let latePanel = try XCTUnwrap(app.palettePanel)
        // The rename's edit answers off the main queue, after this palette is replaced.
        latePanel.palette.sessionName("late")
        app.closePalette()
        app.togglePalette()
        let replacement = try XCTUnwrap(app.palettePanel)
        try await wait("late rename snapshot") { owner.snapshot?.sessions.first { $0.id == first }?.name == "late" }
        XCTAssertTrue(app.palettePanel === replacement)
        XCTAssertNil(replacement.palette.error)
        app.closePalette()
        app.renameSession()
        let renamePanel = try XCTUnwrap(app.palettePanel)
        let renameEditor = try XCTUnwrap(renamePanel.firstResponder as? NSTextView)
        XCTAssertEqual(renameEditor.selectedRange(), NSRange(location: 0, length: renamePanel.palette.field.stringValue.utf16.count))
        func rename(_ name: String) throws {
            renameEditor.selectAll(nil)
            renameEditor.insertText(name, replacementRange: renameEditor.selectedRange())
            renamePanel.sendEvent(try key(renamePanel, "\r", code: 36))
        }
        try rename("survivor")
        XCTAssertEqual(renamePanel.palette.error, "A session named “survivor” already exists.")
        try rename("renamed")
        try await wait("palette renames the key window's session") { app.palettePanel == nil && owner.snapshot?.sessions.first { $0.id == first }?.name == "renamed" }
        app.closeSession()
        let alert = try XCTUnwrap(owner.preparedAlert?.alert)
        XCTAssertEqual(alert.informativeText, "A program is still running in this session. Closing the session will end it.")
        owner.respondToAlert(.alertSecondButtonReturn)
        XCTAssertEqual(owner.snapshot?.sessions.count, 2)
        app.closeSession()
        owner.respondToAlert(.alertFirstButtonReturn)
        try await wait("control follows the surviving session") { owner.navigation.session == survivor && owner.snapshot?.sessions.count == 1 }
        owner.createSession("quiet") { _ in }
        let quiet = SessionID(number: 3)
        try await wait("quiet session appears") { owner.snapshot?.sessions.contains { $0.id == quiet } == true }
        var quietSnapshot = try XCTUnwrap(owner.snapshot)
        let quietPanes = Set(PaneProjection(quietSnapshot).placements.values.filter { $0.session == quiet }.map(\.pane))
        XCTAssertFalse(quietPanes.isEmpty)
        quietSnapshot.mapItems {
            if quietPanes.contains($0.id) {
                $0.fixtureLifecycle = shellLifecycle(.idle(.init(last: nil)))
                $0.pane.mark = .none_
            }
        }
        owner.testReceiveDirectoryAndWindow(quietSnapshot)
        owner.confirmClose(.session(quiet), name: "quiet")
        XCTAssertNil(owner.preparedAlert)
        try await wait("quiet session closes without a sheet") { owner.snapshot?.sessions.contains { $0.id == quiet } == false }
    }

    func testNewSessionWithoutAWindowOpensOneOnce() async throws {
        let dir = try await koLaunched()
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init("palette-" + UUID().uuidString))))
        let app = AppDelegate(runtime: runtime)
        app.routes.ready(isDefaultLaunch: true) { host, cause in
            let owner = app.open(host, start: false, cause: cause)
            owner?.connection.testServerDir = dir
            owner?.start()
        }
        defer { app.owners.forEach { $0.close() } }
        func sessions() async throws -> Int {
            try await ko(["api", "/layout"], dir: dir).components(separatedBy: #""windows""#).count - 1
        }
        app.newSession()
        let owner = try XCTUnwrap(app.owners.first)
        XCTAssertEqual(owner.host, .local)
        try await wait("the new session") { owner.navigation.sessions.count == 2 }
        try await wait("its window is selected") { owner.navigation.session == SessionID(number: 2) }
        let created = try await sessions()
        XCTAssertEqual(created, 2, "one new session")
        owner.close()
        app.newSession()
        let pending = try XCTUnwrap(app.owners.last)
        pending.close()
        _ = app.applicationShouldHandleReopen(NSApp, hasVisibleWindows: false)
        let reopened = try XCTUnwrap(app.owners.last)
        try await wait("the reopened window connects") { reopened.snapshot != nil }
        let after = try await sessions()
        XCTAssertEqual(after, 2, "closing the pending owner drops its New Session intent")
    }
}

@MainActor private func sendKey(_ window: NSWindow?, _ text: String, code: UInt16 = 0, modifiers: NSEvent.ModifierFlags = []) throws {
    let event = try key(window, text, code: code, modifiers: modifiers)
    var rebound: [(NSMenuItem, Bool)] = []
    func bind(_ menu: NSMenu) {
        for item in menu.items {
            if let submenu = item.submenu { bind(submenu) }
            guard item.target == nil, let action = item.action else { continue }
            var responder = window?.firstResponder
            var target: AnyObject?
            while let candidate = responder {
                if candidate.responds(to: action) { target = candidate; break }
                if let supplemental = candidate.supplementalTarget(forAction: action, sender: item) { target = supplemental as AnyObject; break }
                responder = candidate.nextResponder
            }
            if target == nil, let window {
                if window.responds(to: action) { target = window }
                else if let supplemental = window.supplementalTarget(forAction: action, sender: item) { target = supplemental as AnyObject }
                else if let delegate = window.delegate, delegate.responds(to: action) { target = delegate }
            }
            guard let target else { continue }
            rebound.append((item, item.isEnabled))
            item.target = target
            if let validator = target as? NSMenuItemValidation { item.isEnabled = validator.validateMenuItem(item) }
            else if let validator = target as? NSUserInterfaceValidations { item.isEnabled = validator.validateUserInterfaceItem(item) }
            else { item.isEnabled = true }
        }
    }
    if NSApp.keyWindow == nil, let menu = NSApp.mainMenu { bind(menu) }
    defer { for (item, enabled) in rebound { item.target = nil; item.isEnabled = enabled } }
    if window?.performKeyEquivalent(with: event) == true { return }
    if NSApp.mainMenu?.performKeyEquivalent(with: event) == true { return }
    window?.sendEvent(event)
}

@MainActor private func key(_ window: NSWindow?, _ text: String, code: UInt16 = 0, modifiers: NSEvent.ModifierFlags = [], ignoring: String? = nil) throws -> NSEvent {
    try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: modifiers, timestamp: ProcessInfo.processInfo.systemUptime,
        windowNumber: window?.windowNumber ?? 0, context: nil, characters: text, charactersIgnoringModifiers: ignoring ?? text, isARepeat: false, keyCode: code))
}

@MainActor private extension PalettePrompt {
    func type(_ text: String) { textView.insertText(text, replacementRange: NSRange(location: NSNotFound, length: 0)) }
}
