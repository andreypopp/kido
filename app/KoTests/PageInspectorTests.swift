import AppKit
import Darwin
import KoClient
import KoClientKit
import KoModel
import SidebarFeed
import WebKit
import XCTest
@testable import Kido

@MainActor private final class MessageCounter: NSObject, WKScriptMessageHandler {
    private let next: WKScriptMessageHandler
    private(set) var count = 0
    init(_ next: WKScriptMessageHandler) { self.next = next }
    func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
        count += 1
        next.userContentController(controller, didReceive: message)
    }
}

@MainActor final class PageInspectorTests: KoTestCase {
    private static let page = """
        <!doctype html><title>Inspected</title>
        <style>html,body{margin:0}#red{position:absolute;left:0;top:0;width:40px;height:30px;background:rgb(255,0,0)}</style>
        <div id=red></div><input id=field>
        <script>
        console.log('kept before the session');
        let count = 0; window.ticks = 0;
        setInterval(() => { window.ticks++ }, 20);
        function bump() { count += 1; debugger; return count }
        </script>
        """
    private let pane = PaneID(number: 1)

    private func pageOwner(_ page: String = PageInspectorTests.page, config: String? = nil, served: ((DocumentServer) -> Void)? = nil) throws -> (owner: WindowOwner, dir: String) {
        let owner = try webviewOwner(page: page, config: config, served: served)
        wait("the page loads") { owner.testSession?.pane(self.pane)?.webviewView?.pageView.document == .loaded }
        return (owner, owner.connection.serverDir)
    }

    private func webview(_ owner: WindowOwner) throws -> WebviewPaneView { try XCTUnwrap(owner.testSession?.pane(pane)?.webviewView) }

    private func call(_ dir: String, _ session: String, pane: PaneID = PaneID(number: 1)) throws -> PageCaller {
        let caller = try PageCaller(dir, "session=\(session)", pane: pane)
        addTeardownBlock { caller.stop() }
        wait("the session is ready", within: 9) { caller.ready != nil || caller.close != nil }
        XCTAssertNil(caller.close)
        return caller
    }

    private func inspect(_ dir: String, _ session: String, pane: PaneID = PaneID(number: 1)) throws -> PageCaller {
        let caller = try call(dir, session, pane: pane)
        XCTAssertEqual(caller.ready?.inspector, .available)
        wait("the page target") { caller.hasTarget }
        return caller
    }

    private func reply(_ caller: PageCaller, _ method: String, _ params: [String: Any] = [:]) throws -> [String: Any] {
        let id = try caller.send(method, params)
        wait(method) { caller.result(id) != nil }
        return try XCTUnwrap(caller.result(id))
    }

    private func evaluate(_ caller: PageCaller, _ expression: String) throws -> Any? {
        (try reply(caller, "Runtime.evaluate", ["expression": expression, "returnByValue": true])["result"] as? [String: Any])?["value"]
    }

    private func debug(_ caller: PageCaller) throws {
        _ = try reply(caller, "Debugger.enable")
        _ = try reply(caller, "Debugger.setPauseOnDebuggerStatements", ["enabled": true])
        _ = try reply(caller, "Debugger.setBreakpointsActive", ["active": true])
    }

    private func pause(_ caller: PageCaller) throws {
        try debug(caller)
        try pauseAgain(caller)
    }

    private func paused(_ owner: WindowOwner, _ dir: String) throws -> PageCaller {
        let caller = try inspect(dir, "debug"), view = try webview(owner)
        try pause(caller)
        wait("the view is paused") { view.pageView.paused }
        return caller
    }

    private func pauseAgain(_ caller: PageCaller) throws { try caller.send("Runtime.evaluate", ["expression": "setTimeout(bump, 0); 1"]) }

    private func run(for seconds: TimeInterval, _ sample: () -> Void) {
        let end = Date(timeIntervalSinceNow: seconds)
        while Date() < end { sample(); RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.005)) }
    }

    private func makeKey(_ window: NSWindow) {
        activate(window)
        wait("the window is key") {
            // Only an event from the queue activates the app.
            if let event = NSApp.nextEvent(matching: .any, until: Date(), inMode: .default, dequeue: true) { NSApp.sendEvent(event) }
            return window.isKeyWindow
        }
    }

    private func killPage(_ view: WebviewPaneView) throws {
        let process = try XCTUnwrap(view.browser.value(forKey: "_webProcessIdentifier") as? pid_t)
        var path = [CChar](repeating: 0, count: 4096)
        let length = Int(proc_pidpath(process, &path, UInt32(path.count)))
        let name = String(decoding: path.prefix(max(0, length)).map(UInt8.init(bitPattern:)), as: UTF8.self)
        guard process > 1, name.hasSuffix("com.apple.WebKit.WebContent") else { return XCTFail("\(process) is not the page's process: \(name)") }
        XCTAssertEqual(kill(process, SIGKILL), 0, String(cString: strerror(errno)))
    }

    private func listing(_ dir: String) throws -> [String: Any]? {
        try (JSONSerialization.jsonObject(with: Data(output(["api", "/page_views?pane=\(pane)"], dir: dir).utf8)) as? [[String: Any]])?.first { $0["inspect"] as? Bool == true }
    }

    private func waitListed(_ dir: String, _ what: String, _ predicate: @escaping ([String: Any]?) -> Bool) {
        wait(what) { predicate((try? self.listing(dir))?["view"] as? [String: Any]) }
    }

    private func picture(_ dir: String, pane: PaneID = PaneID(number: 1)) throws -> (head: String, body: Data) {
        let body = dir + "/picture", head = dir + "/head", version = KoClient.version
        let run = try offMain("the picture") {
            try runTool("/usr/bin/curl", ["-s", "-m", "9", "--unix-socket", dir + "/socket", "-H", "Ko-Protocol: \(version.protocol)", "-H", "Ko-Vt: \(version.vt)",
                                          "-D", head, "-o", body, "http://ko/page_views/\(pane)/picture"], env: [:])
        }
        XCTAssertEqual(run.status, 0)
        return (try String(contentsOfFile: head, encoding: .utf8).lowercased(), try Data(contentsOf: URL(fileURLWithPath: body)))
    }

    private func page(_ arguments: [String], dir: String, output: Bool = true) throws -> (process: Process, errors: () -> String) {
        let file = dir + "/errors-" + UUID().uuidString
        FileManager.default.createFile(atPath: file, contents: nil)
        let process = try ko(["page"] + arguments, dir: dir, output: output, errors: XCTUnwrap(FileHandle(forWritingAtPath: file)))
        addTeardownBlock { if process.isRunning { process.terminate() } }
        return (process, { (try? String(contentsOfFile: file, encoding: .utf8)) ?? "" })
    }

    // The app answers on the main queue, so nothing here blocks it.
    private func finish(_ arguments: String..., dir: String) throws -> (status: Int32, out: String, errors: String) {
        let (process, errors) = try page(arguments, dir: dir), out = (process.standardOutput as! Pipe).fileHandleForReading
        // A command ends itself after 10 s and then gives its reason.
        let data = try offMain("the output of \(arguments)", within: 12) { out.readDataToEndOfFile() }
        wait("the end of \(arguments)") { !process.isRunning }
        return (process.terminationStatus, String(decoding: data, as: UTF8.self), errors())
    }

    private func pixels(_ png: Data) throws -> (image: CGImage, colour: (Int, Int) -> [CGFloat]) {
        let image = try XCTUnwrap(NSBitmapImageRep(data: png)?.cgImage)
        let context = try XCTUnwrap(CGContext(data: nil, width: image.width, height: image.height, bitsPerComponent: 8, bytesPerRow: image.width * 4,
                                              space: XCTUnwrap(CGColorSpace(name: CGColorSpace.sRGB)), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue))
        context.draw(image, in: CGRect(x: 0, y: 0, width: image.width, height: image.height))
        let bytes = Data(bytes: try XCTUnwrap(context.data), count: image.width * image.height * 4)
        return (image, { x, y in (0..<4).map { CGFloat(bytes[(y * image.width + x) * 4 + $0]) / 255 } })
    }

    private func near(_ a: [CGFloat], _ b: [CGFloat]) { for (a, b) in zip(a, b) { XCTAssertEqual(a, b, accuracy: 0.02) } }

    func testEvaluateConsoleAndNetwork() throws {
        let (_, dir) = try pageOwner()
        let caller = try inspect(dir, "look")
        XCTAssertEqual(try evaluate(caller, "document.title") as? String, "Inspected")
        _ = try reply(caller, "Console.enable")
        XCTAssertEqual(caller.events("Console.messageAdded").compactMap { ($0["message"] as? [String: Any])?["text"] as? String }, ["kept before the session"])
        for (methods, replays) in [(["Console.enable"], 1), (["Console.disable", "Console.enable"], 2)] {
            for method in methods { _ = try reply(caller, method) }
            _ = try evaluate(caller, "1")
            XCTAssertEqual(caller.events("Console.messageAdded").count, replays, methods.joined(separator: ", "))
        }
        _ = try reply(caller, "Network.enable")
        _ = try evaluate(caller, "fetch('/data').then(r => r.text()); 1")
        wait("the fetch ends") { !caller.events("Network.loadingFinished").isEmpty }
        let request = try XCTUnwrap(caller.events("Network.responseReceived").first?["requestId"])
        XCTAssertEqual(try reply(caller, "Network.getResponseBody", ["requestId": request])["body"] as? String, Self.page)
        XCTAssertEqual(try evaluate(caller, "'é'.repeat(3 << 20)") as? String, String(repeating: "é", count: 3 << 20))
        XCTAssertEqual(try evaluate(caller, "'\(String(repeating: "x", count: 200_000))'.length") as? Int, 200_000)
        caller.sendRaw(Data("not json".utf8))
        XCTAssertEqual(try evaluate(caller, "1 + 1") as? Int, 2)
    }

    func testABreakpointPausesAndCloseResumes() throws {
        let (owner, dir) = try pageOwner()
        let view = try webview(owner)
        for reload in [false, true] {
            let caller = try inspect(dir, "debug")
            func promise(_ expression: String) throws -> Any { try XCTUnwrap((reply(caller, "Runtime.evaluate", ["expression": expression])["result"] as? [String: Any])?["objectId"]) }
            let settled = try promise("Promise.resolve(7)"), pending = try promise("new Promise(done => { window.settle = done })")
            try pause(caller)
            wait("the page pauses") { !caller.events("Debugger.paused").isEmpty }
            wait("the view is paused") { view.pageView.paused }
            if !reload {
                let frame = try XCTUnwrap((caller.events("Debugger.paused").first?["callFrames"] as? [[String: Any]])?.first?["callFrameId"])
                let awaited = try caller.send("Runtime.awaitPromise", ["promiseObjectId": settled, "returnByValue": true])
                let waiting = try caller.send("Runtime.awaitPromise", ["promiseObjectId": pending, "returnByValue": true])
                let inside = try reply(caller, "Debugger.evaluateOnCallFrame", ["callFrameId": frame, "expression": "count", "returnByValue": true])
                XCTAssertEqual((inside["result"] as? [String: Any])?["value"] as? Int, 1)
                XCTAssertEqual((caller.result(awaited)?["result"] as? [String: Any])?["value"] as? Int, 7)
                XCTAssertNil(caller.result(waiting))
                XCTAssertTrue(view.pageView.paused)
                try caller.send("Debugger.resume")
                wait("the page runs") { !view.pageView.paused }
                _ = try evaluate(caller, "settle(8)")
                wait("the pending promise's reply") { caller.result(waiting) != nil }
                XCTAssertEqual((caller.result(waiting)?["result"] as? [String: Any])?["value"] as? Int, 8)
                try pauseAgain(caller)
                wait("the view is paused again") { view.pageView.paused }
            }
            waitListed(dir, "the pause is reported") { $0?["paused"] as? Bool == true }
            if reload {
                view.reload()
                wait("a reload ends the pause") { !view.pageView.paused && view.pageView.document == .loaded }
                XCTAssertNil(caller.close)
                XCTAssertEqual(try evaluate(caller, "document.title") as? String, "Inspected")
            }
            caller.end()
            wait("the session is over") { view.answers.isEmpty }
            XCTAssertFalse(view.pageView.paused)
            waitListed(dir, "the end is reported") { $0?["paused"] as? Bool == false }
            let ticks = "const before = window.ticks; await new Promise(done => setTimeout(done, 100)); return window.ticks > before"
            wait("the page runs again") { (try? self.javascript(view.browser, ticks)) as? Bool == true }
        }
    }

    func testALookEndsAtAPause() throws {
        let (owner, dir) = try pageOwner()
        let caller = try inspect(dir, "look")
        try pause(caller)
        wait("the look ends") { caller.close != nil }
        XCTAssertEqual(caller.close, "1000 paused")
        XCTAssertFalse(try webview(owner).pageView.paused)
        wait("the page runs again") { (try? self.javascript(self.webview(owner).browser, "return count")) as? Int == 1 }
    }

    func testThePageSeesNoChange() throws {
        let (owner, dir) = try pageOwner()
        let browser = try webview(owner).browser
        let facts = "return JSON.stringify([Object.getOwnPropertyNames(window).length, document.visibilityState, document.hasFocus(), innerWidth, innerHeight, count, document.activeElement.tagName])"
        let before = try javascript(browser, facts) as? String
        let responder = owner.window.firstResponder, frame = browser.frame, windows = NSApp.windows.filter(\.isVisible).count
        let caller = try inspect(dir, "debug")
        for domain in ["Runtime", "Console", "Network", "Debugger", "Page"] { _ = try reply(caller, domain + ".enable") }
        XCTAssertEqual(try javascript(browser, facts) as? String, before)
        XCTAssertTrue(owner.window.firstResponder === responder)
        XCTAssertEqual(browser.frame, frame)
        XCTAssertEqual(NSApp.windows.filter(\.isVisible).count, windows)
        caller.end()
        wait("the session is over") { (try? self.webview(owner).answers.isEmpty) == true }
        XCTAssertEqual(try javascript(browser, facts) as? String, before)
    }

    func testTheRealCommandReachesARealPage() throws {
        let (owner, dir) = try pageOwner()
        let view = try webview(owner), pane = try XCTUnwrap(view.pane), name = "\(self.pane)"
        waitListed(dir, "the loaded page") { ($0?["document"] as? [String: Any])?["type"] as? String == "loaded" }

        let list = try finish("list", name, "--json", dir: dir)
        XCTAssertEqual(list.status, 0, list.errors)
        let views = try XCTUnwrap(JSONSerialization.jsonObject(with: Data(list.out.utf8)) as? [[String: Any]])
        XCTAssertEqual(views.count, 1)
        let listed = try XCTUnwrap(views.first), size = try XCTUnwrap(listed["view"] as? [String: Any])
        XCTAssertEqual([listed["inspect"], listed["shown"]] as? [Bool], [true, true])
        XCTAssertNil(listed["session"])
        let width = try XCTUnwrap(size["width"] as? Int), height = try XCTUnwrap(size["height"] as? Int)
        XCTAssertEqual([width, height], try javascript(view.browser, "return [innerWidth, innerHeight]") as? [Int])

        func pictured(_ file: String) throws {
            let picture = try finish("picture", name, dir + file, dir: dir)
            XCTAssertEqual(picture.status, 0, picture.errors)
            let data = try Data(contentsOf: URL(fileURLWithPath: dir + file))
            XCTAssertTrue(data.starts(with: [0x89, 0x50, 0x4E, 0x47]), "not a PNG")
            let (image, colour) = try pixels(data)
            XCTAssertEqual([image.width, image.height], [width, height])
            near(colour(10, 10), [1, 0, 0, 1])
        }
        try pictured("/shown.png")

        let title = try finish("eval", name, "return document.title", dir: dir)
        XCTAssertEqual(title.status, 0, title.errors)
        XCTAssertEqual(title.out, "\"Inspected\"\n")
        let thrown = try finish("eval", name, "throw new Error('no title')", dir: dir)
        XCTAssertEqual(thrown.status, 1)
        XCTAssertEqual(thrown.out, "")
        XCTAssertTrue(thrown.errors.contains("no title"), thrown.errors)

        let console = try finish("console", name, dir: dir)
        XCTAssertEqual(console.status, 0, console.errors)
        let messages = try console.out.split(separator: "\n").map { try XCTUnwrap(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
        XCTAssertTrue(messages.contains { $0["text"] as? String == "kept before the session" }, console.out)
        XCTAssertFalse(console.out.contains("Unhandled Promise Rejection"), console.out)

        func debugged() throws -> (process: Process, errors: () -> String) {
            let debug = try page(["debug", name], dir: dir, output: false)
            wait("the debug session names its view", within: 9) { debug.errors().contains(", shown, \(width)x\(height), ") || !debug.process.isRunning }
            XCTAssertTrue(debug.process.isRunning, debug.errors())
            for call in [#"{"method":"Debugger.enable"}"#, #"{"method":"Debugger.setPauseOnDebuggerStatements","params":{"enabled":true}}"#, #"{"method":"Debugger.setBreakpointsActive","params":{"active":true}}"#] {
                let sent = try finish("send", name, call, dir: dir)
                XCTAssertEqual(sent.status, 0, sent.errors)
            }
            let paused = try finish("send", name, #"{"method":"Runtime.evaluate","params":{"expression":"setTimeout(bump, 0); 1"}}"#, "--until", "Debugger.paused", dir: dir)
            XCTAssertEqual(paused.status, 0, paused.errors)
            let lines = try paused.out.split(separator: "\n").map { try XCTUnwrap(JSONSerialization.jsonObject(with: Data($0.utf8)) as? [String: Any]) }
            XCTAssertEqual(lines.filter { $0["method"] as? String == "Debugger.paused" }.count, 1, paused.out)
            wait("the view is paused") { view.pageView.paused }
            wait("the mark") { pane.pausedCapsule != nil }
            return debug
        }
        let stopped = try debugged()
        let count = try finish("eval", name, "return count", dir: dir)
        XCTAssertEqual(count.status, 0, count.errors)
        XCTAssertEqual(count.out, "1\n")
        try pictured("/paused.png")
        XCTAssertTrue(view.pageView.paused)
        stopped.process.interrupt()
        wait("the debug command ends") { !stopped.process.isRunning }
        XCTAssertEqual(stopped.process.terminationReason, .exit)
        XCTAssertEqual(stopped.process.terminationStatus, 0, stopped.errors())
        wait("the page runs") { (try? self.javascript(view.browser, "return count")) as? Int == 1 }
        wait("the mark goes") { pane.pausedCapsule == nil }
        XCTAssertFalse(view.pageView.paused)

        let resumed = try debugged()
        try XCTUnwrap(pane.pausedCapsule?.subviews.compactMap { $0 as? IconButton }.first).performClick(nil)
        wait("the user's resume ends the debug command") { !resumed.process.isRunning }
        XCTAssertEqual(resumed.process.terminationStatus, 1)
        XCTAssertTrue(resumed.errors().hasSuffix("ko page debug: the user resumed \(name)'s page\n"), resumed.errors())
        wait("the page runs again") { (try? self.javascript(view.browser, "return count")) as? Int == 2 }
    }

    func testThePictureIsTheViewport() throws {
        let strips = "<div style='position:absolute;left:0;top:50px;width:20px;height:5000px;background:rgb(0,255,0)'></div><div style='position:fixed;right:0;bottom:0;width:40px;height:30px;background:rgb(0,0,255)'></div>"
        let (owner, dir) = try pageOwner(Self.page + strips)
        let view = try webview(owner)
        let (head, body) = try picture(dir)
        XCTAssertTrue(head.hasPrefix("http/1.1 200"), head)
        let size = try XCTUnwrap(javascript(view.browser, "return [innerWidth, innerHeight]") as? [Int])
        XCTAssertEqual(head.split(separator: "\r\n").filter { $0.hasPrefix("ko-page-width") || $0.hasPrefix("ko-page-height") }, ["ko-page-width: \(size[0])", "ko-page-height: \(size[1])"])
        let (image, colour) = try pixels(body)
        XCTAssertEqual([image.width, image.height], size)
        near(colour(38, 28), [1, 0, 0, 1])
        near(colour(10, image.height - 2), [0, 1, 0, 1])
        near(colour(image.width - 20, image.height - 2), [0, 0, 1, 1])
        let paper = try XCTUnwrap(XCTUnwrap(view.pane).paperColor.usingColorSpace(.sRGB))
        for (x, y) in [(42, 28), (38, 32), (60, image.height - 1)] {
            near(colour(x, y), [paper.redComponent, paper.greenComponent, paper.blueComponent, 1])
        }
        XCTAssertTrue(view.answers.isEmpty)
    }

    func testReadyNamesAFailedLoad() throws {
        let owner = try webviewOwner(reply: .http)
        wait("the load fails") { if case .failed? = owner.testSession?.pane(self.pane)?.webviewView?.pageView.document { true } else { false } }
        let dir = owner.connection.serverDir
        let caller = try call(dir, "look")
        guard case .failed(let failure)? = caller.ready?.view.document else { return XCTFail("\(String(describing: caller.ready))") }
        XCTAssertTrue(failure.reason.contains("HTTP 502"), failure.reason)
        let (head, body) = try picture(dir)
        XCTAssertTrue(head.hasPrefix("http/1.1 409"), head)
        XCTAssertTrue(String(decoding: body, as: UTF8.self).contains("pane_1's page did not load: \(failure.reason)"))
    }

    func testAMissingSelectorIsReported() throws {
        PageInspector.visualMissingSelector = "inspectorWebView"
        defer { PageInspector.visualMissingSelector = nil }
        let (_, dir) = try pageOwner()
        let caller = try call(dir, "debug")
        guard case .unavailable(let answer)? = caller.ready?.inspector else { return XCTFail("the inspector is available") }
        XCTAssertTrue(answer.reason.hasPrefix("the page inspector is not available in macOS "), answer.reason)
        XCTAssertTrue(answer.reason.hasSuffix(": inspectorWebView is missing"), answer.reason)
        XCTAssertEqual(caller.ready?.view.document, .loaded)
        XCTAssertTrue(try picture(dir).head.hasPrefix("http/1.1 200"))
    }

    func testEachViewChangeIsReported() throws {
        let (owner, dir) = try pageOwner()
        let view = try webview(owner), session = try XCTUnwrap(owner.testSession), client = try XCTUnwrap(owner.testClient)
        func document(_ type: String) -> ([String: Any]?) -> Bool { { ($0?["document"] as? [String: Any])?["type"] as? String == type } }
        waitListed(dir, "the loaded page", document("loaded"))
        let size = owner.window.frame.size, before = try XCTUnwrap(javascript(view.browser, "return [innerWidth, innerHeight]") as? [Int])
        owner.window.setFrame(NSRect(origin: owner.window.frame.origin, size: NSSize(width: size.width + 60, height: size.height + 40)), display: true)
        wait("the page has the new size") { (try? self.javascript(view.browser, "return innerWidth") as? Int) == before[0] + 60 }
        let inner = try XCTUnwrap(javascript(view.browser, "return [innerWidth, innerHeight]") as? [Int])
        XCTAssertNotEqual(inner[1], before[1])
        waitListed(dir, "the new size") { $0?["width"] as? Int == inner[0] && $0?["height"] as? Int == inner[1] && $0?["dark"] as? Bool == view.pageView.dark }
        view.visualWaitForDocument()
        waitListed(dir, "the page loads again", document("loading"))
        view.reload()
        waitListed(dir, "the page is loaded again", document("loaded"))
        try client.pageView(pane: pane, view: nil)
        waitListed(dir, "the server lost the view") { $0 == nil }
        owner.testReceive(.welcome(client: try XCTUnwrap(owner.testClientID), fresh: false))
        waitListed(dir, "a second welcome reports it again", document("loaded"))
        session.pane(pane)?.releaseWebview()
        waitListed(dir, "a released view") { $0 == nil }
    }

    func testAFloodKeepsTheAppResponsiveAndEndsAtTheBound() throws {
        let (owner, dir) = try pageOwner()
        let caller = try inspect(dir, "look")
        _ = try reply(caller, "Console.enable")
        // The caller's count can still grow after the app handled the whole flood in one turn, so the count is of the app's own handler.
        let view = try webview(owner), name = "koInspector"
        let inspector = try XCTUnwrap(view.browser.perform(NSSelectorFromString("_inspector"))?.takeUnretainedValue() as? NSObject)
        let frontEnd = try XCTUnwrap(inspector.perform(NSSelectorFromString("inspectorWebView"))?.takeUnretainedValue() as? WKWebView)
        let counter = try MessageCounter(XCTUnwrap(Mirror(reflecting: view.inspector).descendant("handler") as? WKScriptMessageHandler))
        frontEnd.configuration.userContentController.removeScriptMessageHandler(forName: name)
        frontEnd.configuration.userContentController.add(counter, name: name)
        var seen: Set<Int> = []
        let timer = Timer(timeInterval: 0.005, repeats: true) { _ in MainActor.assumeIsolated { _ = seen.insert(counter.count) } }
        RunLoop.main.add(timer, forMode: .common)
        defer { timer.invalidate() }
        let received = caller.received
        try caller.send("Runtime.evaluate", ["expression": "for (let i = 0; i < 20000; i++) console.log('line ' + i); 1"])
        wait("every line arrives", within: 15) { caller.received >= received + 20000 }
        let during = seen.filter { $0 > 0 && $0 < counter.count }.count
        XCTAssertGreaterThan(during, 5, "the main run loop's turns while the flood arrives")
        caller.pauseReading()
        for _ in 0..<20 { try caller.send("Runtime.evaluate", ["expression": "'x'.repeat(8 << 20)", "returnByValue": true]) }
        wait("the session ends at the bound", within: 15) { view.answers.isEmpty }
        caller.resumeReading()
        wait("the caller gets the reason") { caller.close != nil }
        XCTAssertEqual(caller.close, "1009 message exceeds 64 MiB")
    }

    func testAnIdleSessionStillAnswers() throws {
        var sessions: [PageCaller] = []
        for shown in [false, true] {
            let (owner, dir) = try pageOwner()
            if shown { activate(owner.window) }
            let caller = try inspect(dir, "debug")
            if shown {
                try webview(owner).reload()
                wait("the page loads again") { (try? self.webview(owner).pageView.document) == .loaded }
            }
            _ = try reply(caller, "Console.enable")
            _ = try evaluate(caller, "setTimeout(() => console.log('late'), 9000); 1")
            sessions.append(caller)
        }
        // The idle time is the stimulus, not a bound: macOS suspends an idle web content process within it.
        run(for: 12) {}
        for caller in sessions {
            wait("the console line of the idle page") { caller.events("Console.messageAdded").contains { ($0["message"] as? [String: Any])?["text"] as? String == "late" } }
            XCTAssertEqual(try evaluate(caller, "1 + 1") as? Int, 2)
        }
    }

    func testAProcessEndClosesTheSessionAndTheUsersInspectorKeepsThePage() throws {
        let (owner, dir) = try pageOwner()
        let view = try webview(owner)
        let caller = try inspect(dir, "debug")
        try killPage(view)
        wait("the session ends") { caller.close != nil }
        XCTAssertEqual(caller.close, "1001 process_ended")
        wait("the page loads again") { view.pageView.document == .loaded }
        let next = try inspect(dir, "look")
        XCTAssertEqual(try evaluate(next, "document.title") as? String, "Inspected")
        next.end()
        wait("the look is over") { view.answers.isEmpty }
        let inspector = try XCTUnwrap(view.browser.perform(NSSelectorFromString("_inspector"))?.takeUnretainedValue() as? NSObject)
        inspector.perform(NSSelectorFromString("show"))
        wait("the user's inspector opens") { inspector.value(forKey: "isVisible") as? Bool == true }
        let refused = try call(dir, "look")
        XCTAssertEqual(refused.ready?.inspector, .unavailable(.init(reason: "the user's Web Inspector is open on this page")))
        XCTAssertEqual(refused.ready?.view.document, .loaded)
        refused.end()
        wait("the refused look is over") { view.answers.isEmpty }
        XCTAssertEqual(inspector.value(forKey: "isVisible") as? Bool, true)
        inspector.perform(NSSelectorFromString("close"))
    }

    func testAnUnansweringInspectorRefusesAMessage() throws {
        PageInspector.visualMissingSelector = "connect"
        defer { PageInspector.visualMissingSelector = nil }
        let (_, dir) = try pageOwner()
        let caller = try call(dir, "look")
        caller.sendRaw(Data("{}".utf8))
        wait("the session is refused") { caller.close != nil }
        XCTAssertEqual(caller.close, "1002 protocol")
    }

    func testReadyWaitsForAPageThatDoesNotServe() throws {
        PageAnswer.documentLimit = 0.3
        defer { PageAnswer.documentLimit = 5 }
        let owner = try webviewOwner(layout: { _, _ in #""windows":[{"tree":{"pane":{"new":{"command":{"type":"page","argv":["/bin/sleep","60"]}}}}}]"# })
        wait("the page view") { owner.testSession?.pane(self.pane)?.webviewView != nil }
        let caller = try call(owner.connection.serverDir, "look")
        XCTAssertEqual(caller.ready?.view.document, .notServing)
        XCTAssertEqual(caller.ready?.inspector, .available)
    }

    func testInspectElementFollowsTheSettingAndTheSession() throws {
        for allowed in [false, true] {
            let (owner, dir) = try pageOwner(config: "app: {webview: {inspector: \(allowed)}}\n")
            let view = try webview(owner)
            let event = try XCTUnwrap(NSEvent.mouseEvent(with: .rightMouseDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: owner.window.windowNumber,
                                                         context: nil, eventNumber: 0, clickCount: 1, pressure: 1))
            func titles() -> [String] {
                let menu = NSMenu()
                for (title, id) in [("Copy", "WKMenuItemIdentifierCopy"), ("Inspect Element", "WKMenuItemIdentifierInspectElement")] {
                    menu.addItem(withTitle: title, action: nil, keyEquivalent: "").identifier = .init(id)
                }
                view.browser.willOpenMenu(menu, with: event)
                return menu.items.map(\.title)
            }
            XCTAssertEqual(titles(), allowed ? ["Copy", "Inspect Element"] : ["Copy"])
            let caller = try inspect(dir, "look")
            XCTAssertEqual(titles(), ["Copy"])
            caller.end()
            wait("the look is over") { view.answers.isEmpty }
            XCTAssertEqual(titles(), allowed ? ["Copy", "Inspect Element"] : ["Copy"])
        }
    }

    func testTheMarkFollowsAPause400MsLateAndAStepKeepsIt() throws {
        let (owner, dir) = try pageOwner()
        let view = try webview(owner), pane = try XCTUnwrap(view.pane)
        let caller = try paused(owner, dir)
        try caller.send("Debugger.resume")
        run(for: 0.6) { XCTAssertNil(pane.pausedCapsule) }
        XCTAssertFalse(view.pageView.paused)

        try pauseAgain(caller)
        wait("the page pauses again") { view.pageView.paused }
        let start = Date()
        wait("the mark") { pane.pausedCapsule != nil }
        XCTAssertGreaterThan(-start.timeIntervalSinceNow, 0.35)
        let capsule = try XCTUnwrap(pane.pausedCapsule)
        XCTAssertEqual(capsule.accessibilityLabel(), "Paused by ko")

        func steps() -> [Int] { ["Debugger.resumed", "Debugger.paused"].map { caller.events($0).count } }
        let before = steps()
        try caller.send("Debugger.resume")
        try pauseAgain(caller)
        run(for: 0.7) { XCTAssertTrue(pane.pausedCapsule === capsule) }
        XCTAssertEqual(steps(), before.map { $0 + 1 })
        XCTAssertTrue(view.pageView.paused)

        try caller.send("Debugger.resume")
        wait("the page runs") { !view.pageView.paused }
        let end = Date()
        XCTAssertTrue(pane.pausedCapsule === capsule)
        wait("the mark goes") { pane.pausedCapsule == nil }
        XCTAssertGreaterThan(-end.timeIntervalSinceNow, 0.35)
        XCTAssertNil(caller.close)
    }

    func testInputInAPauseNeverReachesThePage() throws {
        continueAfterFailure = false
        let (owner, dir) = try pageOwner()
        let view = try webview(owner), browser = view.browser, window = try XCTUnwrap(owner.window)
        let state = "JSON.stringify([field.value, document.activeElement.tagName, seen.toSorted().join()])"
        _ = try javascript(browser, "window.seen = []; for (const type of ['mousedown','mouseup','keydown','keyup','input','wheel','contextmenu']) addEventListener(type, e => seen.push(e.type), true); window.field = document.getElementById('field'); field.style.cssText = 'position:absolute;left:0;top:100px;height:20px'")
        makeKey(window)
        window.makeFirstResponder(view)
        XCTAssertTrue(window.firstResponder === browser)
        // In the title bar band, AppKit takes this test's clicks as one double click, which zooms the window and moves the field.
        let point = browser.convert(NSPoint(x: 100, y: 110), to: nil)
        XCTAssertTrue(window.contentLayoutRect.contains(point))
        func mouse(_ type: NSEvent.EventType) throws {
            window.sendEvent(try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)))
        }
        func key(_ type: NSEvent.EventType, _ text: String, _ code: UInt16) throws {
            window.sendEvent(try XCTUnwrap(NSEvent.keyEvent(with: type, location: .zero, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                windowNumber: window.windowNumber, context: nil, characters: text, charactersIgnoringModifiers: text, isARepeat: false, keyCode: code)))
        }
        func use() throws { try mouse(.leftMouseDown); try mouse(.leftMouseUp); try key(.keyDown, "a", 0); try key(.keyUp, "a", 0) }
        try use()
        wait("the running page takes the input") { (try? self.javascript(browser, "return " + state)) as? String == #"["a","INPUT","input,keydown,keyup,mousedown,mouseup"]"# }
        _ = try javascript(browser, "field.value = ''; field.blur(); seen.length = 0")

        let caller = try paused(owner, dir)
        XCTAssertNil(view.pane?.pausedCapsule)
        let shield = try XCTUnwrap(view.hitTest(view.convert(point, from: nil)) as? PageShield)
        XCTAssertTrue(Set(shield.registeredDraggedTypes).isSuperset(of: browser.registeredDraggedTypes) && !browser.registeredDraggedTypes.isEmpty)
        XCTAssertNil(browser.inputContext)
        XCTAssertNil(browser.validRequestor(forSendType: nil, returnType: .string))
        let paste = NSMenuItem(title: "Paste", action: #selector(NSText.paste(_:)), keyEquivalent: "v")
        XCTAssertFalse(browser.validateUserInterfaceItem(paste))
        try use()
        try mouse(.rightMouseDown)
        try mouse(.rightMouseUp)
        try key(.keyDown, "b", 11)
        let frame = try XCTUnwrap((caller.events("Debugger.paused").last?["callFrames"] as? [[String: Any]])?.first?["callFrameId"])
        let inside = try reply(caller, "Debugger.evaluateOnCallFrame", ["callFrameId": frame, "expression": state, "returnByValue": true])
        XCTAssertEqual((inside["result"] as? [String: Any])?["value"] as? String, #"["","BODY",""]"#)
        XCTAssertTrue(window.firstResponder === browser)
        caller.end()
        wait("the page runs again") { (try? self.javascript(browser, "return count")) as? Int == 1 && view.hitTest(view.convert(point, from: nil)) !== shield }
        try key(.keyUp, "b", 11)
        XCTAssertEqual(try javascript(browser, "return " + state) as? String, #"["","BODY",""]"#)
        try use()
        wait("the page takes the input again") { (try? self.javascript(browser, "return " + state)) as? String == #"["a","INPUT","input,keydown,keyup,mousedown,mouseup"]"# }
    }

    func testTheUsersActionsEndAPause() throws {
        let (owner, dir) = try pageOwner()
        let view = try webview(owner), pane = try XCTUnwrap(view.pane)
        _ = try javascript(view.browser, "window.picks = []; window.ko.onSelect(record => { picks.push(record.id) })")
        var prompts = 0
        pane.canPrompt = { true }
        pane.onPrompt = { _, _, _ in prompts += 1 }
        func ended(_ what: String, _ action: () throws -> Void) throws {
            let caller = try paused(owner, dir)
            wait("the mark before \(what)") { pane.pausedCapsule != nil }
            try action()
            XCTAssertNil(pane.pausedCapsule, what)
            wait("\(what) ends the session") { caller.close != nil }
            XCTAssertEqual(caller.close, "1000 resumed", what)
        }
        let item = NSMenuItem(title: "Resume Page", action: #selector(PaneView.resumePage(_:)), keyEquivalent: "")
        XCTAssertFalse(pane.canPerformMenuItem(item))
        try ended("Resume") {
            XCTAssertTrue(pane.canPerformMenuItem(item))
            try XCTUnwrap(pane.pausedCapsule?.subviews.compactMap { $0 as? IconButton }.first).performClick(nil)
            XCTAssertFalse(pane.canPerformMenuItem(item))
        }
        wait("the page runs") { (try? self.javascript(view.browser, "return count")) as? Int == 1 }
        try ended("find") { pane.showFind() }
        wait("find opens") { pane.find != nil }
        try ended("the next match") {
            XCTAssertNotNil(pane.find)
            pane.find?.field.stringValue = "Inspected"
            pane.findNext()
        }
        pane.find?.close()
        try ended("Command-O") { pane.promptSelectionItem(nil) }
        wait("the prompt opens") { prompts == 1 }
        try ended("a record pick") { view.applyRecordPick(.init(id: UUID(), record: "x", end: {}), revealTimeout: 1) }
        wait("the pick reaches the page") { (try? self.javascript(view.browser, "return picks.join()")) as? String == "x" }
        try ended("the close") {
            owner.paneCommand(.close, self.pane)
            owner.respondToAlert(.alertFirstButtonReturn)
        }
        wait("the pane goes") { owner.testSession?.pane(self.pane) == nil }
    }

    private static let socketPage = page.replacingOccurrences(of: "let count = 0;", with: """
            window.got = []; window.themes = 0; addEventListener('ko-theme', () => themes++);
            window.socket = new WebSocket('ko://' + location.host + '/socket');
            socket.onopen = () => got.push('open'); socket.onmessage = e => got.push(e.data); socket.onclose = e => got.push('close ' + e.code);
            let count = 0;
            """)

    private func got(_ view: WebviewPaneView) -> String? { (try? javascript(view.browser, "return got.join()")) as? String }

    func testACloseOnAnotherConnectionKeepsThePause() throws {
        let (owner, dir) = try pageOwner()
        let view = try webview(owner)
        let other = Connection(host: .remote("elsewhere"))
        addTeardownBlock { @MainActor in other.close() }
        let model = try XCTUnwrap(owner.testModel)
        other.testReadyDirectory(model)
        let session = try XCTUnwrap(model.layout.layout.locate(pane)?.session.id)
        let caller = try paused(owner, dir)
        owner.closeProgram(pane, name: "theirs", connection: other, projection: other.closeProjection,
                           destination: .init(place: other.id, instance: ServerInstance(model.instance), session: session), force: true)
        XCTAssertNotNil(owner.preparedAlert)
        owner.respondToAlert(.alertFirstButtonReturn)
        XCTAssertTrue(view.pageView.paused, "the close of another connection's pane_1 ended this session")
        XCTAssertNil(caller.close)
    }

    func testMessagesOfTheTurnThatEndsAPauseArrive() throws {
        var document: DocumentServer?
        let (owner, dir) = try pageOwner(Self.socketPage) { document = $0 }
        let view = try webview(owner), server = try XCTUnwrap(document)
        wait("the socket opens") { got(view) == "open" }
        _ = try paused(owner, dir)
        XCTAssertEqual(view.visualHeldMessages, 0)
        server.push((0..<20).map { "m\($0)" })
        view.whenRunning {}
        wait("the page runs again") { got(view) != nil }
        let expected = (["open"] + (0..<20).map { "m\($0)" }).joined(separator: ",")
        wait("every message arrives once, in order") { got(view) == expected }
        XCTAssertEqual(got(view), expected)
    }

    func testOnlyAChangedThemeReachesThePage() throws {
        let (owner, _) = try pageOwner(Self.socketPage)
        let view = try webview(owner), pane = try XCTUnwrap(view.pane)
        func themes() throws -> Int? { try javascript(view.browser, "return themes") as? Int }
        let before = try XCTUnwrap(themes())
        for _ in 0..<50 { view.updateTheme() }
        XCTAssertEqual(try themes(), before)
        XCTAssertEqual(try themes(), before)
        pane.shiftedBackground.toggle()
        XCTAssertEqual(try themes(), before + 1)
        XCTAssertEqual(try themes(), before + 1)
    }

    func testAThemeThatWaitsAtACommitReachesTheNewDocument() throws {
        PagePause.limit = 30
        defer { PagePause.limit = 1 }
        let (owner, dir) = try pageOwner(Self.socketPage)
        let view = try webview(owner), pane = try XCTUnwrap(view.pane)
        wait("the socket opens") { got(view) == "open" }
        let caller = try paused(owner, dir)
        view.visualHoldsProbe = true
        try XCTUnwrap(view.answers.first).end(.released)
        wait("the session closes") { caller.close != nil }
        pane.shiftedBackground.toggle()
        wait("the page runs") { got(view) == "open" }
        _ = try javascript(view.browser, "window.old = true; return true")
        view.reload()
        wait("the new document") { (try? self.javascript(view.browser, "return window.old !== true && window.got !== undefined")) as? Bool == true }
        wait("its socket's open waits") { view.visualHeldMessages == 1 }
        XCTAssertEqual(try javascript(view.browser, "return themes") as? Int, 0)
        view.visualHoldsProbe = false
        // The open event is behind the theme in the queue.
        wait("the queue reaches the new document") { got(view) == "open" }
        XCTAssertEqual(try javascript(view.browser, "return themes") as? Int, 1)
    }

    func testAThemeThatMeetsAnUnknownPauseArrivesAfterIt() throws {
        let (owner, dir) = try pageOwner(Self.socketPage)
        let view = try webview(owner), pane = try XCTUnwrap(view.pane)
        let caller = try inspect(dir, "debug")
        try debug(caller)
        func paper() -> String? { (try? javascript(view.browser, "return ko.theme['--ko-bg']")) as? String }
        let before = try XCTUnwrap(paper())
        view.browser.evaluateJavaScript("bump()", completionHandler: nil)
        pane.shiftedBackground.toggle()
        XCTAssertFalse(view.pageView.paused)
        wait("the page pauses") { view.pageView.paused }
        try caller.send("Debugger.resume")
        wait("the page runs") { !view.pageView.paused }
        wait("the page has the new theme") { paper().map { $0 != before } == true }
    }

    func testAProcessEndDropsTheHeldMessages() throws {
        var document: DocumentServer?
        let (owner, dir) = try pageOwner(Self.socketPage) { document = $0 }
        let view = try webview(owner), server = try XCTUnwrap(document)
        wait("the socket opens") { got(view) == "open" }
        let caller = try paused(owner, dir)
        server.push((0..<20).map { "m\($0)" })
        wait("the messages are held") { view.visualHeldMessages == 20 }
        server.reply = .held
        try killPage(view)
        wait("the session ends") { caller.close != nil }
        XCTAssertEqual(caller.close, "1001 process_ended")
        XCTAssertEqual(view.visualHeldMessages, 0)
        XCTAssertEqual(view.pageView.document, .loading)
        try XCTUnwrap(view.pane).shiftedBackground.toggle()
        let before = view.visualDeliveries
        run(for: 1.5) {}
        XCTAssertLessThan(view.visualDeliveries - before, 5)
    }

    private let far = PaneID(number: 2)

    // A page in a terminal is served only after the test opens `fail`. The page pane is alone in the second of three windows, and the owner shows the first.
    private func farOwner(_ page: String = PageInspectorTests.page, keepHidden: Int = 4, inTerminal: Bool = false, twoPages: Bool = false, served: ((DocumentServer) -> Void)? = nil) throws -> (owner: WindowOwner, session: SessionView, dir: String) {
        let owner = try webviewOwner(page: page, config: "app: {webview: {keep_hidden: \(keepHidden)}}\n", inTerminal: inTerminal, served: served) { page, terminal in
            #""windows":[{"name":"a","tree":\#(terminal)},{"name":"b","tree":\#(page)},{"name":"c","tree":\#(twoPages ? page : terminal)}]"#
        }
        wait("the first window is shown") { owner.testSession?.activePane?.pane == self.pane }
        if !inTerminal { wait("the page serves") { if case .page(let page)? = owner.testModel?.pane(self.far)?.surface { page.serving } else { false } } }
        return (owner, try XCTUnwrap(owner.testSession), owner.connection.serverDir)
    }

    private func jump(_ owner: WindowOwner, _ pane: PaneID) throws {
        owner.perform(.jump(try XCTUnwrap(owner.projection.placements[pane])))
        wait("\(pane) is shown") { owner.testSession?.activePane?.pane == pane && owner.testNavigationIdle }
    }

    func testAnInspectionLoadsAPageInNoWindow() throws {
        var document: DocumentServer?
        let (owner, session, dir) = try farOwner { document = $0 }
        XCTAssertNil(session.webview(far))
        let caller = try inspect(dir, "debug", pane: far)
        let view = try XCTUnwrap(session.webview(far)), pane = try XCTUnwrap(view.pane)
        XCTAssertNil(view.window)
        XCTAssertEqual(try evaluate(caller, "document.title") as? String, "Inspected")
        guard case .tiled(let window)? = owner.testModel?.layout.layout.locate(far)?.place else { return XCTFail("the pane has no window") }
        let cell = try XCTUnwrap(session.cell)
        let size = [Int(CGFloat(window.cols) * cell.width), Int(CGFloat(window.rows) * cell.height)]
        XCTAssertGreaterThan(size[0], 100)
        XCTAssertEqual(try evaluate(caller, "[innerWidth, innerHeight, document.visibilityState].join()") as? String, "\(size[0]),\(size[1]),hidden")
        XCTAssertEqual([view.pageView.width, view.pageView.height], size)
        let (head, body) = try picture(dir, pane: far)
        XCTAssertTrue(head.hasPrefix("http/1.1 200"), head)
        let image = try XCTUnwrap(NSBitmapImageRep(data: body))
        XCTAssertEqual([image.pixelsWide, image.pixelsHigh], size)
        let red = try XCTUnwrap(image.colorAt(x: 20, y: 15)?.usingColorSpace(.sRGB))
        XCTAssertGreaterThan(red.redComponent - red.greenComponent, 0.7)
        try pause(caller)
        wait("a page in no window pauses") { view.pageView.paused }
        caller.end()
        wait("the page runs again") { (try? self.javascript(view.browser, "return count")) as? Int == 1 }
        XCTAssertEqual(document?.requests, 1)
        session.client = nil
        XCTAssertTrue(pane.disposed)
        XCTAssertFalse(session.retainedPanes.contains { $0.pane == self.far })
    }

    func testItChangesNoSelectionFocusOrVisibility() throws {
        let (owner, session, dir) = try farOwner()
        var sizes = 0
        let send = session.sizeClient
        session.sizeClient = { sizes += 1; return send($0, $1) }
        let model = try XCTUnwrap(owner.testModel)
        let target = SessionMenuRow.Target(place: owner.connection.id, instance: ServerInstance(model.instance), session: try XCTUnwrap(model.selection.session))
        func facts() -> [String] {
            ["\(String(describing: owner.testModel?.selection))", "\(String(describing: owner.shownWindow))", "\(owner.window.firstResponder.map { ObjectIdentifier($0) } as Any)",
             "\(NSApp.windows.filter(\.isVisible).count)", "\(session.windows.keys.sorted { $0.number < $1.number })", "\(session.recent)", "\(owner.shownRecords(target))", "\(owner.attendedPanes)", "\(sizes)"]
        }
        let before = facts()
        let caller = try inspect(dir, "look", pane: far)
        let page = try XCTUnwrap(session.webview(far))
        XCTAssertEqual(page.pageView.document, .loaded)
        XCTAssertNil(page.selectedRecord)
        XCTAssertEqual(try evaluate(caller, "document.visibilityState + document.hasFocus()") as? String, "hiddenfalse")
        XCTAssertEqual(facts(), before)
        caller.end()
        wait("the look is over") { page.answers.isEmpty }
        mainQueueDrained()
        XCTAssertEqual(facts(), before)
        XCTAssertTrue(session.webview(far) === page)
    }

    func testAnAskForATerminalsPageChangesNothingForOthers() throws {
        let (owner, session, dir) = try farOwner(keepHidden: 0, inTerminal: true)
        let window = try XCTUnwrap(owner.window), theirs = KoSize(cols: 91, rows: 27, cell: nil)
        let peer = try connect(dir, hello: KoHello(viewport: theirs, webview: .none), panes: 3) { _ in }
        guard case .tiled(let place)? = owner.testModel?.layout.layout.locate(far)?.place else { return XCTFail("the pane has no window") }
        _ = try peer.select(KO_SELECT_PANE, far)
        try peer.size(viewport: theirs, windows: [.init(window: place.id, size: theirs)])
        wait("the second client selects and sizes the window") {
            guard let model = try? peer.model(), let window = model.layout.layout.window(place.id) else { return false }
            return model.selection.pane == self.far && window.cols == theirs.cols && window.rows == theirs.rows
        }
        // A client counts an outcome from before its join as seen, and a prompt mark ends the page.
        try offMain("the command fails") { try XCTUnwrap(FileHandle(forWritingAtPath: dir + "/fail")).close() }
        wait("both clients have the unseen failure") { (try? peer.model().pane(self.far)?.mark) == .failed && owner.testModel?.pane(self.far)?.mark == .failed }
        wait("the terminal shows its page") { if case .terminal(let terminal)? = owner.testModel?.pane(self.far)?.surface { terminal.webview?.page != nil && terminal.webview?.serving == true } else { false } }
        makeKey(window)
        window.makeFirstResponder(try XCTUnwrap(session.activePane).inputResponder)
        let encoder = JSONEncoder()
        encoder.outputFormatting = .sortedKeys
        func facts() throws -> [String: String] {
            let mine = try XCTUnwrap(owner.testClient).model(), other = try peer.model()
            return ["layout": try output(["api", "/layout"], dir: dir), "panes": try output(["api", "/panes"], dir: dir),
                    "screen": try output(["api", "/panes/\(far)/screen"], dir: dir),
                    "my selection": "\(mine.selection)", "their selection": "\(other.selection)", "their rows": String(decoding: try encoder.encode(other.panes), as: UTF8.self),
                    "first responder": "\(window.firstResponder.map { ObjectIdentifier($0) } as Any)", "key window": "\(NSApp.keyWindow === window)",
                    "attended": "\(owner.attendedPanes)", "my rows": String(decoding: try encoder.encode(mine.panes), as: UTF8.self)]
        }
        var before: [String: String] = [:]
        wait("the pane runs its server, and this client attends its own pane") {
            guard let mine = try? owner.testClient?.model(), let theirs = try? peer.model() else { return false }
            return [mine, theirs].allSatisfy { $0.pane(self.far)?.foreground?.name == "ko" } && owner.attendedPanes == [self.pane] && mine.pane(self.pane)?.recordsSeen == true
        }
        wait("the server is at rest") {
            let last = before
            before = (try? facts()) ?? [:]
            return !last.isEmpty && last == before
        }
        XCTAssertEqual(before["key window"], "true")
        XCTAssertEqual(try peer.model().pane(far)?.mark, .failed)
        XCTAssertEqual(owner.testModel?.pane(far)?.mark, .failed)
        func same(_ when: String) throws {
            for (name, value) in try facts() { XCTAssertEqual(value, before[name], "\(name) \(when)") }
        }
        XCTAssertFalse(session.retainedPanes.contains { $0.pane == self.far })
        let caller = try inspect(dir, "debug", pane: far)
        let page = try XCTUnwrap(session.webview(far)), pane = try XCTUnwrap(page.pane)
        XCTAssertNil(page.window)
        wait("the terminal's own view is attached") { !pane.restoring && pane.koView != nil }
        XCTAssertEqual(try evaluate(caller, "document.title") as? String, "Inspected")
        let cell = try XCTUnwrap(session.cell), size = [Int(CGFloat(theirs.cols) * cell.width), Int(CGFloat(theirs.rows) * cell.height)]
        let (head, body) = try picture(dir, pane: far)
        XCTAssertTrue(head.hasPrefix("http/1.1 200"), head)
        let image = try XCTUnwrap(NSBitmapImageRep(data: body))
        XCTAssertEqual([image.pixelsWide, image.pixelsHigh], size)
        let red = try XCTUnwrap(image.colorAt(x: 20, y: 15)?.usingColorSpace(.sRGB))
        XCTAssertGreaterThan(red.redComponent - red.greenComponent, 0.7)
        try same("in the session")
        try pause(caller)
        wait("the page pauses") { page.pageView.paused }
        try same("in a pause")
        caller.end()
        wait("the page's view goes") { pane.disposed && !session.retainedPanes.contains { $0.pane == self.far } }
        try same("after the end")
    }

    func testAFreshServerEndsAParkedPage() throws {
        let (owner, session, dir) = try farOwner()
        let caller = try inspect(dir, "debug", pane: far)
        let page = try XCTUnwrap(session.webview(far)), pane = try XCTUnwrap(page.pane), instance = try XCTUnwrap(owner.testModel).instance
        try pause(caller)
        wait("the page pauses") { page.pageView.paused }
        let fresh = try serverWithWindows([1, 1, 1])
        let (gate, ready) = AsyncStream<Void>.makeStream()
        owner.connection.testStartServerGate = { for await _ in gate {} }
        try run(["kill-server"], dir: dir)
        wait("the old server is gone") { !serverHasListener(dir) }
        try? FileManager.default.removeItem(atPath: dir + "/socket")
        try FileManager.default.createSymbolicLink(atPath: dir + "/socket", withDestinationPath: fresh + "/socket")
        ready.finish()
        wait("the new server's panes", within: 10) { owner.testModel.map { $0.instance != instance && $0.pane(self.far) != nil } == true }
        wait("the parked pane goes") { pane.disposed }
        XCTAssertTrue(page.answers.isEmpty)
        XCTAssertFalse(page.pageView.paused)
        XCTAssertNotNil(caller.close)
        XCTAssertFalse(owner.testSession?.retainedPanes.contains { $0.pane == self.far } == true)
        // An open owner starts the server again when the teardown stops it.
        owner.close()
    }

    func testAnAskLoadsAReleasedPageInItsHiddenWindow() throws {
        var document: DocumentServer?
        let (owner, session, dir) = try farOwner(keepHidden: 0) { document = $0 }
        try jump(owner, far)
        wait("the page loads") { session.webview(self.far)?.pageView.document == .loaded }
        let pane = try XCTUnwrap(session.webview(far)?.pane), size = try XCTUnwrap(session.webview(far)).browser.bounds.size
        try jump(owner, self.pane)
        wait("the hidden page is released") { session.webview(self.far) == nil }
        XCTAssertTrue(session.retainedPanes.contains { $0 === pane })
        let caller = try inspect(dir, "debug", pane: far)
        let page = try XCTUnwrap(session.webview(far))
        XCTAssertTrue(page.pane === pane && page.window === owner.window && page.isHiddenOrHasHiddenAncestor)
        XCTAssertFalse(page.presented)
        XCTAssertEqual(try evaluate(caller, "window.kept = 1; [innerWidth, innerHeight, document.visibilityState].join()") as? String, "\(Int(size.width)),\(Int(size.height)),hidden")
        try jump(owner, far)
        XCTAssertTrue(session.webview(far) === page && session.pane(far) === pane && !page.isHiddenOrHasHiddenAncestor)
        XCTAssertTrue(page.presented)
        XCTAssertNil(caller.close)
        XCTAssertEqual(try evaluate(caller, "window.kept") as? Int, 1)
        XCTAssertEqual(document?.requests, 2)
    }

    func testACloseSurvivesTheReleaseOfItsPage() throws {
        let (owner, session, dir) = try farOwner(keepHidden: 0)
        let caller = try inspect(dir, "debug", pane: far)
        try pause(caller)
        wait("the page pauses") { session.webview(self.far)?.pageView.paused == true }
        // The test holds no page, because the release must end it.
        autoreleasepool {
            session.webview(far)?.visualHoldsProbe = true
            owner.confirmClose(.pane(far), name: "far")
            owner.respondToAlert(.alertFirstButtonReturn)
        }
        wait("the pane goes") { owner.testModel?.pane(self.far) == nil }
        XCTAssertEqual(caller.close, "1000 resumed")
    }

    func testASecondPauseWaitsBehindTheUsersAction() throws {
        PagePause.limit = 5
        defer { PagePause.limit = 1 }
        let (owner, dir) = try pageOwner()
        let view = try webview(owner), pane = try XCTUnwrap(view.pane)
        let first = try paused(owner, dir)
        view.visualHoldsProbe = true
        pane.showFind()
        wait("find ends the session") { first.close != nil }
        XCTAssertEqual(first.close, "1000 resumed")
        let second = try inspect(dir, "debug")
        try pause(second)
        wait("the second pause ends its session") { second.close != nil }
        XCTAssertEqual(second.close, "1000 resumed")
        XCTAssertNil(pane.find)
        view.visualHoldsProbe = false
        wait("find opens") { pane.find != nil }
        XCTAssertEqual(pane.find?.accessibilityLabel(), "Find in Page")
        XCTAssertEqual(try javascript(view.browser, "return count") as? Int, 2)
    }

    private func attach(_ view: WebviewPaneView) -> () -> KoSchema.Inspector? {
        var answer: KoSchema.Inspector?
        view.inspector.attach(.init(received: { _ in }, pauseChanged: {}, failed: { _ in })) { answer = $0 }
        return { answer }
    }

    private func available(_ session: () -> KoSchema.Inspector?, _ view: WebviewPaneView, _ frame: CGRect, _ what: String) throws {
        let inspector = try XCTUnwrap(view.browser.perform(NSSelectorFromString("_inspector"))?.takeUnretainedValue() as? NSObject)
        var faults: Set<String> = []
        wait("\(what) has its answer") { session() != nil }
        XCTAssertEqual(session(), .available, what)
        run(for: 0.3) {
            if inspector.value(forKey: "isVisible") as? Bool != false { faults.insert("WebKit's inspector is visible") }
            if view.browser.frame != frame { faults.insert("the page is \(view.browser.frame.size), not \(frame.size)") }
        }
        XCTAssertEqual(faults, [], what)
    }

    func testASessionRightAfterAnotherOpensNoInspector() throws {
        let (owner, dir) = try pageOwner()
        let view = try webview(owner), frame = view.browser.frame
        try available(attach(view), view, frame, "the first session")
        view.inspector.detach()
        try available(attach(view), view, frame, "a session right after another")
        view.inspector.detach()
        _ = attach(view)
        view.inspector.detach()
        try available(attach(view), view, frame, "a session right after one that ended before it was ready")
        view.inspector.detach()

        let caller = try paused(owner, dir)
        XCTAssertTrue(view.inspector.paused)
        try XCTUnwrap(view.answers.first).end(.released)
        try available(attach(view), view, frame, "a session right after one that ended in a pause")
        wait("the paused session closes") { caller.close != nil }
        view.inspector.detach()
        XCTAssertEqual(try evaluate(try inspect(dir, "look"), "document.title") as? String, "Inspected")
    }

    func testABusyPageRefusesASessionAndTakesTheNext() throws {
        let (owner, _) = try pageOwner()
        let view = try webview(owner), frame = view.browser.frame
        try available(attach(view), view, frame, "the first session")
        var free = false
        view.browser.evaluateJavaScript("{ const end = Date.now() + 3000; while (Date.now() < end); } 1") { _, _ in free = true }
        view.inspector.detach()
        let refused = attach(view)
        wait("the refusal") { refused() != nil }
        XCTAssertFalse(free)
        guard case .unavailable(let answer)? = refused() else { return XCTFail("\(String(describing: refused()))") }
        XCTAssertTrue(answer.reason.hasSuffix("the front end did not answer"), answer.reason)
        wait("the page is free") { free }
        try available(attach(view), view, frame, "the session after the refused one")
        view.inspector.detach()
    }

    func testASessionThatEndsDuringTheAttachOpensNoInspector() throws {
        let (owner, dir) = try pageOwner()
        let view = try webview(owner), windows = NSApp.windows.filter(\.isVisible).count
        let inspector = try XCTUnwrap(view.browser.perform(NSSelectorFromString("_inspector"))?.takeUnretainedValue() as? NSObject)
        func on(_ key: String) -> Bool { inspector.value(forKey: key) as? Bool == true }
        var free = false, visible = false
        view.browser.evaluateJavaScript("{ const end = Date.now() + 1500; while (Date.now() < end); } 1") { _, _ in free = true }
        let caller = try PageCaller(dir, "session=look")
        addTeardownBlock { caller.stop() }
        wait("the session attaches") { on("isConnected") }
        try XCTUnwrap(view.answers.first).end(.released)
        XCTAssertFalse(free)
        wait("the page is free") { free }
        run(for: 0.7) { visible = visible || on("isVisible") }
        XCTAssertFalse(visible, "WebKit's own inspector opened")
        XCTAssertFalse(on("isConnected"))
        XCTAssertEqual(NSApp.windows.filter(\.isVisible).count, windows)
        XCTAssertEqual(try evaluate(try inspect(dir, "look"), "document.title") as? String, "Inspected")
    }

    private static let listening = page + "<script>window.picks = []; window.ko.onSelect(record => { picks.push(record.id) })</script>"

    func testALoadForAnInspectionKeepsThePanesLocation() throws {
        var document: DocumentServer?
        let hooks = "<script>history.replaceState(null, '', '?view=mine'); if (!window.ko.selected) window.ko.select('mine')</script>"
        let (owner, session, dir) = try farOwner(Self.listening + hooks, twoPages: true) { document = $0 }
        let instance = ServerInstance(try XCTUnwrap(owner.testModel).instance)
        owner.connection.want("wanted", instance: instance, pane: far)
        func row() throws -> String { try output(["api", "/panes/\(far)"], dir: dir) }
        let before = try row()
        let caller = try inspect(dir, "look", pane: far)
        XCTAssertEqual(try evaluate(caller, "location.search + picks.join()") as? String, "?view=mine")
        mainQueueDrained()
        XCTAssertEqual(try row(), before)
        try jump(owner, far)
        wait("the shown page reports its location") { (try? row())?.contains("view=mine") == true }
        let page = try XCTUnwrap(session.webview(far))
        wait("the shown page selects the wanted record") { (try? self.javascript(page.browser, "return picks.join()")) as? String == "wanted" }
        try jump(owner, pane)
        try jump(owner, far)
        XCTAssertEqual(try javascript(page.browser, "return picks.join()") as? String, "wanted")

        try jump(owner, pane)
        let loading = PaneID(number: 3)
        owner.connection.want("late", instance: instance, pane: loading)
        try XCTUnwrap(document).reply = .held
        let second = try PageCaller(dir, "session=look", pane: loading)
        addTeardownBlock { second.stop() }
        wait("the second page waits for its document") { session.webview(loading) != nil && document?.heldCount == 1 }
        try jump(owner, loading)
        try XCTUnwrap(document).release()
        // Its document starts in the record, or lost the race with the scripts and gets it at its finish.
        wait("the page that loaded at its first show has the wanted record") {
            session.webview(loading).flatMap { try? self.javascript($0.browser, "return window.ko.selected?.id") } as? String == "late"
        }
    }

    func testAPickThatAPauseRefusesArrivesWhenThePageRuns() throws {
        PagePause.limit = 30
        WebviewPaneView.pickLimit = 30
        defer { PagePause.limit = 1; WebviewPaneView.pickLimit = 1 }
        let (owner, session, dir) = try farOwner(Self.listening)
        owner.connection.want("wanted", instance: ServerInstance(try XCTUnwrap(owner.testModel).instance), pane: far)
        let caller = try inspect(dir, "debug", pane: far)
        let view = try XCTUnwrap(session.webview(far))
        try pause(caller)
        wait("the view is paused") { view.pageView.paused }
        try jump(owner, far)
        view.visualHoldsProbe = true
        try XCTUnwrap(view.answers.first).end(.released)
        wait("the session closes") { caller.close != nil }
        wait("the page runs a script, and the app does not know it") { (try? self.javascript(view.browser, "return picks.join()")) as? String == "" }
        view.visualHoldsProbe = false
        wait("the pick arrives when the page runs") { (try? self.javascript(view.browser, "return picks.join()")) as? String == "wanted" }
    }

    func testAFirstShowOfAFailedPageKeepsTheMemory() throws {
        var document: DocumentServer?
        let (owner, session, dir) = try farOwner(Self.listening + "<script>if (!window.ko.selected) window.ko.select('mine')</script>") { document = $0 }
        let instance = ServerInstance(try XCTUnwrap(owner.testModel).instance)
        owner.connection.want("wanted", instance: instance, pane: far)
        let caller = try inspect(dir, "look", pane: far)
        let view = try XCTUnwrap(session.webview(far))
        XCTAssertEqual(try evaluate(caller, "window.ko.selected.id") as? String, "mine")
        caller.end()
        try XCTUnwrap(document).reply = .http
        view.reload()
        wait("the page fails") { if case .failed = view.pageView.document { true } else { false } }
        try jump(owner, far)
        XCTAssertEqual(owner.connection.wanted(instance: instance, pane: far), "wanted")
        try XCTUnwrap(document).reply = .success
        view.reload()
        wait("the page starts in the memory") { (try? self.javascript(view.browser, "return window.ko.selected?.id")) as? String == "wanted" }
    }

    func testAPickThatAPauseRefusesEndsAtItsLimit() throws {
        PagePause.limit = 0.001
        WebviewPaneView.pickLimit = 0.05
        defer { PagePause.limit = 1; WebviewPaneView.pickLimit = 1 }
        let (owner, session, dir) = try farOwner(Self.listening)
        try jump(owner, far)
        let view = try XCTUnwrap(session.webview(far))
        wait("the page loads") { view.pageView.document == .loaded }
        let caller = try inspect(dir, "debug", pane: far)
        try pause(caller)
        wait("the view is paused") { view.pageView.paused }
        view.visualHoldsProbe = true
        let instance = ServerInstance(try XCTUnwrap(owner.testModel).instance)
        let position = try XCTUnwrap(owner.projection.placements[far])
        let target = SessionMenuRow.Target(place: owner.connection.id, instance: instance, session: position.session)
        owner.sidebar.list.activateDestination(.init(target: target, selection: .pane(position, record: .record("wanted"))), .pane)
        wait("the pick marks the pane") { owner.shownRecords(target)[self.far] == .record("wanted") }
        wait("the mark goes back to the selection") { owner.shownRecords(target)[self.far] == nil }
        wait("the page runs, and it got no pick") { (try? self.javascript(view.browser, "return picks.join()")) as? String == "" }
    }

    func testAnAskKeepsTheUsersHiddenPage() throws {
        let (owner, session, dir) = try farOwner(keepHidden: 1, twoPages: true)
        let users = PaneID(number: 3)
        try jump(owner, users)
        wait("the user's page loads") { session.webview(users)?.pageView.document == .loaded }
        let kept = try XCTUnwrap(session.webview(users))
        try jump(owner, pane)
        let caller = try inspect(dir, "look", pane: far)
        session.updateWebview()
        mainQueueDrained()
        XCTAssertTrue(session.webview(users) === kept, "the ask released the user's page")
        caller.end()
        wait("the page of the ask is released") { session.webview(self.far) == nil }
        XCTAssertTrue(session.webview(users) === kept)
    }

    func testAPageErrorInASessionReachesTheConsole() throws {
        var document: DocumentServer?
        let page = Self.socketPage.replacingOccurrences(of: "e => got.push(e.data)", with: "e => { if (e.data === 'throw') throw new Error('mine'); got.push(e.data) }")
        let (owner, dir) = try pageOwner(page) { document = $0 }
        let view = try webview(owner)
        wait("the socket opens") { got(view) == "open" }
        let caller = try inspect(dir, "look")
        _ = try reply(caller, "Console.enable")
        try XCTUnwrap(document).push(["throw", "after"])
        wait("the page goes on") { got(view) == "open,after" }
        wait("the console has the page's error") {
            caller.events("Console.messageAdded").contains { (($0["message"] as? [String: Any])?["text"] as? String)?.contains("mine") == true }
        }
    }

    func testNoPauseOutlivesItsConnection() throws {
        let (owner, dir) = try pageOwner()
        let view = try webview(owner)
        _ = try paused(owner, dir)
        owner.connection.stopServer { _ in }
        XCTAssertNil(owner.testClient)
        XCTAssertTrue(view.answers.isEmpty)
        XCTAssertFalse(view.pageView.paused)
        wait("the page runs") { (try? self.javascript(view.browser, "return count")) as? Int == 1 }
    }

    func testAShowTakesTheSameView() throws {
        var document: DocumentServer?
        let (owner, session, dir) = try farOwner { document = $0 }
        let caller = try inspect(dir, "debug", pane: far)
        let page = try XCTUnwrap(session.webview(far)), pane = try XCTUnwrap(page.pane)
        _ = try evaluate(caller, "window.kept = 1")
        try jump(owner, far)
        XCTAssertTrue(session.pane(far) === pane && pane.webviewView === page)
        XCTAssertTrue(page.window === owner.window && !page.isHiddenOrHasHiddenAncestor)
        XCTAssertEqual(session.retainedPanes.filter { $0.pane == self.far }.count, 1)
        wait("the page has the pane's size") { (try? self.javascript(page.browser, "return innerWidth")) as? Int == Int(page.browser.bounds.width) }
        XCTAssertEqual(page.browser.frame.size, page.bounds.size)
        XCTAssertNil(caller.close)
        XCTAssertEqual(try evaluate(caller, "window.kept") as? Int, 1)
        XCTAssertEqual(document?.requests, 1)
        XCTAssertTrue(page.presented)
    }

    func testOnlyAPageThatTheUserOpensHasALocation() throws {
        let (owner, session, dir) = try farOwner()
        var moves = 0
        owner.pageMoved = { moves += 1 }
        let caller = try inspect(dir, "look", pane: far), page = try XCTUnwrap(session.webview(far))
        XCTAssertEqual(try evaluate(caller, "history.replaceState(null, '', '?view=mine'); location.search") as? String, "?view=mine")
        wait("the view has the new location") { page.browser.url?.query == "view=mine" }
        mainQueueDrained()
        XCTAssertNil(owner.pageLocation(far))
        XCTAssertEqual(moves, 0)
        try jump(owner, far)
        wait("the opened page has its location") { moves > 0 && owner.pageLocation(self.far)?.hasSuffix("?view=mine") == true }
        moves = 0
        page.present(false)
        XCTAssertNil(owner.pageLocation(far))
        XCTAssertEqual(moves, 1)
    }

    func testAViewWithASessionSurvivesAMoveAndASwitch() throws {
        let (owner, session, dir) = try farOwner(keepHidden: 0)
        try jump(owner, far)
        wait("the page loads") { session.webview(self.far)?.pageView.document == .loaded }
        let page = try XCTUnwrap(session.webview(far))
        let caller = try inspect(dir, "debug", pane: far)
        _ = try evaluate(caller, "window.kept = 1")
        func kept(_ what: String) throws {
            session.updateWebview()
            mainQueueDrained()
            XCTAssertTrue(session.webview(far) === page, what)
            XCTAssertNil(caller.close, what)
            XCTAssertEqual(try evaluate(caller, "window.kept") as? Int, 1, what)
        }
        try jump(owner, pane)
        XCTAssertTrue(page.isHiddenOrHasHiddenAncestor)
        try kept("a switch")
        let client = try XCTUnwrap(owner.testClient), moved = far, target = PaneID(number: 3)
        _ = try offMain("the move") { try client.edit(.dock(.init(edge: .right, pane: moved, target: target))) }
        wait("the pane's window goes") { session.windows.count == 1 && page.window == nil }
        try kept("a move to a window that is not loaded")
        try jump(owner, far)
        XCTAssertTrue(page.window === owner.window)
        try kept("a show in the other window")
        caller.end()
        wait("the session is over") { page.answers.isEmpty }
        try jump(owner, pane)
        wait("the hidden page is released") { session.webview(self.far) == nil }
    }

    func testTheEndOfAParkedPage() throws {
        let (owner, session, dir) = try farOwner(keepHidden: 0)
        let first = try inspect(dir, "look", pane: far)
        let released = try XCTUnwrap(session.webview(far)?.pane)
        first.end()
        wait("keep_hidden releases the page") { !session.retainedPanes.contains { $0.pane == self.far } }
        XCTAssertTrue(released.disposed)
        let second = try inspect(dir, "look", pane: far)
        let removed = try XCTUnwrap(session.webview(far)?.pane)
        XCTAssertFalse(removed === released)
        let client = try XCTUnwrap(owner.testClient), gone = far
        try offMain("the removal") { try client.delete(KO_DELETE_PANE, gone) }
        wait("the session ends with its pane") { second.close != nil && !session.retainedPanes.contains { $0.pane == self.far } }
        XCTAssertTrue(removed.disposed)
    }

    func testTheThemeAndTheSocketWaitForThePause() throws {
        var document: DocumentServer?
        let (owner, dir) = try pageOwner(Self.socketPage) { document = $0 }
        let view = try webview(owner), pane = try XCTUnwrap(view.pane), server = try XCTUnwrap(document)
        wait("the socket opens") { got(view) == "open" }
        let before = try XCTUnwrap(javascript(view.browser, "return [ko.theme['--ko-bg'], themes]") as? [Any])
        let caller = try paused(owner, dir)
        server.push((0..<20).map { "m\($0)" })
        pane.shiftedBackground.toggle()
        run(for: 0.3) {}
        XCTAssertTrue(view.pageView.paused)
        try caller.send("Debugger.resume")
        let expected = (["open"] + (0..<20).map { "m\($0)" }).joined(separator: ",")
        wait("every message arrives once, in order") { got(view) == expected }
        wait("the theme arrives") { (try? self.javascript(view.browser, "return themes")) as? Int == (before[1] as? Int ?? 0) + 1 }
        XCTAssertNotEqual(try javascript(view.browser, "return ko.theme['--ko-bg']") as? String, before[0] as? String)

        try pauseAgain(caller)
        wait("the page pauses again") { view.pageView.paused }
        server.push((0..<300).map { "n\($0)" })
        run(for: 0.5) {}
        caller.end()
        wait("the socket closes past its bound") { got(view) == expected + ",close 1006" }
    }
}
