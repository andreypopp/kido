import AppKit
import Network
import WebKit
import XCTest
@testable import Kido

@MainActor extension KoTestCase {
    func makeKey(_ window: NSWindow) {
        activate(window)
        wait("the window is key") {
            // Only an event from the queue activates the app.
            if let event = NSApp.nextEvent(matching: .any, until: Date(), inMode: .default, dequeue: true) { NSApp.sendEvent(event) }
            return window.isKeyWindow
        }
    }

    func javascript(_ browser: WKWebView, _ script: String) throws -> Any {
        let completed = expectation(description: "JavaScript completes")
        var result: Result<Any, Error>?
        browser.callAsyncJavaScript(script, arguments: [:], in: nil, in: .page) { answer in
            result = answer
            completed.fulfill()
        }
        wait(for: [completed], timeout: 5)
        return try XCTUnwrap(result).get()
    }

    // WebKit suspends the page of a window that is not on the screen, and types only into the key window.
    func activate(_ window: NSWindow) {
        let policy = NSApp.activationPolicy()
        NSApp.setActivationPolicy(.regular)
        addTeardownBlock { @MainActor in NSApp.setActivationPolicy(policy) }
        NSApp.activate(ignoringOtherApps: true)
        window.makeKeyAndOrderFront(nil)
    }

    func webviewOwner(page: String = "<body>Ready</body>", reply: DocumentServer.Reply = .success, config: String? = nil, inTerminal: Bool = false, served: ((DocumentServer) -> Void)? = nil, layout: (_ page: String, _ terminal: String) -> String = { page, _ in #""windows":[{"tree":\#(page)}]"# }) throws -> WindowOwner {
        let dir = try stateDir(), socket = dir + "/document.sock"
        let document = try DocumentServer(path: socket, reply: reply, page: page)
        try document.start()
        addTeardownBlock { document.stop() }
        served?(document)
        let file = try config.map { text in try text.write(toFile: dir + "/app.yaml", atomically: true, encoding: .utf8); return dir + "/app.yaml" }
        if inTerminal { XCTAssertEqual(mkfifo(dir + "/fail", 0o600), 0) }
        _ = try server(at: dir)
        let serve = [tools.ko, "webview", "serve", "--socket", socket]
        let argv = try String(decoding: JSONEncoder().encode(inTerminal ? ["/bin/sh", "-c", "cat \"$HOME/fail\"; printf '\\033]133;C;cmdline_url=false\\007\\033]133;D;1\\007\\033]133;A\\007'; '\(tools.ko)' webview enter; exec '" + serve.joined(separator: "' '") + "'"] : serve), as: UTF8.self)
        let page = #"{"pane":{"new":{"command":{"type":"\#(inTerminal ? "argv" : "page")","argv":\#(argv)}}}}"#
        let terminal = #"{"pane":{"new":{"command":{"type":"argv","argv":["/bin/sleep","60"]}}}}"#
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"pages",\#(layout(page, terminal))}]}}"#, dir: dir)
        let board = NSPasteboard(name: .init(UUID().uuidString))
        let owner = privateOwner(host: .local, runtime: try XCTUnwrap(GhosttyRuntime(configFile: file, pasteboard: board)), start: false)
        owner.connection.testServerDir = dir
        addTeardownBlock { @MainActor in owner.close(); board.releaseGlobally() }
        owner.start()
        return owner
    }
}

final class DocumentServer: @unchecked Sendable {
    enum Reply { case http, transport, success, held }
    private let listener: NWListener
    private let queue = DispatchQueue(label: "webview-document-test")
    private var response: Reply
    private var count = 0
    private var connections: [NWConnection] = []
    private var held: [NWConnection] = []
    private var socket: NWConnection?
    private var startResult: Result<Void, Error>?
    var reply: Reply { get { queue.sync { response } } set { queue.sync { response = newValue } } }
    var requests: Int { queue.sync { count } }
    var heldCount: Int { queue.sync { held.count } }
    private let page: String
    init(path: String, reply: Reply, page: String = "<body>Ready</body>") throws {
        response = reply
        self.page = page
        let parameters = NWParameters.tcp
        parameters.requiredLocalEndpoint = .unix(path: path)
        listener = try NWListener(using: parameters)
    }
    func start() throws {
        let ready = DispatchSemaphore(value: 0)
        listener.stateUpdateHandler = { [self] state in
            switch state {
            case .ready: startResult = .success(())
            case .failed(let error): startResult = .failure(error)
            default: return
            }
            listener.stateUpdateHandler = nil
            ready.signal()
        }
        listener.newConnectionHandler = { [self] connection in
            connections.append(connection)
            connection.start(queue: queue)
            connection.receive(minimumIncompleteLength: 1, maximumLength: 65536) { [self] data, _, _, _ in
                let request = String(decoding: data ?? Data(), as: UTF8.self)
                if let upgrade = webSocketUpgrade(request) {
                    connection.send(content: upgrade, completion: .contentProcessed { _ in })
                    socket = connection
                    return
                }
                count += 1
                respond(connection, request.hasPrefix("GET /slow ") ? .held : response)
            }
        }
        listener.start(queue: queue)
        guard ready.wait(timeout: .now() + 5) == .success else { listener.cancel(); throw URLError(.timedOut) }
        guard let result = queue.sync(execute: { startResult }) else { throw URLError(.cannotConnectToHost) }
        try result.get()
    }
    private func respond(_ connection: NWConnection, _ reply: Reply) {
        switch reply {
        case .held: held.append(connection)
        case .http, .transport, .success:
            let status = reply == .http ? "502 Bad Gateway" : "200 OK"
            let body = reply == .http ? "{\"kind\":\"io\"}" : reply == .transport ? "<body>Partial" : page
            let length = body.utf8.count + (reply == .transport ? 100 : 0)
            let bytes = Data("HTTP/1.1 \(status)\r\nContent-Type: text/html\r\nContent-Length: \(length)\r\nConnection: close\r\n\r\n\(body)".utf8)
            connection.send(content: bytes, completion: .contentProcessed { _ in connection.cancel() })
        }
    }
    func push(_ texts: [String]) {
        queue.sync { socket?.send(content: texts.reduce(Data()) { $0 + [0x81, UInt8($1.utf8.count)] + Data($1.utf8) }, completion: .contentProcessed { _ in }) }
    }
    func release() { queue.sync { for connection in held { respond(connection, .success) }; held = [] } }
    func stop() { queue.sync { listener.stateUpdateHandler = nil; listener.newConnectionHandler = nil; listener.cancel(); connections.forEach { $0.cancel() }; connections = []; held = [] } }
}
