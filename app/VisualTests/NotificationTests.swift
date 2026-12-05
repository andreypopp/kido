import AppKit
import SidebarFeed
import KoModel
import PaneGeometry
import XCTest
@testable import Kido

@MainActor final class NotificationTests: VisualTestCase {
    func testPrivateServerNotifications() async throws {
        XCTAssertTrue(background)
        let poster = try XCTUnwrap(Notifier.shared.poster as? RecordedNotifications)
        let authorizationBefore = poster.authorizeCalls
        let postsBefore = poster.posts.count
        let dir = try koServerDir()
        let feed = dir + "/feed"
        FileManager.default.createFile(atPath: feed, contents: nil)
        let tty = try FileHandle(forWritingTo: URL(fileURLWithPath: feed))
        let board = NSPasteboard(name: .init("kn-" + UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let app = AppDelegate(runtime: runtime)
        let owner = try XCTUnwrap(app.open(.local, start: false))
        owner.testAttended = false
        owner.connection.testServerDir = dir
        addTeardownBlock { @MainActor in
            owner.close()
            try? tty.close()
            board.releaseGlobally()
        }
        _ = try await KoServer.launch(dir: dir)
        let blocked = koPane("printf '\\033]2;Builder\\007\\033]7501;state=blocked:app=builder:msg=QXBwcm92ZQ==\\007'; exec tail -f " + SSH.quote(feed))
        try await koPut(dir, #"[{"name":"main","windows":[{"name":"w","tree":\#(koPane())},{"name":"notice","tree":\#(blocked)}]}]"#)
        let pane = PaneID(number: 2)
        try await koUntil(dir, "/panes", contains: "blocked")
        owner.start()
        try await wait("notification baseline") { !owner.feedFresh && SidebarFeed.sidebarRows(owner.snapshot, scope: owner.sidebarScope, expanded: []).contains { $0.target?.pane == pane && $0.status == .waiting } }
        XCTAssertEqual(poster.posts.count, postsBefore)
        XCTAssertEqual(poster.authorizeCalls, max(1, authorizationBefore))
        Notifier.shared.connected()
        XCTAssertEqual(poster.authorizeCalls, max(1, authorizationBefore))

        try tty.write(contentsOf: Data("\u{1b}]7501;state=working:app=builder\u{7}".utf8))
        try await wait("waiting left") { SidebarFeed.sidebarRows(owner.snapshot, scope: owner.sidebarScope, expanded: []).contains { $0.target?.pane == pane && $0.status == .running } }
        try tty.write(contentsOf: Data("\u{1b}]7501;state=blocked:app=builder:msg=QXBwcm92ZQ==\u{7}".utf8))
        try await wait("waiting posts") { poster.posts.count == postsBefore + 1 }
        let notice = try XCTUnwrap(poster.posts.last)
        XCTAssertEqual(notice.title, "Builder", "the pane's own title, verbatim")
        XCTAssertEqual(notice.subtitle, owner.snapshot?.sessions.first?.name)
        XCTAssertEqual(notice.body, "Waiting: Approve")
        XCTAssertEqual(notice.kind, .waiting)
        XCTAssertEqual(poster.badgeCount, 1)
        let snapshot = try XCTUnwrap(owner.snapshot)
        owner.testReceive(snapshot)
        XCTAssertEqual(poster.posts.count, postsBefore + 1)

        owner.testAttended = true
        app.route(notice.target)
        try await wait("client shows notification window and withdraws") {
            owner.snapshot?.client.window == notice.target.position.window && poster.withdrawals.contains(notice.key)
        }
        XCTAssertEqual(poster.badgeCount, 0)
        owner.testAttended = false
        try tty.write(contentsOf: Data("\u{1b}]133;A\u{7}\u{1b}]133;C;cmdline_url=make\u{7}\u{1b}]133;D;2\u{7}".utf8))
        try await wait("command failure posts") { poster.posts.count == postsBefore + 2 }
        XCTAssertEqual(poster.posts.last?.body, "Exit 2: make")
        try tty.write(contentsOf: Data("\u{1b}]133;C;cmdline_url=cancel\u{7}\u{1b}]133;D;130\u{7}".utf8))
        try await wait("interrupted command observed") {
            let items = owner.snapshot?.sessions.flatMap { $0.nodes.flatMap(\.items) } ?? []
            for item in items {
                if item.id == pane,
                   case .live(let kind) = item.lifecycle, case .terminal(let shell) = kind.local,
                   case .idle(let idle) = shell.phase, idle.last?.code == 130 { return true }
            }
            return false
        }
        XCTAssertEqual(poster.posts.count, postsBefore + 2)
        try tty.write(contentsOf: Data("\u{1b}]7501;state=blocked:app=builder\u{7}".utf8))
        try await wait("closing notice posts") { poster.posts.count == postsBefore + 3 }
        let withdrawalsBefore = poster.withdrawals.count
        owner.close()
        XCTAssertGreaterThan(poster.withdrawals.count, withdrawalsBefore)
        XCTAssertEqual(poster.withdrawals.last, poster.posts.last?.key)
        XCTAssertEqual(poster.badgeCount, 0)
        let cleared = poster.withdrawAllCalls
        Notifier.shared.withdrawAll()
        XCTAssertEqual(poster.withdrawAllCalls, cleared + 1)
        XCTAssertEqual(poster.badgeCount, 0)
    }

    func testRoutingAndPendingJumps() async throws {
        XCTAssertTrue(background)
        let dir = try koServerDir()
        let board = NSPasteboard(name: .init("route-" + UUID().uuidString))
        let runtime = try XCTUnwrap(GhosttyRuntime(pasteboard: board))
        let app = AppDelegate(runtime: runtime)
        let coldApps = (0..<3).map { _ in AppDelegate(runtime: runtime) }
        let apps = [app] + coldApps
        addTeardownBlock { @MainActor in
            apps.flatMap(\.owners).forEach { $0.close() }
            board.releaseGlobally()
        }
        let first = try XCTUnwrap(app.open(.local, start: false))
        first.connection.testServerDir = dir
        _ = try await KoServer.launch(dir: dir)
        try await koPut(dir, #"[{"name":"main","windows":[{"name":"w","tree":\#(koPane())}]},{"name":"target","windows":[{"name":"t","tree":\#(koPane())}]}]"#)
        first.start()
        let ids = ["session_2", "window_2", "pane_2"]
        try await wait("first owner snapshot") { first.snapshot != nil }
        let instance = try XCTUnwrap(first.snapshot?.serverInstance)
        let data = try JSONSerialization.data(withJSONObject: ["host": "local", "instance": instance.description, "position": ["session": ids[0], "window": ids[1], "pane": ids[2]]])
        let target = try JSONDecoder().decode(NoticeTarget.self, from: data)
        first.perform(.jump(try XCTUnwrap(PaneProjection(first.snapshot).placements.values.first { $0.session == SessionID(number: 1) })))
        try await wait("first stays in original session") { first.snapshot?.client.session == SessionID(number: 1) }
        let second = try XCTUnwrap(app.open(.local, start: false, initialTarget: .init(instance: instance, session: target.position.session)))
        XCTAssertTrue(second.connection === first.connection)
        second.start()
        try await wait("second snapshot") { second.snapshot != nil }
        let client = try XCTUnwrap(second.testClient)
        _ = try await Task.detached { try client.edit(.addWindow(KoSchema.EditAddWindow(after: WindowID(number: 2), new: KoSchema.CreatePane(), session: SessionID(number: 2)))) }.value
        try await wait("other target-session window observed") {
            PaneProjection(second.snapshot).placements.values.contains { $0.session == target.position.session && $0.pane != target.position.pane }
        }
        let otherPosition = try XCTUnwrap(PaneProjection(second.snapshot).placements.values.first { $0.session == target.position.session && $0.pane != target.position.pane })
        second.perform(.jump(otherPosition))
        try await wait("second in target session") { second.snapshot?.client.pane == otherPosition.pane }
        app.route(target)
        try await wait("target owner selected") { second.snapshot?.client.pane == target.position.pane }
        XCTAssertEqual(first.snapshot?.client.session, SessionID(number: 1))
        let input = dir + "/notification-child.json"
        try JSONEncoder().encode(KoSchema.CreatePane(command: .shell(.init(command: rawScript)), parent: target.position.pane)).write(to: URL(fileURLWithPath: input))
        let reply = try await ko(["api", "-X", "POST", "--input", input, "/panes"], dir: dir)
        let placement = try JSONDecoder().decode(Snapshot.Position.self, from: Data(reply.utf8))
        var childObject = try XCTUnwrap(JSONSerialization.jsonObject(with: data) as? [String: Any])
        childObject["position"] = try JSONSerialization.jsonObject(with: JSONEncoder().encode(placement))
        let childData = try JSONSerialization.data(withJSONObject: childObject)
        let childTarget = try JSONDecoder().decode(NoticeTarget.self, from: childData)
        try await wait("folded child in the full semantic tree") { PaneProjection(second.snapshot).placements[placement.pane] != nil }
        app.route(childTarget)
        try await wait("child notification opens the child's own window and focuses the right owner") { second.snapshot?.client.pane == placement.pane && (second.window.firstResponder as? PaneView)?.pane == placement.pane }
        XCTAssertEqual(first.snapshot?.client.session, SessionID(number: 1))
        XCTAssertEqual(second.navigation.window, placement.window)
        XCTAssertTrue(second.sidebar.list.visualRows.contains { $0.target?.pane == placement.pane })

        for (mode, cold) in zip(["matching", "mismatched", "expired"], coldApps) {
            let pending: NoticeTarget
            if mode == "mismatched" {
                var object = try XCTUnwrap(JSONSerialization.jsonObject(with: childData) as? [String: Any])
                object["instance"] = instance.description + "x"
                pending = try JSONDecoder().decode(NoticeTarget.self, from: JSONSerialization.data(withJSONObject: object))
            } else { pending = childTarget }
            cold.route(pending, now: mode == "expired" ? Date().addingTimeInterval(-31) : Date())
            XCTAssertTrue(cold.owners.isEmpty)
            cold.routes.ready(isDefaultLaunch: false) { host, cause in
                let owner = cold.open(host, start: false, cause: cause)!
                owner.connection.testServerDir = dir
                owner.start()
            }
            let owner = try XCTUnwrap(cold.owners.first)
            cold.route(pending, now: mode == "expired" ? Date().addingTimeInterval(-31) : Date())
            XCTAssertEqual(cold.owners.count, 1)
            try await wait("pending baseline \(mode)") { owner.snapshot != nil && !owner.feedFresh }
            let landed = try XCTUnwrap(owner.snapshot?.client)
            if mode == "matching" {
                try await wait("pending jump lands") { owner.snapshot?.client.pane == childTarget.position.pane }
            } else {
                XCTAssertNotEqual(landed.pane, childTarget.position.pane)
                owner.testReceive(try XCTUnwrap(owner.snapshot))
                XCTAssertEqual(owner.snapshot?.client.pane, landed.pane)
            }
        }
    }

}
