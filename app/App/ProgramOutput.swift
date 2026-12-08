import AppKit
import KoModel

struct ProgramNotice: Equatable {
    let failure: KoSchema.ProgramFailure
    let time: Date
    let font: NSFont
    let paper: NSColor
    let ink: NSColor
    let log: URL?

    var title: String {
        switch failure.exit {
        case .exited(let exit): return "\(failure.title) exited with status \(exit.code)"
        case .signaled(let exit):
            let signal = switch Int32(exit.signal) {
        case SIGHUP: "SIGHUP"
        case SIGINT: "SIGINT"
        case SIGQUIT: "SIGQUIT"
        case SIGILL: "SIGILL"
        case SIGTRAP: "SIGTRAP"
        case SIGABRT: "SIGABRT"
        case SIGFPE: "SIGFPE"
        case SIGKILL: "SIGKILL"
        case SIGBUS: "SIGBUS"
        case SIGSEGV: "SIGSEGV"
        case SIGPIPE: "SIGPIPE"
        case SIGALRM: "SIGALRM"
        case SIGTERM: "SIGTERM"
            default: "signal \(exit.signal)"
            }
            return "\(failure.title) ended by \(signal)"
        }
    }
    var detail: String {
        failure.output.split(separator: "\n").last.map(String.init) ?? "It wrote no output."
    }
}

@MainActor final class ProgramOutput: NSWindowController {
    let notice: ProgramNotice
    private let output = NSTextView()
    private var dismissed: () -> Void

    init(_ notice: ProgramNotice, dismissed: @escaping () -> Void) {
        self.notice = notice
        self.dismissed = dismissed
        let lines = notice.failure.output.split(separator: "\n", omittingEmptySubsequences: false).count
        let height = CGFloat(min(20, max(12, lines))) * 15
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 560, height: height + 132), styleMask: [.titled], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        super.init(window: window)
        window.title = notice.title
        let content = window.contentView!
        let title = NSTextField(labelWithString: notice.title)
        title.font = .systemFont(ofSize: 13, weight: .semibold)
        title.frame = NSRect(x: 20, y: height + 93, width: 520, height: 18)
        content.addSubview(title)
        let time = DateFormatter()
        time.dateFormat = "HH:mm"
        let command = NSTextField(labelWithString: notice.failure.command.joined(separator: " ") + " · " + time.string(from: notice.time))
        command.textColor = Chrome.inkSecondary
        command.font = .systemFont(ofSize: 12)
        command.lineBreakMode = .byTruncatingTail
        command.frame = NSRect(x: 20, y: height + 72, width: 520, height: 17)
        content.addSubview(command)
        let border = NSView(frame: NSRect(x: 20, y: 52, width: 520, height: height))
        border.wantsLayer = true
        border.layer?.cornerRadius = 8
        border.layer?.borderWidth = 0.5
        border.layer?.borderColor = Chrome.capsuleEdge(notice.ink, alpha: 0.16).cgColor
        border.layer?.backgroundColor = notice.paper.cgColor
        border.layer?.masksToBounds = true
        let scroll = NSScrollView(frame: border.bounds.insetBy(dx: 0.5, dy: 0.5))
        scroll.hasVerticalScroller = true
        scroll.borderType = .noBorder
        scroll.backgroundColor = notice.paper
        output.isEditable = false
        output.isSelectable = true
        output.isRichText = false
        output.font = notice.font
        output.backgroundColor = notice.paper
        output.textColor = notice.ink
        output.textContainerInset = NSSize(width: 12, height: 9)
        output.minSize = NSSize(width: 0, height: height)
        output.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        output.isVerticallyResizable = true
        output.isHorizontallyResizable = false
        output.autoresizingMask = .width
        output.textContainer?.containerSize = NSSize(width: 520, height: CGFloat.greatestFiniteMagnitude)
        output.textContainer?.widthTracksTextView = true
        output.string = (notice.failure.cut ? "… the earlier output is cut\n" : "") + notice.failure.output
        if notice.failure.cut, let storage = output.textStorage {
            storage.addAttribute(.foregroundColor, value: Chrome.inkSecondary, range: NSRange(location: 0, length: ("… the earlier output is cut\n" as NSString).length))
        }
        scroll.documentView = output
        border.addSubview(scroll)
        content.addSubview(border)
        for (title, action, x, key) in [("Close", #selector(closeOutput), CGFloat(456), "\r"), ("Copy", #selector(copyOutput), CGFloat(366), "")] {
            let button = NSButton(title: title, target: self, action: action)
            button.bezelStyle = .rounded
            button.keyEquivalent = key
            button.frame = NSRect(x: x, y: 14, width: 84, height: 24)
            content.addSubview(button)
        }
        if notice.log != nil {
            let log = NSButton(title: "Show ko's Log", target: self, action: #selector(showLog))
            log.bezelStyle = .rounded
            log.frame = NSRect(x: 20, y: 14, width: 120, height: 24)
            content.addSubview(log)
        }
    }
    required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
    func present(on parent: NSWindow) {
        guard let window else { return }
        parent.beginSheet(window)
        output.layoutManager?.ensureLayout(for: output.textContainer!)
        output.scrollToEndOfDocument(nil)
    }
    @objc private func closeOutput() {
        guard let window else { return }
        window.sheetParent?.endSheet(window)
        window.orderOut(nil)
        dismissed()
    }
    override func cancelOperation(_ sender: Any?) { closeOutput() }
    @objc func copyOutput() {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(notice.failure.output, forType: .string)
    }
    @objc private func showLog() { if let log = notice.log { NSWorkspace.shared.open(log) } }
}
