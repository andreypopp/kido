import AppKit
import KoModel
import SnapshotTesting
import WebKit
import XCTest
@testable import Kido

// The states of app/design/page-panes/paused.html.
@MainActor final class PagePauseTests: AppWindowCase {
    private func page(float: Bool = false) async throws -> PaneView {
        let toy = try WebviewToy(path: directory.appendingPathComponent("webview.sock").path)
        try await toy.start()
        addTeardownBlock { toy.stop() }
        let argv = String(decoding: try JSONEncoder().encode([tools.ko, "webview", "serve", "--socket", toy.path]), as: UTF8.self)
        let page = #"{"new":{"command":{"type":"page","argv":\#(argv)}}}"#
        if float {
            try await start(windows: #"[{"name":"zsh","tree":\#(koPane())}]"#, floats: #"[{"pane":\#(page),"x":2,"y":2,"cols":46,"rows":12}]"#)
        } else {
            try await start(width: 420, height: 300, windows: #"[{"name":"page","tree":{"pane":\#(page)}}]"#)
        }
        // A title bar insets the page's viewport, which a pane of the app does not have.
        window.styleMask = [.borderless, .resizable]
        try await wait("the page pane") { self.session.retainedPanes.contains { $0.webviewView != nil } }
        let pane = try XCTUnwrap(session.retainedPanes.first { $0.webviewView != nil })
        try await wait("the page loads") { pane.webviewView?.pageView.document == .loaded }
        return pane
    }

    private func resize(_ width: CGFloat) async throws {
        window.setContentSize(NSSize(width: width, height: 300))
        window.layoutIfNeeded()
        try await settle()
    }

    private func focus(_ focused: Bool) {
        (window as? OwnerWindow)?.testInput(focused)
        session.views.forEach { $0.updateFocusTreatment() }
    }

    // The window server never composites the page of a window that is not on the screen, so WebKit's own picture of
    // the page lies between the browser and the shield; the wash and the capsule over it are the app's real views.
    private func state(_ pane: PaneView, _ name: String, by caller: String?, dark: Bool, before: () async throws -> Void = {}) async throws {
        let view = try XCTUnwrap(pane.webviewView)
        let image = try await WebviewCapture.page(view.browser)
        let overlay = NSImageView(frame: view.browser.frame)
        overlay.image = image
        overlay.imageScaling = .scaleAxesIndependently
        view.addSubview(overlay, positioned: .above, relativeTo: view.browser)
        defer { overlay.removeFromSuperview() }
        if let caller { view.visualPause(by: caller) }
        try await before()
        let chrome = try XCTUnwrap(view.superview)
        let host = try XCTUnwrap(view.window)
        let root = host is FloatWindow ? try XCTUnwrap(host.contentView) : chrome
        chrome.layoutSubtreeIfNeeded()
        root.layoutSubtreeIfNeeded()
        pane.layoutSubtreeIfNeeded()
        root.superview?.layoutSubtreeIfNeeded()
        root.displayIfNeeded()
        CATransaction.flush()
        let picture = familyImage(of: root, hosts: [])
        let title = name + (dark ? "-dark" : "-light")
        let artifacts = try XCTUnwrap(ProcessInfo.processInfo.environment["SNAPSHOT_ARTIFACTS"])
        let png = try XCTUnwrap(NSBitmapImageRep(data: XCTUnwrap(picture.tiffRepresentation))?.representation(using: .png, properties: [:]))
        try png.write(to: URL(fileURLWithPath: artifacts).appendingPathComponent("page-pause-\(title).png"))
        // Without RECORD=1 a missing reference is a failure; the library's default records it.
        checkSnapshot { record in
            withSnapshotTesting(record: record ? .all : .never) { verifySnapshot(of: picture, as: .pixels, named: title, testName: "paused") }
        }
    }

    func testThePausedStates() async throws {
        let pane = try await page()
        for dark in [false, true] {
            if dark { try await darken() }
            focus(true)
            try await resize(420)
            try await state(pane, "1-long-name", by: "@kido-app-design", dark: dark)
            try await resize(250)
            try await state(pane, "2-narrow", by: "@kido-app-design", dark: dark)
            try await resize(170)
            try await state(pane, "8-no-name", by: "@ko", dark: dark)
            try await resize(420)
            try await state(pane, "3-resume-hover", by: "ko", dark: dark) {
                let button = try XCTUnwrap(pane.pausedCapsule?.subviews.compactMap { $0 as? IconButton }.first)
                button.mouseEntered(with: try XCTUnwrap(NSEvent.enterExitEvent(with: .mouseEntered, location: .zero, modifierFlags: [], timestamp: 0,
                    windowNumber: self.window.windowNumber, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil)))
            }
            try XCTUnwrap(pane.pausedCapsule?.subviews.compactMap { $0 as? IconButton }.first).mouseExited(with: XCTUnwrap(NSEvent.enterExitEvent(with: .mouseExited,
                location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 0, trackingNumber: 0, userData: nil)))
            focus(false)
            try await state(pane, "4-unfocused", by: "@ko", dark: dark)
            focus(true)
            try await state(pane, "6-toolbar", by: "@ko", dark: dark) {
                try await self.hover(pane, true)
                let toolbar = try XCTUnwrap(pane.pausedCapsule?.superview?.subviews.compactMap { $0 as? PaneToolbar }.first)
                XCTAssertEqual([toolbar.frame.minY, try XCTUnwrap(pane.pausedCapsule).frame.minY], [48, 8])
            }
            try await hover(pane, false)
            pane.webviewView?.visualRun()
            pane.showFind()
            try await state(pane, "7-find", by: "@ko", dark: dark) {
                pane.layoutSubtreeIfNeeded()
                XCTAssertEqual([try XCTUnwrap(pane.find).frame.minY, try XCTUnwrap(pane.pausedCapsule).frame.minY], [8, 48])
            }
            pane.find?.close()
            pane.webviewView?.visualRun()
            XCTAssertNil(pane.pausedCapsule)
        }
    }

    func testAFloat() async throws {
        let pane = try await page(float: true)
        for dark in [false, true] {
            if dark { try await darken() }
            pane.window?.appearance = window.appearance
            pane.window?.makeFirstResponder(pane.inputResponder)
            (pane.window as? OwnerWindow)?.testInput(true)
            session.views.forEach { $0.updateFocusTreatment() }
            try await state(pane, "9-float-rest", by: nil, dark: dark)
            try await state(pane, "10-float-toolbar", by: nil, dark: dark) {
                try await self.hover(pane, true)
                XCTAssertTrue(try XCTUnwrap(pane.window as? FloatWindow).content.handles.marked)
            }
            try await hover(pane, false)
            try await state(pane, "5-float", by: "@ko", dark: dark)
            pane.webviewView?.visualRun()
        }
    }
}
