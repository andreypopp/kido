import AppKit
import KoClientKit
import os
import GhosttyKit
import KoModel

extension NSColor {
    var luminance: Double {
        let rgb = usingColorSpace(.sRGB)!
        let channels = [rgb.redComponent, rgb.greenComponent, rgb.blueComponent].map {
            $0 <= 0.04045 ? $0 / 12.92 : pow(($0 + 0.055) / 1.055, 2.4)
        }
        return channels[0] * 0.2126 + channels[1] * 0.7152 + channels[2] * 0.0722
    }

    var isDark: Bool { luminance < 0.5 }

    func shifted(_ amount: Double) -> NSColor {
        return mixed(toward: isDark ? .white : .black, amount: amount) // chrome-allow: theme brightness derivation
    }

    func mixed(toward color: NSColor, amount: Double) -> NSColor {
        let a = usingColorSpace(.sRGB)!, b = color.usingColorSpace(.sRGB)!
        return NSColor(srgbRed: a.redComponent * (1 - amount) + b.redComponent * amount, // chrome-allow: theme colour mix
                       green: a.greenComponent * (1 - amount) + b.greenComponent * amount,
                       blue: a.blueComponent * (1 - amount) + b.blueComponent * amount, alpha: 1)
    }
}

@MainActor final class GhosttyRuntime {
    static let systemFontFamily = NSFont.monospacedSystemFont(ofSize: 13, weight: .regular).familyName!
    private(set) var app: ghostty_app_t!
    private(set) var config: ghostty_config_t
    private var appearance: NSKeyValueObservation?
    let pasteboard: NSPasteboard
    let configFile: String
    let home: String
    func abbreviate(_ value: String) -> String { value == home || value.hasPrefix(home + "/") ? "~" + value.dropFirst(home.count) : value }
    var unfocusedShift: Double { abs(values.window.unfocusedShift) / 100 }
    private(set) var values: KoSchema.App
    private var loadedText: String
    #if KIDO_VISUAL
    func loadTestBindings(_ text: String) {
        ghostty_config_load_string(config, text, UInt(text.utf8.count), "/kido-test-bindings")
        ghostty_config_finalize(config)
        ghostty_app_update_config_without_surface_propagation(app, config)
    }
    #endif
    static let configErrorChanged = Notification.Name("KidoConfigErrorChanged")
    private struct FailedConfig {
        let error: ConfigError
        var dismissed = false
    }
    private var failedConfig: FailedConfig? {
        didSet {
            let previous = oldValue.flatMap { $0.dismissed ? nil : $0.error }
            if previous != visibleConfigError { NotificationCenter.default.post(name: Self.configErrorChanged, object: self) }
        }
    }
    var configError: ConfigError? { failedConfig?.error }
    var visibleConfigError: ConfigError? { failedConfig.flatMap { $0.dismissed ? nil : $0.error } }
    private func setConfigError(_ error: ConfigError?) {
        guard error != configError else { return }
        failedConfig = error.map { FailedConfig(error: $0) }
    }
    func dismissConfigError() { failedConfig?.dismissed = true }
    #if KIDO_VISUAL
    func testConfigError(_ error: ConfigError?) { setConfigError(error) }
    #endif
    private(set) var themeFiles: [String: ThemeFile]
    var clipboard: KoSchema.Clipboard { values.clipboard }
    enum ThemeOverride: Equatable { case none, preview(String), session(String) }
    private enum Preview: Equatable { case file, theme(String) }
    private var preview: Preview?
    private var sessionTheme: String?
    private var loadedTheme: String?
    var themeOverride: ThemeOverride {
        switch preview { case .file: .none; case .theme(let value): .preview(value); case nil: sessionTheme.map(ThemeOverride.session) ?? .none }
    }
    private var overrideValue: String? { switch themeOverride { case .none: nil; case .preview(let value), .session(let value): value } }
    private(set) var diagnostics: [String] = []
    #if KIDO_VISUAL
    var visualThemeApplies = 0
    #endif
    func previewTheme(_ value: String?) {
        let next = value.map(Preview.theme) ?? .file
        guard preview != next else { return }
        preview = next
        if overrideValue == loadedTheme, reloadWork == nil { return }
        scheduleReload(delay: 0.06)
    }
    func flushTheme() {
        guard reloadWork != nil else { return }
        reloadWork?.cancel()
        reloadConfig()
    }
    func endThemePreview() {
        preview = nil
        reloadWork?.cancel(); reloadWork = nil
        if loadedTheme != overrideValue || loadedStat != Self.fileStat(configFile) { reloadConfig() }
    }
    func saveThemeOverride(_ value: String?, reload: Bool = false) {
        reloadWork?.cancel(); reloadWork = nil
        sessionTheme = value
        preview = nil
        if reload { reloadConfig() }
    }
    private var watches: [String: DispatchSourceFileSystemObject] = [:]
    private var reloadWork: DispatchWorkItem?
    private struct FileStat: Equatable {
        let device: dev_t
        let inode: ino_t
        let seconds: Int
        let nanoseconds: Int
        let size: off_t
    }
    private static func fileStat(_ path: String) -> FileStat? {
        var value = stat()
        guard stat(path, &value) == 0 else { return nil }
        return FileStat(device: value.st_dev, inode: value.st_ino, seconds: value.st_mtimespec.tv_sec,
                        nanoseconds: value.st_mtimespec.tv_nsec, size: value.st_size)
    }
    private var loadedStat: FileStat?
    nonisolated private static func denyMirrorClipboard(_ config: ghostty_config_t) {
        let policy = GhosttyConf.mirrorClipboard
        ghostty_config_load_string(config, policy, UInt(policy.utf8.count), "/kido-clipboard")
    }
    var onConfigChange: () -> Void = {}
    var onConfigReload: (Float?) -> Void = { _ in }

    var colorScheme: ghostty_color_scheme_e {
        NSApp.effectiveAppearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
            ? GHOSTTY_COLOR_SCHEME_DARK : GHOSTTY_COLOR_SCHEME_LIGHT
    }
    nonisolated private let ticking = OSAllocatedUnfairLock(initialState: false)
    #if KIDO_VISUAL
    var visualWatchEvents = 0
    var visualReloadsScheduled = 0
    nonisolated private let wakeups = OSAllocatedUnfairLock(initialState: 0)
    nonisolated var visualWakeups: Int { wakeups.withLock { $0 } }
    #endif
    #if KIDO_STRESS
    private final class WakeProbe: Sendable {
        let run: @Sendable () -> Void
        init(_ run: @escaping @Sendable () -> Void) { self.run = run }
    }
    nonisolated private let wakeProbe = OSAllocatedUnfairLock<WakeProbe?>(initialState: nil)
    static func observeWakeups(_ surface: ghostty_surface_t, _ probe: (@Sendable () -> Void)?) {
        let runtime = Unmanaged<GhosttyRuntime>.fromOpaque(ghostty_app_userdata(ghostty_surface_app(surface))!).takeUnretainedValue()
        runtime.wakeProbe.withLock { $0 = probe.map(WakeProbe.init) }
    }
    #endif

    init?(configFile: String? = nil, pasteboard: NSPasteboard) {
        self.pasteboard = pasteboard
        self.home = ProcessInfo.processInfo.environment["HOME"].flatMap { $0.isEmpty ? nil : $0 } ?? NSHomeDirectory()
        guard ghostty_init(UInt(CommandLine.argc), CommandLine.unsafeArgv) == GHOSTTY_SUCCESS else { return nil }
        guard let defaults = try? AppConfig.defaults() else { return nil }
        self.configFile = configFile ?? defaults.path
        self.loadedStat = Self.fileStat(self.configFile)
        guard let loaded = Self.loadConfig(file: self.configFile) else { return nil }
        self.config = loaded.config
        self.values = loaded.values
        self.loadedText = loaded.text
        self.failedConfig = loaded.error.map { FailedConfig(error: $0) }
        self.themeFiles = loaded.themeFiles
        self.diagnostics = loaded.diagnostics

        var runtime = ghostty_runtime_config_s(
            userdata: Unmanaged.passUnretained(self).toOpaque(),
            supports_selection_clipboard: true,
            supports_paste_events: true,
            wakeup_cb: { @Sendable userdata in
                let runtime = Unmanaged<GhosttyRuntime>.fromOpaque(userdata!).takeUnretainedValue()
                #if KIDO_VISUAL
                runtime.wakeups.withLock { $0 += 1 }
                #endif
                #if KIDO_STRESS
                let probe = runtime.wakeProbe.withLock { $0 }
                probe?.run()
                #endif
                guard runtime.ticking.withLock({ ticking in
                    defer { ticking = true }
                    return !ticking
                }) else { return }
                DispatchQueue.main.async {
                    runtime.ticking.withLock { $0 = false }
                    if let app = runtime.app { ghostty_app_tick(app) }
                }
            },
            action_cb: { @Sendable app, target, action in
                GhosttyRuntime.action(app, target, action)
            },
            read_clipboard_cb: { @Sendable userdata, location, state, mimes, count, list in
                guard userdata != nil else { return GHOSTTY_CLIPBOARD_READ_UNAVAILABLE }
                nonisolated(unsafe) let (userdata, state) = (userdata, state)
                return MainActor.assumeIsolated {
                    guard let view = PaneView.callbackOwner(userdata), view.acceptingInput, let surface = view.surface else { return GHOSTTY_CLIPBOARD_READ_UNAVAILABLE }
                    switch ghostty_clipboard_request_kind(state) {
                    case GHOSTTY_CLIPBOARD_REQUEST_PASTE:
                        let image = location == GHOSTTY_CLIPBOARD_STANDARD && view.pasteImage()
                        let text = image ? "" : view.pasting ?? view.runtime.pasteboard.string(forType: .string) ?? ""
                        GhosttyRuntime.completeClipboard(surface, [KoClipboardContent(mime: "text/plain", data: Data(text.utf8))], available: list ? ["text/plain"] : [], state, confirmed: false)
                    case GHOSTTY_CLIPBOARD_REQUEST_LIST:
                        view.listClipboard(state)
                    default: return GHOSTTY_CLIPBOARD_READ_UNAVAILABLE
                    }
                    return GHOSTTY_CLIPBOARD_READ_STARTED
                }
            },
            // Ghostty asks from the main thread: from a paste binding, or from
            // a deferred paste.
            confirm_read_clipboard_cb: { @Sendable userdata, payload, state, request in
                guard userdata != nil else { return }
                nonisolated(unsafe) let (userdata, state) = (userdata, state)
                var text: String?
                if request == GHOSTTY_CLIPBOARD_REQUEST_PASTE, let contents = payload.pointee.contents,
                   let index = (0..<payload.pointee.contents_len).first(where: { String(cString: contents[$0].mime) == "text/plain" }) {
                    let content = contents[index]
                    text = String(decoding: UnsafeRawBufferPointer(start: content.data, count: content.len), as: UTF8.self)
                }
                MainActor.assumeIsolated {
                    guard let view = PaneView.callbackOwner(userdata), let surface = view.surface else { return }
                    if let text { view.confirmPaste(text, state) }
                    else { GhosttyRuntime.completeClipboard(surface, [KoClipboardContent(mime: "text/plain", data: Data())], state, confirmed: true) }
                }
            },
            write_clipboard_cb: { @Sendable userdata, _, content, count, confirm in
                GhosttyRuntime.writeClipboard(userdata, content, count, confirm)
            },
            close_surface_cb: { @Sendable userdata, _ in PaneView.onMain(userdata) { $0.onCommand(.close) } })
        guard let new = ghostty_app_new(&runtime, config) else { return nil }
        nonisolated(unsafe) let app = new
        self.app = app
        ghostty_app_set_color_scheme(app, colorScheme)
        appearance = NSApp.observe(\.effectiveAppearance) { @Sendable [weak self] _, _ in
            DispatchQueue.main.async { [weak self] in
                guard let self else { return }
                ghostty_app_set_color_scheme(app, self.colorScheme)
            }
        }

        ghostty_app_set_focus(app, NSApp.isActive)
        let center = NotificationCenter.default
        center.addObserver(forName: NSApplication.didBecomeActiveNotification, object: nil, queue: .main) { _ in
            ghostty_app_set_focus(app, true)
        }
        center.addObserver(forName: NSApplication.didResignActiveNotification, object: nil, queue: .main) { _ in
            ghostty_app_set_focus(app, false)
        }
        center.addObserver(
            forName: NSTextInputContext.keyboardSelectionDidChangeNotification, object: nil, queue: .main
        ) { _ in
            ghostty_app_keyboard_changed(app)
        }
        refreshWatches()
    }

    struct LoadedConfig {
        let config: ghostty_config_t
        let values: KoSchema.App
        let text: String
        let diagnostics: [String]
        let error: ConfigError?
        let themeFiles: [String: ThemeFile]
    }

    nonisolated private static func readDiagnostics(_ config: ghostty_config_t) -> [String] {
        (0..<ghostty_config_diagnostics_count(config)).map { String(cString: ghostty_config_get_diagnostic(config, $0).message) }
    }

    private static func read(_ file: String) -> Result<KoSchema.App, ConfigError> {
        do { return .success(try AppConfig.load(file)) }
        catch {
            let problem = (error as? ConfigProblem) ?? ConfigProblem(line: nil, column: nil, message: error.localizedDescription)
            note("\(file):\(problem.detail)")
            return .failure(ConfigError(path: file, problem: problem))
        }
    }

    static func loadConfig(file: String, override: String? = nil) -> LoadedConfig? {
        switch read(file) {
        case .success(let values): return makeConfig(values, file: file, override: override, error: nil)
        case .failure(let error):
            guard let defaults = try? AppConfig.defaults() else { return nil }
            return makeConfig(defaults.config.app, file: file, override: override, error: error)
        }
    }

    private static func makeConfig(_ values: KoSchema.App, file: String, override: String?, error initialError: ConfigError?) -> LoadedConfig? {
        guard let defaults = try? AppConfig.defaults() else { return nil }
        let fallback = AppConfig.pair(defaults.config.app.theme)
        var error = initialError
        var files: [String: ThemeFile] = [:]
        func readTheme(_ path: String) -> ThemeFile {
            if let checked = files[path] { return checked }
            let checked = ThemeFile(path)
            files[path] = checked
            if let problem = checked.problem {
                let failure = ConfigProblem(line: nil, column: nil, message: problem.text)
                note("\(path):\(failure.detail)")
                if error == nil { error = ConfigError(path: path, problem: failure) }
            }
            return checked
        }
        func checked(_ name: String, fallback: String) -> String {
            let path = ThemePaths.path(name, configFile: file)
            if readTheme(path).problem != nil {
                let path = ThemePaths.path(fallback, configFile: file)
                _ = readTheme(path)
                return path
            }
            return path
        }
        let pair = AppConfig.pair(values.theme)
        let themes = ThemePaths(light: checked(pair.light, fallback: fallback.light), dark: checked(pair.dark, fallback: fallback.dark))
        let text = GhosttyConf.text(values, themes: themes, systemFont: Self.systemFontFamily)
        guard let config = ghostty_config_new() else { return nil }
        ghostty_config_load_string(config, text, UInt(text.utf8.count), "/kido")
        if let override {
            let paths = ThemePaths(light: checked(override, fallback: fallback.light), dark: checked(override, fallback: fallback.dark))
            let theme = GhosttyConf.theme(paths) + "\n"
            ghostty_config_load_string(config, theme, UInt(theme.utf8.count), "/kido-theme")
        }
        ghostty_config_finalize(config)
        let diagnostics = readDiagnostics(config)
        for message in diagnostics { note("ghostty config: \(message)") }
        return LoadedConfig(config: config, values: values, text: text, diagnostics: diagnostics, error: error, themeFiles: files)
    }

    private func reloadConfig() {
        reloadWork = nil
        loadedStat = Self.fileStat(configFile)
        let values: KoSchema.App
        switch Self.read(configFile) {
        case .success(let loaded): values = loaded
        case .failure(let error):
            setConfigError(error)
            onConfigChange()
            return
        }
        guard let loaded = Self.makeConfig(values, file: configFile, override: overrideValue, error: nil) else { return }
        diagnostics = loaded.diagnostics
        setConfigError(loaded.error)
        let changed = loadedText != loaded.text || loadedTheme != overrideValue || themeFiles != loaded.themeFiles || values.webview != loaded.values.webview
        #if KIDO_VISUAL
        if loadedTheme != overrideValue { visualThemeApplies += 1 }
        #endif
        let newFont = Float(loaded.values.font.size)
        let font = Float(self.values.font.size) != newFont ? newFont : nil
        loadedTheme = overrideValue
        loadedText = loaded.text
        themeFiles = loaded.themeFiles
        self.values = loaded.values
        ghostty_app_update_config_without_surface_propagation(app, loaded.config)
        ghostty_config_free(loaded.config)
        if changed { DispatchQueue.main.async { [weak self] in self?.onConfigReload(font) } }
    }

    private func refreshWatches() {
        var paths: Set<String> = [configFile]
        var resolved = configFile
        if let target = try? FileManager.default.destinationOfSymbolicLink(atPath: configFile) {
            resolved = target.hasPrefix("/") ? target : URL(fileURLWithPath: configFile).deletingLastPathComponent().appendingPathComponent(target).path
        }
        resolved = URL(fileURLWithPath: resolved).resolvingSymlinksInPath().path
        for path in [configFile, resolved] {
            var target = URL(fileURLWithPath: path).deletingLastPathComponent()
            while !FileManager.default.fileExists(atPath: target.path), target.pathComponents.count > 1 {
                target.deleteLastPathComponent()
            }
            paths.insert(target.path)
        }
        for path in watches.keys where !paths.contains(path) {
            watches.removeValue(forKey: path)?.cancel()
        }
        for path in paths where watches[path] == nil { watch(path) }
    }

    private func watch(_ path: String) {
        let fd = open(path, O_EVTONLY)
        guard fd >= 0 else { return }
        let source = DispatchSource.makeFileSystemObjectSource(
            fileDescriptor: fd, eventMask: [.write, .delete, .rename], queue: .main)
        source.setEventHandler { [weak self] in
            MainActor.assumeIsolated {
                guard let self else { return }
                #if KIDO_VISUAL
                self.visualWatchEvents += 1
                #endif
                let events = self.watches[path]?.data ?? []
                if events.contains(.delete) || events.contains(.rename) {
                    self.watches.removeValue(forKey: path)?.cancel()
                }
                let changed = Self.fileStat(self.configFile) != self.loadedStat
                if changed, path != self.configFile { self.watches.removeValue(forKey: self.configFile)?.cancel() }
                self.refreshWatches()
                if changed { self.scheduleReload() }
            }
        }
        source.setCancelHandler { close(fd) }
        source.resume()
        watches[path] = source
    }

    private func scheduleReload(delay: TimeInterval? = nil) {
        #if KIDO_VISUAL
        visualReloadsScheduled += 1
        #endif
        reloadWork?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.reloadConfig() }
        reloadWork = work
        #if KIDO_VISUAL
        let defaultDelay = 0.02
        #else
        let defaultDelay = 0.1
        #endif
        DispatchQueue.main.asyncAfter(deadline: .now() + (delay ?? defaultDelay), execute: work)
    }

    var webviewColors: (cursor: NSColor, selectionBackground: NSColor, selectionForeground: NSColor, palette: [NSColor]) {
        var cursor = foreground, selectionBackground = foreground, selectionForeground = background
        for line in ThemeFile.lines(config) {
            let pair = line.components(separatedBy: " = ")
            guard pair.count == 2, ["cursor-color", "selection-background", "selection-foreground"].contains(pair[0]) else { continue }
            let decoded: NSColor
            switch pair[1] {
            case "cell-foreground": decoded = foreground
            case "cell-background": decoded = background
            default:
                guard let rgb = RuntimeTint.rgb(hex: pair[1]) else { continue }
                decoded = Self.color(ghostty_config_color_s(r: UInt8(rgb.r * 255), g: UInt8(rgb.g * 255), b: UInt8(rgb.b * 255)))
            }
            switch pair[0] {
            case "cursor-color": cursor = decoded
            case "selection-background": selectionBackground = decoded
            default: selectionForeground = decoded
            }
        }
        return (cursor, selectionBackground, selectionForeground, palette)
    }

    private var palette: [NSColor] {
        var palette = ghostty_config_palette_s()
        _ = ghostty_config_get(config, &palette, "palette", 7)
        return withUnsafePointer(to: &palette.colors) { pointer in
            pointer.withMemoryRebound(to: ghostty_config_color_s.self, capacity: 256) { entries in
                (0..<16).map { Self.color(entries[$0]) }
            }
        }
    }

    var background: NSColor { color("background") }
    var foreground: NSColor { color("foreground") }
    var separator: NSColor { background.mixed(toward: foreground, amount: 0.18) }
    var unfocusedPaper: NSColor { background.shifted(unfocusedShift) }
    var chromeTheme: Chrome.Theme { Chrome.Theme(background: background, foreground: foreground, palette: palette) }

    private func color(_ key: String) -> NSColor { Self.color(key, config: config) }
    static func color(_ key: String, config: ghostty_config_t) -> NSColor {
        var value = ghostty_config_color_s()
        _ = ghostty_config_get(config, &value, key, UInt(key.utf8.count))
        return color(value)
    }
    static func color(_ color: ghostty_config_color_s) -> NSColor {
        NSColor(srgbRed: CGFloat(color.r) / 255, green: CGFloat(color.g) / 255, blue: CGFloat(color.b) / 255, alpha: 1) // chrome-allow: theme colour decoding
    }

    deinit {
        MainActor.assumeIsolated {
            watches.values.forEach { $0.cancel() }
            reloadWork?.cancel()
            ghostty_config_free(config)
        }
    }

    nonisolated static func action(_ app: ghostty_app_t, _ target: ghostty_target_s, _ action: ghostty_action_s) -> Bool {
        if target.tag == GHOSTTY_TARGET_SURFACE {
            guard let surface = target.target.surface, ghostty_surface_userdata(surface) != nil else { return false }
        }
        let runtime = Unmanaged<GhosttyRuntime>.fromOpaque(ghostty_app_userdata(app)!).takeUnretainedValue()
        if action.tag == GHOSTTY_ACTION_CONFIG_CHANGE {
            guard target.tag == GHOSTTY_TARGET_APP,
                  let config = ghostty_config_clone(action.action.config_change.config) else { return true }
            denyMirrorClipboard(config)
            nonisolated(unsafe) let owned = config
            DispatchQueue.main.async {
                ghostty_config_free(runtime.config)
                runtime.config = owned
                runtime.diagnostics = readDiagnostics(owned)
                runtime.onConfigChange()
            }
            return true
        }
        if action.tag == GHOSTTY_ACTION_RELOAD_CONFIG {
            if target.tag == GHOSTTY_TARGET_APP {
                DispatchQueue.main.async { runtime.reloadConfig() }
            } else if let surface = target.target.surface {
                PaneView.onMain(ghostty_surface_userdata(surface)) { pane in
                    pane.reloadConfig()
                }
            }
            return true
        }
        if action.tag == GHOSTTY_ACTION_QUIT {
            DispatchQueue.main.async { (NSApp.delegate as? AppDelegate)?.quit("Ghostty's quit action") }
            return true
        }
        guard target.tag == GHOSTTY_TARGET_SURFACE, let surface = target.target.surface else { return false }
        let userdata = ghostty_surface_userdata(surface)
        switch action.tag {
        #if KIDO_VISUAL
        case GHOSTTY_ACTION_SET_TITLE:
            let title = String(cString: action.action.set_title.title)
            PaneView.onMain(userdata) { $0.visualTitles.append(title) }
            return true
        #endif
        case GHOSTTY_ACTION_MOUSE_SHAPE:
            let shape = action.action.mouse_shape
            PaneView.onMain(userdata) { $0.setMouseShape(shape) }
            return true
        case GHOSTTY_ACTION_OPEN_URL:
            guard let userdata else { return false }
            let link = action.action.open_url
            if link.kind != GHOSTTY_ACTION_OPEN_URL_KIND_UNKNOWN,
               link.kind != GHOSTTY_ACTION_OPEN_URL_KIND_OSC8,
               Unmanaged<PaneView.CallbackContext>.fromOpaque(userdata)._withUnsafeGuaranteedRef(\.host) == .local { return false }
            let text = String(decoding: UnsafeRawBufferPointer(start: link.url, count: Int(link.len)), as: UTF8.self)
            PaneView.onMain(userdata) { $0.onURL(text) }
            return true
        case GHOSTTY_ACTION_START_SEARCH:
            let needle = String(cString: action.action.start_search.needle)
            PaneView.onMain(userdata) {
                $0.showFind()
                $0.find?.field.stringValue = needle
                $0.find?.search()
            }
            return true
        case GHOSTTY_ACTION_END_SEARCH:
            let generation = ghostty_surface_search_generation(surface)
            let context = Unmanaged<PaneView.CallbackContext>.fromOpaque(userdata!)
            let find = MainActor.assumeIsolated { context._withUnsafeGuaranteedRef { $0.owner?.find } }
            PaneView.onMain(userdata) {
                guard let surface = $0.surface, ghostty_surface_search_generation(surface) == generation, $0.find === find else { return }
                $0.find?.close()
            }
            return true
        case GHOSTTY_ACTION_SEARCH_TOTAL:
            let total = action.action.search_total.total
            let generation = ghostty_surface_search_generation(surface)
            PaneView.onMain(userdata) {
                guard let surface = $0.surface, ghostty_surface_search_generation(surface) == generation else { return }
                $0.find?.ghosttyTotal(total)
            }
            return true
        case GHOSTTY_ACTION_SEARCH_SELECTED:
            let value = action.action.search_selected, selected = value.selected
            let start = value.has_start ? (x: Int(value.start_x), y: Int(value.start_y)) : nil
            let generation = ghostty_surface_search_generation(surface)
            nonisolated(unsafe) let userdata = userdata
            let deliver: @Sendable () -> Void = {
                PaneView.onMain(userdata) {
                    guard let surface = $0.surface, ghostty_surface_search_generation(surface) == generation else { return }
                    $0.find?.ghosttySelected(selected, start: start)
                }
            }
            #if KIDO_VISUAL
            if MainActor.assumeIsolated({ visualHoldSelected.map { $0(start, deliver) } != nil }) { return true }
            #endif
            deliver()
            return true
        default: break
        }
        if action.tag == GHOSTTY_ACTION_SCROLLBAR {
            PaneView.onMain(userdata) {
                #if KIDO_VISUAL
                guard !$0.visualHoldScrollbarAction else { return }
                #endif
                $0.refreshScrollerAfterRender()
            }
            return true
        }
        if action.tag == GHOSTTY_ACTION_CELL_SIZE {
            PaneView.onMain(userdata) { $0.onCellChange() }
            return true
        }
        if action.tag == GHOSTTY_ACTION_NEW_WINDOW {
            PaneView.onMain(userdata) { ($0.window?.delegate as? WindowOwner)?.newSession() }
            return true
        }
        if action.tag == GHOSTTY_ACTION_TOGGLE_COMMAND_PALETTE {
            PaneView.onMain(userdata) { _ in (NSApp.delegate as? AppDelegate)?.togglePalette() }
            return true
        }
        guard let command = command(action) else { return false }
        PaneView.onMain(userdata) { $0.onCommand(command) }
        return true
    }

    #if KIDO_VISUAL
    static var visualHoldSelected: (((x: Int, y: Int)?, @escaping @Sendable () -> Void) -> Void)?
    #endif


    nonisolated private static func command(_ action: ghostty_action_s) -> PaneCommand? {
        let a = action.action
        switch action.tag {
        case GHOSTTY_ACTION_NEW_SPLIT:
            return switch a.new_split {
            case GHOSTTY_SPLIT_DIRECTION_LEFT: .split(.left)
            case GHOSTTY_SPLIT_DIRECTION_UP: .split(.up)
            case GHOSTTY_SPLIT_DIRECTION_DOWN: .split(.down)
            default: .split(.right)
            }
        case GHOSTTY_ACTION_GOTO_SPLIT:
            return switch a.goto_split {
            case GHOSTTY_GOTO_SPLIT_PREVIOUS: .previous
            case GHOSTTY_GOTO_SPLIT_NEXT: .next
            case GHOSTTY_GOTO_SPLIT_LEFT: .select(.left)
            case GHOSTTY_GOTO_SPLIT_UP: .select(.up)
            case GHOSTTY_GOTO_SPLIT_DOWN: .select(.down)
            default: .select(.right)
            }
        case GHOSTTY_ACTION_RESIZE_SPLIT:
            let side: Side = switch a.resize_split.direction {
            case GHOSTTY_RESIZE_SPLIT_LEFT: .left
            case GHOSTTY_RESIZE_SPLIT_UP: .up
            case GHOSTTY_RESIZE_SPLIT_DOWN: .down
            default: .right
            }
            return .resize(side, points: Double(a.resize_split.amount))
        case GHOSTTY_ACTION_GOTO_TAB:
            return switch a.goto_tab {
            case GHOSTTY_GOTO_TAB_PREVIOUS: .window(.previous)
            case GHOSTTY_GOTO_TAB_NEXT: .window(.next)
            case GHOSTTY_GOTO_TAB_LAST: .window(.last)
            case let n where n.rawValue >= 1: .window(.number(Int(n.rawValue)))
            default: nil
            }
        case GHOSTTY_ACTION_TOGGLE_SPLIT_ZOOM: return .zoom
        case GHOSTTY_ACTION_EQUALIZE_SPLITS: return .equalize
        case GHOSTTY_ACTION_NEW_TAB: return .newWindow(.shell)
        default: return nil
        }
    }

    static func completeClipboard(_ surface: ghostty_surface_t, _ contents: [KoClipboardContent], available: [String] = [],
                                  _ state: UnsafeMutableRawPointer, confirmed: Bool) {
        withClipboard(contents, available: available, item: { ghostty_clipboard_content_s(mime: $0, data: $1.assumingMemoryBound(to: CChar.self), len: $2) }) { items, listing in
            var payload = ghostty_clipboard_complete_s(contents: items.baseAddress, contents_len: items.count,
                available: listing.baseAddress, available_len: listing.count, confirmed: confirmed, remember: false)
            ghostty_surface_complete_clipboard_request(surface, &payload, state)
        }
    }

    func store(_ items: [(type: NSPasteboard.PasteboardType, data: Data)]) -> Bool {
        let item = NSPasteboardItem()
        pasteboard.clearContents()
        return items.allSatisfy { item.setData($0.data, forType: $0.type) } && pasteboard.writeObjects([item])
    }

    nonisolated private static func writeClipboard(
        _ userdata: UnsafeMutableRawPointer?,
        _ content: UnsafePointer<ghostty_clipboard_content_s>?,
        _ count: Int,
        _ confirm: Bool
    ) -> ghostty_clipboard_write_result_e {
        guard userdata != nil else { return GHOSTTY_CLIPBOARD_WRITE_EIO }
        guard !confirm, let content else { return GHOSTTY_CLIPBOARD_WRITE_EINVAL }
        let contents = (0..<count).map { i in
            KoClipboardContent(mime: String(cString: content[i].mime), data: content[i].len == 0 ? Data() : Data(bytes: content[i].data, count: content[i].len))
        }
        guard let items = PasteboardMIME.items(contents) else { return GHOSTTY_CLIPBOARD_WRITE_EINVAL }
        nonisolated(unsafe) let userdata = userdata
        return MainActor.assumeIsolated { [items] in
            guard let view = PaneView.callbackOwner(userdata), !view.disposed, view.acceptingInput else { return GHOSTTY_CLIPBOARD_WRITE_EIO }
            let items = view.copyingLines ? items.map { $0.type == .string ? ($0.type, $0.data + Data("\n".utf8)) : $0 } : items
            return view.runtime.store(items) ? GHOSTTY_CLIPBOARD_WRITE_OK : GHOSTTY_CLIPBOARD_WRITE_EIO
        }
    }
}
