import AppKit
import PaneGeometry
import XCTest
import KoModel
@testable import Kido

@MainActor final class LinkTests: VisualTestCase {
    func testCmdClickLinks() async throws {
        let board = NSPasteboard(name: .init("kido-link-test-\(UUID().uuidString)"))
        defer { board.releaseGlobally() }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: false, attributes: [.posixPermissions: 0o700])
        defer { try? FileManager.default.removeItem(at: directory) }
        let filename = "literal%20#part?x.txt"
        try Data().write(to: directory.appendingPathComponent(filename))
        let collision = directory.appendingPathComponent("collision.txt")
        try Data().write(to: collision)
        let cwd = "\u{1b}]7;file://localhost\(directory.path(percentEncoded: true))\u{7}"
        let absolute = "/tmp/\(filename)"
        let resolved = directory.appendingPathComponent(filename).path

        for host in [Host.local, .remote("example")] {
            var opened: [String] = []
            var handled: [String] = []
            let owner = privateOwner(host: host, runtime: runtime, start: false, openBrowser: { opened.append($0.absoluteString) })
            defer { owner.close() }
            owner.notices.testTime = 0
            let local = host == .local
            let cases: [(text: String, osc8: Bool, handled: String, allowed: Bool)] = [
                ("http://example.com/plain", false, "http://example.com/plain", true),
                ("https://example.com/plain?x=1", false, "https://example.com/plain?x=1", true),
                ("https://example.com/osc8?x=1", true, "https://example.com/osc8?x=1", true),
                ("file:///tmp/kido-link-test", true, "file:///tmp/kido-link-test", local),
                ("file:///tmp/kido-link-test", false, "file:///tmp/kido-link-test", local),
                ("file://elsewhere/tmp/kido-link-test", true, "file://elsewhere/tmp/kido-link-test", false),
                ("ftp://example.com/unsupported", false, "ftp://example.com/unsupported", false),
                ("ftp://example.com/../../collision.txt", false, collision.path, false),
                (absolute, true, absolute, false),
                ("//elsewhere/tmp/kido-link-test", true, "//elsewhere/tmp/kido-link-test", false),
                (absolute, false, absolute, false),
                ("./\(filename)", false, resolved, false),
                ("./missing.txt", false, "./missing.txt", false),
            ]
            for item in cases {
                let pane = try XCTUnwrap(PaneView(runtime: runtime, pane: PaneID(number: 0), font: 13, host: host) { _ in })
                defer { pane.dispose() }
                owner.window.contentView = pane
                pane.resize(cols: 80, rows: 24)
                pane.onURL = { handled.append($0); owner.openLink($0) }
                let content = item.osc8 ? "\u{1b}]8;;\(item.text)\u{1b}\\click here\u{1b}]8;;\u{1b}\\" : item.text
                pane.visualFeed(Data(("\u{1b}c" + cwd + content).utf8))
                let point = pane.convert(NSPoint(x: pane.cell.width * 2.5, y: pane.bounds.height - pane.cell.height * 0.5), to: nil)
                for (gesture, flags) in [("Cmd-click", NSEvent.ModifierFlags.command), ("Shift-Cmd-click", [.shift, .command])] {
                    opened.removeAll()
                    handled.removeAll()
                    let label = "\(host.label) \(gesture) \(item.osc8 ? "OSC 8" : "plain") \(item.text)"
                    for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                        let event = try XCTUnwrap(NSEvent.mouseEvent(with: type, location: point, modifierFlags: flags, timestamp: ProcessInfo.processInfo.systemUptime, windowNumber: owner.window.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: type == .leftMouseDown ? 1 : 0))
                        if type == .leftMouseDown { pane.mouseDown(with: event) } else { pane.mouseUp(with: event) }
                    }
                    await mainQueueFence()
                    XCTAssertEqual(handled, [item.handled], "\(label) must reach the app URL handler")
                    XCTAssertEqual(opened, item.allowed ? [item.handled] : [], "\(label) must obey the app opener policy")
                    let notices = owner.notices.testTransients.entries
                    XCTAssertEqual(notices.map(\.title), item.allowed ? [] : ["Unsupported link"], "\(label) must report rejection")
                    for notice in notices { owner.notices.dismiss(notice.id) }
                }
            }
            XCTAssertNil(owner.preparedAlert)
            XCTAssertNil(owner.window.attachedSheet)
            XCTAssertFalse(owner.window.isVisible || owner.window.isKeyWindow || owner.window.isMainWindow || NSApp.isActive)
        }
    }
}
