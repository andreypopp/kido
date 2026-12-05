import AppKit
import SidebarFeed
import KoModel
import PaneGeometry
import XCTest
@testable import Kido

@MainActor final class SessionRenameTests: VisualTestCase {
    func testSessionTitleMenuUsesItsOwnerAndOffersSessionActions() async throws {
        let dir = try koServerDir()
        _ = try await KoServer.launch(dir: dir)
        try await koPut(dir, #"[{"name":"main","windows":[{"name":"first","tree":\#(koPane())}]},{"name":"work","windows":[{"name":"second","tree":\#(koPane())},{"name":"third","tree":\#(koPane())}]}]"#)
        let initialOwners = delegate.owners.filter { $0.alive && $0.host == .local }
        initialOwners.forEach { $0.close() }
        addTeardownBlock { @MainActor in
            delegate.closePalette()
            if !initialOwners.isEmpty { delegate.open(.local, start: false) }
        }
        let owner = try XCTUnwrap(delegate.open(.local, start: false))
        addTeardownBlock { @MainActor in owner.close() }
        guard case .idle = owner.connection.state else {
            return XCTFail("the fixture requires an idle Local connection, got \(owner.connection.state)")
        }
        owner.connection.testServerDir = dir
        owner.start()
        try await wait("the owner's session menu") { owner.navigation.sessions.count == 2 && owner.testClient != nil }
        owner.window.makeKeyAndOrderFront(nil)
        let sidebar = owner.sidebar
        delegate.showSessionMenu(in: owner)
        let menu = try XCTUnwrap(delegate.sessionMenuPanel)
        let sessions = owner.navigation.sessions
        let target = try XCTUnwrap(sessions.first { $0.id != owner.navigation.session }?.id)
        let targetName = try XCTUnwrap(sessions.first { $0.id == target }?.name)
        menu.activate(.session(target, newWindow: false))
        try await wait("the accepted session updates scope, title and checkmark") {
            owner.navigation.session == target && owner.sidebarScope?.session == target
                && sidebar.sessionTitle.title == targetName
        }
        XCTAssertNil(delegate.sessionMenuPanel)
        delegate.showSessionMenu(in: owner)
        try XCTUnwrap(delegate.sessionMenuPanel).activate(.command(.rename))
        let palette = try XCTUnwrap(delegate.palettePanel?.palette)
        guard case .sessionName(let source, _, .rename(let session, let original)) = palette.mode else {
            return XCTFail("the menu must open session rename")
        }
        XCTAssertTrue(source === owner)
        XCTAssertEqual(session, target)
        XCTAssertEqual(original, targetName)
        XCTAssertEqual((sidebar.sessionTitle.attributedTitle.attribute(.font, at: 0, effectiveRange: nil) as? NSFont)?.pointSize, 15)
    }
}
