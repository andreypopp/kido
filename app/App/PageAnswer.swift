import AppKit
import KoClient
import KoClientKit
import KoModel
import WebKit

@MainActor final class PageAnswer {
    private enum Wait { case socket, document, inspector }
    private enum Phase { case preparing(Set<Wait>, deadline: DispatchWorkItem?), picturing, sending, blocked, ended }
    #if KIDO_VISUAL
    static var documentLimit: TimeInterval = 5
    #else
    static let documentLimit: TimeInterval = 5
    #endif
    private let kind: KoPageAsk.Kind
    let caller: PaneID?
    private weak var page: WebviewPaneView?
    private var socket: KoWebviewSocket?
    private var inspector: KoSchema.Inspector?
    private var phase = Phase.preparing([.socket, .document], deadline: nil)
    private var outbox = PageOutbox()
    private var inbox = PageInbox()
    private let over: (PageAnswer) -> Void
    var isSession: Bool { kind.isSession }
    var paused: Bool { isSession && page?.inspector.paused == true }

    init(_ ask: KoPageAsk, page: WebviewPaneView, client: KoClient, over: @escaping (PageAnswer) -> Void) throws {
        kind = ask.kind
        caller = ask.caller
        self.page = page
        self.over = over
        socket = try KoWebviewSocket(client: client, pane: ask.pane, ask: ask.ask, opened: { [weak self] in
            self?.opened()
        }, message: { [weak self] data, binary in
            self?.receive(data, binary: binary)
        }, drained: { [weak self] in
            guard let self, case .blocked = phase else { return }
            phase = .sending
            flush()
        }, ended: { [weak self] _, _, _ in
            guard let self else { return }
            end(nil)
            over(self)
        })
        if isSession { attach(page.inspector) }
        documentChanged()
    }

    private func attach(_ inspector: PageInspector) {
        phase = .preparing([.socket, .document, .inspector], deadline: nil)
        inspector.attach(.init(received: { [weak self] in self?.queue($0, kind: .inspect) }, pauseChanged: { [weak self] in
            guard let self else { return }
            page?.pauseChanged()
            if kind == .look, paused { end(.paused) }
        }, failed: { [weak self] in self?.end($0) })) { [weak self] answer in
            self?.inspector = answer
            self?.arrived(.inspector)
        }
    }

    private func opened() {
        guard case .preparing(let waits, _) = phase else { return }
        let deadline = DispatchWorkItem { [weak self] in self?.arrived(.document) }
        phase = .preparing(waits, deadline: deadline)
        DispatchQueue.main.asyncAfter(deadline: .now() + Self.documentLimit, execute: deadline)
        arrived(.socket)
    }

    func documentChanged() {
        switch page?.pageView.document {
        case .loaded, .failed: arrived(.document)
        case .notServing, .loading, nil: break
        }
    }

    private func arrived(_ wait: Wait) {
        guard case .preparing(var waits, let deadline) = phase, waits.remove(wait) != nil else { return }
        phase = .preparing(waits, deadline: deadline)
        guard waits.isEmpty, let page else { return }
        deadline?.cancel()
        let view = page.pageView
        guard !isSession, case .loaded = view.document else { return ready(view) }
        phase = .picturing
        page.browser.takeSnapshot(with: nil) { [weak self] image, error in
            guard let self, case .picturing = phase else { return }
            guard let image, let bitmap = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
                return pictureFailed(view, error?.localizedDescription ?? "the snapshot is empty")
            }
            let size = image.size, paper = page.pane?.paperColor.cgColor
            Task { [weak self] in
                let png = await Task.detached { Self.picture(bitmap, size: size, view: view, paper: paper) }.value
                guard let self, case .picturing = phase else { return }
                guard let png, png.count <= PagePieces.maxMessage else { return pictureFailed(view, png == nil ? "the PNG encoder failed" : "it is over 64 MiB") }
                queue(png, kind: .picture)
                ready(view)
            }
        }
    }

    private func pictureFailed(_ view: KoSchema.PageView, _ cause: String) {
        var view = view
        view.document = .failed(.init(reason: "the picture could not be made: \(cause)"))
        ready(view)
    }

    nonisolated private static func picture(_ page: CGImage, size: CGSize, view: KoSchema.PageView, paper: CGColor?) -> Data? {
        guard let context = CGContext(data: nil, width: view.width, height: view.height, bitsPerComponent: 8, bytesPerRow: 0,
                                      space: CGColorSpace(name: CGColorSpace.sRGB)!, bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return nil }
        let bounds = CGRect(x: 0, y: 0, width: view.width, height: view.height)
        if let paper { context.setFillColor(paper); context.fill(bounds) }
        context.interpolationQuality = .high
        context.draw(page, in: CGRect(x: 0, y: bounds.height - size.height, width: size.width, height: size.height))
        return context.makeImage()?.png
    }

    private func ready(_ view: KoSchema.PageView) {
        do { try socket?.send(JSONEncoder().encode(KoSchema.InspectAnswer.ready(.init(inspector: inspector ?? PageInspector.support, view: view))), binary: false) }
        catch { return end(.released) }
        phase = .sending
        flush()
    }

    private func queue(_ data: Data, kind: PagePieceKind) {
        do throws(PageClose) { try outbox.append(data, kind: kind) } catch { return end(error) }
        flush()
    }

    private func flush() {
        guard case .sending = phase, let socket else { return }
        // Any other refusal is a socket that ends, and its close follows.
        try? outbox.flush { piece in
            do { try socket.send(piece, binary: true); return true }
            catch let error as KoError where error.code == KO_ERR_REFUSED { phase = .blocked; return false }
        }
    }

    private func receive(_ data: Data, binary: Bool) {
        switch phase {
        case .ended: return
        case .sending where inspector == .available && binary, .blocked where inspector == .available && binary: break
        case .preparing, .picturing, .sending, .blocked: return end(.protocolError)
        }
        do throws(PageClose) {
            if let message = try inbox.receive(data) { page?.inspector.send(message) }
        } catch { end(error) }
    }

    func end(_ close: PageClose?) {
        switch phase {
        case .ended: return
        case .preparing(_, let deadline): deadline?.cancel()
        case .picturing, .sending, .blocked: break
        }
        phase = .ended
        if isSession { page?.inspector.detach() }
        outbox = PageOutbox()
        inbox = PageInbox()
        page?.answerEnded(self)
        guard let close, let socket else { return }
        note("page answer ended reason=\(close.rawValue)")
        do { try socket.close(code: close.code, reason: close.rawValue) }
        catch { socket.cancel(); over(self) }
    }
}
