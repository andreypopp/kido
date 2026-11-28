import AppKit
import KoModel
import SidebarFeed

struct SidebarMetrics: Equatable {
    let title: CGFloat
    let detail: CGFloat
    let density: KoSchema.SidebarDensity
    let regular: NSFont
    let selected: NSFont
    let section: NSFont
    let tail: NSFont
    let clock: NSFont

    init(_ settings: KoSchema.SidebarSettings) {
        title = settings.fontSize
        detail = min(settings.detailFontSize, settings.fontSize)
        density = settings.density
        regular = .systemFont(ofSize: title)
        selected = .systemFont(ofSize: title, weight: .semibold)
        section = .systemFont(ofSize: detail, weight: .semibold)
        tail = .systemFont(ofSize: detail)
        clock = .monospacedDigitSystemFont(ofSize: detail, weight: .regular)
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.title == rhs.title && lhs.detail == rhs.detail && lhs.density == rhs.density
    }
    var titleLine: CGFloat { (title * 1.36).rounded() }
    var top: CGFloat { density == .compact ? 2 : 5 }
    var paneHeight: CGFloat { titleLine + 2 * detail + 2 - (density == .compact ? 6 : 0) }
    var headerHeight: CGFloat { 2 * detail + 4 - (density == .compact ? 6 : 0) }
    var indent: CGFloat { title + 1 }
    var tailY: CGFloat { titleLine + top }
    var detailBaseline: CGFloat { regular.ascender - clock.ascender }
    var detailLine: CGFloat { detail + 3 }
    var renameLine: CGFloat { detail + 7 }
    var radius: CGFloat { detail - 4 }
    var closeSlot: CGFloat { detail + 1 }
    var closeGlyph: CGFloat { (detail - 3).rounded() }
    var plusGlyph: CGFloat { detail.rounded() }
    var actionGlyph: CGFloat { (detail - 1).rounded() }
    var errorGlyph: CGFloat { (detail + 1).rounded() }
    var inset: CGFloat { detail - 3 }
    var innerInset: CGFloat { detail + 1 }
    var footerBottom: CGFloat { detail - 1 }
    var footerHeader: CGFloat { 2 * detail + 7 }
    var footerRow: CGFloat { titleLine + 9 }
    var footerTextLine: CGFloat { titleLine - 1 }
    var footerNameX: CGFloat { inset + innerInset + 24 }
    var footerActionSlot: CGFloat { detail + 13 }
    var spinner: CGFloat { detail - 2 }
    var spinnerSlot: CGFloat { detail + 3 }
    var minimumWidth: CGFloat { min(400, max(256, (title * 18.3).rounded())) }
    var maximumWidth: CGFloat { max(360, minimumWidth) }

    func height(_ row: SidebarRow) -> CGFloat {
        switch row.kind {
        case .header: headerHeight
        case .pane, .program: paneHeight
        case .divider: 9
        case .gap: 10
        }
    }

    func leading(_ row: SidebarRow) -> CGFloat { 5 + CGFloat(row.indent) * indent }
}
