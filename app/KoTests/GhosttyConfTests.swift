import AppKit
import CoreText
import GhosttyKit
import KoModel
@testable import SidebarFeed
import XCTest
@testable import Kido

@MainActor final class GhosttyConfTests: KoTestCase {
    private func fixture(_ text: String = "") throws -> String {
        let directory = try stateDir()
        addTeardownBlock { try? FileManager.default.removeItem(atPath: directory) }
        let file = directory + "/config.yaml"
        try text.write(toFile: file, atomically: true, encoding: .utf8)
        return file
    }

    func testEverySettingMapsToGhosttyWithoutDiagnostics() throws {
        XCTAssertEqual(ghostty_init(UInt(CommandLine.argc), CommandLine.unsafeArgv), GHOSTTY_SUCCESS)
        let file = try fixture("""
        app:
          font: {family: Menlo, size: 15, features: [ss13, -ss17, +liga], thicken: true, line_height: 12, blending: linear_corrected, style: {regular: Light, bold: Semibold, italic: Light Italic, bold_italic: Semibold Italic}}
          keyboard: {option_as_alt: left}
          mouse: {scroll_multiplier: {precision: 2, discrete: 4}, hide_while_typing: true}
          clipboard: {read: allow, write: deny, copy_on_select: true, paste_protection: false, trim_trailing_spaces: false}
          sidebar: {detail_font_size: 12}
          window: {unfocused_shift: -10}
          keys: {ctrl+e: 'text:X', ctrl+v: paste_from_clipboard}
          theme: {light: solarized-light, dark: solarized-dark}
        """)
        let loaded = try XCTUnwrap(GhosttyRuntime.loadConfig(file: file))
        defer { ghostty_config_free(loaded.config) }
        let paths = ThemePaths(light: ThemePaths.path("solarized-light", configFile: file), dark: ThemePaths.path("solarized-dark", configFile: file))
        XCTAssertEqual(loaded.text, """
        alpha-blending = linear-corrected
        cursor-style-blink = false
        keybind = super+k=unbind
        keybind = super+j=unbind
        keybind = super+s=unbind
        keybind = super+shift+s=unbind
        font-family = Menlo
        font-size = 15.0
        font-feature = ss13
        font-feature = -ss17
        font-feature = +liga
        font-style = Light
        font-style-bold = Semibold
        font-style-italic = Light Italic
        font-style-bold-italic = Semibold Italic
        font-thicken = true
        adjust-cell-height = 12.0%
        macos-option-as-alt = left
        mouse-scroll-multiplier = precision:2.0,discrete:4.0
        mouse-hide-while-typing = true
        copy-on-select = clipboard
        clipboard-paste-protection = false
        clipboard-trim-trailing-spaces = false
        keybind = ctrl+e=text:X
        keybind = ctrl+v=paste_from_clipboard
        theme = light:"\(paths.light)",dark:"\(paths.dark)"
        window-padding-x = 0
        window-padding-y = 0
        scrollbar = never
        clipboard-read = deny
        clipboard-write = deny

        """)
        XCTAssertEqual(loaded.diagnostics, [])
        XCTAssertNil(loaded.error)
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file, pasteboard: board))
        XCTAssertEqual(runtime.values.sidebar.detailFontSize, 12)
        XCTAssertEqual(runtime.unfocusedShift, 0.1)
        XCTAssertEqual(runtime.clipboard.read, .allow)
        XCTAssertEqual(runtime.clipboard.write, .deny)
        XCTAssertEqual(loaded.values.mouse.scrollMultiplier.precision, 2)
        XCTAssertEqual(loaded.values.mouse.scrollMultiplier.discrete, 4)
    }

    func testDefaultsAndAllEnumAlternativesHaveNoDiagnostics() throws {
        XCTAssertEqual(ghostty_init(UInt(CommandLine.argc), CommandLine.unsafeArgv), GHOSTTY_SUCCESS)
        for option in ["off", "on", "left", "right"] {
            for copy in ["false", "true"] {
                let file = try fixture("app: {keyboard: {option_as_alt: \(option)}, clipboard: {copy_on_select: \(copy)}}\n")
                let loaded = try XCTUnwrap(GhosttyRuntime.loadConfig(file: file))
                XCTAssertEqual(loaded.diagnostics, [], loaded.text)
                XCTAssertNil(loaded.error)
                ghostty_config_free(loaded.config)
            }
        }
        let file = try fixture()
        let loaded = try XCTUnwrap(GhosttyRuntime.loadConfig(file: file))
        defer { ghostty_config_free(loaded.config) }
        XCTAssertEqual(loaded.diagnostics, [])
        XCTAssertTrue(loaded.text.contains("font-family = \(NSFont.monospacedSystemFont(ofSize: 13, weight: .regular).familyName!)\n"))
        XCTAssertTrue(loaded.text.contains("copy-on-select = none\n"))
        XCTAssertTrue(loaded.text.contains("macos-option-as-alt = false\n"))
        XCTAssertTrue(loaded.text.hasSuffix("clipboard-read = deny\nclipboard-write = deny\n"))
    }

    func testEveryKeyActionIsAcceptedByGhostty() throws {
        XCTAssertEqual(ghostty_init(UInt(CommandLine.argc), CommandLine.unsafeArgv), GHOSTTY_SUCCESS)
        for action in ["text:X", "csi:1;5A", "esc:b", "unbind", "paste_from_clipboard", "copy_to_clipboard", "increase_font_size:1.5", "decrease_font_size:0.5", "reset_font_size"] {
            let data = try JSONSerialization.data(withJSONObject: ["app": ["keys": ["ctrl+e": action]]])
            let file = try fixture(String(decoding: data, as: UTF8.self))
            let loaded = try XCTUnwrap(GhosttyRuntime.loadConfig(file: file))
            XCTAssertEqual(loaded.diagnostics, [], action)
            XCTAssertTrue(loaded.text.contains("keybind = ctrl+e=\(action)\n"))
            ghostty_config_free(loaded.config)
        }
    }

    func testSystemMonospacedFamilyMatchesCoreTextDiscovery() throws {
        let font = NSFont.monospacedSystemFont(ofSize: 13, weight: .regular)
        let family = try XCTUnwrap(font.familyName)
        let descriptor = CTFontDescriptorCreateWithAttributes([kCTFontFamilyNameAttribute: family] as CFDictionary)
        let matches = try XCTUnwrap(CTFontDescriptorCreateMatchingFontDescriptors(descriptor, nil) as? [CTFontDescriptor])
        let regular = try XCTUnwrap(matches.first { (CTFontDescriptorCopyAttribute($0, kCTFontStyleNameAttribute) as? String) == "Regular" })
        let face = CTFontCreateWithFontDescriptor(regular, 13, nil)
        XCTAssertEqual(CTFontCopyPostScriptName(face) as String, font.fontName)
        let weight = try XCTUnwrap((CTFontCopyTraits(face) as NSDictionary)[kCTFontWeightTrait] as? NSNumber)
        XCTAssertEqual(weight.doubleValue, 0)
        let light = try XCTUnwrap(matches.first { (CTFontDescriptorCopyAttribute($0, kCTFontStyleNameAttribute) as? String) == "Light" })
        let lightWeight = try XCTUnwrap((CTFontCopyTraits(CTFontCreateWithFontDescriptor(light, 13, nil)) as NSDictionary)[kCTFontWeightTrait] as? NSNumber)
        XCTAssertLessThan(lightWeight.doubleValue, weight.doubleValue)
    }

    func testThemeChecksAndResolution() throws {
        XCTAssertEqual(ghostty_init(UInt(CommandLine.argc), CommandLine.unsafeArgv), GHOSTTY_SUCCESS)
        let file = try fixture()
        let directory = URL(fileURLWithPath: file).deletingLastPathComponent().appendingPathComponent("themes")
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        for name in ThemePaths.bundled {
            let path = ThemePaths.path(name, configFile: file)
            XCTAssertTrue(path.hasPrefix(Bundle.main.resourceURL!.path))
            XCTAssertNil(ThemeFile(path).problem, name)
            try "font-family = wrong\n".write(to: directory.appendingPathComponent(name), atomically: true, encoding: .utf8)
            XCTAssertEqual(ThemePaths.path(name, configFile: file), path)
        }
        let user = directory.appendingPathComponent("custom")
        try "background = #123456\nforeground = white\n".write(to: user, atomically: true, encoding: .utf8)
        XCTAssertEqual(ThemePaths.path("custom", configFile: file), user.path)
        XCTAssertNil(ThemeFile(user.path).problem)
        try "font-family = x\n".write(to: user, atomically: true, encoding: .utf8)
        XCTAssertEqual(ThemeFile(user.path).problem, .invalid("unsupported key \"font-family\""))
        try "unknown-key = x\n".write(to: user, atomically: true, encoding: .utf8)
        XCTAssertTrue(ThemeFile(user.path).problem?.text.contains("unknown-key") == true)
        try "app: {theme: custom}\n".write(toFile: file, atomically: true, encoding: .utf8)
        let loaded = try XCTUnwrap(GhosttyRuntime.loadConfig(file: file))
        defer { ghostty_config_free(loaded.config) }
        XCTAssertEqual(loaded.error?.path, user.path)
        XCTAssertTrue(loaded.text.contains(GhosttyConf.theme(ThemePaths(light: ThemePaths.path("kido-light", configFile: file), dark: ThemePaths.path("kido-dark", configFile: file)))))
    }

    func testThemesCannotLoadOtherFiles() throws {
        XCTAssertEqual(ghostty_init(UInt(CommandLine.argc), CommandLine.unsafeArgv), GHOSTTY_SUCCESS)
        let file = try fixture("app: {theme: custom}\n")
        let directory = ThemePaths.directory(configFile: file)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        let theme = directory.appendingPathComponent("custom")
        let other = directory.appendingPathComponent("other")
        try "nested-file-was-read = true\n".write(to: other, atomically: true, encoding: .utf8)
        for key in ["theme", "config-file"] {
            for value in [other.path, "example"] {
                try "\(key) = \(value)\n".write(to: theme, atomically: true, encoding: .utf8)
                XCTAssertEqual(ThemeFile(theme.path).problem, .invalid("unsupported key \"\(key)\""))
                let loaded = try XCTUnwrap(GhosttyRuntime.loadConfig(file: file))
                defer { ghostty_config_free(loaded.config) }
                XCTAssertEqual(loaded.diagnostics, [])
                XCTAssertEqual(loaded.error?.path, theme.path)
                XCTAssertNil(loaded.error?.problem.line)
                XCTAssertNil(loaded.error?.problem.column)
            }
            try "\(key) = \(other.path)\n".write(to: theme, atomically: true, encoding: .utf8)
            let config = try XCTUnwrap(ghostty_config_new())
            defer { ghostty_config_free(config) }
            let text = GhosttyConf.theme(ThemePaths(light: theme.path, dark: theme.path)) + "\n"
            ghostty_config_load_string(config, text, UInt(text.utf8.count), "/kido")
            ghostty_config_finalize(config)
            XCTAssertEqual(ghostty_config_diagnostics_count(config), 0)
        }
    }

    func testThemePathsQuoteDelimitersAndKeepTrailingWhitespace() throws {
        XCTAssertEqual(ghostty_init(UInt(CommandLine.argc), CommandLine.unsafeArgv), GHOSTTY_SUCCESS)
        let root = try stateDir()
        addTeardownBlock { try? FileManager.default.removeItem(atPath: root) }
        let directory = URL(fileURLWithPath: root).appendingPathComponent("comma,colon:")
        let themes = directory.appendingPathComponent("themes")
        try FileManager.default.createDirectory(at: themes, withIntermediateDirectories: true)
        let theme = themes.appendingPathComponent("custom ")
        try "background = #123456\n".write(to: theme, atomically: true, encoding: .utf8)
        let file = directory.appendingPathComponent("config.yaml")
        try "app: {theme: 'custom '}\n".write(to: file, atomically: true, encoding: .utf8)
        for override in [nil, "custom "] as [String?] {
            let loaded = try XCTUnwrap(GhosttyRuntime.loadConfig(file: file.path, override: override))
            defer { ghostty_config_free(loaded.config) }
            XCTAssertTrue(loaded.text.contains("theme = light:\"\(theme.path)\",dark:\"\(theme.path)\"\n"))
            XCTAssertEqual(loaded.diagnostics, [])
            XCTAssertNil(loaded.error)
            let background = try XCTUnwrap(GhosttyRuntime.color("background", config: loaded.config).usingColorSpace(.sRGB))
            XCTAssertEqual(background.redComponent, 18.0 / 255, accuracy: 0.000001)
            XCTAssertEqual(background.greenComponent, 52.0 / 255, accuracy: 0.000001)
            XCTAssertEqual(background.blueComponent, 86.0 / 255, accuracy: 0.000001)
        }
    }

    func testBadLaunchUsesDefaultsAndReloadKeepsLastSettings() throws {
        let file = try fixture("app: {font: {size: bad}}\n")
        let board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file, pasteboard: board))
        XCTAssertEqual(runtime.values.font.size, 13)
        XCTAssertTrue(runtime.configError?.problem.message.contains("size") == true)
        XCTAssertEqual(runtime.values.sidebar.sessions, .current)
        func reload(_ text: String) {
            let done = expectation(description: "reload")
            runtime.onConfigChange = { done.fulfill() }
            do { try text.write(toFile: file, atomically: true, encoding: .utf8) } catch { XCTFail("\(error)") }
            wait(for: [done], timeout: 5)
            runtime.onConfigChange = {}
        }
        reload("app: {font: {size: 20}, sidebar: {detail_font_size: 12, sessions: all}}\n")
        XCTAssertEqual(runtime.values.font.size, 20)
        XCTAssertEqual(runtime.values.sidebar.detailFontSize, 12)
        XCTAssertNil(runtime.configError)
        XCTAssertEqual(runtime.values.sidebar.sessions, .all)
        reload("app: {sidebar: {sessions: invalid}}\n")
        XCTAssertEqual(runtime.values.sidebar.sessions, .all)
        reload("app: {font: {size: wrong}}\n")
        XCTAssertEqual(runtime.values.font.size, 20)
        XCTAssertEqual(runtime.values.sidebar.detailFontSize, 12)
        XCTAssertNotNil(runtime.configError)
        reload("")
        XCTAssertNil(runtime.configError)
        XCTAssertEqual(runtime.values.font.size, 13)
        XCTAssertEqual(runtime.values.sidebar.sessions, .current)
    }

    func testFlatSidebarGeometry() throws {
        let defaults = try AppConfig.defaults().config.app.sidebar
        for settings in [defaults, .init(detailFontSize: 13, fontSize: 18, sessions: .current)] {
            let metrics = SidebarMetrics(settings)
            let list = SidebarView(metrics: metrics)
            list.frame = NSRect(x: 0, y: 0, width: 329, height: 500)
            list.layoutSubtreeIfNeeded()
            XCTAssertEqual(list.table.enclosingScrollView?.contentInsets.left, 0)
            let cases: [(Int, SidebarRow.Status)] = [(0, .running), (1, .running), (2, .running), (0, .working)]
            for (indent, status) in cases {
                var row = SidebarRow(id: .pane(SessionID(number: 0), PaneID(number: 0)), kind: .program(nil), indent: indent, title: "Terminal", second: .none, status: status, focus: .none, root: WindowID(number: 0), started: 0)
                row.placement = .first(number: 1)
                let cell = SidebarCell(metrics)
                cell.frame = NSRect(x: 0, y: 0, width: 329, height: metrics.height(row))
                cell.configure(row, now: 65_000_000_000)
                cell.layoutSubtreeIfNeeded()
                XCTAssertEqual(metrics.height(row), settings.fontSize == 14 ? 23 : 28)
                XCTAssertEqual(cell.visualTitleRect.minX, indent == 0 ? 12 + (settings.detailFontSize * 1.4).rounded() + 6 : 38 + CGFloat(indent - 1) * settings.fontSize)
                if settings.fontSize == 14 { XCTAssertEqual(cell.visualTitleRect.minX, [32, 38, 52][indent]) }
                let baseline = cell.visualTitleRect.minY + metrics.regular.ascender
                if indent == 0, status == .running {
                    let bitmap = try XCTUnwrap(cell.bitmapImageRepForCachingDisplay(in: cell.bounds))
                    cell.cacheDisplay(in: cell.bounds, to: bitmap)
                    let scale = CGFloat(bitmap.pixelsHigh) / cell.bounds.height
                    func inkMiddle(_ rect: NSRect) throws -> CGFloat {
                        var first: Int?
                        var last: Int?
                        for y in 0..<bitmap.pixelsHigh {
                            for x in 0..<bitmap.pixelsWide where rect.contains(NSPoint(x: (CGFloat(x) + 0.5) / scale, y: (CGFloat(y) + 0.5) / scale)) {
                                if bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0 > 0.5 {
                                    first = first ?? y
                                    last = y
                                }
                            }
                        }
                        return CGFloat(try XCTUnwrap(first) + XCTUnwrap(last) + 1) / (2 * scale)
                    }
                    let capital = NSRect(x: cell.visualTitleRect.minX, y: cell.visualTitleRect.minY, width: ("T" as NSString).size(withAttributes: [.font: metrics.regular]).width, height: cell.visualTitleRect.height)
                    let digit = NSRect(x: cell.clockRect.minX, y: 0, width: ("0" as NSString).size(withAttributes: [.font: metrics.code]).width, height: cell.bounds.height)
                    let digitMiddle = try inkMiddle(digit)
                    let capitalMiddle = try inkMiddle(capital)
                    XCTAssertEqual(digitMiddle, capitalMiddle, accuracy: 0.5)
                    Swift.print("CLOCK INK size=\(settings.fontSize) digit=\(digitMiddle) capital=\(capitalMiddle)")
                }
                XCTAssertEqual(cell.visualNumberRect.minY + metrics.code.ascender, baseline)
                XCTAssertEqual(cell.close.frame.maxX, cell.bounds.width - 8)
                let markWidth: CGFloat = 6
                XCTAssertEqual(cell.visualMarkCenter.x + markWidth / 2, cell.bounds.width - 8)
                XCTAssertEqual(cell.clockRect.maxX + 6, cell.visualMarkCenter.x - markWidth / 2)
                let second = SidebarRow(id: row.id, kind: row.kind, indent: indent, title: row.title, second: .record(msg: "working"), status: row.status, focus: .none, root: row.root)
                XCTAssertEqual(metrics.height(second), settings.fontSize == 14 ? 37 : 45)
            }
        }
    }

    func testQuietRowMarkSlot() throws {
        let metrics = SidebarMetrics(try AppConfig.defaults().config.app.sidebar)
        let session = SessionID(number: 0)
        let pane = PaneID(number: 0)
        let root = WindowID(number: 0)
        let target = Snapshot.Position(session: session, window: root, pane: pane)
        func cell(_ row: SidebarRow) -> SidebarCell {
            let cell = SidebarCell(metrics)
            cell.frame = NSRect(x: 0, y: 0, width: 180, height: metrics.height(row))
            cell.configure(row, now: 65_000_000_000)
            cell.layoutSubtreeIfNeeded()
            return cell
        }
        func paneCell(_ status: SidebarRow.Status) -> SidebarCell {
            var row = SidebarRow(id: .pane(session, pane), kind: .pane(target, .pane), indent: 0,
                                 title: "A terminal title long enough to truncate", second: .none, status: status, focus: .none, root: root, started: 0)
            row.disclosure = .branch(expanded: false, hidden: [.init(status: .quiet)])
            row.indicatorDescription = status == .quiet ? "idle" : "working"
            return cell(row)
        }
        func slotHasInk(_ cell: SidebarCell) throws -> Bool {
            let bitmap = try XCTUnwrap(cell.bitmapImageRepForCachingDisplay(in: cell.bounds))
            cell.cacheDisplay(in: cell.bounds, to: bitmap)
            let scale = CGFloat(bitmap.pixelsWide) / cell.bounds.width
            let center = cell.visualMarkCenter.x
            let columns = Int((center - 3) * scale)..<Int((center + 3) * scale)
            return columns.contains { x in
                (0..<bitmap.pixelsHigh).contains { y in (bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0 }
            }
        }
        let quiet = paneCell(.quiet)
        let working = paneCell(.working)
        XCTAssertEqual(quiet.visualTitleRect, working.visualTitleRect)
        XCTAssertGreaterThan(quiet.clockRect.width, 0)
        XCTAssertEqual(quiet.clockRect, working.clockRect)
        XCTAssertEqual(quiet.accessibilityLabel(), "A terminal title long enough to truncate, 1 folded children, idle")
        XCTAssertGreaterThan(quiet.children.frame.width, 0)
        XCTAssertEqual(quiet.children.frame, working.children.frame)
        XCTAssertFalse(try slotHasInk(quiet))
        XCTAssertTrue(try slotHasInk(working))
        let record = cell(SidebarRow(id: .program(session, pane, Data("record".utf8)), kind: .program(nil), indent: 1,
                                     title: "Record", second: .none, status: .quiet, focus: .none, root: root))
        XCTAssertFalse(try slotHasInk(record))
    }

    func testFoldMarksFitAtMaximumDetailSize() throws {
        let metrics = SidebarMetrics(.init(detailFontSize: 16, fontSize: 20, sessions: .current))
        let font = NSFont.monospacedSystemFont(ofSize: 16, weight: .regular)
        for expanded in [false, true] {
            var row = SidebarRow(id: .pane(.init(number: 0), .init(number: 0)), kind: .program(nil), indent: 0, title: "Parent", second: .none, status: .quiet, focus: .none, root: .init(number: 0))
            row.disclosure = .branch(expanded: expanded, hidden: expanded ? [] : [.init(status: .running)])
            let cell = SidebarCell(metrics)
            cell.frame = NSRect(x: 0, y: 0, width: 360, height: metrics.height(row))
            cell.configure(row, now: 0)
            cell.layoutSubtreeIfNeeded()
            let glyph = (expanded ? "⌄" : "›") as NSString
            let width = ceil(glyph.size(withAttributes: [.font: font]).width)
            XCTAssertGreaterThan(width, 8)
            XCTAssertEqual(cell.visualChevronRect.width, width)
            XCTAssertEqual(cell.visualChevronRect.minX, cell.visualTitleRect.maxX + 6)
            XCTAssertTrue(cell.disclosure.frame.contains(NSPoint(x: cell.visualChevronRect.midX, y: cell.visualMarkCenter.y)))
            if !expanded {
                XCTAssertEqual(cell.children.frame.minX, cell.visualChevronRect.maxX + 4)
                XCTAssertEqual(cell.disclosure.frame.maxX, cell.children.frame.maxX)
            }
        }
    }

    func testSidebarLaunchUsesConfiguredInsetsWithoutAMetricsUpdate() throws {
        let list = SidebarView(metrics: SidebarMetrics(.init(detailFontSize: 13, fontSize: 18, sessions: .current)))
        list.frame = NSRect(x: 0, y: 0, width: 329, height: 500)
        list.layoutSubtreeIfNeeded()
        let scroll = try XCTUnwrap(list.table.enclosingScrollView)
        XCTAssertEqual(scroll.contentInsets.left, 0)
        XCTAssertEqual(scroll.contentInsets.right, 0)
        XCTAssertEqual(scroll.scrollerInsets.right, 0)
        XCTAssertEqual(list.table.frame.width, 329)
    }

    func testSidebarSizesReloadWithoutReplacingRows() throws {
        let file = try fixture()
        let board = NSPasteboard(name: .init(UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file, pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close(); board.releaseGlobally() }
        let list = owner.sidebar.list
        let phase = KoSchema.Phase.running(.init(fullscreen: false, origin: .command(.init(command: "make", startedAt: 0))))
        let pane = KoSchema.PaneJson(command: [], cwd: "/tmp", id: PaneID(number: 1), inbox: false, label: "Building", mark: .running, recordsSeen: false, started: 0,
            status: .init(kind: .host(.init(pane: .terminal(.init(phase: phase)))), programStatus: .init(records: [.working(.init(id: "task", msg: "Reading", started: 0))], serial: 0), since: 0, title: "Building"), surface: .terminal(.init()), title: "Building", vars: [:])
        let snapshot = Snapshot(clock: .init(now: 0, local: 0), client: .init(session: SessionID(number: 0), window: WindowID(number: 1), pane: PaneID(number: 1)), serverInstance: .init("4242/1791000000"), sessions: [.init(id: SessionID(number: 0), name: "main", nodes: [.item(Item(pane: pane, runtime: .known(.init(kind: .ssh, name: "buildbox", source: .config, state: .up), routed: false)), WindowID(number: 1))])])
        list.showFixture(snapshot)
        list.setExpanded(.pane(snapshot.client.session, pane.id), true)
        list.runtimeSection.rows = [.init(runtime: .init(kind: .ssh, name: "buildbox", source: .config, state: .down), panes: 0, stopping: false)]
        list.runtimeSection.collapsed = false
        owner.window.layoutIfNeeded()
        list.layoutSubtreeIfNeeded()
        let table = list.table
        let scroll = try XCTUnwrap(table.enclosingScrollView)
        scroll.contentInsets.top = 12
        scroll.contentInsets.bottom = 7
        let cell = try XCTUnwrap(table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? SidebarCell)
        var numbered = snapshot
        numbered.sessions[0].openNodes = (1...10).map { number in
            var numberedPane = pane
            numberedPane.id = PaneID(number: UInt32(number))
            return .item(Item(pane: numberedPane), WindowID(number: UInt32(number)))
        }
        let numberedRows = sidebarRows(numbered)
        XCTAssertEqual(list.metrics.numberColumn, 14)
        cell.configure(numberedRows[0], now: 0)
        cell.layoutSubtreeIfNeeded()
        XCTAssertEqual(cell.visualNumberRect.maxX, 26, accuracy: 0.5)
        cell.configure(numberedRows[9], now: 0)
        cell.layoutSubtreeIfNeeded()
        XCTAssertGreaterThanOrEqual(cell.visualNumberRect.minX, 12)
        XCTAssertEqual(cell.visualNumberRect.maxX, 26)
        var clockRow = sidebarRows(snapshot)[0]
        clockRow.started = 0
        cell.configure(clockRow, now: 65_000_000_000)
        cell.layoutSubtreeIfNeeded()
        let clock = cell.clock
        let oldWidth = cell.clockRect.width
        XCTAssertEqual(table.rect(ofRow: 0).height, 23)
        XCTAssertEqual(table.rect(ofRow: 1).height, 37)
        XCTAssertEqual(list.runtimeSection.frame.height, 55 + 1 / owner.window.backingScaleFactor)
        func reload(_ text: String) throws {
            let changed = expectation(description: "sidebar config reload")
            runtime.onConfigChange = { owner.updateAppearance(); changed.fulfill() }
            try text.write(toFile: file, atomically: true, encoding: .utf8)
            wait(for: [changed], timeout: 5)
            runtime.onConfigChange = {}
            owner.window.layoutIfNeeded()
            list.layoutSubtreeIfNeeded()
            table.tile()
        }
        try reload("app: {sidebar: {font_size: 18, detail_font_size: 13}}\n")
        XCTAssertEqual(table.rect(ofRow: 0).height, 28)
        XCTAssertEqual(table.rect(ofRow: 1).height, 45)
        XCTAssertTrue(table.view(atColumn: 0, row: 0, makeIfNecessary: false) === cell)
        XCTAssertEqual(cell.clock, clock)
        XCTAssertEqual(scroll.contentInsets.top, 12)
        XCTAssertEqual(scroll.contentInsets.bottom, 7)
        XCTAssertGreaterThan(cell.clockRect.width, oldWidth)
        XCTAssertEqual(list.runtimeSection.rowRect(0).height, 33)
        XCTAssertEqual(list.runtimeSection.frame.height, 66 + 1 / owner.window.backingScaleFactor)
        XCTAssertEqual((cell.runtimeText?.attribute(.font, at: 0, effectiveRange: nil) as? NSFont)?.pointSize, 13)
        try reload("app: {sidebar: {font_size: bad}}\n")
        XCTAssertEqual(table.rect(ofRow: 0).height, 28)
        try reload("app: {sidebar: {font_size: 10, detail_font_size: 16}}\n")
        XCTAssertEqual(table.rect(ofRow: 0).height, 18)
        XCTAssertEqual(table.rect(ofRow: 1).height, 32)
        try reload("app: {sidebar: {font_size: 20, detail_font_size: 16}}\n")
        XCTAssertEqual(table.rect(ofRow: 0).height, 31)
        XCTAssertEqual(table.rect(ofRow: 1).height, 51)
        try reload("")
        XCTAssertEqual(table.rect(ofRow: 0).height, 23)
        XCTAssertEqual(table.rect(ofRow: 1).height, 37)
        var folded = snapshot
        folded.client = .init(session: snapshot.client.session, window: snapshot.client.window, pane: PaneID(number: 99))
        var foldedPane = pane
        foldedPane.fixedTitle = "Sidebar title"
        foldedPane.label = "Sidebar title"
        folded.sessions[0].openNodes = [.item(Item(pane: foldedPane), snapshot.client.window)]
        list.showFixture(folded)
        list.setExpanded(.pane(folded.client.session, foldedPane.id), false)
        let foldedRow = try XCTUnwrap(sidebarRows(folded).first)
        let foldedCell = try XCTUnwrap(table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? SidebarCell)
        XCTAssertFalse(foldedRow.hidden.isEmpty)
        Sidebar.grantFocus(in: owner.window) { owner.window.makeFirstResponder(table) }
        table.keyboardSelection = true
        for selected in [false, true, false] {
            if selected { table.selectRowIndexes([0], byExtendingSelection: false) } else { table.deselectAll(nil) }
            foldedCell.layoutSubtreeIfNeeded()
            let font = list.metrics.regular
            let width = ceil((foldedRow.title as NSString).size(withAttributes: [.font: font]).width)
            XCTAssertEqual(foldedCell.children.frame.minX, list.metrics.leading(foldedRow) + width + 10 + list.metrics.closedFoldWidth)
        }
        table.selectRowIndexes([0], byExtendingSelection: false)
        table.keyboardSelection = false
        foldedCell.layoutSubtreeIfNeeded()
        let width = ceil((foldedRow.title as NSString).size(withAttributes: [.font: list.metrics.regular]).width)
        XCTAssertEqual(foldedCell.children.frame.minX, list.metrics.leading(foldedRow) + width + 10 + list.metrics.closedFoldWidth)
    }

    func testSidebarDisclosureClicksKeysAndSessionState() throws {
        let board = NSPasteboard(name: .init(UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close(); board.releaseGlobally() }
        let list = owner.sidebar.list, table = list.table
        let pane = KoSchema.PaneJson(command: [], cwd: "/tmp", id: .init(number: 0), label: "Parent", mark: .none_, recordsSeen: false, started: 0,
            status: .init(kind: .host(.init(pane: .terminal(.init(phase: .idle(.init()))))), programStatus: .init(records: [.working(.init(id: "a", title: "Display-only parent")), .working(.init(id: "a/b", title: "Child"))], serial: 0), since: 0, title: "Parent"), surface: .terminal(.init()), title: "Parent", vars: [:])
        var otherPane = pane
        otherPane.id = .init(number: 1)
        let snapshot = Snapshot(clock: .init(now: 0, local: 0), client: .init(session: .init(number: 0), window: .init(number: 0), pane: pane.id), serverInstance: .init("4242/1791000000"), sessions: [
            .init(id: .init(number: 0), name: "main", nodes: [.item(Item(pane: pane), .init(number: 0))]),
            .init(id: .init(number: 1), name: "other", nodes: [.item(Item(pane: otherPane), .init(number: 1))])
        ])
        list.showFixture(snapshot)
        owner.window.layoutIfNeeded()
        list.layoutSubtreeIfNeeded()
        var navigations = 0, selections = 0, intents = 0
        list.activateDestination = { destination, _ in
            navigations += 1
            if case .pane(_, .some) = destination.selection { selections += 1 }
        }
        list.onIntent = { intents += 1 }
        let selected = table.selectedRow
        let responder = owner.window.firstResponder
        func cell(_ row: Int = 0) throws -> SidebarCell {
            let cell = try XCTUnwrap(table.view(atColumn: 0, row: row, makeIfNecessary: true) as? SidebarCell)
            cell.layoutSubtreeIfNeeded()
            return cell
        }
        func click(cluster: Bool) throws {
            let cell = try cell()
            let rect = cluster ? cell.children.frame : cell.disclosure.frame
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: cell.convert(NSPoint(x: rect.midX, y: rect.midY), to: nil), modifierFlags: [], timestamp: 0, windowNumber: owner.window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1))
            table.mouseDown(with: event)
        }
        XCTAssertEqual(table.numberOfRows, 1)
        XCTAssertEqual(try cell().disclosure.accessibilityValue() as? Int, 0)
        XCTAssertEqual(try cell().disclosure.accessibilityRole(), .disclosureTriangle)
        XCTAssertEqual(try cell().disclosure.accessibilityCustomActions()?.first?.name, "Expand")
        try click(cluster: true)
        XCTAssertEqual(table.numberOfRows, 2)
        XCTAssertEqual(try cell().disclosure.accessibilityValue() as? Int, 1)
        XCTAssertEqual(try cell().disclosure.accessibilityCustomActions()?.first?.name, "Collapse")
        try click(cluster: false)
        XCTAssertEqual(table.numberOfRows, 1)
        XCTAssertTrue(try cell().disclosure.accessibilityPerformPress())
        XCTAssertEqual(table.numberOfRows, 2)
        XCTAssertEqual(table.selectedRow, selected)
        XCTAssertTrue(owner.window.firstResponder === responder)
        XCTAssertEqual(navigations, 0)
        XCTAssertEqual(selections, 0)
        XCTAssertEqual(intents, 0)
        XCTAssertEqual(try cell(1).accessibilityRole(), .group)
        XCTAssertFalse(try cell(1).accessibilityPerformPress())
        Sidebar.grantFocus(in: owner.window) { owner.window.makeFirstResponder(table) }
        table.keyboardSelection = true
        table.selectRowIndexes([1], byExtendingSelection: false)
        let beforeKeys = intents
        func key(_ code: UInt16) throws {
            table.keyDown(with: try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: owner.window.windowNumber, context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: code)))
        }
        try key(124)
        try key(124)
        XCTAssertEqual(table.numberOfRows, 3)
        XCTAssertEqual(table.selectedRow, 1)
        try key(123)
        XCTAssertEqual(table.numberOfRows, 2)
        try key(36)
        XCTAssertEqual(navigations, 0)
        XCTAssertEqual(selections, 0)
        XCTAssertEqual(intents, beforeKeys)
        list.runtimeSection.configError = "Runtime configuration unavailable"
        table.deselectAll(nil)
        list.runtimeSection.selection = .header
        Sidebar.grantFocus(in: owner.window) { owner.window.makeFirstResponder(list.runtimeSection) }
        list.runtimeSection.keyDown(with: try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: owner.window.windowNumber, context: nil, characters: "", charactersIgnoringModifiers: "", isARepeat: false, keyCode: 126)))
        XCTAssertEqual(table.selectedRow, 1, "Up from Runtimes reaches the display-only parent")
        XCTAssertTrue(owner.window.firstResponder === table)
        list.runtimeSection.configError = nil
        try key(124)
        var other = snapshot
        other.client = .init(session: .init(number: 1), window: .init(number: 1), pane: otherPane.id)
        list.showFixture(other)
        XCTAssertEqual(table.numberOfRows, 1)
        list.showFixture(snapshot)
        XCTAssertEqual(table.numberOfRows, 3)
        XCTAssertEqual(try cell(1).disclosure.accessibilityValue() as? Int, 1)
        table.selectRowIndexes([1], byExtendingSelection: false)
        let beforeCollapse = owner.window.firstResponder
        list.setExpanded(.pane(snapshot.client.session, pane.id), false)
        XCTAssertEqual(table.selectedRow, 0, "folded descendants select the nearest visible ancestor")
        XCTAssertTrue(owner.window.firstResponder === beforeCollapse)
        XCTAssertEqual(navigations, 0)
        list.setExpanded(.pane(snapshot.client.session, pane.id), true)
        var removed = snapshot
        var withoutRecords = pane
        withoutRecords.status?.programStatus.records = []
        removed.sessions[0].openNodes = [.item(Item(pane: withoutRecords), .init(number: 0))]
        list.showFixture(removed)
        list.showFixture(snapshot)
        XCTAssertEqual(table.numberOfRows, 2)
        XCTAssertEqual(try cell(1).disclosure.accessibilityValue() as? Int, 0, "a recreated record starts folded")
        let base = try XCTUnwrap(sidebarRows(snapshot).first)
        let deep = SidebarRow(disclosure: base.disclosure, id: .program(snapshot.client.session, pane.id, Data("deep".utf8)), kind: .program(nil), indent: 9, title: "Deep parent", second: .none, status: .running, focus: .none, root: snapshot.client.window, started: 0)
        let deepCell = SidebarCell(list.metrics)
        deepCell.frame = NSRect(x: 0, y: 0, width: list.metrics.minimumWidth - 20, height: list.metrics.height(deep))
        deepCell.configure(deep, now: 445_500_000_000_000)
        deepCell.layoutSubtreeIfNeeded()
        XCTAssertTrue(deepCell.visualTitle.isEmpty)
        XCTAssertEqual(deepCell.disclosure.frame.width, list.metrics.closedFoldWidth)
        XCTAssertLessThanOrEqual(deepCell.disclosure.frame.maxX, deepCell.clockRect.minX - 8)
        XCTAssertLessThanOrEqual(deepCell.disclosure.frame.maxX, deepCell.bounds.maxX)
        var summarized = base
        summarized.disclosure = .branch(expanded: false, hidden: Array(repeating: .init(status: .running), count: 9))
        let metrics = SidebarMetrics(.init(detailFontSize: 11, fontSize: 14, sessions: .current))
        let cell = SidebarCell(metrics)
        cell.frame = NSRect(x: 0, y: 0, width: metrics.minimumWidth - 20, height: metrics.height(summarized))
        cell.configure(summarized, now: 0)
        cell.layoutSubtreeIfNeeded()
        let center: CGFloat = metrics.top + metrics.regular.ascender - metrics.regular.capHeight / 2
        XCTAssertEqual(cell.children.circleCount, 6)
        XCTAssertEqual(cell.visualChevronRect.size, NSSize(width: metrics.closedFoldWidth, height: metrics.titleLine))
        XCTAssertEqual(cell.visualChevronRect.minX, cell.visualTitleRect.maxX + 6)
        XCTAssertEqual(cell.visualChevronRect.midY, center)
        XCTAssertEqual(cell.children.frame.minX, cell.visualChevronRect.maxX + 4)
        XCTAssertEqual(cell.disclosure.frame.midY, center)
        XCTAssertEqual(cell.children.frame.midY, center)
        XCTAssertEqual(cell.close.frame.midY, center)
        let glyphCenter = cell.children.countTextOrigin.y + metrics.code.ascender - metrics.code.capHeight / 2
        XCTAssertEqual(cell.children.convert(NSPoint(x: 0, y: glyphCenter), to: cell).y, center)
        let narrow = SidebarRow(disclosure: summarized.disclosure, id: deep.id, kind: .program(nil), indent: 3, title: "A long nested record title that truncates before its hidden children", second: .none, status: .running, focus: .none, root: base.root, started: 0)
        let narrowCell = SidebarCell(list.metrics)
        narrowCell.frame = NSRect(x: 0, y: 0, width: list.metrics.minimumWidth - 20, height: list.metrics.height(narrow))
        narrowCell.configure(narrow, now: 3_600_000_000_000)
        narrowCell.layoutSubtreeIfNeeded()
        XCTAssertTrue(narrowCell.visualTitle.hasSuffix("…"))
        XCTAssertLessThan(narrowCell.visualTitleRect.maxX, narrowCell.clockRect.minX - 8)
        XCTAssertEqual(narrowCell.visualChevronRect.size, NSSize(width: narrowCell.metrics.closedFoldWidth, height: metrics.titleLine))
        XCTAssertEqual(narrowCell.visualChevronRect.minX, narrowCell.visualTitleRect.maxX + 6)
        XCTAssertEqual(narrowCell.disclosure.frame.minX, narrowCell.visualTitleRect.maxX + 6)
        XCTAssertEqual(narrowCell.children.frame.minX, narrowCell.disclosure.frame.minX + narrowCell.metrics.closedFoldWidth + 4)
    }

    func testSidebarFooterUsesItsNewHeaderAndActionRectsAtLargeSizes() throws {
        let section = RuntimeSection(metrics: SidebarMetrics(try AppConfig.defaults().config.app.sidebar))
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 329, height: 240), styleMask: [], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = section
        defer { window.close() }
        let original = UserDefaults.standard.object(forKey: "runtimesCollapsed")
        defer {
            if let original { UserDefaults.standard.set(original, forKey: "runtimesCollapsed") }
            else { UserDefaults.standard.removeObject(forKey: "runtimesCollapsed") }
        }
        let row = KoSchema.ClientRuntime(kind: .ssh, name: "buildbox", source: .config, state: .down)
        section.rows = [.init(runtime: row, panes: 0, stopping: false)]
        var actions = 0
        section.start = { _ in actions += 1 }
        func click(_ point: NSPoint, count: Int = 1) throws {
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: .leftMouseDown, location: section.convert(point, to: nil), modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 0, clickCount: count, pressure: 0))
            section.mouseDown(with: event)
        }
        section.metrics = SidebarMetrics(.init(detailFontSize: 13, fontSize: 18, sessions: .current))
        section.collapsed = false
        section.layoutSubtreeIfNeeded()
        XCTAssertEqual(section.rowRect(0).height, 33)
        XCTAssertEqual(section.height, 66 + 1 / window.backingScaleFactor)
        try click(NSPoint(x: 30, y: 31))
        XCTAssertTrue(section.collapsed)
        try click(NSPoint(x: 30, y: 31))
        XCTAssertFalse(section.collapsed)
        let action = section.actionRect(0)
        XCTAssertEqual(action.width, 24)
        try click(NSPoint(x: action.minX - 1, y: action.midY))
        XCTAssertEqual(actions, 0)
        try click(NSPoint(x: action.midX, y: action.midY))
        XCTAssertEqual(actions, 1)
        section.configError = "Invalid runtime configuration"
        XCTAssertEqual(section.rowRect(0).minY, 66 + 1 / window.backingScaleFactor)
        XCTAssertEqual(section.height, 99 + 1 / window.backingScaleFactor)
        section.configError = nil
    }

    func testConfigNoticeKeepsGeometryAndStaysAboveLinkFailure() throws {
        let file = try fixture("app: {font: {size: bad}}\n")
        let board = NSPasteboard(name: .init(UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file, pasteboard: board))
        let owner = privateOwner(host: .local, runtime: runtime, start: false)
        let other = privateOwner(host: .local, runtime: runtime, start: false)
        addTeardownBlock { @MainActor in owner.close(); other.close(); board.releaseGlobally() }
        owner.window.layoutIfNeeded()
        let frame = owner.sidebar.content.frame
        func reload(_ text: String) throws {
            let changed = expectation(description: "config load")
            runtime.onConfigChange = { changed.fulfill() }
            try text.write(toFile: file, atomically: true, encoding: .utf8)
            wait(for: [changed], timeout: 5)
            runtime.onConfigChange = {}
        }
        XCTAssertNotNil(owner.notices.testConfigCard)
        owner.down("Disconnected", "Retrying", button: nil)
        owner.window.layoutIfNeeded()
        XCTAssertEqual(owner.sidebar.content.frame, frame)
        XCTAssertNotNil(owner.notices.testConfigCard)
        XCTAssertTrue(owner.notices.window?.parent === owner.window, "the notices stay a child of the main window, over the banner")
        runtime.dismissConfigError()
        XCTAssertNil(owner.notices.testConfigCard)
        XCTAssertNil(other.notices.testConfigCard)
        let newer = privateOwner(host: .local, runtime: runtime, start: false)
        defer { newer.close() }
        XCTAssertNil(newer.notices.testConfigCard)
        try reload("app: {font: {size: bad}}\n")
        XCTAssertNil(owner.notices.testConfigCard)
        try reload("app: {font: {size: different}}\n")
        wait("changed error returns") { owner.notices.testConfigCard != nil && other.notices.testConfigCard != nil }
        try reload("")
        wait("successful load hides card") { runtime.configError == nil && owner.notices.testConfigCard == nil }
        try reload("app: {font: {size: different}}\n")
        wait("recurring error returns") { owner.notices.testConfigCard != nil }
    }

    func testActualMenuShortcutsAreReserved() throws {
        let app = AppDelegate()
        let menu = app.mainMenu()
        let window = try XCTUnwrap(menu.items.first { $0.title == "Window" }?.submenu)
        let menus = try XCTUnwrap(window.items.first?.target as? SessionMenus)
        menus.update(SessionModel(session: SessionID(number: 0),
                                  windows: (1...9).map { .init(id: WindowID(number: UInt32($0)), name: "Window \($0)") },
                                  window: WindowID(number: 1)))
        var visited: Set<String> = []
        func visit(_ menu: NSMenu) throws {
            for item in menu.items {
                if let submenu = item.submenu { try visit(submenu) }
                guard !item.keyEquivalent.isEmpty else { continue }
                let flags = item.keyEquivalentModifierMask
                var parts: [String] = []
                if flags.contains(.command) { parts.append("super") }
                if flags.contains(.control) { parts.append("ctrl") }
                if flags.contains(.option) { parts.append("alt") }
                if flags.contains(.shift) { parts.append("shift") }
                let names = ["\r": "enter", "\u{f700}": "up", "\u{f701}": "down", "\u{f702}": "left", "\u{f703}": "right"]
                parts.append(names[item.keyEquivalent] ?? item.keyEquivalent.lowercased())
                let trigger = parts.joined(separator: "+")
                visited.insert(trigger)
                let file = try fixture("app: {keys: {\"\(trigger)\": unbind}}\n")
                XCTAssertThrowsError(try AppConfig.load(file), "Menu shortcut is not reserved: \(item.title): \(trigger)") {
                    XCTAssertTrue(($0 as? ConfigProblem)?.message.contains("belongs to a menu of the app") == true, "\($0)")
                }
            }
        }
        try visit(menu)
        XCTAssertTrue(Set((1...9).map { "super+\($0)" }).isSubset(of: visited))
    }
}
