import AppKit
import SidebarFeed
import KoModel
import PaneGeometry
import XCTest
@testable import Kido

@MainActor final class NotificationTests: VisualTestCase {
    func testConnectionNotificationsWithoutWindows() async throws {
        let poster = try XCTUnwrap(Notifier.shared.poster as? RecordedNotifications)
        let postsBefore = poster.posts.count
        let dir = try koServerDir()
        let feed = dir + "/feed"
        FileManager.default.createFile(atPath: feed, contents: nil)
        let tty = try FileHandle(forWritingTo: URL(fileURLWithPath: feed))
        let socket = try await KoServer.launch(dir: dir)
        let blocked = koPane("printf '\\033]2;Builder\\007\\033]7501;state=blocked:app=builder:msg=QXBwcm92ZQ==\\007'; exec tail -f " + SSH.quote(feed))
        try await koPut(dir, #"[{"name":"main","windows":[{"name":"w","tree":\#(koPane())},{"name":"notice","tree":\#(blocked)}]}]"#)
        let board = NSPasteboard(name: .init("kn-" + UUID().uuidString))
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(socket) }
        defer {
            app.owners.forEach { $0.close() }
            app.connections.forEach { $0.close() }
            try? tty.close()
            board.releaseGlobally()
        }
        let host = Host.remote("notification-host")
        let seed = try XCTUnwrap(app.open(host, start: false))
        let connection = seed.connection
        seed.close()
        connection.start()
        let pane = PaneID(number: 2)
        try await wait("complete directory baseline without windows") {
            guard let model = connection.model else { return false }
            return model.panes.allSatisfy { $0.dead != nil || $0.status != nil }
                && Snapshot(model: model)?.sessions.flatMap { $0.nodes.flatMap(\.items) }.contains { $0.id == pane && $0.pane.mark == .waiting } == true
        }
        XCTAssertTrue(app.owners.isEmpty)
        XCTAssertEqual(poster.posts.count, postsBefore)
        let first = try XCTUnwrap(app.open(host, start: false))
        first.testAttended = false
        first.start()
        try await wait("late attachment") { first.snapshot != nil }
        XCTAssertEqual(poster.posts.count, postsBefore)
        let second = try XCTUnwrap(app.open(host, start: false))
        second.testAttended = false
        second.start()
        try await wait("second attachment") { second.snapshot != nil }
        try tty.write(contentsOf: Data("\u{1b}]7501;state=working:app=builder\u{7}".utf8))
        try await wait("directory running") {
            connection.model?.pane(pane)?.mark == .running
        }
        try tty.write(contentsOf: Data("\u{1b}]7501;state=blocked:app=builder:msg=QXBwcm92ZQ==\u{7}".utf8))
        try await wait("one post for two windows") { poster.posts.count == postsBefore + 1 }
        XCTAssertEqual(poster.badgeCount, 1)
        let notice = try XCTUnwrap(poster.posts.last)
        XCTAssertEqual(notice.title, "Builder")
        XCTAssertEqual(notice.body, "Waiting: Approve")
        first.close()
        second.close()
        XCTAssertEqual(poster.badgeCount, 1)
        app.routes.ready(isDefaultLaunch: false) { host, cause in
            let owner = app.open(host, start: false, cause: cause)!
            owner.testAttended = true
            owner.start()
        }
        app.route(notice.target)
        try await wait("notice opens a host window and withdraws") {
            app.owners.contains { $0.snapshot?.client.pane == pane }
                && poster.withdrawals.contains(notice.key)
        }
        XCTAssertEqual(poster.badgeCount, 0)
        app.owners.forEach { $0.close() }
        Notifier.shared.update(host: host)
        XCTAssertEqual(poster.posts.count, postsBefore + 1)
        try tty.write(contentsOf: Data("\u{1b}]7501;state=working:app=builder\u{7}".utf8))
        try await wait("background directory running") {
            connection.model?.pane(pane)?.mark == .running
        }
        try tty.write(contentsOf: Data("\u{1b}]7501;state=blocked:app=builder\u{7}".utf8))
        try await wait("background host posts") { poster.posts.count == postsBefore + 2 }
        XCTAssertEqual(poster.badgeCount, 1)
        connection.close()
        XCTAssertEqual(poster.withdrawals.last, poster.posts.last?.key)
        XCTAssertEqual(poster.badgeCount, 0)
    }

    func testIncompleteDirectoryDoesNotSetBaseline() async throws {
        let dir = try koServerDir()
        let socket = try await KoServer.launch(dir: dir)
        try await koPut(dir, #"[{"name":"main","windows":[{"name":"w","tree":\#(koPane())}]}]"#)
        let board = NSPasteboard(name: .init("baseline-" + UUID().uuidString))
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(socket) }
        let owner = try XCTUnwrap(app.open(.local, start: false))
        owner.connection.start()
        let injected = Connection(host: .remote("incomplete-directory"))
        Notifier.shared.register(injected)
        defer {
            injected.close()
            app.owners.forEach { $0.close() }
            app.connections.forEach { $0.close() }
            board.releaseGlobally()
        }
        try await wait("complete source directory") {
            guard let model = owner.connection.model else { return false }
            return !model.panes.isEmpty && model.panes.allSatisfy { $0.status != nil }
        }
        var complete = try XCTUnwrap(owner.connection.model)
        complete.panes[0].mark = .waiting
        var incomplete = complete
        incomplete.panes[0].status = nil
        incomplete.panes[0].mark = .running
        let poster = try XCTUnwrap(Notifier.shared.poster as? RecordedNotifications)
        let before = poster.posts.count
        injected.testDirectoryModel = incomplete
        injected.testDirectoryModel = complete
        XCTAssertEqual(poster.posts.count, before)
        var running = complete
        running.panes[0].mark = .running
        injected.testDirectoryModel = running
        injected.testDirectoryModel = complete
        XCTAssertEqual(poster.posts.count, before + 1)
        XCTAssertEqual(poster.posts.last?.key.connection, injected.id.uuidString)
    }

    func testAttendanceDuringIncompleteDirectory() async throws {
        let dir = try koServerDir()
        let socket = try await KoServer.launch(dir: dir)
        try await koPut(dir, #"[{"name":"main","windows":[{"name":"a","tree":\#(koPane())},{"name":"b","tree":\#(koPane())}]}]"#)
        let board = NSPasteboard(name: .init("attendance-" + UUID().uuidString))
        let app = AppDelegate(runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)))
        app.testConfigureConnection = { $0.testEndpoint = .unix(socket) }
        let owner = try XCTUnwrap(app.open(.local, start: false))
        owner.testAttended = false
        owner.start()
        let injected = Connection(host: .local)
        Notifier.shared.register(injected)
        defer {
            injected.close()
            app.owners.forEach { $0.close() }
            app.connections.forEach { $0.close() }
            board.releaseGlobally()
        }
        try await wait("window and complete source directory") {
            guard owner.snapshot != nil, let model = owner.connection.model else { return false }
            return model.panes.count == 2 && model.panes.allSatisfy { $0.status != nil }
        }
        var complete = try XCTUnwrap(owner.connection.model)
        let pane = try XCTUnwrap(owner.snapshot?.client.pane)
        let index = try XCTUnwrap(complete.panes.firstIndex { $0.id == pane })
        let other = try XCTUnwrap(complete.panes.firstIndex { $0.id != pane })
        complete.panes[index].mark = .running
        injected.testDirectoryModel = complete
        complete.panes[index].mark = .waiting
        let poster = try XCTUnwrap(Notifier.shared.poster as? RecordedNotifications)
        let before = poster.posts.count
        injected.testDirectoryModel = complete
        let notice = try XCTUnwrap(poster.posts.last)
        XCTAssertEqual(poster.posts.count, before + 1)
        XCTAssertEqual(poster.badgeCount, 1)
        var incomplete = complete
        incomplete.panes[other].status = nil
        injected.testDirectoryModel = incomplete
        owner.testAttended = true
        XCTAssertTrue(owner.attendedPanes.contains(pane))
        XCTAssertTrue(poster.withdrawals.contains(notice.key))
        XCTAssertEqual(poster.badgeCount, 0)
        owner.close()
        injected.testDirectoryModel = complete
        XCTAssertEqual(poster.posts.count, before + 1)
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
            apps.flatMap(\.connections).forEach { $0.close() }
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
            try await wait("pending baseline \(mode)") { owner.snapshot != nil }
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
