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
    var bottom: CGFloat { density == .compact ? 1 : 4 }
    var paneHeight: CGFloat { top + titleLine + bottom }
    var indent: CGFloat { title + 8 }
    var numberWidth: CGFloat { ("0" as NSString).size(withAttributes: [.font: NSFont.monospacedDigitSystemFont(ofSize: detail, weight: .semibold)]).width.rounded() }
    var indicatorTrailing: CGFloat { 13 }
    func capitalBaseline(_ font: NSFont, center: CGFloat) -> CGFloat { center + font.capHeight / 2 }
    var detailBaseline: CGFloat { regular.ascender - clock.ascender }
    var detailLine: CGFloat { detail + 3 }
    var radius: CGFloat { detail - 4 }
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

    var sessionLocalFont: NSFont { .systemFont(ofSize: title + 1, weight: .bold) }
    var sessionRemoteFont: NSFont { .systemFont(ofSize: title - 1, weight: .bold) }
    var sessionIdentityFont: NSFont { .systemFont(ofSize: detail - 1) }
    var sessionLocalHeight: CGFloat { paneHeight + 2 }
    var sessionRemoteHeight: CGFloat { sessionLocalHeight + 6 }
    var sessionGap: CGFloat { 10 }
    var sessionInset: CGFloat { 10 }
    var sessionControlSize: NSSize { NSSize(width: 22, height: 20) }
    var sessionControlGap: CGFloat { 8 }
    var sessionControlOverhang: CGFloat { 4 }
    var sessionPlusGlyph: CGFloat { detail - 2 }
    var sessionWindowGlyph: CGFloat { detail + 1 }
    var sessionSpinner: CGFloat { 12 }
    var sessionNameLine: CGFloat { 16 }
    var sessionIdentityLine: CGFloat { 12 }
    var sessionMinimumName: CGFloat { 40 }
    func sessionHeight(_ header: SessionHeader) -> CGFloat {
        let base: CGFloat = switch header.place { case .local: sessionLocalHeight; case .remote: sessionRemoteHeight }
        if case .local = header.place, case .needsUser = header.availability { return base + detailLine }
        return base
    }

    var locationHeight: CGFloat { 2 * detail + 4 }
    var locationGap: CGFloat { 16 }
    var locationLine: CGFloat { 1 }
    var locationLineGap: CGFloat { 4 }
    var locationInset: CGFloat { 20 }
    var locationCloud: CGFloat { detail + 2 }
    var locationNameGap: CGFloat { 6 }
    var locationNameX: CGFloat { locationInset + locationCloud + locationNameGap }
    var locationHoverInset: CGFloat { 10 }
    var locationControl: NSSize { sessionControlSize }
    var locationConnectWidth: CGFloat { ("Connect" as NSString).size(withAttributes: [.font: tail]).width.rounded(.up) + 8 }
    func locationHeight(_ state: SessionMenuRow.HeaderState) -> CGFloat {
        let reason: CGFloat = if case .needsUser = state { detailLine } else { 0 }
        return locationHeight + reason + locationLine + locationLineGap
    }
    func recentHeight(_ state: SessionMenuRow.HostState) -> CGFloat {
        let reason: CGFloat = if case .failed = state { detailLine } else { 0 }
        return locationHeight + reason
    }

    func height(_ row: SidebarRow) -> CGFloat {
        paneHeight + (row.secondText.isEmpty ? 0 : detailLine)
    }

    func leading(_ row: SidebarRow) -> CGFloat { 10 + numberWidth + 6 + title + 6 + CGFloat(row.indent) * indent }
}
