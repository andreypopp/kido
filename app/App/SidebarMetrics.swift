import AppKit
import KoModel
import SidebarFeed

struct SidebarMetrics: Equatable {
    let title: CGFloat
    let detail: CGFloat
    let regular: NSFont
    let code: NSFont
    let section: NSFont
    let tail: NSFont
    let closedFoldWidth: CGFloat
    let openFoldWidth: CGFloat
    static let endedArm: CGFloat = 2.2
    static let checkArm: CGFloat = 2.8
    static let markStroke: CGFloat = 2

    init(_ settings: KoSchema.SidebarSettings) {
        title = settings.fontSize
        detail = min(settings.detailFontSize, settings.fontSize)
        regular = .systemFont(ofSize: title)
        code = .monospacedSystemFont(ofSize: detail, weight: .regular)
        section = .systemFont(ofSize: detail, weight: .semibold)
        tail = .systemFont(ofSize: detail)
        closedFoldWidth = ceil(("›" as NSString).size(withAttributes: [.font: code]).width)
        openFoldWidth = ceil(("⌄" as NSString).size(withAttributes: [.font: code]).width)
    }

    static func == (lhs: Self, rhs: Self) -> Bool {
        lhs.title == rhs.title && lhs.detail == rhs.detail
    }
    var titleLine: CGFloat { (title * 1.36).rounded() }
    var top: CGFloat { 2 }
    var bottom: CGFloat { 2 }
    var paneHeight: CGFloat { top + titleLine + bottom }
    var numberColumn: CGFloat { (detail * 1.4).rounded() }
    func markWidth(_ status: SidebarRow.Status) -> CGFloat {
        switch status {
        case .working: 15
        case .done, .endedClean: 2 * Self.checkArm + Self.markStroke
        case .endedFailed: 2 * Self.endedArm + Self.markStroke
        case .error, .waiting, .running, .quiet: 6
        }
    }
    func capitalBaseline(_ font: NSFont, center: CGFloat) -> CGFloat { center + font.capHeight / 2 }
    var detailBaseline: CGFloat { regular.ascender - code.ascender }
    var detailLine: CGFloat { detail + 4 }
    var radius: CGFloat { detail - 4 }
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
    var sessionLocalHeight: CGFloat { titleLine + 11 }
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

    func leading(_ row: SidebarRow) -> CGFloat { row.indent == 0 ? 12 + numberColumn + 6 : 38 + CGFloat(row.indent - 1) * title }
}
