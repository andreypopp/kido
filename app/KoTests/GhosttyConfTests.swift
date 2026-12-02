import AppKit
import CoreText
import GhosttyKit
import KoModel
import SidebarFeed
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
          sidebar: {shade: -30}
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
        XCTAssertEqual(runtime.sidebarShade, 0.3)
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
        func reload(_ text: String) {
            let done = expectation(description: "reload")
            runtime.onConfigChange = { done.fulfill() }
            do { try text.write(toFile: file, atomically: true, encoding: .utf8) } catch { XCTFail("\(error)") }
            wait(for: [done], timeout: 5)
            runtime.onConfigChange = {}
        }
        reload("app: {font: {size: 20}, sidebar: {shade: 30}}\n")
        XCTAssertEqual(runtime.values.font.size, 20)
        XCTAssertEqual(runtime.sidebarShade, 0.3)
        XCTAssertNil(runtime.configError)
        reload("app: {font: {size: wrong}}\n")
        XCTAssertEqual(runtime.values.font.size, 20)
        XCTAssertEqual(runtime.sidebarShade, 0.3)
        XCTAssertNotNil(runtime.configError)
        reload("")
        XCTAssertNil(runtime.configError)
        XCTAssertEqual(runtime.values.font.size, 13)
    }

    func testSidebarLaunchUsesConfiguredInsetsWithoutAMetricsUpdate() throws {
        let list = SidebarView(metrics: SidebarMetrics(.init(density: .compact, detailFontSize: 13, fontSize: 18, shade: 5)))
        list.frame = NSRect(x: 0, y: 0, width: 329, height: 500)
        list.layoutSubtreeIfNeeded()
        let scroll = try XCTUnwrap(list.table.enclosingScrollView)
        XCTAssertEqual(scroll.contentInsets.left, 10)
        XCTAssertEqual(scroll.contentInsets.right, 10)
        XCTAssertEqual(scroll.scrollerInsets.right, -10)
        XCTAssertEqual(list.table.frame.width, 309)
    }

    func testSidebarSizesReloadWithoutReplacingRowsOrTheRenameEditor() throws {
        let file = try fixture()
        let board = NSPasteboard(name: .init(UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file, pasteboard: board))
        let owner = WindowOwner(host: .local, runtime: runtime, start: false)
        defer { owner.close(); board.releaseGlobally() }
        let list = owner.sidebar.list
        let phase = KoSchema.Phase.running(.init(fullscreen: false, origin: .command(.init(command: "make", startedAt: 0))))
        let pane = KoSchema.PaneJson(command: [], cwd: "/tmp", id: PaneID(number: 1), inbox: false, label: "Building", mark: .running, recordsSeen: false, started: 0,
            status: .init(kind: .host(.init(pane: .terminal(.init(phase: phase)))), programStatus: .init(records: [.working(.init(id: "task", started: 0))], serial: 0), since: 0, title: "Building"), title: "Building", vars: [:])
        let snapshot = Snapshot(clock: .init(now: 0, local: 0), client: .init(session: SessionID(number: 0), window: WindowID(number: 1), pane: PaneID(number: 1)), serverInstance: .init("4242/1791000000"), sessions: [.init(id: SessionID(number: 0), name: "main", nodes: [.item(Item(pane: pane, window: WindowID(number: 1), runtime: .known(.init(kind: .ssh, name: "buildbox", source: .config, state: .up), routed: false)))])])
        list.show(snapshot)
        list.runtimeSection.rows = [.init(runtime: .init(kind: .ssh, name: "buildbox", source: .config, state: .down), panes: 0, stopping: false)]
        list.runtimeSection.collapsed = false
        owner.window.layoutIfNeeded()
        list.layoutSubtreeIfNeeded()
        let table = list.table
        let scroll = try XCTUnwrap(table.enclosingScrollView)
        scroll.contentInsets.top = 12
        scroll.contentInsets.bottom = 7
        let cell = try XCTUnwrap(table.view(atColumn: 0, row: 1, makeIfNecessary: true) as? SidebarCell)
        var clockRow = sidebarRows(snapshot)[1]
        clockRow.started = 0
        cell.configure(clockRow, now: 65_000_000_000)
        cell.layoutSubtreeIfNeeded()
        let clock = cell.clock
        let oldWidth = cell.clockRect.width
        XCTAssertEqual((cell.runtimeText?.attribute(.font, at: 0, effectiveRange: nil) as? NSFont)?.pointSize, 11)
        XCTAssertEqual(list.runtimeSection.frame.height, 57 + 1 / owner.window.backingScaleFactor)
        XCTAssertEqual(table.rect(ofRow: 0).height, 26)
        XCTAssertEqual(table.rect(ofRow: 1).height, 43)
        XCTAssertEqual(cell.frame.height, 43)
        XCTAssertEqual(table.rect(ofRow: 2).height, 43)
        let header = try XCTUnwrap(table.view(atColumn: 0, row: 0, makeIfNecessary: true) as? SidebarCell)
        header.beginRename()
        header.nameField.stringValue = "draft name"
        let editor = try XCTUnwrap(header.nameField.currentEditor() as? NSTextView)
        editor.string = "draft name"
        editor.setSelectedRange(NSRange(location: 2, length: 3))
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
        XCTAssertEqual(table.rect(ofRow: 0).height, 30)
        XCTAssertEqual(scroll.contentInsets.top, 12)
        XCTAssertEqual(scroll.contentInsets.bottom, 7)
        XCTAssertEqual(table.rect(ofRow: 1).height, 52)
        XCTAssertEqual(cell.frame.height, 52)
        XCTAssertEqual(table.rect(ofRow: 2).height, 52)
        XCTAssertTrue(table.view(atColumn: 0, row: 1, makeIfNecessary: false) === cell)
        XCTAssertEqual(cell.clock, clock)
        XCTAssertTrue(header.nameField.currentEditor() === editor)
        XCTAssertEqual(editor.string, "draft name")
        XCTAssertEqual(editor.selectedRange(), NSRange(location: 2, length: 3))
        XCTAssertGreaterThan(cell.clockRect.width, oldWidth)
        XCTAssertEqual(cell.clockRect.minY + NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .regular).ascender, 5 + NSFont.systemFont(ofSize: 18).ascender)
        XCTAssertEqual(cell.clockRect.width, (clock as NSString).size(withAttributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .regular)]).width)
        XCTAssertEqual(list.runtimeSection.rowRect(0).height, 33)
        XCTAssertEqual(list.runtimeSection.frame.height, 66 + 1 / owner.window.backingScaleFactor)
        XCTAssertEqual((cell.runtimeText?.attribute(.font, at: 0, effectiveRange: nil) as? NSFont)?.pointSize, 13)
        XCTAssertEqual(owner.sidebar.minSidebarWidth, 329)
        try reload("app: {sidebar: {font_size: 18, detail_font_size: 13, density: compact}}\n")
        XCTAssertEqual(table.rect(ofRow: 0).height, 24)
        XCTAssertEqual(table.rect(ofRow: 1).height, 46)
        XCTAssertEqual(cell.clockRect.minY + NSFont.monospacedDigitSystemFont(ofSize: 13, weight: .regular).ascender, 2 + NSFont.systemFont(ofSize: 18).ascender)
        XCTAssertEqual(list.runtimeSection.rowRect(0).height, 33)
        XCTAssertEqual(list.runtimeSection.frame.height, 66 + 1 / owner.window.backingScaleFactor)
        try reload("app: {sidebar: {font_size: bad}}\n")
        XCTAssertEqual(table.rect(ofRow: 1).height, 46)
        try reload("app: {sidebar: {font_size: 10, detail_font_size: 16}}\n")
        XCTAssertEqual(runtime.values.sidebar.detailFontSize, 16)
        XCTAssertEqual(table.rect(ofRow: 0).height, 24)
        XCTAssertEqual(table.rect(ofRow: 1).height, 36)
        XCTAssertEqual(owner.sidebar.minSidebarWidth, 256)
        try reload("app: {sidebar: {font_size: 20, detail_font_size: 16}}\n")
        XCTAssertEqual(table.rect(ofRow: 0).height, 36)
        XCTAssertEqual(table.rect(ofRow: 1).height, 61)
        XCTAssertEqual(table.rect(ofRow: 2).height, 61)
        XCTAssertEqual(owner.sidebar.minSidebarWidth, 366)
        XCTAssertEqual(owner.sidebar.maxSidebarWidth, 366)
        try reload("")
        XCTAssertEqual(table.rect(ofRow: 0).height, 26)
        XCTAssertEqual(table.rect(ofRow: 1).height, 43)
        XCTAssertEqual(owner.sidebar.minSidebarWidth, 256)
        list.renameSession = { _, _, done in done("The session name cannot be saved. Choose another name and try the operation again. The server must accept the new name before the session can change.") }
        header.nameField.stringValue = "draft"
        editor.string = "draft"
        header.finishRename(true)
        XCTAssertFalse(header.renameError.isHidden)
        XCTAssertGreaterThan(table.rect(ofRow: 0).height, 26)
        try reload("app: {sidebar: {font_size: 18, detail_font_size: 13}}\n")
        XCTAssertEqual(header.renameError.font?.pointSize, 13)
        XCTAssertEqual(table.rect(ofRow: 0).height, 30 + header.errorHeight)
        XCTAssertLessThanOrEqual(header.renameError.frame.maxY, header.bounds.maxY)
    }

    func testSidebarFooterUsesItsNewHeaderAndActionRectsInBothDensities() throws {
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
        for density in [KoSchema.SidebarDensity.regular, .compact] {
            section.metrics = SidebarMetrics(.init(density: density, detailFontSize: 13, fontSize: 18, shade: 5))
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
            XCTAssertEqual(actions, density == .regular ? 0 : 1)
            try click(NSPoint(x: action.midX, y: action.midY))
            XCTAssertEqual(actions, density == .regular ? 1 : 2)
            section.configError = "Invalid runtime configuration"
            XCTAssertEqual(section.rowRect(0).minY, 66 + 1 / window.backingScaleFactor)
            XCTAssertEqual(section.height, 99 + 1 / window.backingScaleFactor)
            section.configError = nil
        }
    }

    func testTabBarFalseHasAThinTitleStripAboveTheTerminalAtLaunchAndReload() throws {
        let file = try fixture("app: {window: {tab_bar: false}}\n")
        let board = NSPasteboard(name: .init(UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file, pasteboard: board))
        let owner = WindowOwner(host: .local, runtime: runtime, start: false)
        addTeardownBlock { @MainActor in owner.close(); board.releaseGlobally() }
        let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 1), font: 13))
        addTeardownBlock { @MainActor in pane.dispose() }
        owner.sidebar.content.addSubview(pane)
        pane.autoresizingMask = [.width, .height]
        func gap() -> CGFloat {
            owner.window.contentView?.layoutSubtreeIfNeeded()
            let area = owner.sidebar.content.convert(owner.sidebar.content.bounds, to: nil)
            return owner.window.frame.height - owner.window.convertToScreen(area).maxY + owner.window.frame.minY
        }
        func titlebar() -> CGFloat { owner.window.frame.height - owner.window.contentLayoutRect.maxY }
        func centerY(_ view: NSView) -> CGFloat { view.convert(view.bounds, to: nil).midY }
        func frame() -> NSView { owner.window.contentView!.superview! }
        func hit(_ view: NSView, y: CGFloat) -> NSView? {
            owner.window.contentView?.layoutSubtreeIfNeeded()
            return frame().hitTest(frame().convert(NSPoint(x: view.bounds.midX, y: y), from: view))
        }
        func topRow() -> NSView? {
            pane.frame = owner.sidebar.content.bounds
            return hit(pane, y: pane.bounds.maxY - 3)
        }
        XCTAssertNil(owner.window.toolbar)
        for collapsed in [false, true, false] {
            owner.sidebar.isCollapsed = collapsed
            let strip = owner.sidebar.strip
            XCTAssertEqual(gap(), titlebar(), accuracy: 0.5)
            XCTAssertGreaterThan(titlebar(), 0)
            XCTAssertEqual(strip.convert(strip.bounds, to: nil).height, titlebar(), accuracy: 0.5)
            let lights = centerY(try XCTUnwrap(owner.window.standardWindowButton(.closeButton)))
            XCTAssertEqual(centerY(strip), lights, accuracy: 0.5)
            XCTAssertEqual(centerY(owner.sidebar.dockToggle), lights, accuracy: 0.5)
            XCTAssertEqual(strip.convert(strip.bounds, to: nil).minY, owner.sidebar.content.convert(owner.sidebar.content.bounds, to: nil).maxY, accuracy: 0.5)
            XCTAssertEqual(strip.title, owner.window.title)
            XCTAssertTrue(topRow() === pane)
            XCTAssertFalse(try XCTUnwrap(topRow()).mouseDownCanMoveWindow)
            XCTAssertTrue(hit(strip, y: strip.bounds.midY) === strip)
            XCTAssertTrue(strip.mouseDownCanMoveWindow)
            XCTAssertFalse(owner.window.standardWindowButton(.closeButton)?.isHidden ?? true)
        }
        for (text, tabs) in [("app: {window: {tab_bar: true}}\n", true), ("app: {window: {tab_bar: false}}\n", false), ("", true)] {
            let changed = expectation(description: "config load")
            runtime.onConfigChange = { owner.updateAppearance(); changed.fulfill() }
            try text.write(toFile: file, atomically: true, encoding: .utf8)
            wait(for: [changed], timeout: 5)
            runtime.onConfigChange = {}
            XCTAssertEqual(owner.window.toolbar != nil, tabs)
            XCTAssertEqual(owner.sidebar.strip.isHidden, tabs)
            if tabs { XCTAssertGreaterThan(gap(), 40) } else { XCTAssertEqual(gap(), titlebar(), accuracy: 0.5) }
            XCTAssertFalse(try XCTUnwrap(topRow()).mouseDownCanMoveWindow)
        }
    }

    func testConfigNoticeKeepsGeometryAndStaysAboveLinkFailure() throws {
        let file = try fixture("app: {font: {size: bad}}\n")
        let board = NSPasteboard(name: .init(UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(configFile: file, pasteboard: board))
        let owner = WindowOwner(host: .local, runtime: runtime, start: false)
        let other = WindowOwner(host: .local, runtime: runtime, start: false)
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
        let newer = WindowOwner(host: .local, runtime: runtime, start: false)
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
