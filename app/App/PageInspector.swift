import Foundation
import KoClientKit
import KoModel
import WebKit

@objc private protocol ExtrasPreferences {
    @objc(_setDeveloperExtrasEnabled:) func setDeveloperExtras(_ on: Bool)
}

@objc private protocol InspectedWebView {
    @objc(_inspector) func inspector() -> NSObject?
}

@objc private protocol GesturelessScripts {
    @objc(_callAsyncJavaScript:arguments:inFrame:inContentWorld:withUserGesture:completionHandler:)
    func call(_ body: String, arguments: NSDictionary, frame: WKFrameInfo?, world: WKContentWorld, gesture: Bool, completion: @escaping @convention(block) (Any?, NSError?) -> Void)
}

@objc private protocol LocalInspector {
    func connect()
    func close()
    func isConnected() -> Bool
    func isVisible() -> Bool
    func inspectorWebView() -> WKWebView?
}

@MainActor private final class InspectorFrontEnd: NSObject, WKScriptMessageHandler {
    weak var owner: PageInspector?
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        owner?.receive(message.body)
    }
}

@MainActor final class PageInspector {
    #if KIDO_VISUAL
    static var visualMissingSelector: String? { didSet { support = check() } }
    private(set) static var support = check()
    #else
    static let support = check()
    #endif

    private static func check() -> KoSchema.Inspector {
        let inspector: AnyClass? = NSClassFromString("_WKInspector")
        let selectors: [(AnyClass?, String)] = [(WKPreferences.self, "_setDeveloperExtrasEnabled:"), (WKWebView.self, "_inspector"),
            (WKWebView.self, "_callAsyncJavaScript:arguments:inFrame:inContentWorld:withUserGesture:completionHandler:")]
            + ["connect", "close", "isConnected", "isVisible", "inspectorWebView"].map { (inspector, $0) }
        let missing = selectors.first { target, name in
            #if KIDO_VISUAL
            if name == visualMissingSelector { return true }
            #endif
            return target?.instancesRespond(to: NSSelectorFromString(name)) != true
        }
        let support = missing.map { unavailable("\($0.1) is missing") } ?? .available
        if case .unavailable(let answer) = support { note(answer.reason) } else { note("the page inspector is available") }
        return support
    }

    private static func unavailable(_ cause: String) -> KoSchema.Inspector {
        let version = ProcessInfo.processInfo.operatingSystemVersion
        return .unavailable(.init(reason: "the page inspector is not available in macOS \(version.majorVersion).\(version.minorVersion).\(version.patchVersion): \(cause)"))
    }

    static func prepare(_ configuration: WKWebViewConfiguration) {
        guard case .available = support else { return }
        unsafeBitCast(configuration.preferences, to: ExtrasPreferences.self).setDeveloperExtras(true)
    }

    final class Session {
        fileprivate let received: (Data) -> Void
        fileprivate let pauseChanged: () -> Void
        fileprivate let failed: (PageClose) -> Void
        fileprivate var inFlight = 0
        fileprivate var pausedTargets: Set<String> = []

        init(received: @escaping (Data) -> Void, pauseChanged: @escaping () -> Void, failed: @escaping (PageClose) -> Void) {
            self.received = received
            self.pauseChanged = pauseChanged
            self.failed = failed
        }
    }
    private struct Attach {
        let session: Session
        let done: (KoSchema.Inspector) -> Void
        let deadline: DispatchWorkItem
    }
    // WebKit opens the front end in its reply to connect, which a close does not stop, so a session that ends
    // before `ready` closes then. The page's process answers a close with one more close, which makes the front end
    // of a session that connected in between open WebKit's inspector in the page.
    private enum Ending { case opening, closed }
    private enum State { case idle, attaching(Attach), attached(Session), ending(Ending, next: Attach?) }
    private var state = State.idle
    private unowned let browser: WKWebView
    private weak var frontEnd: WKWebView?
    private var holding = false
    private let handler = InspectorFrontEnd()
    private var session: Session? {
        switch state { case .attaching(let attach): attach.session; case .attached(let session): session; case .idle, .ending: nil }
    }
    var paused: Bool { session?.pausedTargets.isEmpty == false }

    init(_ browser: WKWebView) {
        self.browser = browser
        handler.owner = self
    }

    private var inspector: LocalInspector? {
        unsafeBitCast(browser, to: InspectedWebView.self).inspector().map { unsafeBitCast($0, to: LocalInspector.self) }
    }

    func attach(_ session: Session, _ done: @escaping (KoSchema.Inspector) -> Void) {
        guard case .available = Self.support else { return done(Self.support) }
        let deadline = DispatchWorkItem { [weak self] in self?.attachFailed("the front end did not answer") }
        let attach = Attach(session: session, done: done, deadline: deadline)
        if case .ending(let ending, _) = state { state = .ending(ending, next: attach) } else { connect(attach) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2, execute: deadline)
    }

    private func connect(_ attach: Attach, closed: Bool = false) {
        func refuse(_ answer: KoSchema.Inspector) { attach.deadline.cancel(); attach.done(answer) }
        guard let inspector else { return refuse(Self.unavailable("the web view has no inspector")) }
        guard !inspector.isVisible() else { return refuse(.unavailable(.init(reason: "the user's Web Inspector is open on this page"))) }
        // WebKit ignores a close between a page's crash and its next process, and then ignores the next connect.
        if inspector.isConnected(), !closed { return close(next: attach) }
        inspector.connect()
        guard let frontEnd = inspector.inspectorWebView() else {
            close(next: nil)
            return refuse(Self.unavailable("the inspector has no front end"))
        }
        self.frontEnd = frontEnd
        let controller = frontEnd.configuration.userContentController
        controller.removeAllUserScripts()
        controller.removeScriptMessageHandler(forName: "koInspector")
        controller.add(handler, name: "koInspector")
        controller.addUserScript(WKUserScript(source: Self.script, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        state = .attaching(attach)
    }

    // macOS suspends a web content process that looks idle, also one with an inspector, and its replies stop.
    // A script whose promise is pending keeps the process awake.
    private func hold() {
        holding = true
        for view in [browser, frontEnd].compactMap({ $0 }) { run("return new Promise(done => { window.__koHold?.(); window.__koHold = done })", in: view) }
    }

    // WebKit refuses the script in a pause, so the view calls this again when the page runs.
    func release() {
        guard holding, session == nil else { return }
        holding = false
        run("window.__koHold?.()", in: browser)
    }

    private func run(_ script: String, in view: WKWebView) {
        unsafeBitCast(view, to: GesturelessScripts.self).call(script, arguments: [:], frame: nil, world: .world(name: "koInspector"), gesture: false) { _, _ in }
    }

    func documentCommitted() {
        if case .attached = state { hold() }
    }

    private func attachFailed(_ cause: String) {
        let attach: Attach
        switch state {
        case .attaching(let current), .ending(_, next: let current?): attach = current
        case .idle, .attached, .ending(_, next: nil): return
        }
        detach()
        attach.done(Self.unavailable(cause))
    }

    func detach() {
        switch state {
        case .idle: return
        case .attaching(let attach): attach.deadline.cancel(); state = .ending(.opening, next: nil)
        case .ending(let ending, let next): next?.deadline.cancel(); state = .ending(ending, next: nil)
        case .attached(let session):
            close(next: nil)
            if session.pausedTargets.isEmpty { release() }
        }
    }

    // A front end of the process that ended never answers.
    func processEnded() {
        detach()
        if case .ending(.opening, let next) = state { close(next: next) }
    }

    private func close(next: Attach?) {
        state = .ending(.closed, next: next)
        if let controller = frontEnd?.configuration.userContentController {
            controller.removeAllUserScripts()
            controller.removeScriptMessageHandler(forName: "koInspector")
        }
        frontEnd = nil
        inspector?.close()
        // The answer to a script, also a failure, comes after the answer to the close.
        browser.evaluateJavaScript("0") { [weak self] _, _ in
            guard let self, case .ending(.closed, let next) = state else { return }
            state = .idle
            if let next { connect(next, closed: true) }
        }
    }

    func send(_ message: Data) {
        guard case .attached(let session) = state else { return }
        guard let frontEnd, let text = String(data: message, encoding: .utf8) else { return session.failed(.protocolError) }
        guard message.count <= PagePieces.maxMessage - session.inFlight else { return session.failed(.tooLarge) }
        session.inFlight += message.count
        frontEnd.callAsyncJavaScript("window.__koSend(message)", arguments: ["message": text], in: nil, in: .page) { [weak self] result in
            session.inFlight -= message.count
            if let self, self.session === session, case .failure = result { session.failed(.processEnded) }
        }
    }

    fileprivate func receive(_ body: Any) {
        guard let body = body as? [String: Any] else { return }
        guard let text = body["text"] as? String else {
            switch state {
            case .attaching(let attach):
                attach.deadline.cancel()
                let error = body["error"] as? String
                if error == nil { state = .attached(attach.session); hold() } else { close(next: nil) }
                attach.done(error.map(Self.unavailable) ?? .available)
            case .ending(.opening, let next): close(next: next)
            case .idle, .attached, .ending(.closed, _): break
            }
            return
        }
        guard let session else { return }
        session.received(Data(text.utf8))
        guard let method = body["method"] as? String, let target = body["target"] as? String else { return }
        let before = session.pausedTargets.isEmpty
        if method == "Debugger.paused" { session.pausedTargets.insert(target) } else { session.pausedTargets.remove(target) }
        guard session.pausedTargets.isEmpty != before else { return }
        if session.pausedTargets.isEmpty { hold() }
        session.pauseChanged()
    }

    // The host delivers the backend's first messages inside loaded(), before ready.
    // WebKit's own front end docks itself into the page at a pause, so the script stops it and keeps only the channel.
    private static let script = #"""
    (()=>{
      const host=window.InspectorFrontendHost,post=(m)=>webkit.messageHandlers.koInspector.postMessage(m);
      if(!host){post({error:'the front end has no host'});return}
      window.stop();
      const events=/^\{"method":"Target\.(?:dispatchMessageFromTarget","params":\{"targetId":"[^"]*","message":"\{\\"method\\":\\"Debugger\.(?:paused|resumed)\\"|didCommitProvisionalTarget"|targetDestroyed")/;
      const receive=(o)=>{
        const text=typeof o==='string'?o:JSON.stringify(o);
        if(!events.test(text)){post({text});return}
        const {method,params}=JSON.parse(text);
        if(method==='Target.dispatchMessageFromTarget')post({text,method:JSON.parse(params.message).method,target:params.targetId});
        else post({text,method,target:params.oldTargetId??params.targetId});
      };
      Object.defineProperty(window,'InspectorFrontendAPI',{value:{dispatchMessageAsync:receive,dispatchMessage:receive,dispatch(){return null}},writable:false,configurable:false});
      window.__koSend=(m)=>host.sendMessageToBackend(m);
      host.loaded();
      post({ready:true});
    })()
    """#
}
