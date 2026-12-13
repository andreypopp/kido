import AppKit
import KoModel
import SidebarFeed

enum Chrome {
    struct Theme: Equatable {
        let paper, ink, secondary, faint, strong, line, edge: NSColor
        let accent, band, childBand, childBar, error, running, waiting: NSColor
        let dark: Bool
        var outageAlpha: CGFloat { dark ? 0.65 : 0.5 }
        init(background: NSColor, foreground: NSColor, palette: [NSColor]) {
            paper = background
            ink = foreground
            dark = background.isDark
            secondary = background.mixed(toward: foreground, amount: 0.65)
            faint = background.mixed(toward: foreground, amount: 0.45)
            strong = background.mixed(toward: foreground, amount: 0.30)
            line = background.mixed(toward: foreground, amount: 0.18)
            edge = background.mixed(toward: foreground, amount: dark ? 0.18 : 0.28)
            accent = palette[4]
            band = background.mixed(toward: palette[4], amount: 0.12)
            childBand = background.mixed(toward: palette[4], amount: dark ? 0.08 : 0.05)
            childBar = background.mixed(toward: palette[4], amount: 0.35)
            error = palette[1]
            running = palette[2]
            waiting = palette[3]
        }
        func status(_ status: SidebarRow.Status) -> NSColor {
            switch status {
            case .quiet: faint
            case .endedClean, .endedFailed: secondary
            case .working, .running, .done: running
            case .waiting: waiting
            case .error: error
            }
        }
    }
    static var defaultTheme: Theme {
        Theme(background: defaultPaper, foreground: ink, palette: [ink, statusError, statusRunning, statusWaiting, .controlAccentColor])
    }
    static var fieldInk: NSColor { .controlTextColor }
    static var themeRadioInk: NSColor { NSColor.labelColor.withAlphaComponent(0.4) }
    static var themeRadioSelection: NSColor { .controlAccentColor }
    static var themeTagFill: NSColor { NSColor.labelColor.withAlphaComponent(0.08) }
    static var themeSwatchEdge: NSColor { NSColor.labelColor.withAlphaComponent(0.25) }
    static var themeDisabledAlpha: CGFloat { 0.5 }
    static var markdownInk: (ink: NSColor, secondary: NSColor, tertiary: NSColor) { (ink, inkSecondary, inkTertiary) }
    static var statusRunning: NSColor { .systemGreen }
    static var statusWaiting: NSColor { .systemOrange }
    static var statusError: NSColor { .systemRed }
    static var errorText: NSColor { .systemRed }
    static var ink: NSColor { .labelColor }
    static var inkSecondary: NSColor { .secondaryLabelColor }
    static var inkTertiary: NSColor { .tertiaryLabelColor }
    static var hairline: NSColor { .separatorColor }
    static var defaultPaper: NSColor { .windowBackgroundColor }
    static var closeHover: NSColor { NSColor.labelColor.withAlphaComponent(0.1) }
    static func systemStatus(_ status: SidebarRow.Status) -> NSColor {
        switch status {
        case .quiet: sidebarIdleCircle
        case .endedClean, .endedFailed: inkSecondary
        case .working, .running, .done: statusRunning
        case .waiting: statusWaiting
        case .error: statusError
        }
    }
    static func sessionName(selected: Bool, available: Bool) -> NSColor { selected && available ? ink : inkSecondary }
    static var sidebarIdleCircle: NSColor { inkSecondary.withAlphaComponent(inkSecondary.alphaComponent * 0.5) }
    static var rowSelection: NSColor { NSColor.systemFill }
    static var contextRowRing: NSColor { NSColor.labelColor.withAlphaComponent(0.35) }
    static var rowHover: NSColor { NSColor.labelColor.withAlphaComponent(0.05) }
    static var iconHover: NSColor { NSColor.labelColor.withAlphaComponent(0.12) }
    static var tabDragShadow: (color: NSColor, blur: CGFloat, offset: CGFloat) { (floatShadow.color, 24, -8) }
    static var scrollerKnob: NSColor { NSColor.labelColor.withAlphaComponent(0.3) }
    static var scrollerKnobActive: NSColor { NSColor.labelColor.withAlphaComponent(0.5) }
    static var modeChipFill: NSColor { NSColor.labelColor.withAlphaComponent(0.1) }
    static var modeChipInk: NSColor { NSColor.labelColor.withAlphaComponent(0.8) }
    static var disabledFill: NSColor { NSColor.labelColor.withAlphaComponent(0.14) }
    static var floatingListHairline: NSColor { NSColor.labelColor.withAlphaComponent(0.12) }
    static var dropGhostFill: NSColor { NSColor.controlAccentColor.withAlphaComponent(0.08) }
    static var dropGhostStroke: NSColor { NSColor.controlAccentColor.withAlphaComponent(0.5) }
    static var dropPreview: NSColor { NSColor.controlAccentColor.withAlphaComponent(0.3) }
    static var capsuleRing: NSColor { NSColor.controlAccentColor.withAlphaComponent(0.4) }
    static var insertion: NSColor { .controlAccentColor }
    static var sendFill: NSColor { .controlAccentColor }
    static var quoteBar: NSColor { NSColor.secondaryLabelColor.withAlphaComponent(NSColor.secondaryLabelColor.alphaComponent * 0.45) }
    static var linkText: NSColor { .controlAccentColor }
    static var onAccent: NSColor { .white }
    static var onError: NSColor { .white }
    static func capsuleShadow(dark: Bool) -> (color: NSColor, offset: CGFloat, blur: CGFloat) {
        (.black.withAlphaComponent(dark ? 0.30 : 0.08), -1, dark ? 3 : 2)
    }
    static var floatShadow: (color: NSColor, blur: CGFloat, offset: CGFloat) { (.black.withAlphaComponent(0.22), 12, -3) }
    static func sidebarShadow(dark: Bool) -> (color: NSColor, blur: CGFloat) { (.black.withAlphaComponent(dark ? 0.4 : 0.18), 14) }
    static var shadowMask: NSColor { .black }
    static var sessionMenuHover: NSColor {
        NSColor(name: nil) { appearance in
            NSColor.labelColor.withAlphaComponent(appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua ? 0.10 : 0.08)
        }
    }
    static var sessionMenuPaper: NSColor {
        NSColor(name: nil) { appearance in
            appearance.bestMatch(from: [.aqua, .darkAqua]) == .darkAqua
                ? NSColor(srgbRed: 46 / 255, green: 46 / 255, blue: 46 / 255, alpha: 1)
                : NSColor(srgbRed: 246 / 255, green: 243 / 255, blue: 236 / 255, alpha: 1)
        }
    }
    static var disabledIconAlpha: CGFloat { 0.35 }
    static var pickerRing: NSColor { NSColor.controlAccentColor.withAlphaComponent(0.55) }
    static var codeFill: NSColor { NSColor.labelColor.withAlphaComponent(NSColor.labelColor.alphaComponent * 0.08) }
    static func capsuleSurface(dark: Bool) -> (fillMix: Double, edgeAlpha: CGFloat) { (0.08, dark ? 0.14 : 0.16) }
    static func cardSurface(dark: Bool) -> (fillMix: Double, edgeAlpha: CGFloat) { (0.07, 0.14) }
    static func capsuleEdge(_ foreground: NSColor, alpha: CGFloat) -> NSColor { foreground.withAlphaComponent(alpha) }
    static func bannerVeil(_ background: NSColor) -> NSColor { background.withAlphaComponent(0.85) }
    static func floatingOverlay(_ background: NSColor) -> NSColor { background.withAlphaComponent(0.45) }
    static func floatPill(_ foreground: NSColor) -> NSColor { foreground.withAlphaComponent(0.25) }
    static func floatCornerMark(_ foreground: NSColor) -> NSColor { foreground.withAlphaComponent(0.30) }
    static func matchHighlight(_ foreground: NSColor) -> NSColor { foreground.withAlphaComponent(0.14) }
    // A runtime's colour: the configured one as given, else the hue of its name at the saturation and
    // brightness of the terminal's light or dark theme.
    static func runtimeTint(_ mark: RuntimeMark, dark: Bool) -> NSColor {
        if let rgb = mark.color.flatMap(RuntimeTint.rgb(hex:)) { return NSColor(srgbRed: rgb.r, green: rgb.g, blue: rgb.b, alpha: 1) }
        return NSColor(hue: CGFloat(RuntimeTint.hue(mark.name)) / 360, saturation: dark ? 0.47 : 0.73, brightness: dark ? 0.84 : 0.66, alpha: 1)
    }
    // The 6pt dot of a runtime: in the pill, the palette and the sidebar.
    static func drawRuntimeSwatch(_ mark: RuntimeMark, at center: NSPoint, dark: Bool) {
        runtimeTint(mark, dark: dark).setFill()
        NSBezierPath(ovalIn: NSRect(x: center.x - 3, y: center.y - 3, width: 6, height: 6)).fill()
    }
    // The stripe at full strength in the focused pane and dimmed in the others; a starting runtime's gaps
    // between the dashes are at a third of that.
    static func runtimeStripe(_ tint: NSColor, focused: Bool) -> NSColor { tint.withAlphaComponent(focused ? 1 : 0.55) }
    static func runtimeStripeGap(_ stripe: NSColor) -> NSColor { stripe.withAlphaComponent(stripe.alphaComponent * 0.35) }
    static var runtimePillUnfocusedAlpha: CGFloat { 0.7 }
}
