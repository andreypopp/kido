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
        let menu = sidebar.sessionMenus.picker
        let sessions = owner.navigation.sessions
        XCTAssertEqual(menu.items.prefix(sessions.count).map { $0.attributedTitle?.string }, sessions.map { "\($0.name)  \($0.windowCount)" })
        XCTAssertEqual(menu.items.prefix(sessions.count).map(\.state), sessions.map { $0.id == owner.navigation.session ? .on : .off })
        XCTAssertEqual(menu.items.suffix(3).map(\.title), ["New Session", "Rename Session…", "Close Session"])
        XCTAssertTrue(menu.items[sessions.count].isSeparatorItem)
        for (item, session) in zip(menu.items, sessions) {
            let count = try XCTUnwrap(item.attributedTitle)
            XCTAssertTrue(count.string.hasSuffix("\(session.windowCount)"))
            XCTAssertNotNil(count.attribute(.foregroundColor, at: count.length - 1, effectiveRange: nil))
        }
        let otherIndex = try XCTUnwrap(menu.items.firstIndex { $0.state == .off && $0.representedObject is Navigation })
        let command = try XCTUnwrap(menu.items[otherIndex].representedObject as? Navigation)
        guard case .selectSession(let target) = command else { return XCTFail("not a session selection") }
        let targetName = try XCTUnwrap(sessions.first { $0.id == target }?.name)
        menu.performActionForItem(at: otherIndex)
        try await wait("the accepted session updates scope, title and checkmark") {
            owner.navigation.session == target && owner.sidebarScope?.session == target
                && sidebar.sessionTitle.title == targetName
                && menu.items.first { ($0.representedObject as? Navigation) == .selectSession(target) }?.state == .on
        }
        XCTAssertEqual(menu.items.prefix(sessions.count).filter { $0.state == .on }.count, 1)
        let rename = try XCTUnwrap(menu.items.firstIndex { $0.title == "Rename Session…" })
        menu.performActionForItem(at: rename)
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
