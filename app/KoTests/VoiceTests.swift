import AppKit
import KoClient
import KoClientKit
import KoModel
import Network
import SidebarFeed
import Synchronization
import VoiceLive
import XCTest
@testable import Kido

final class FakeVoiceModel: VoiceModel {
    let events: AsyncStream<VoiceModelEvent>
    private let sink: AsyncStream<VoiceModelEvent>.Continuation
    private let texts = Mutex<[String]>([])
    private let audio = Mutex(Data())
    /// Without the context of the start.
    var sent: [String] { texts.withLock { $0.filter { !$0.hasPrefix("start: ") } } }
    var all: [String] { texts.withLock { $0 } }
    var heard: Data { audio.withLock { $0 } }
    init() { (events, sink) = AsyncStream.makeStream() }
    func start(context: String, history: [Caption]) {
        texts.withLock { $0.append("start: " + context + history.map(\.text).joined()) }
        sink.yield(.started(VoiceCode("s")))
    }
    func send(audio: Data) { self.audio.withLock { $0 += audio } }
    func deliver(_ text: String, for delegation: String?, aloud: Bool) { texts.withLock { $0.append((aloud ? "say: " : "note: ") + text) } }
    func close() { end(.requested) }
    func end(_ end: VoiceModelEnd) {
        sink.yield(.closed(end, text: nil, seconds: 1))
        sink.finish()
    }
    func emit(_ event: VoiceModelEvent) { sink.yield(event) }
}

private final class FakeVoiceAudio: VoiceAudio {
    let started: @Sendable () -> Void
    let error: VoiceAudioError?
    let input = Mutex<(@Sendable (Data) -> Void)?>(nil)
    init(error: VoiceAudioError?, started: @escaping @Sendable () -> Void) { (self.error, self.started) = (error, started) }
    func start(input: @escaping @Sendable (Data) -> Void, report: @escaping @Sendable (VoiceAudioEvent) -> Void) async throws(VoiceAudioError) {
        started()
        if let error { throw error }
        self.input.withLock { $0 = input }
    }
    func play(_ pcm: Data) -> (ahead: Double, latency: Double)? { (0, 0) }
    func drop() -> Double { 0 }
    func stop() {}
}

@MainActor final class FakeVoice {
    var models: [FakeVoiceModel] = []
    var keys: [String] = []
    private var audio: FakeVoiceAudio?
    func hear(_ pcm: Data) { audio?.input.withLock { $0 }?(pcm) }
    let events = Mutex<[String]>([])
    let key = Mutex<String?>("sk-secret")
    let lookups = Mutex(0)
    let removal = Mutex(errSecSuccess)
    var audioError: VoiceAudioError?
    var present = true

    init(_ controller: VoiceController) {
        controller.key = VoiceKey(exists: { [self] in lookups.withLock { $0 += 1 }; return key.withLock { $0 != nil } }, read: { [self] in key.withLock { $0 } },
                                  write: { [self] text in key.withLock { $0 = text }; return errSecSuccess },
                                  remove: { [self] in
                                      let status = removal.withLock { $0 }
                                      if status == errSecSuccess { key.withLock { $0 = nil } }
                                      return status
                                  })
        controller.userPresent = { [self] in present }
        controller.makeSession = { [self] focus in
            let audio = FakeVoiceAudio(error: audioError) { [self] in events.withLock { $0.append("microphone") } }
            self.audio = audio
            return VoiceSession(focus: focus, audio: audio, key: { [read = controller.key.read, self] in
                events.withLock { $0.append("key") }
                return read()
            }) { [self] key in
                events.withLock { $0.append("model") }
                keys.append(key)
                models.append(FakeVoiceModel())
                return models[models.count - 1]
            }
        }
    }
}

/// A page and the two voice paths, whose streams the test writes.
private final class VoicePageServer: @unchecked Sendable {
    final class Stream: @unchecked Sendable {
        let method, target, body: String
        private let connection: NWConnection
        private let ended = Mutex(false)
        var isEnded: Bool { ended.withLock { $0 } }

        init(_ connection: NWConnection, method: String, target: String, body: String) {
            (self.connection, self.method, self.target, self.body) = (connection, method, target, body)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 1) { [self] _, _, _, _ in ended.withLock { $0 = true } }
        }
        func answer(_ status: String, type: String = "text/event-stream") {
            connection.send(content: Data("HTTP/1.1 \(status)\r\nContent-Type: \(type)\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n".utf8), completion: .idempotent)
        }
        func write(_ text: String) {
            connection.send(content: Data("\(String(text.utf8.count, radix: 16))\r\n\(text)\r\n".utf8), completion: .idempotent)
        }
        func value(_ json: String) { write("data: \(json)\n\n") }
        func finish() { connection.send(content: Data("0\r\n\r\n".utf8), completion: .contentProcessed { [connection] _ in connection.cancel() }) }
        func refuse(_ status: String) {
            answer(status)
            finish()
        }
        func lose() { connection.cancel() }
        /// The location that the client named.
        var location: String {
            if method == "GET" { return URLComponents(string: target)?.queryItems?.first { $0.name == "location" }?.value ?? "" }
            return (try? JSONDecoder().decode([String: String].self, from: Data(body.utf8)))?["location"] ?? ""
        }
    }

    private let listener: NWListener
    private let queue = DispatchQueue(label: "voice-page-test")
    private let streams = Mutex<[Stream]>([])
    private let status: @Sendable (_ method: String) -> String?
    var contexts: [Stream] { streams.withLock { $0.filter { $0.method == "GET" } } }
    var requests: [Stream] { streams.withLock { $0.filter { $0.method == "POST" } } }

    /// A request whose status is nil waits for the test's answer.
    init(path: String, status: @escaping @Sendable (_ method: String) -> String?) throws {
        self.status = status
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .unix(path: path)
        listener = try NWListener(using: parameters)
        let ready = DispatchSemaphore(value: 0), failure = Mutex<NWError?>(nil)
        listener.stateUpdateHandler = {
            switch $0 {
            case .ready: ready.signal()
            case .failed(let error):
                failure.withLock { $0 = error }
                ready.signal()
            default: break
            }
        }
        listener.newConnectionHandler = { [self] connection in
            connection.start(queue: queue)
            read(connection, Data())
        }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 5) == .success else { throw URLError(.timedOut) }
        if let error = failure.withLock({ $0 }) { throw error }
    }

    private func read(_ connection: NWConnection, _ before: Data) {
        connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [self] data, _, _, error in
            guard let data, error == nil else { return }
            let bytes = before + data
            guard let end = bytes.firstRange(of: Data("\r\n\r\n".utf8)) else { return read(connection, bytes) }
            let head = String(decoding: bytes[..<end.lowerBound], as: UTF8.self).components(separatedBy: "\r\n")
            let length = head.first { $0.lowercased().hasPrefix("content-length:") }.flatMap { Int($0.split(separator: ":")[1].trimmingCharacters(in: .whitespaces)) } ?? 0
            guard bytes.count - end.upperBound >= length else { return read(connection, bytes) }
            let line = head[0].split(separator: " ").map(String.init)
            let stream = Stream(connection, method: line[0], target: line[1], body: String(decoding: bytes[end.upperBound...], as: UTF8.self))
            guard line[1].hasPrefix("/@rpc/@voice/") else {
                stream.answer("200 OK", type: "text/html")
                stream.write("<body>Ready</body>")
                return stream.finish()
            }
            if let status = status(stream.method) { stream.answer(status) }
            streams.withLock { $0.append(stream) }
        }
    }

    func stop() { listener.cancel() }
}

@MainActor final class VoiceTests: KoTestCase {
    private func ask(_ fake: FakeVoice, _ text: String, _ id: Int) {
        fake.models[0].emit(.caption(.user, text, startMs: id * 100_000, endMs: id * 100_000 + 500))
        fake.models[0].emit(.delegate(id: "d\(id)"))
    }

    private func updates(_ fake: FakeVoice) -> [String] { fake.models[0].sent.filter { !$0.hasPrefix("note: Focus update.") } }

    func testAPageTakesRequestsAtTheLocationThatTheUserSees() throws {
        let dir = try stateDir(), socket = dir + "/page.sock"
        let page = try VoicePageServer(path: socket) { _ in "200 OK" }
        addTeardownBlock { page.stop() }
        _ = try server(at: dir)
        let argv = try String(decoding: JSONEncoder().encode([tools.ko, "webview", "serve", "--socket", socket]), as: UTF8.self)
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"name":"w","tree":{"pane":{"new":{"command":{"type":"page","argv":\#(argv)}}}}}]}]}}"#, dir: dir)
        let (app, owner, fake) = try app(dir)
        wait("the page loads") { owner.selectedPane?.webviewView?.location != nil }
        let browser = try XCTUnwrap(owner.selectedPane?.webviewView?.browser)
        func go(_ location: String) { browser.evaluateJavaScript("history.replaceState(null, '', '\(location)')") }

        app.voice.toggle()
        let session = try XCTUnwrap(app.voice.chat?.session)
        wait("the app is asked") { page.contexts.count == 1 && session.state == .live }
        page.contexts[0].value(#""Inbox""#)
        wait("the app's text is the context") { session.focus.context?.hasSuffix("own words.\nInbox") == true }
        go("/?topic=a&at=1")
        wait("the topic is asked") { page.contexts.count == 2 && page.contexts[0].isEnded }
        page.contexts[1].value(#""Topic a""#)
        wait("the topic is the context") { session.focus.context?.hasSuffix("Topic a") == true }
        go("/?topic=a&at=2")
        wait("the scroll is reported") { owner.selectedPane?.webviewView?.location?.hasSuffix("at=2") == true }
        app.voice.system(.screenIsLocked)
        wait("a pause closes the stream") { page.contexts[1].isEnded }
        app.voice.system(.screenIsUnlocked)
        wait("a resume asks again") { page.contexts.count == 3 }
        XCTAssertEqual(page.contexts.map(\.location), ["/", "/?topic=a", "/?topic=a"], "a scroll asks nothing")
        page.contexts[2].value(#""Topic a""#)
        wait("the second model session is live") { session.state == .live && fake.models.count == 2 }
        fake.models.removeFirst()

        ask(fake, "First", 1)
        wait("the first request arrives") { page.requests.count == 1 }
        ask(fake, "Second", 2)
        wait("the second request arrives while the first one runs") { page.requests.count == 2 && session.running.count == 2 }
        let bodies = try page.requests.map { try JSONDecoder().decode([String: String].self, from: Data($0.body.utf8)) }
        XCTAssertEqual(bodies, [["location": "/?topic=a", "text": "First"], ["location": "/?topic=a", "text": "Second"]])
        page.requests[0].value(#"{"type":"say","text":"Both","id":"1"}"#)
        wait("the first result") { self.updates(fake).count == 1 }
        page.requests[1].value(#"{"type":"say","text":"Both","id":"1"}"#)
        page.requests[1].value(#"{"type":"note","text":"Works"}"#)
        page.requests[1].value(#"{"type":"location","location":"/?topic=new"}"#)
        page.requests[1].write("event: end\ndata:\n\n")
        wait("the end of the second request") { session.running.count == 1 }
        XCTAssertEqual(updates(fake), ["say: Both", "note: Works"], "an id is given once")

        ask(fake, "Third", 3)
        wait("the third request goes to the new topic") { page.requests.count == 3 }
        XCTAssertEqual(page.requests[2].location, "/?topic=new")
        page.requests[2].write("event: fail\ndata: {\"message\":\"It broke\"}\n\n")
        wait("the failure is said") { self.updates(fake).last == "say: The request failed: It broke" }
        go("/?topic=b")
        wait("the other topic is asked") { page.contexts.count == 4 }
        go("/?topic=a")
        wait("the first topic is asked again") { page.contexts.count == 5 }
        ask(fake, "Fourth", 4)
        wait("the fourth request arrives") { page.requests.count == 4 }
        XCTAssertEqual(page.requests[3].location, "/?topic=a", "a change of the view ends the redirection")
        page.requests[3].lose()
        wait("the loss is said") { self.updates(fake).last == "say: The request failed: The connection to the app was lost. The message may have arrived." }

        ask(fake, "Fifth", 5)
        wait("the fifth request arrives") { page.requests.count == 5 }
        session.cancel(try XCTUnwrap(session.running.last).id)
        wait("the end of the listening closes the stream") { page.requests[4].isEnded }
        owner.close()
        page.requests[0].value(#"{"type":"say","text":"Later"}"#)
        wait("a request outlives its window and its page") { self.updates(fake).last?.hasSuffix("Later") == true }
        app.connections.forEach { $0.close() }
        wait("a closed connection ends the request") { session.running.isEmpty }
        XCTAssertEqual(page.requests.count, 5)
    }

    private func koaWindow(withProvider: Bool, withBeta: Bool = false) throws -> (dir: String, window: String) {
        let checkout = try XCTUnwrap(ProcessInfo.processInfo.environment["KO_CHECKOUT"]), node = try XCTUnwrap(ProcessInfo.processInfo.environment["KO_NODE"])
        let dir = try stateDir(), session = dir + "/session.jsonl"
        var contents = """
        {"type":"session","version":3,"id":"01a29e99-c2bb-717f-8d3e-9d1210e12e7a","timestamp":"2026-12-22T16:33:26.715Z","cwd":"\(dir)"}
        {"type":"custom","customType":"koa.topic","data":{"topic":"aaaaaaaa","change":{"type":"made"}},"id":"7780f3b6","parentId":null,"timestamp":"2026-12-22T16:33:26.717Z"}
        {"type":"custom","customType":"koa.topic","data":{"topic":"aaaaaaaa","change":{"type":"name","name":"Alpha","by":"user"}},"id":"7780f3b7","parentId":"7780f3b6","timestamp":"2026-12-22T16:33:26.717Z"}
        {"type":"custom","customType":"koa.message","data":{"type":"user","topic":"aaaaaaaa","at":1,"index":0},"id":"7780f3b8","parentId":"7780f3b7","timestamp":"2026-12-22T16:33:26.717Z"}
        {"type":"message","id":"7780f3b9","parentId":"7780f3b8","timestamp":"2026-12-22T16:33:26.717Z","message":{"role":"user","timestamp":1,"content":"Hi"}}
        {"type":"message","id":"7780f3ba","parentId":"7780f3b9","timestamp":"2026-12-22T16:33:26.717Z","message":{"role":"assistant","content":[{"type":"text","text":"x"}],"api":"openai-completions","provider":"fake","model":"fake-model","usage":{"input":1,"output":1,"cacheRead":0,"cacheWrite":0,"totalTokens":2,"cost":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"total":0}},"stopReason":"stop","timestamp":2}}

        """
        if withBeta {
            contents += """
            {"type":"custom","customType":"koa.topic","data":{"topic":"bbbbbbbb","change":{"type":"made"}},"id":"7780f3bb","parentId":"7780f3ba","timestamp":"2026-12-22T16:33:26.718Z"}
            {"type":"custom","customType":"koa.topic","data":{"topic":"bbbbbbbb","change":{"type":"name","name":"Beta","by":"user"}},"id":"7780f3bc","parentId":"7780f3bb","timestamp":"2026-12-22T16:33:26.718Z"}
            {"type":"custom","customType":"koa.message","data":{"type":"user","topic":"bbbbbbbb","at":3,"index":0},"id":"7780f3bd","parentId":"7780f3bc","timestamp":"2026-12-22T16:33:26.718Z"}
            {"type":"message","id":"7780f3be","parentId":"7780f3bd","timestamp":"2026-12-22T16:33:26.718Z","message":{"role":"user","timestamp":3,"content":"Beta transcript"}}

            """
        }
        try contents.write(toFile: session, atomically: true, encoding: .utf8)
        if withProvider {
            let provider = Process(), input = Pipe(), output = Pipe()
            provider.executableURL = URL(fileURLWithPath: node)
            provider.arguments = [checkout + "/koa/koa-fake-provider.ts", #"[{"tools":[{"name":"post_message","args":{"topic":"aaaaaaaa","message":"It is **fixed**."}}]},{"text":""}]"#, dir + "/.config/koa", #"{"koa":{"topics":{"model":"off"}}}"#]
            (provider.standardInput, provider.standardOutput) = (input, output)
            try provider.run()
            addTeardownBlock { try? input.fileHandleForWriting.close(); provider.waitUntilExit() }
            XCTAssertTrue(String(decoding: output.fileHandleForReading.availableData, as: UTF8.self).contains("baseUrl"))
        }

        _ = try server(at: dir)
        let path = [tools.ko, node, checkout + "/build/koa/bin/koa"].map { URL(fileURLWithPath: $0).deletingLastPathComponent().path }.joined(separator: ":") + ":/usr/bin:/bin"
        // koa's shared host takes its PATH from the login files, not from the pane.
        for file in [".zprofile", ".profile"] { try "export PATH='\(path)'\n".write(toFile: dir + "/" + file, atomically: true, encoding: .utf8) }
        let argv = try String(decoding: JSONEncoder().encode(["/usr/bin/env", "PATH=" + path, "HOME=" + dir, "XDG_CONFIG_HOME=" + dir + "/.config", "XDG_STATE_HOME=" + dir + "/.local/state", "XDG_CACHE_HOME=" + dir + "/.cache", "PI_OFFLINE=1",
                                                              checkout + "/build/koa/bin/koa", "--import", session]), as: UTF8.self)
        return (dir, #"{"name":"w","tree":{"pane":{"new":{"cwd":"\#(dir)","command":{"type":"page","argv":\#(argv)}}}}}"#)
    }

    private func koaTopic(_ owner: WindowOwner, title: String = "Alpha") throws -> SidebarRow {
        let list = owner.sidebar.list
        func root() -> SidebarRow? { list.visualRows.first { $0.expandable && $0.target != nil } }
        wait("Koa lists its records", within: 20) { root() != nil }
        list.setExpanded(try XCTUnwrap(root()).id, true)
        func topic() -> SidebarRow? { list.visualRows.first { $0.pick?.record.hasPrefix("topic/") == true && $0.title == title } }
        wait("the sidebar offers \(title)") { topic() != nil }
        return try XCTUnwrap(topic())
    }

    func testSidebarOpensATopicAfterKoaWasReleasedInTheInbox() throws {
        let (dir, window) = try koaWindow(withProvider: false)
        let config = dir + "/app.yaml"
        try "app: {webview: {keep_hidden: 0}}\n".write(toFile: config, atomically: true, encoding: .utf8)
        let shell = #"{"name":"shell","tree":{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[\#(shell),\#(window)]}]}}"#, dir: dir)
        let (_, owner, _) = try app(dir, config: config)
        let session = try XCTUnwrap(owner.testSession), list = owner.sidebar.list
        let other = try XCTUnwrap(owner.testModel?.layout.layout.windows.first { $0.name == "shell" }?.id)
        let row = try koaTopic(owner), pick = try XCTUnwrap(row.pick)
        let pane = pick.pane.pane, inbox = SidebarRow.ID.pane(pick.pane.session, pane)
        let original = session.recordPick
        session.recordPick = { [weak session] id in
            if let page = session?.webview(id), page.visualFeedScript == nil {
                page.visualFeedScript = #"""
                const first = new MutationObserver(() => {
                  const title = document.querySelector('.ko-topic-title-main .ko-topics-line-name, .ko-agent-title');
                  if (!title?.getClientRects().length || getComputedStyle(title).visibility !== 'visible') return;
                  first.disconnect();
                  window.firstTitle = title.textContent;
                });
                first.observe(document, {subtree:true, childList:true, attributes:true});
                """#
            }
            return original(id)
        }
        defer { session.recordPick = original }
        func openTopic() throws {
            XCTAssertNil(session.webview(pane))
            wait("Alpha is available in the sidebar") { list.visualRows.contains { $0.id == row.id } }
            list.press(row.id)
            wait("the click opens Koa") { owner.selectedPane?.pane == pane && session.webview(pane) != nil }
            let page = try XCTUnwrap(session.webview(pane))
            wait("Koa reports Alpha and the sidebar marks it", within: 10) {
                guard case .supplied = page.selectedRecord, let location = page.location,
                      let query = URLComponents(string: location)?.queryItems else { return false }
                return original(pane) == nil && page.selectedRecord?.id == pick.record && list.visualRows.first { $0.focused }?.id == row.id
                    && query.contains(URLQueryItem(name: "topic", value: "aaaaaaaa"))
            }
            let titles = try javascript(page.browser, #"return [window.firstTitle, document.querySelector('.ko-topic-title-main .ko-topics-line-name')?.textContent]"#)
            XCTAssertEqual(titles as? [String], ["Alpha", "Alpha"])
        }
        try openTopic()
        list.press(inbox)
        wait("the same page reports the Inbox") {
            guard let page = session.webview(pane) else { return false }
            return page.selectedRecord == .root && page.location?.contains("topic=all") == true
        }
        try XCTUnwrap(owner.testClient).select(KO_SELECT_WINDOW, other)
        owner.showWindow(other)
        wait("the shell replaces Koa and its webview is released") { owner.selectedPane?.pane != pane && session.webview(pane) == nil }
        try openTopic()
    }

    func testSidebarSwitchesToARetainedKoaTopicAndInbox() throws {
        let (dir, window) = try koaWindow(withProvider: false, withBeta: true)
        let source = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        let split = #"{"name":"split","tree":{"split":"h","children":[\#(source),\#(source)]}}"#
        let config = dir + "/app.yaml"
        try "app: {webview: {keep_hidden: 2}}\n".write(toFile: config, atomically: true, encoding: .utf8)
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[\#(split),\#(window)]}]}}"#, dir: dir)
        let (_, owner, _) = try app(dir, config: config)
        let session = try XCTUnwrap(owner.testSession), list = owner.sidebar.list
        let other = try XCTUnwrap(owner.testModel?.layout.layout.windows.first { $0.name == "split" }?.id)
        makeKey(owner.window)
        let alpha = try koaTopic(owner), beta = try koaTopic(owner, title: "Beta")
        let position = try XCTUnwrap(alpha.pick?.pane), pane = position.pane
        list.press(alpha.id)
        wait("Koa opens Alpha", within: 10) { session.webview(pane)?.location?.contains("topic=aaaaaaaa") == true && session.webview(pane)?.selectedRecord?.id == alpha.pick?.record }
        let page = try XCTUnwrap(session.webview(pane))
        wait("the retained page shows Alpha") {
            (try? self.javascript(page.browser, #"return document.querySelector('.ko-topic-title-main .ko-topics-line-name')?.textContent"#)) as? String == "Alpha"
        }
        func pick(_ row: SidebarRow.ID, record: String, location: String) throws {
            try XCTUnwrap(owner.testClient).select(KO_SELECT_WINDOW, other)
            owner.showWindow(other)
            wait("the split replaces Koa") { session.windows[other]?.displayedPanes.count == 2 && page.isHiddenOrHasHiddenAncestor && owner.selectedPane?.pane != pane }
            XCTAssertTrue(session.webview(pane) === page)
            list.press(row)
            XCTAssertNotNil(owner.recordCover)
            wait("the retained page shows \(location)", within: 10) {
                owner.recordCover == nil && owner.selectedPane?.pane == pane && page.selectedRecord?.id == record
                    && page.location?.contains("topic=" + location) == true && list.visualRows.first { $0.focused }?.id == row
            }
            XCTAssertTrue(session.webview(pane) === page)
            XCTAssertTrue(page.pane?.webviewFocused == true)
        }
        try pick(beta.id, record: XCTUnwrap(beta.pick?.record), location: "bbbbbbbb")
        XCTAssertEqual(try javascript(page.browser, #"return [document.querySelector('.ko-topic-title-main .ko-topics-line-name')?.textContent, document.querySelector('#items')?.textContent.includes('Beta transcript')]"#) as? [AnyHashable], ["Beta", true])
        try pick(.pane(position.session, pane), record: "", location: "all")
        XCTAssertEqual(try javascript(page.browser, #"return !!document.querySelector('#items .ko-topic-title-row')"#) as? Bool, true)
    }

    func testKoaAnswersASpokenRequest() throws {
        let (dir, window) = try koaWindow(withProvider: true)
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[\#(window)]}]}}"#, dir: dir)
        let (app, owner, fake) = try app(dir)
        wait("koa's page loads", within: 20) { owner.selectedPane?.webviewView?.location != nil }
        func shows(_ part: String) -> Bool { owner.selectedPane?.webviewView?.location?.contains(part) == true }
        wait("the page writes its first location", within: 10) { shows("topic=") }
        owner.sidebar.list.press(try koaTopic(owner).id)
        wait("the page shows the topic", within: 10) { shows("topic=aaaaaaaa") && owner.selectedPane?.webviewView?.selectedRecord?.id.hasPrefix("topic/") == true }
        app.voice.toggle()
        let chat = try XCTUnwrap(app.voice.chat?.session)
        wait("the topic is the context", within: 10) { chat.state == .live && chat.focus.context?.contains("Topic \"Alpha\". The agent is idle.") == true }
        XCTAssertEqual(chat.focus.label, "koa · Alpha")
        ask(fake, "Fix it", 1)
        wait("the request runs and ends", within: 8) { !self.updates(fake).isEmpty && chat.running.isEmpty }
        XCTAssertEqual(updates(fake), ["say: It is fixed."])
        wait("the message and the post are the context") { chat.focus.context?.hasSuffix("User: Fix it\nAgent: It is fixed.") == true }
    }

    func testAPageWithoutVoiceLeavesItsAgent() throws {
        let dir = try stateDir(), socket = dir + "/page.sock", log = dir + "/messages"
        let page = try VoicePageServer(path: socket) { _ in nil }
        addTeardownBlock { page.stop() }
        let script = "printf '\\033]7501;state=idle:app=koa\\007'; '\(tools.ko)' api --stream \"/panes/$KO_PANE/messages\" </dev/null >\(log) & '\(tools.ko)' webview enter; '\(tools.ko)' webview serve --socket '\(socket)'; :"
        let command = try String(decoding: JSONEncoder().encode(["type": "shell", "command": script]), as: UTF8.self)
        _ = try server(at: dir)
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"name":"w","tree":{"pane":{"new":{"vars":{"koa.session":"s1","koa.name":"Worker"},"command":\#(command)}}}}]}]}}"#, dir: dir)
        let (app, owner, fake) = try app(dir)
        wait("the agent shows its page and takes messages") {
            owner.selectedPane?.webviewView?.location != nil && owner.selectedPane.flatMap { owner.projection.items[$0.pane]?.item.rowTitle } == "@Worker"
        }
        app.voice.asksAgainAfter = .zero
        app.voice.toggle()
        let session = try XCTUnwrap(app.voice.chat?.session)
        func text() -> String { (try? String(contentsOfFile: log, encoding: .utf8)) ?? "" }
        wait("the app is asked") { page.contexts.count == 1 && session.state == .live }
        page.contexts[0].refuse("410 Gone")
        wait("an expired client asks again") { page.contexts.count == 2 }
        ask(fake, "Fix the parser", 1)
        wait("the app gets the request before its context is known") { page.requests.count == 1 }
        page.requests[0].refuse("404 Not Found")
        wait("the prompt arrives") { text().contains("Fix the parser") }
        wait("the model knows it") { self.updates(fake).count == 1 }
        page.contexts[1].answer("200 OK")
        page.contexts[1].value(#""Late""#)
        wait("the app's text is the context") { session.focus.context?.hasSuffix("\nLate") == true }

        ask(fake, "Second", 2)
        wait("the app gets the second request") { page.requests.count == 2 }
        page.contexts[1].lose()
        wait("a lost context asks again") { page.contexts.count == 3 }
        page.contexts[2].refuse("404 Not Found")
        wait("the pane is an agent") { session.focus.context?.contains("Directory:") == true }
        ask(fake, "Third", 3)
        wait("the agent gets the third request") { text().contains("Third") }
        XCTAssertEqual(page.requests.count, 2)
        let connection = Connection(host: .remote("same-server-other-place"))
        connection.testEndpoint = .unix(dir + "/socket")
        connection.start()
        addTeardownBlock { @MainActor in connection.close() }
        wait("the other place has a directory") { connection.model != nil }
        let snapshot = try XCTUnwrap(owner.snapshot)
        owner.switchConnection(connection, intent: .session(.init(instance: snapshot.serverInstance, session: snapshot.client.session)))
        wait("the window shows the other place") { owner.testBanner.isHidden && owner.selectedPane != nil }
        page.requests[1].refuse("404 Not Found")
        wait("the failure is said") { self.updates(fake).last?.hasSuffix("no longer shows its server. Nothing was sent.") == true }
        XCTAssertEqual(text().components(separatedBy: "Fix the parser").count, 2)
        XCTAssertFalse(text().contains("Second"))
    }

    private func app(_ dir: String?, config: String? = nil) throws -> (AppDelegate, WindowOwner, FakeVoice) {
        let board = NSPasteboard(name: .init(UUID().uuidString))
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(configFile: config, pasteboard: board)))
        if let dir { app.testConfigureConnection = { $0.testEndpoint = .unix(dir + "/socket"); $0.testServerDir = dir } }
        let owner = try XCTUnwrap(app.open(.local, start: dir != nil))
        addTeardownBlock { @MainActor in
            app.voice.quit()
            app.owners.forEach { $0.close() }
            app.connections.forEach { $0.close() }
            board.releaseGlobally()
        }
        if dir != nil { wait("the owner shows the layout") { owner.testBanner.isHidden && owner.snapshot != nil && owner.selectedPane != nil } }
        return (app, owner, FakeVoice(app.voice))
    }

    private func focused(_ app: AppDelegate) -> String? { app.voice.chat.map { $0.session.focus.id.components(separatedBy: " ") }.flatMap { $0.count > 2 ? $0[2] : nil } }

    func testTheFocusFollowsTheKeyWindowAndTheSelection() throws {
        let dir = try server()
        let pane = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        let windows = #""windows":[{"name":"w","tree":{"split":"h","children":[\#(pane),\#(pane)]}}]"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"a",\#(windows)},{"name":"b",\#(windows)}]}}"#, dir: dir)
        let (app, first, _) = try app(dir)
        let model = try XCTUnwrap(first.testModel), sessions = model.layout.layout.openSessions
        let second = try XCTUnwrap(app.open(.local, initialTarget: .init(instance: ServerInstance(model.instance), session: sessions[1].id)))
        XCTAssertFalse(second === first)
        wait("the second window shows its session") { second.testBanner.isHidden && second.selectedPane != nil }
        func key(_ owner: WindowOwner, _ input: Bool) throws {
            try XCTUnwrap(owner.window as? OwnerWindow).testInput(input)
            if input { owner.becameKey() }
        }
        let a = sessions[0].windows[0].panes, b = sessions[1].windows[0].panes
        try key(first, true)
        app.voice.toggle()
        wait("the first window has the focus") { self.focused(app) == first.selectedPane?.pane.description }
        let other = try XCTUnwrap(a.first { $0 != first.selectedPane?.pane })
        try XCTUnwrap(first.testClient).select(KO_SELECT_PANE, other)
        wait("the focus follows the selection") { self.focused(app) == other.description }
        let card = try XCTUnwrap(app.voice.chat?.card.contentView)
        func labels(_ view: NSView) -> [String] { view.subviews.flatMap { ($0 as? NSTextField).map { [$0.stringValue] } ?? labels($0) } }
        app.voice.system(.screenIsLocked)
        wait("the card names the pane") { labels(card).contains("Terminal") && labels(card).contains("· takes no requests") && labels(card).contains("Paused") }
        try key(second, true)
        wait("the focus follows the key window") { b.map(\.description).contains(self.focused(app) ?? "") }
        let kept = focused(app)
        try key(second, false)
        let hidden = try XCTUnwrap(b.first { $0.description != kept })
        try XCTUnwrap(second.testClient).select(KO_SELECT_PANE, hidden)
        wait("the selection changes behind another app") { second.selectedPane?.pane == hidden }
        mainQueueDrained()
        XCTAssertEqual(focused(app), kept, "the last focus stays while Kido is not active")
        second.close()
        wait("a closed window leaves no target") { app.voice.chat?.session.focus.context?.contains("No pane has the focus") == true }
        wait("the card of the paused chat follows") { labels(card).contains("No pane in focus") }
    }

    func testTheCardCutsTheStartOfASpeechAtAWord() {
        func tail(_ text: String, _ limit: Int) -> String { VoiceCard.Content.tail(text) { $0.count <= limit } }
        XCTAssertEqual(tail(" Run the tests. ", 14), "Run the tests.")
        XCTAssertEqual(tail("Run the tests.", 13), "…the tests.")
        XCTAssertEqual(tail("Run the tests.", 11), "…the tests.")
        XCTAssertEqual(tail("Run the tests.", 10), "…tests.")
        XCTAssertEqual(tail("Run abcdefgh", 5), "…efgh")
        XCTAssertEqual(tail("", 5), "")
        XCTAssertEqual([0, 7, 754, 3599, 3754].map(VoiceCard.Content.time), ["0:00", "0:07", "12:34", "59:59", "1:02:34"])
        XCTAssertEqual(VoiceCard.timeWidth("0:07"), VoiceCard.timeWidth("12:34"))
        XCTAssertLessThan(VoiceCard.timeWidth("1:02:34"), VoiceCard.timeWidth("10:02:34"))
    }

    func testTheCardGrowsDownStaysOnAScreenAndEndsItsOwnRequest() throws {
        let areas = [NSRect(x: 0, y: 0, width: 1000, height: 800), NSRect(x: 1000, y: 200, width: 500, height: 400)]
        func kept(_ x: CGFloat, _ y: CGFloat) -> NSPoint { VoiceCard.kept(NSRect(x: x, y: y, width: 300, height: 100), in: areas).origin }
        XCTAssertEqual(kept(1100, 300), NSPoint(x: 1100, y: 300))
        XCTAssertEqual(kept(1100, 700), NSPoint(x: 1100, y: 500))
        XCTAssertEqual(kept(-50, 760), NSPoint(x: 0, y: 700))

        let model = FakeVoiceModel(), board = NSPasteboard(name: .init(UUID().uuidString))
        defer { board.releaseGlobally() }
        let session = VoiceSession(focus: .init(id: "a", label: "a", context: "") { _ in AsyncThrowingStream { _ in } }, audio: FakeVoiceAudio(error: nil) {}, key: { "k" }) { _ in model }
        session.start()
        defer { session.stop() }
        wait("the session is live") { session.state == .live }
        let card = VoiceCard(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), levels: { session.levels }, mute: {}, silence: {}, stop: {}, unlisten: { session.cancel($0) })
        defer { card.close() }
        func show() { card.show(.init(session, target: .noPane)) }
        show()
        card.orderFrontRegardless()
        card.setFrameOrigin(NSPoint(x: card.frame.minX - 40, y: card.frame.minY - 50))
        let (top, height) = (card.frame.maxY, card.frame.height)
        for (index, text) in ["First.", "Second.", "Third."].enumerated() {
            model.emit(.caption(.user, text, startMs: 10000 * index, endMs: 10000 * index + 500))
            model.emit(.delegate(id: text))
            wait("the request runs") { session.running.count == index + 1 }
        }
        show()
        XCTAssertGreaterThan(card.frame.height, height)
        XCTAssertEqual(card.frame.maxY, top)
        card.contentView?.layoutSubtreeIfNeeded()
        func buttons(_ view: NSView) -> [NSButton] { view.subviews.flatMap { ($0 as? NSButton).map { [$0] } ?? buttons($0) } }
        let second = try XCTUnwrap(card.contentView.map(buttons)?.filter { $0.accessibilityLabel() == "Stop listening" }[1])
        let point = second.convert(NSPoint(x: second.bounds.midX, y: second.bounds.midY), to: nil)
        for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
            card.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                                            windowNumber: card.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)))
        }
        XCTAssertEqual(session.running.map(\.text), ["First.", "Third."])
        show()
        XCTAssertEqual(card.frame.maxY, top)
    }

    func testASpokenRequestArrivesOnceWithOnlyTheUsersWords() throws {
        let ko = try XCTUnwrap(ProcessInfo.processInfo.environment["KO_CHECKOUT"]) + "/build/ko/bin/ko"
        let dir = try stateDir(), log = dir + "/messages"
        func report(_ state: String) -> String { "printf '\\033]7501;state=\(state):app=koa\\007'; " }
        func gate(_ name: String) -> String { "while [ ! -e \(dir)/\(name) ]; do sleep 0.02; done; " }
        let script = report("idle") + "\(ko) api --stream \"/panes/$KO_PANE/messages\" </dev/null >\(log) & " + gate("work") + report("working") + gate("done") + report("idle") + "exec cat"
        let command = try String(decoding: JSONEncoder().encode(["type": "shell", "command": script]), as: UTF8.self)
        _ = try server(at: dir)
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":[{"name":"w","tree":{"pane":{"new":{"vars":{"koa.session":"s1","koa.name":"Worker"},"command":\#(command)}}}}]}]}}"#, dir: dir)
        let (app, owner, fake) = try app(dir)
        wait("the agent takes messages") { owner.selectedPane.flatMap { owner.projection.items[$0.pane]?.item.rowTitle } == "@Worker" }
        app.voice.toggle()
        let session = try XCTUnwrap(app.voice.chat?.session)
        var lines: [String] = []
        session.trace = { lines.append("voice: \($0)") }
        wait("the session is live") { session.state == .live }
        XCTAssertEqual(session.focus.label, "koa · @Worker")
        fake.models[0].emit(.caption(.user, "Fix the parser", startMs: 1000, endMs: 1500))
        fake.models[0].emit(.caption(.voice, "Certainly.", startMs: 1500, endMs: 1800))
        fake.models[0].emit(.delegate(id: "d1"))
        func text() -> String { (try? String(contentsOfFile: log, encoding: .utf8)) ?? "" }
        func updates() -> [String] { fake.models[0].sent.filter { !$0.hasPrefix("note: Focus update.") } }
        wait("the model knows that the prompt was sent") { updates().count == 1 }
        XCTAssertTrue(updates()[0].hasPrefix("note: The request was sent"))
        wait("the prompt arrives") { text().contains("Fix the parser") }
        FileManager.default.createFile(atPath: dir + "/work", contents: nil)
        wait("the agent works") { if case .running? = owner.selectedPane.flatMap({ owner.projection.items[$0.pane]?.item.pane.mark }) { true } else { false } }
        XCTAssertEqual(session.running.map(\.text), ["Fix the parser"])
        FileManager.default.createFile(atPath: dir + "/done", contents: nil)
        wait("the voice says that the agent finished") { updates().count == 2 && session.running.isEmpty }
        XCTAssertEqual(updates()[1], "say: The agent finished. Its answer is in its pane.")
        XCTAssertEqual(text().components(separatedBy: "Fix the parser").count, 2)
        XCTAssertFalse(text().contains("Certainly") || text().contains("User"))
        XCTAssertTrue(lines.contains { $0.contains("requestStarted") } && lines.contains { $0.contains("caption") })
        for secret in ["parser", "Certainly", "Worker", "sk-secret"] { XCTAssertFalse(lines.contains { $0.contains(secret) }, secret) }
    }

    func testTheKeyThenTheMicrophoneThenTheConnection() throws {
        let (app, owner, fake) = try app(nil)
        fake.key.withLock { $0 = nil }
        app.voice.toggle()
        XCTAssertNil(app.voice.chat)
        func alert(_ title: String) throws -> NSAlert {
            wait(title) { owner.preparedAlert?.alert.messageText == title }
            return try XCTUnwrap(owner.preparedAlert?.alert)
        }
        let field = try XCTUnwrap(try alert("Voice chat needs an OpenAI API key").accessoryView as? NSSecureTextField)
        XCTAssertEqual(fake.events.withLock { $0 }, [])
        app.voice.toggle()
        XCTAssertEqual(fake.lookups.withLock { $0 }, 1, "a second start does nothing while the question is up")
        field.stringValue = " sk-new\n"
        owner.respondToAlert(.alertFirstButtonReturn)
        XCTAssertEqual(fake.key.withLock { $0 }, "sk-new")
        wait("the session is live") { app.voice.chat?.session.state == .live }
        XCTAssertEqual(fake.events.withLock { $0 }, ["key", "microphone", "model"])
        fake.models[0].end(.keyRefused(VoiceCode("http401")))
        XCTAssertNotNil(try alert("OpenAI refused the API key").accessoryView)
        XCTAssertNil(app.voice.chat?.session)
        owner.respondToAlert(.alertSecondButtonReturn)
        fake.audioError = .microphoneDenied
        app.voice.toggle()
        XCTAssertEqual(try alert("Kido cannot use the microphone").buttons.first?.title, "Open System Settings")
        app.voice.toggle()
        XCTAssertNil(app.voice.chat, "a start waits for the answer of each alert")
        XCTAssertEqual(fake.models.count, 1)
        owner.respondToAlert(.alertSecondButtonReturn)
        let side = VoiceAudioFormats.Side(rate: 48000, channels: 1)
        fake.audioError = .failed(.system(VoiceSystemError(NSError(domain: "com.apple.coreaudio.avfaudio", code: -10875), .init(input: side, output: side))))
        app.voice.toggle()
        XCTAssertEqual(try alert("The voice chat ended because its audio failed").informativeText,
                       "Kido could not run the microphone and the speakers together. Choose another input or output in System Settings > Sound, then start the voice chat again. (com.apple.coreaudio.avfaudio -10875)")
        owner.respondToAlert(.alertFirstButtonReturn)
    }

    func testARemoteSessionIsNeitherHeardNorNamed() throws {
        let dir = try server(), other = try server()
        func layout(_ name: String) -> String {
            #"{"revision":0,"layout":{"sessions":[{"name":"\#(name)","windows":[{"name":"\#(name)","tree":{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}}]}]}}"#
        }
        try put(layout("home"), dir: dir)
        try put(layout("secret"), dir: other)
        let (app, local, fake) = try app(dir)
        app.testConfigureConnection = { $0.testEndpoint = .unix(other + "/socket"); $0.testServerDir = other }
        let remote = try XCTUnwrap(app.open(.remote("secret-devbox")))
        func key(_ owner: WindowOwner) throws {
            try XCTUnwrap(owner.window as? OwnerWindow).testInput(true)
            owner.becameKey()
        }
        try key(local)
        wait("the remote window shows its session") { remote.testBanner.isHidden && remote.selectedPane != nil }
        app.voice.toggle()
        let session = try XCTUnwrap(app.voice.chat?.session), card = try XCTUnwrap(app.voice.chat?.card.contentView)
        wait("the chat is live") { session.state == .live && session.focus.isHeard && self.focused(app) == local.selectedPane?.pane.description }
        let sound = Data(repeating: 7, count: 4800)
        /// Without the silence.
        func heard() -> Int { fake.models.map { $0.heard.count { $0 != 0 } }.reduce(0, +) }
        fake.hear(sound)
        XCTAssertEqual(heard(), sound.count)

        let delegate = NSApp.delegate
        NSApp.delegate = app
        NotificationCenter.default.post(name: NSWindow.didBecomeKeyNotification, object: remote.window)
        NSApp.delegate = delegate
        XCTAssertFalse(session.focus.isHeard, "in the turn of the change")
        fake.hear(sound)
        XCTAssertEqual(heard(), sound.count)
        func labels(_ view: NSView) -> [String] { view.subviews.flatMap { ($0 as? NSTextField).map { [$0.stringValue] } ?? labels($0) } }
        wait("the card says it") { Set(["Paused", "Remote session", "Voice chat works only in local sessions."]).isSubset(of: labels(card)) }
        let fixed = "What the user sees now: The user looks at a session that voice chat does not cover, so nothing takes requests."
        wait("the model gets the fixed sentence") { fake.models[0].sent.last?.hasSuffix(fixed) == true }

        try XCTUnwrap(remote.window as? OwnerWindow).testInput(false)
        remote.close()
        mainQueueDrained()
        fake.hear(sound)
        XCTAssertFalse(session.focus.isHeard, "the silence stays until a window has the keyboard")
        XCTAssertEqual(heard(), sound.count)

        try key(local)
        wait("the local session is heard again") {
            fake.hear(sound)
            return heard() > sound.count
        }
        let connection = Connection(host: .remote("secret-other"))
        connection.testEndpoint = .unix(other + "/socket")
        connection.start()
        addTeardownBlock { @MainActor in connection.close() }
        wait("the other place has a directory") { connection.model != nil }
        local.switchConnection(connection, intent: .create)
        XCTAssertFalse(session.focus.isHeard, "in the turn of the change")
        let before = heard()
        fake.hear(sound)
        fake.models[0].end(.expired)
        wait("the next model session starts") { fake.models.count == 2 && session.state == .live }
        XCTAssertTrue(fake.models[1].all[0].contains(fixed))
        wait("the window shows the other place") { local.testBanner.isHidden && local.selectedPane != nil }
        mainQueueDrained()
        fake.hear(sound)
        XCTAssertFalse(session.focus.isHeard)
        XCTAssertEqual(heard(), before)
        XCTAssertFalse(fake.models.flatMap(\.all).contains { $0.contains("secret") })

        app.voice.toggle()
        wait("the chat ends") { app.voice.chat == nil }
        let lookups = fake.lookups.withLock { $0 }
        app.voice.toggle()
        XCTAssertNil(app.voice.chat)
        XCTAssertEqual(fake.lookups.withLock { $0 }, lookups, "the refusal comes before the question for the key")
        wait("the alert says why") { app.owners.contains { $0.preparedAlert?.alert.messageText == "Voice chat works only in local sessions" } }
    }

    func testAStartIsForTheWindowThatTheUserUsedLast() throws {
        let (app, local, _) = try app(nil)
        let remote = try XCTUnwrap(app.open(.remote("devbox"), start: false))
        /// The session menu has the keyboard then, and it is no window of an owner.
        func leave(_ owner: WindowOwner) throws {
            let window = try XCTUnwrap(owner.window as? OwnerWindow)
            window.testInput(true)
            owner.becameKey()
            window.testInput(false)
        }
        func stop() {
            app.voice.toggle()
            wait("the chat ends") { app.voice.chat == nil }
        }
        try leave(local)
        app.voice.toggle()
        XCTAssertEqual(app.voice.chat?.session.focus.isHeard, true)
        stop()
        try leave(remote)
        app.voice.toggle()
        XCTAssertNil(app.voice.chat, "the last chat was in a local window")
        try XCTUnwrap(app.owners.first { $0.preparedAlert != nil }).respondToAlert(.alertFirstButtonReturn)

        try leave(local)
        app.voice.toggle()
        let session = try XCTUnwrap(app.voice.chat?.session)
        try XCTUnwrap(remote.window as? OwnerWindow).testInput(true)
        remote.becameKey()
        XCTAssertFalse(session.focus.isHeard)
        stop()
        try leave(local)
        app.voice.toggle()
        XCTAssertEqual(app.voice.chat?.session.focus.isHeard, true, "the last chat ended in a remote window")
    }

    func testTheKeyCommands() throws {
        let (app, owner, fake) = try app(nil)
        fake.key.withLock { $0 = nil }
        func commands() -> [PaletteEntry] { PaletteEntry.commands(app.mainMenu(), owner: owner, responder: nil).filter { $0.title.contains("OpenAI") } }
        func run(_ title: String) throws {
            guard case .run(let run) = try XCTUnwrap(commands().first { $0.title == title }).operation else { return XCTFail(title) }
            run()
        }
        func answer(_ title: String, _ key: String) throws {
            let alert = try XCTUnwrap(owner.preparedAlert?.alert)
            XCTAssertEqual([alert.messageText, alert.buttons[0].title], [title, "Save"])
            try XCTUnwrap(alert.accessoryView as? NSSecureTextField).stringValue = key
            owner.respondToAlert(.alertFirstButtonReturn)
        }
        XCTAssertEqual(commands().map(\.title), ["Add OpenAI Key…"])
        try run("Add OpenAI Key…")
        try answer("Add an OpenAI API key", "sk-1")
        XCTAssertNil(app.voice.chat, "the command starts no chat")
        XCTAssertEqual(commands().map(\.title), ["Replace OpenAI Key…", "Remove OpenAI Key"])

        app.voice.toggle()
        let session = try XCTUnwrap(app.voice.chat?.session)
        wait("the chat is live") { session.state == .live }
        try run("Replace OpenAI Key…")
        try answer("Replace the OpenAI API key", "sk-2")
        XCTAssertEqual(session.state, .live)
        fake.models[0].end(.expired)
        wait("the next model session is live") { fake.models.count == 2 && session.state == .live }
        XCTAssertEqual(fake.keys, ["sk-1", "sk-2"])

        fake.removal.withLock { $0 = errSecAuthFailed }
        try run("Remove OpenAI Key")
        XCTAssertEqual(owner.preparedAlert?.alert.messageText, "Kido could not remove the key")
        owner.respondToAlert(.alertFirstButtonReturn)
        XCTAssertEqual(session.state, .live)
        fake.removal.withLock { $0 = errSecSuccess }
        try run("Remove OpenAI Key")
        XCTAssertNil(fake.key.withLock { $0 })
        wait("the chat ends") { session.state == .ended(.stopped) && app.voice.chat == nil }
        XCTAssertNil(owner.preparedAlert)
        XCTAssertEqual(commands().map(\.title), ["Add OpenAI Key…"])
    }

    func testALockPausesAndAnUnlockResumes() throws {
        let (app, _, fake) = try app(nil)
        app.voice.toggle()
        let session = try XCTUnwrap(app.voice.chat?.session)
        wait("the session is live") { session.state == .live }
        app.voice.system(.screenIsLocked)
        XCTAssertEqual(session.state, .paused)
        fake.present = false
        app.voice.system(NSWorkspace.didWakeNotification)
        XCTAssertEqual(session.state, .paused, "a wake to the lock screen does not listen")
        app.voice.system(.screenIsUnlocked)
        wait("the unlock starts a second model session") { session.state == .live && fake.models.count == 2 }
    }

    func testTheVoiceMenu() throws {
        let (app, _, _) = try app(nil)
        let items = try XCTUnwrap(app.mainMenu().items.first { $0.title == "Voice" }?.submenu).items.filter { !$0.keyEquivalent.isEmpty }
        func state() -> [String] { items.map { let valid = app.voice.validateMenuItem($0); return $0.title + (valid ? "" : " (off)") } }
        XCTAssertEqual(items.map(\.keyEquivalent), ["v", "m", "."])
        XCTAssertTrue(items.allSatisfy { $0.keyEquivalentModifierMask == [.command, .option] })
        XCTAssertEqual(state(), ["Start Voice Chat", "Mute Microphone (off)", "Silence Voice (off)"])
        app.voice.toggle()
        app.voice.mute()
        XCTAssertEqual(state(), ["Stop Voice Chat", "Unmute Microphone", "Silence Voice"])
        app.voice.toggle()
        wait("the chat ends") { app.voice.chat?.session == nil }
        XCTAssertEqual(state(), ["Start Voice Chat", "Mute Microphone (off)", "Silence Voice (off)"])
    }
}
