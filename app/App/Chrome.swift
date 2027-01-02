import AppKit
import KoModel
import SidebarFeed

enum Chrome {
    static let paneHeaderHeight: CGFloat = 40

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
        func recordColour(_ index: Int) -> NSColor {
            let degrees = TopicColours.hueOffsets[index]
            if degrees == 0 { return accent }
            let rgb = accent.usingColorSpace(.sRGB)!
            func linear(_ channel: Double) -> Double {
                channel <= 0.04045 ? channel / 12.92 : pow((channel + 0.055) / 1.055, 2.4)
            }
            let r = linear(rgb.redComponent), g = linear(rgb.greenComponent), b = linear(rgb.blueComponent)
            let l = cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b)
            let m = cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b)
            let s = cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b)
            let lightness = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s
            let a = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s
            let labB = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s
            let angle = degrees * .pi / 180
            let rotatedA = a * cos(angle) - labB * sin(angle)
            let rotatedB = a * sin(angle) + labB * cos(angle)
            let ll = pow(lightness + 0.3963377774 * rotatedA + 0.2158037573 * rotatedB, 3)
            let mm = pow(lightness - 0.1055613458 * rotatedA - 0.0638541728 * rotatedB, 3)
            let ss = pow(lightness - 0.0894841775 * rotatedA - 1.2914855480 * rotatedB, 3)
            func encoded(_ channel: Double) -> Double {
                abs(channel) <= 0.0031308 ? 12.92 * channel : copysign(1.055 * pow(abs(channel), 1 / 2.4) - 0.055, channel)
            }
            return NSColor(colorSpace: .extendedSRGB, components: [
                encoded(4.0767416621 * ll - 3.3077115913 * mm + 0.2309699292 * ss),
                encoded(-1.2684380046 * ll + 2.6097574011 * mm - 0.3413193965 * ss),
                encoded(-0.0041960863 * ll - 0.7034186147 * mm + 1.7076147010 * ss), 1
            ], count: 4)
        }
        func recordInk(_ index: Int) -> NSColor {
            let foreground = ink.usingColorSpace(.extendedSRGB)!
            let topic = recordColour(index).usingColorSpace(.extendedSRGB)!
            let amount = TopicColours.inkTopicAmount
            return NSColor(colorSpace: .extendedSRGB, components: [
                foreground.redComponent * (1 - amount) + topic.redComponent * amount,
                foreground.greenComponent * (1 - amount) + topic.greenComponent * amount,
                foreground.blueComponent * (1 - amount) + topic.blueComponent * amount, 1
            ], count: 4)
        }
        func titleInk(_ row: SidebarRow) -> NSColor {
            if row.status == .error { return error }
            guard let index = row.colour else { return row.quietShell ? secondary : ink }
            let colour = recordInk(index)
            return row.quietShell ? paper.mixed(toward: colour, amount: 0.65) : colour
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
    static var titlebarHover: NSColor { NSColor.labelColor.withAlphaComponent(0.08) }
    static var titlebarPressed: NSColor { NSColor.labelColor.withAlphaComponent(0.14) }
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
    static var paneDragShadow: (color: NSColor, blur: CGFloat, offset: CGFloat) { (.black.withAlphaComponent(0.2), 12, -4) }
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
    static func quietMeter(_ ink: NSColor) -> NSColor { ink.withAlphaComponent(ink.alphaComponent * 0.45) }
    static var codeFill: NSColor { NSColor.labelColor.withAlphaComponent(NSColor.labelColor.alphaComponent * 0.08) }
    static func capsuleSurface(dark: Bool) -> (fillMix: Double, edgeAlpha: CGFloat) { (0.08, dark ? 0.14 : 0.16) }
    static func cardSurface(dark: Bool) -> (fillMix: Double, edgeAlpha: CGFloat) { (0.07, 0.14) }
    static func capsuleEdge(_ foreground: NSColor, alpha: CGFloat) -> NSColor { foreground.withAlphaComponent(alpha) }
    static func bannerVeil(_ background: NSColor) -> NSColor { background.withAlphaComponent(0.85) }
    static func floatingOverlay(_ background: NSColor) -> NSColor { background.withAlphaComponent(0.45) }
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

    static func fillPaneDrop(_ accent: NSColor, draw: () -> Void) {
        NSGraphicsContext.saveGraphicsState()
        NSGraphicsContext.current?.cgContext.setAlpha(0.08)
        accent.setFill()
        draw()
        NSGraphicsContext.restoreGraphicsState()
    }

    static func strokeSelection(_ rect: NSRect, color: NSColor) {
        color.setStroke()
        let path = NSBezierPath(rect: rect.insetBy(dx: 0.5, dy: 0.5))
        path.lineWidth = 1
        path.stroke()
    }
}
