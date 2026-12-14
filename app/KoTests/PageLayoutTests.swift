import AppKit
import KoClientKit
import KoModel
import XCTest
@testable import Kido

@MainActor final class PageLayoutTests: KoTestCase {
    func testPageOnlySessionWithoutCellPixelsLaysOut() throws {
        let dir = try server()
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"pages","windows":[{"name":"page","tree":{"pane":{"new":{"command":{"type":"page","argv":["/bin/sleep","60"]}}}}}]}]}}"#, dir: dir)
        let client = try connect(dir, Recorder(), panes: 1)
        let model = try client.model()
        let row = try XCTUnwrap(model.panes.first)
        guard case .page = row.surface else { return XCTFail("Expected a page pane") }
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
        let session = SessionView(runtime: runtime)
        session.client = client
        session.surface = { model.pane($0)?.surface }
        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 600), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = session
        session.frame = NSRect(x: 0, y: 0, width: 800, height: 600)
        let id = try XCTUnwrap(model.layout.layout.windows.first?.id)
        session.update(model.layout.layout.openSessions, shown: id, selected: row.id, marks: [:])
        defer { session.close(); window.close() }
        let view = try XCTUnwrap(session.windows[id])
        view.isHidden = false
        XCTAssertGreaterThan(view.present(), 0)
        view.layoutSubtreeIfNeeded()
        let pane = try XCTUnwrap(session.retainedPanes.first)
        XCTAssertNil(pane.surface, "A page must not allocate a terminal surface")
        XCTAssertNil(pane.koView, "A page must not open a terminal view")
        XCTAssertGreaterThan(pane.bounds.width, 0)
        XCTAssertGreaterThan(pane.bounds.height, 0)
    }
}
