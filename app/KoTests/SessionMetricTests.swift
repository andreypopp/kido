import AppKit
import GhosttyKit
import KoClientKit
import KoModel
import XCTest
@testable import Kido

@MainActor private final class MetricWindow: NSWindow {
    var scale: CGFloat = 1
    override var backingScaleFactor: CGFloat { scale }
}

@MainActor final class SessionMetricTests: KoTestCase {
    private func cold() throws -> (SessionView, WindowView, MetricWindow) {
        let dir = try serverWithWindows([2])
        let client = try connect(dir, Recorder(), panes: 2)
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
        let session = SessionView(runtime: runtime)
        let window = MetricWindow(contentRect: NSRect(x: 0, y: 0, width: 800, height: 600), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = session
        session.frame = NSRect(x: 0, y: 0, width: 800, height: 600)
        let model = try client.model()
        session.surface = { model.pane($0)?.surface }
        let listing = model.layout.layout.windows
        let id = try XCTUnwrap(listing.first?.id)
        session.update(model.layout.layout.openSessions, shown: id, selected: nil, marks: [:])
        let view = try XCTUnwrap(session.windows[id])
        view.isHidden = false
        addTeardownBlock { @MainActor in session.close(); window.close() }
        return (session, view, window)
    }

    func testTerminalContentKeepsItsRuntimeAfterThePane() throws {
        weak var runtime: GhosttyRuntime?
        weak var pane: PaneView?
        var content: PaneView.Content?
        try autoreleasepool {
            let live = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
            let view = try XCTUnwrap(PaneView(runtime: live, pane: PaneID(number: 99), font: 13))
            runtime = live
            pane = view
            content = view.paneContent
        }
        wait("the pane is released") { pane == nil }
        mainQueueDrained()
        withExtendedLifetime(content) { XCTAssertNotNil(runtime, "a live surface keeps its runtime") }
        content = nil
        wait("the runtime goes with the last surface") { runtime == nil }
    }

    func testMetricKeepsItsRuntime() throws {
        weak var runtime: GhosttyRuntime?
        var metric: SessionMetric?
        try autoreleasepool {
            let live = try XCTUnwrap(GhosttyRuntime(pasteboard: NSPasteboard(name: .init(UUID().uuidString))))
            runtime = live
            metric = try XCTUnwrap(SessionMetric(runtime: live, scale: 1))
        }
        mainQueueDrained()
        withExtendedLifetime(metric) { XCTAssertNotNil(runtime, "a live surface keeps its runtime") }
        metric = nil
        wait("the runtime goes with the last surface") { runtime == nil }
    }

    func testColdWindowReportsWithoutPanes() throws {
        let (session, view, _) = try cold()
        XCTAssertFalse(view.hot)
        XCTAssertTrue(session.retainedPanes.isEmpty)
        XCTAssertGreaterThan(try XCTUnwrap(session.cell).width, 0)
        XCTAssertGreaterThan(session.font, 0)
        var report: KoSize?
        session.sizeClient = { size, _ in report = size; return true }
        view.sizeClient(immediately: true)
        let size = try XCTUnwrap(report)
        XCTAssertGreaterThan(size.cols, 0)
        XCTAssertGreaterThan(size.rows, 0)
        XCTAssertNotNil(size.cell)
        XCTAssertTrue(session.retainedPanes.isEmpty)
    }

    func testFontStepWithoutPanesMatchesSurface() throws {
        let (session, view, window) = try cold()
        let before = try XCTUnwrap(session.cellPixels)
        XCTAssertTrue(session.changeFont(.increase))
        var report: KoSize?
        session.sizeClient = { size, _ in report = size; return true }
        view.sizeClient(immediately: true)
        let pane = try XCTUnwrap(PaneView(runtime: session.runtime, pane: PaneID(number: 99), font: session.font, scale: window.scale))
        let size = ghostty_surface_size(try XCTUnwrap(pane.surface))
        XCTAssertNotEqual(session.cellPixels, before)
        XCTAssertEqual(report?.cell, KoSchema.CellPixels(height: Int(size.cell_height_px), width: Int(size.cell_width_px)))
    }

    func testBackingScaleWithoutPanesMatchesSurface() throws {
        let (session, view, window) = try cold()
        let before = try XCTUnwrap(session.cellPixels)
        var report: KoSize?
        session.sizeClient = { size, _ in report = size; return true }
        window.scale = 2
        session.viewDidChangeBackingProperties()
        wait("the cold window reports its changed backing scale") { report?.cell != nil && report?.cell != before }
        XCTAssertFalse(view.hot)
        XCTAssertEqual(report?.cell, session.cellPixels)
        let pane = try XCTUnwrap(PaneView(runtime: session.runtime, pane: PaneID(number: 99), font: session.font, scale: 2))
        let size = ghostty_surface_size(try XCTUnwrap(pane.surface))
        XCTAssertNotEqual(session.cellPixels, before)
        XCTAssertEqual(session.cellPixels, KoSchema.CellPixels(height: Int(size.cell_height_px), width: Int(size.cell_width_px)))
    }

    func testReloadAndLowestRetainedPaneScale() throws {
        let (session, view, window) = try cold()
        let initial = session.font
        session.fontChanged(initial + 5)
        session.reloadConfig(font: nil)
        XCTAssertEqual(session.font, initial + 5)
        session.reloadConfig(font: initial)
        XCTAssertEqual(session.font, initial)
        _ = view.present()
        let panes = session.retainedPanes
        XCTAssertEqual(panes.count, 2)
        let other = MetricWindow(contentRect: window.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        other.isReleasedWhenClosed = false
        other.scale = 2
        defer { other.contentView = nil; other.close() }
        other.contentView = try XCTUnwrap(panes.last)
        let first = try XCTUnwrap(panes.first)
        XCTAssertEqual(session.cellPixels, KoSchema.CellPixels(height: Int(ghostty_surface_size(try XCTUnwrap(first.surface)).cell_height_px), width: Int(ghostty_surface_size(try XCTUnwrap(first.surface)).cell_width_px)))
        XCTAssertNotEqual(ghostty_surface_size(try XCTUnwrap(first.surface)).cell_height_px, ghostty_surface_size(try XCTUnwrap(try XCTUnwrap(panes.last).surface)).cell_height_px)
    }
}
