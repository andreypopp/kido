import AppKit
import KoClient
import KoClientKit
import KoModel
import Observation
import Security
import SidebarFeed
import VoiceLive

struct VoiceKey: Sendable {
    var exists: @Sendable () -> Bool
    var read: @Sendable () -> String?
    var write: @Sendable (String) -> OSStatus
    var remove: @Sendable () -> OSStatus

    #if !KIDO_VISUAL
    static let keychain: VoiceKey = {
        let item: @Sendable () -> [CFString: Any] = {
            [kSecClass: kSecClassGenericPassword, kSecAttrService: (Bundle.main.bundleIdentifier ?? "com.andreypopp.kido") + ".voice", kSecAttrAccount: "openai"]
        }
        return VoiceKey(
            exists: { SecItemCopyMatching(item() as CFDictionary, nil) == errSecSuccess },
            read: {
                var found: CFTypeRef?
                let query = item().merging([kSecReturnData: true]) { $1 }
                guard SecItemCopyMatching(query as CFDictionary, &found) == errSecSuccess, let data = found as? Data else { return nil }
                return String(data: data, encoding: .utf8)
            },
            write: { key in
                let value = [kSecValueData: Data(key.utf8)]
                let status = SecItemUpdate(item() as CFDictionary, value as CFDictionary)
                guard status == errSecItemNotFound else { return status }
                return SecItemAdd(item().merging(value) { $1 } as CFDictionary, nil)
            },
            remove: { SecItemDelete(item() as CFDictionary) })
    }()
    #endif
}

@MainActor final class VoiceController: NSObject, NSMenuItemValidation {
    private typealias Updates = AsyncThrowingStream<VoiceUpdate, Error>.Continuation

    // A prompt that was sent to an agent, until the agent has settled.
    @MainActor private final class Request {
        weak var owner: WindowOwner?
        let generation: Int
        let pane: PaneID
        let focus: String
        let updates: Updates
        // Nil until the server took the prompt.
        var wait: VoiceWait?
        init(owner: WindowOwner, pane: PaneID, focus: String, updates: Updates) {
            (self.owner, generation, self.pane, self.focus, self.updates) = (owner, owner.generation, pane, focus, updates)
        }
    }

    /// What the requests of one pane left for the next ones.
    private struct History {
        /// Where the app sent the requests of a view, while the user still sees that view.
        private var forward: (from: String, to: String)?
        /// The updates that a request already gave to the model.
        var given: Set<String> = []

        func destination(_ location: String) -> String { forward.flatMap { $0.from == location ? $0.to : nil } ?? location }
        mutating func shows(_ location: String) { if forward?.from != location { forward = nil } }
        /// `shown` is nil while another pane has the focus.
        mutating func forward(_ from: String, to: String, shown: String?) { if shown == nil || shown == from { forward = (from, to) } }
    }

    private enum End {
        case settled(VoiceWait.Outcome)
        case notSent(String), mayHaveArrived, disconnected
        // The agent did not start, or a later request waits for it.
        case quiet
    }

    static let keys = (toggle: "v", mute: "m", silence: ".")
    static let startsWithin = Duration.seconds(10)
    nonisolated static let onlyLocal = "Voice chat works only in local sessions"
    private unowned let app: AppDelegate
    private(set) var chat: (session: VoiceSession, card: VoiceCard)?
    private weak var alert: NSAlert?
    private weak var owner: WindowOwner?
    private var pane: PaneID?
    private var requests: [Request] = []
    private var page: VoiceApp?
    private var histories: [VoiceApp.Pane: History] = [:]
    private var updating = false

    #if KIDO_VISUAL
    var key = VoiceKey(exists: { false }, read: { nil }, write: { _ in errSecSuccess }, remove: { errSecSuccess })
    var makeSession: ((VoiceSession.Focus) -> VoiceSession)?
    var userPresent: () -> Bool = { true }
    var asksAgainAfter = Duration.seconds(2)
    #else
    private let key = VoiceKey.keychain
    private let asksAgainAfter = Duration.seconds(2)
    private lazy var makeSession: ((VoiceSession.Focus) -> VoiceSession)? = { [key] focus in
        VoiceSession(focus: focus, audio: DeviceAudio(), key: { key.read() }, model: { GPTLive(key: $0) })
    }
    private let userPresent: () -> Bool = {
        let session = CGSessionCopyCurrentDictionary() as? [String: Any]
        return session?["kCGSSessionOnConsoleKey"] as? Bool == true && session?["CGSSessionScreenIsLocked"] as? Bool != true
    }
    #endif

    init(app: AppDelegate) { self.app = app }

    // MARK: - Commands

    var menu: NSMenu {
        let menu = NSMenu(title: "Voice")
        for (title, action, key) in [
            ("Start Voice Chat", #selector(toggle), Self.keys.toggle),
            ("Mute Microphone", #selector(mute), Self.keys.mute),
            ("Silence Voice", #selector(silence), Self.keys.silence),
        ] {
            let item = menu.addItem(withTitle: title, action: action, keyEquivalent: key)
            item.keyEquivalentModifierMask = [.command, .option]
            item.target = self
        }
        menu.addItem(.separator())
        for (title, action) in [("Add OpenAI Key…", #selector(saveKey)), ("Remove OpenAI Key", #selector(removeKey))] {
            menu.addItem(withTitle: title, action: action, keyEquivalent: "").target = self
        }
        return menu
    }

    func validateMenuItem(_ item: NSMenuItem) -> Bool {
        switch item.action {
        case #selector(toggle):
            item.title = chat == nil ? "Start Voice Chat" : "Stop Voice Chat"
            return chat?.session.state != .closing
        case #selector(mute): item.title = chat?.session.muted == true ? "Unmute Microphone" : "Mute Microphone"
        case #selector(saveKey):
            item.title = key.exists() ? "Replace OpenAI Key…" : "Add OpenAI Key…"
            return true
        case #selector(removeKey): return key.exists()
        default: break
        }
        return chat != nil
    }

    @objc func toggle() { if let chat { chat.session.stop() } else { start() } }
    @objc func mute() { chat?.session.muted.toggle() }
    @objc func silence() { chat?.session.silence() }

    @objc func saveKey() {
        guard alert == nil else { return }
        askKey(key.exists() ? "Replace the OpenAI API key" : "Add an OpenAI API key", starts: false)
    }

    @objc func removeKey() {
        let status = key.remove()
        guard status == errSecSuccess || status == errSecItemNotFound else { return report("Kido could not remove the key", status) }
        chat?.session.stop()
    }

    func quit() {
        chat?.session.stop()
        chat?.card.close()
    }

    func system(_ event: Notification.Name) {
        switch event {
        case NSWorkspace.willSleepNotification, NSWorkspace.sessionDidResignActiveNotification, .screenIsLocked: chat?.session.pause()
        case .screenIsUnlocked: chat?.session.resume()
        case NSWorkspace.didWakeNotification, NSWorkspace.sessionDidBecomeActiveNotification: if userPresent() { chat?.session.resume() }
        default: break
        }
    }

    private func start() {
        guard chat == nil, alert == nil, let makeSession, let runtime = app.runtime else { return }
        owner = inputOwner ?? app.owners.first { $0.alive && $0.owns(app.commandInputWindow) } ?? app.reopenOwner
        pane = owner?.selectedPane?.pane
        guard let owner, !isRemote(owner) else { return report(Self.onlyLocal, "Select a local session. Then start the voice chat again.") }
        guard key.exists() else { return askKey("Voice chat needs an OpenAI API key", starts: true) }
        readFocus()
        let session = makeSession(focus)
        session.trace = { note("voice: \($0)") }
        chat = (session, VoiceCard(runtime: runtime, levels: { session.levels }, mute: { [weak self] in self?.mute() }, silence: { [weak self] in self?.silence() },
                                   stop: { [weak session] in session?.stop() }, unlisten: { [weak session] in session?.cancel($0) }))
        session.start()
        observe()
    }

    private func observe() {
        guard let chat else { return }
        let content = withObservationTracking {
            // It changes with the owner and the pane, which nothing observes.
            _ = chat.session.focus
            return VoiceCard.Content(chat.session, target: target)
        } onChange: { [weak self] in
            Task { @MainActor in self?.observe() }
        }
        if case .ended(let end) = chat.session.state { return ended(end) }
        chat.card.show(content)
        followPage()
    }

    // MARK: - The end, the key and the microphone

    private func ended(_ end: VoiceEnd) {
        chat?.card.close()
        page?.close()
        (chat, requests, page, histories) = (nil, [], nil, [:])
        switch end {
        case .stopped: break
        case .noKey: askKey("Voice chat could not read the OpenAI API key", starts: true)
        case .keyRefused: askKey("OpenAI refused the API key", starts: true)
        case .microphoneDenied:
            let alert = NSAlert()
            alert.messageText = "Kido cannot use the microphone"
            alert.informativeText = "Allow Kido in System Settings, Privacy & Security, Microphone. Then start the voice chat again."
            alert.addButton(withTitle: "Open System Settings")
            alert.addButton(withTitle: "Cancel").keyEquivalent = "\u{1b}"
            present(alert) { response in
                guard response == .alertFirstButtonReturn, let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") else { return }
                NSWorkspace.shared.open(url)
            }
        case .refused(let refusal):
            let text = switch refusal {
            case .content: "A safety filter ended the session."
            case .throttled: "OpenAI limits the rate of this key. Try again later."
            case .http(let status): "OpenAI answered with HTTP status \(status)."
            case .server(let text): text
            }
            report("OpenAI refused the voice chat", text)
        case .audioFailed(let failure):
            let settings = "in System Settings > Sound, then start the voice chat again."
            let text = switch failure {
            case .noMicrophone: "Kido found no microphone. Connect one or choose an input \(settings)"
            case .noSpeakers: "Kido found no speakers. Connect some or choose an output \(settings)"
            case .unusableFormat: "Kido cannot use the sound format of this microphone. Choose another input \(settings)"
            case .noInput: "No sound came from the microphone. Choose another input \(settings)"
            case .unstable: "The microphone or the speakers kept changing. Choose another input or output \(settings)"
            case .system(let error): "Kido could not run the microphone and the speakers together. Choose another input or output \(settings) (\(error.domain) \(error.code))"
            }
            report("The voice chat ended because its audio failed", text)
        }
    }

    private func report(_ title: String, _ detail: String) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = detail
        alert.addButton(withTitle: "OK")
        present(alert) { _ in }
    }

    private func report(_ title: String, _ status: OSStatus) {
        report(title, SecCopyErrorMessageString(status, nil) as String? ?? "Keychain error \(status)")
    }

    private func askKey(_ title: String, starts: Bool) {
        let alert = NSAlert()
        alert.messageText = title
        alert.informativeText = "Kido sends to OpenAI the sound of the microphone, and the title, window, server, app, directory and status of the pane in focus. "
            + "For a page such as koa, it also sends the messages of the shown topic and the agent's replies. "
            + "OpenAI charges the key's account for each minute, silence included. The key stays in the Keychain of this Mac."
        let field = NSSecureTextField(frame: NSRect(x: 0, y: 0, width: 300, height: 24))
        field.placeholderString = "sk-…"
        alert.accessoryView = field
        alert.window.initialFirstResponder = field
        alert.addButton(withTitle: starts ? "Save and Start" : "Save")
        alert.addButton(withTitle: "Cancel").keyEquivalent = "\u{1b}"
        present(alert) { [weak self] response in
            let text = field.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let self, response == .alertFirstButtonReturn, !text.isEmpty else { return }
            let status = key.write(text)
            guard status == errSecSuccess else { return report("Kido could not save the key", status) }
            chat?.session.forgetKey()
            if starts { start() }
        }
    }

    private func present(_ alert: NSAlert, respond: @escaping (NSApplication.ModalResponse) -> Void) {
        self.alert = alert
        let respond = { [weak self] (response: NSApplication.ModalResponse) in
            if self?.alert === alert { self?.alert = nil }
            respond(response)
        }
        if let owner = app.current ?? app.reopenOwner, owner.preparedAlert == nil, owner.sheet == nil { return owner.prepareAlert(alert, respond: respond) }
        if !background { respond(app.runAlert(alert)) }
    }

    // MARK: - Focus

    // After the turn that changed the key window, the selection or the model.
    func changed() {
        guard let session = chat?.session else { return }
        // In this turn, because the next one can come after sound from a remote session.
        if session.focus.isHeard, isRemote(inputOwner ?? owner) {
            readFocus()
            session.focus = focus
        }
        guard !updating else { return }
        updating = true
        DispatchQueue.main.async { [weak self] in
            guard let self else { return }
            updating = false
            readFocus()
            followPage()
            let focus = focus
            if let session = chat?.session, (session.focus.id, session.focus.label, session.focus.context) != (focus.id, focus.label, focus.context) { session.focus = focus }
            requests.forEach(settle)
        }
    }

    private var inputOwner: WindowOwner? {
        OwnerWindow.inputWindow.flatMap { key in app.owners.first { $0.alive && $0.owns(key) } }
    }

    /// A window drops the panes of its last server before it takes the connection of the next one.
    private func isRemote(_ owner: WindowOwner?) -> Bool { owner.map { $0.alive && $0.host != .local } == true }

    // No window has the keyboard while another app is active: the last focus stays.
    private func readFocus() {
        if let owner = inputOwner { (self.owner, pane) = (owner, owner.selectedPane?.pane) }
        guard let owner, let pane, let source, let row = item(owner, pane)?.page else {
            page?.close()
            return page = nil
        }
        let place = VoiceApp.Place(pane: source, location: viewLocation(owner.pageLocation(pane) ?? row.path), serving: row.serving)
        guard page?.place != place else { return }
        page?.close()
        page = VoiceApp(place, connection: owner.connection, asksAgainAfter: asksAgainAfter) { [weak self] in self?.changed() }
        histories[source]?.shows(place.location)
    }

    /// The page is asked only while the chat is on.
    private func followPage() {
        switch chat?.session.state {
        case .connecting, .live: page?.open()
        case .idle, .paused, .closing, .ended, nil: page?.close()
        }
    }

    private var source: VoiceApp.Pane? {
        guard let owner, !isRemote(owner), let pane, let instance = owner.snapshot?.serverInstance else { return nil }
        return .init(connection: owner.connection.id, key: .init(instance: instance, pane: pane))
    }

    private var target: VoiceTarget {
        // The window of a remote session can close while no other window has the keyboard.
        guard !isRemote(owner), owner?.alive == true || chat?.session.focus.isHeard != false else { return .remote }
        guard let pane, let item = item(owner, pane) else { return .noPane }
        let window = owner?.projection.placements[pane].flatMap { owner?.windowName($0.window) } ?? ""
        return VoiceTarget(item, window: window, server: owner?.host.label ?? "", page: page.map { .init(shown: owner?.pageSelection(pane), answer: $0.answer) })
    }

    private func item(_ owner: WindowOwner?, _ pane: PaneID) -> Item? {
        owner?.alive == true ? owner?.projection.items[pane]?.item : nil
    }

    private var focus: VoiceSession.Focus {
        let target = target, source = source, page = page
        let id = [source?.connection.uuidString, source?.key.instance.description, source?.key.pane.description, page?.place.location].compactMap(\.self).joined(separator: " ")
        return .init(id: id, label: target.label, context: target.context, isHeard: target != .remote) { [weak self, weak owner] text in
            AsyncThrowingStream { updates in
                let task = Task { @MainActor in
                    if let self { await self.take(text, for: target, focus: id, owner, source, page, updates) } else { updates.finish() }
                }
                updates.onTermination = { _ in task.cancel() }
            }
        }
    }

    // MARK: - Requests

    /// All but the text is of the moment when the pane had the focus.
    private func take(_ text: String, for target: VoiceTarget, focus: String, _ owner: WindowOwner?, _ source: VoiceApp.Pane?, _ page: VoiceApp?, _ updates: Updates) async {
        switch target {
        case .noPane, .remote, .pane(_, .nobody): nobody(updates)
        case .pane(_, .agent): prompt(owner, source, focus, text, updates)
        case .pane(_, .app(_, let isAgent)):
            if let page, await post(text, to: page, updates) { return }
            if isAgent { prompt(owner, source, focus, text, updates) } else { nobody(updates) }
        }
    }

    private func nobody(_ updates: Updates) {
        updates.yield(.say("Nothing here takes a request."))
        updates.finish()
    }

    /// False when the page's app serves no voice, so it got nothing.
    private func post(_ text: String, to page: VoiceApp, _ updates: Updates) async -> Bool {
        let place = page.place
        let end = await page.request(text, at: histories[place.pane]?.destination(place.location) ?? place.location) { update in
            switch update {
            case .message(let message, let id):
                if let id, histories[place.pane]?.given.contains(id) == true { return }
                if case .enqueued = updates.yield(message), let id { histories[place.pane, default: .init()].given.insert(id) }
            case .location(let to):
                let shown = self.page.flatMap { $0.place.pane == place.pane ? $0.place.location : nil }
                histories[place.pane, default: .init()].forward(place.location, to: to, shown: shown)
            }
        }
        switch end {
        case .finished: updates.finish()
        case .failed(let message): updates.finish(throwing: Failure(message: message))
        case .noVoice: return false
        }
        return true
    }

    private func prompt(_ owner: WindowOwner?, _ source: VoiceApp.Pane?, _ focus: String, _ text: String, _ updates: Updates) {
        guard let owner, let source, owner.connection.id == source.connection, owner.snapshot?.serverInstance == source.key.instance else {
            return updates.finish(throwing: Failure(message: "The window of the pane no longer shows its server. Nothing was sent."))
        }
        send(text, Request(owner: owner, pane: source.key.pane, focus: focus, updates: updates))
    }

    private func send(_ text: String, _ request: Request) {
        guard let owner = request.owner, let wait = VoiceWait(item(owner, request.pane)) else { return finish(request, .notSent("The agent is gone. Nothing was sent.")) }
        requests.append(request)
        request.updates.onTermination = { [weak self, weak request] _ in
            Task { @MainActor in self?.requests.removeAll { $0 === request } }
        }
        owner.prompt(.send(from: request.pane, to: .init(pane: request.pane, record: ""), text: text)) { [weak self] result in
            self?.sent(request, wait, result)
        }
    }

    private func sent(_ request: Request, _ wait: VoiceWait, _ result: Result<WindowOwner.PromptReply, Error>) {
        guard requests.contains(where: { $0 === request }) else { return }
        if case .failure(let error) = result { return finish(request, mayHaveArrived(error) ? .mayHaveArrived : .notSent(failureText(error))) }
        for older in requests where older !== request && older.focus == request.focus && older.wait != nil { finish(older, .quiet) }
        request.updates.yield(.note("The request was sent to the agent. Its answer will show in its pane."))
        request.wait = wait
        settle(request)
        Task { [weak self, weak request] in
            try? await Task.sleep(for: Self.startsWithin)
            if let request, case .starting = request.wait { self?.finish(request, .quiet) }
        }
    }

    private func settle(_ request: Request) {
        guard let owner = request.owner, owner.accepts(request.generation) else { return finish(request, .disconnected) }
        if let outcome = request.wait?.outcome(item(owner, request.pane)) { finish(request, .settled(outcome)) }
    }

    private func finish(_ request: Request, _ end: End) {
        requests.removeAll { $0 === request }
        let (said, failure): (String?, String?) = switch end {
        case .quiet: (nil, nil)
        case .settled(.finished): ("The agent finished. Its answer is in its pane.", nil)
        case .settled(.failed): ("The agent failed. The error is in its pane.", nil)
        case .settled(.waits): ("The agent waits for an answer in its pane.", nil)
        case .settled(.gone): (nil, "The agent is gone.")
        case .notSent(let text): (nil, text)
        case .mayHaveArrived: (nil, "The request may have arrived. Look at the pane before you ask again.")
        case .disconnected: (nil, "The connection to the server was lost. The request may have arrived.")
        }
        if let said { request.updates.yield(.say(said)) }
        request.updates.finish(throwing: failure.map(Failure.init(message:)))
    }
}

extension Notification.Name {
    static let screenIsLocked = Notification.Name("com.apple.screenIsLocked")
    static let screenIsUnlocked = Notification.Name("com.apple.screenIsUnlocked")
}
