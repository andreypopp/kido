import AppKit
import KoClient
import KoClientKit
import KoModel
import SidebarFeed
import PaneGeometry
import XCTest
@testable import Kido

// Tabs, seen marks, prompts, the empty document and window switching of a WindowOwner on a private server.
@MainActor final class OwnerModelTests: KoTestCase {
    private func owner(_ dir: String, cause: WindowOwner.DialCause = .launch, edit: (@Sendable (KoSchema.Edit) throws -> KoSchema.Edited)? = nil) throws -> WindowOwner {
        let board = NSPasteboard(name: .init("ko-model-" + UUID().uuidString))
        let owner = privateOwner(host: .local, runtime: try XCTUnwrap(GhosttyRuntime(pasteboard: board)), start: false, cause: cause)
        owner.connection.testServerDir = dir
        owner.testAttended = false
        addTeardownBlock { @MainActor in
            owner.close()
            board.releaseGlobally()
        }
        if let edit { owner.testEditor(edit) }
        owner.start()
        return owner
    }

    private func shell(_ script: String, vars: String = "{}") -> String {
        let command = try! String(decoding: JSONSerialization.data(withJSONObject: ["type": "shell", "command": script]), as: UTF8.self)
        return #"{"pane":{"new":{"vars":\#(vars),"command":\#(command)}}}"#
    }

    private let cat = "stty raw -echo; exec cat"

    private func shown(_ windows: String, at path: String? = nil) throws -> (dir: String, owner: WindowOwner) {
        let dir = try server(at: path)
        try put(#"{"revision":0,"layout":{"sessions":[{"name":"s","windows":\#(windows)}]}}"#, dir: dir)
        let owner = try owner(dir)
        wait("the owner shows the layout") { owner.testBanner.isHidden && owner.snapshot != nil }
        return (dir, owner)
    }

    private func items(_ owner: WindowOwner) -> [Item] {
        func items(_ node: SidebarFeed.Node) -> [Item] {
            switch node {
            case .item(let item, _): [item]
            case .window(let group): group.children
            }
        }
        return owner.snapshot?.sessions.flatMap { $0.nodes.flatMap(items) } ?? []
    }

    func testATabIsTitledByItsFocusPaneAndAPiAgentWithAnOpenMessageStreamIsMessageable() throws {
        let checkout = try XCTUnwrap(ProcessInfo.processInfo.environment["KO_CHECKOUT"].flatMap { $0.isEmpty ? nil : $0 }, "KO_CHECKOUT")
        let printf = "printf '\\033]7501;state=idle:app=koa\\007'; " + cat
        let streaming = "printf '\\033]7501;state=idle:app=koa\\007'; \(checkout)/build/ko/bin/ko api --stream \"/panes/$KO_PANE/messages\" </dev/null >/dev/null & " + cat
        let pi = shell(streaming, vars: #"{"koa.session":"s1","koa.name":"Worker"}"#)
        let mute = shell(printf, vars: #"{"koa.session":"s2","koa.name":"Mute"}"#)
        let (_, owner) = try shown(#"[{"name":"first","tree":\#(pi)},{"name":"second","tree":\#(mute)}]"#)
        wait("both tabs have their pi names") { owner.sidebar.tabs.entries.map(\.name) == ["@Worker", "Mute"] }
        XCTAssertEqual(owner.navigation.windows.map(\.name), ["first", "second"], "the window keeps its name")
    }

    func testAnOutcomeShownByOneAttendedWindowIsSeenInEveryWindowOfTheHost() throws {
        let failing = "while [ ! -e \"$HOME/go\" ]; do sleep 0.02; done; printf '\\033]133;C;cmdline_url=false\\007\\033]133;D;1\\007\\033]133;A\\007'; " + cat
        let (dir, first) = try shown(#"[{"name":"w","tree":\#(shell(failing))}]"#)
        let second = try owner(dir)
        wait("the second owner shows the layout") { second.snapshot != nil }
        FileManager.default.createFile(atPath: dir + "/go", contents: nil)
        for owner in [first, second] {
            wait("the failure is unseen") { self.items(owner).first?.pane.mark == .failed }
        }
        XCTAssertEqual(SidebarFeed.sidebarRows(second.snapshot, scope: second.sidebarScope, expanded: []).first { $0.target != nil }?.status, .error)
        first.testAttended = true
        for owner in [first, second] {
            wait("the failure is seen") { self.items(owner).first?.pane.mark == KoSchema.Mark.none_ }
        }
        XCTAssertEqual(SidebarFeed.sidebarRows(second.snapshot, scope: second.sidebarScope, expanded: []).first { $0.target != nil }?.status, .quiet,
                       "the other window of the host agrees without a shared record")
    }

    private func recordOwner(_ status: String) throws -> (WindowOwner, log: String) {
        let checkout = try XCTUnwrap(ProcessInfo.processInfo.environment["KO_CHECKOUT"].flatMap { $0.isEmpty ? nil : $0 }, "KO_CHECKOUT")
        let ko = "\(checkout)/build/ko/bin/ko"
        let dir = try stateDir()
        let log = dir + "-messages"
        let script = "printf '\\033]7501;state=idle:app=koa\\007'; \(ko) api --stream \"/panes/$KO_PANE/messages\" </dev/null >\(log) & "
            + "echo '\(status)' | \(ko) api --input - \"/panes/$KO_PANE/status\" >/dev/null; " + cat
        let agent = shell(script, vars: #"{"koa.session":"s1","koa.name":"Worker"}"#)
        let (_, owner) = try shown(#"[{"name":"w","tree":{"split":"h","children":[\#(shell(cat)),\#(agent)]}}]"#, at: dir)
        return (owner, log)
    }

    func testPressingARecordRowFocusesItsPaneWithoutSendingASelectMessage() throws {
        let (owner, log) = try recordOwner(#"{"type":"set","id":"agents/a-b","state":"idle","selectable":true}"#)
        let row = { SidebarFeed.sidebarRows(owner.snapshot, scope: owner.sidebarScope, expanded: owner.snapshot?.sidebarRowIDs ?? []).first { $0.pick != nil } }
        wait("the offered record, clickable once the message stream is open") { row() != nil }
        let pick = try XCTUnwrap(row()?.pick)
        wait("the directory lists the offered record") {
            owner.connection.model?.pane(pick.pane.pane)?.status?.programStatus.records.contains { $0.id == pick.record } == true
        }
        XCTAssertNotEqual(owner.testModel?.selection.pane, pick.pane.pane)
        owner.sidebar.list.setExpanded(.pane(pick.pane.session, pick.pane.pane), true)
        owner.sidebar.list.press(try XCTUnwrap(row()).id)
        wait("the record's pane is focused") { owner.testModel?.selection.pane == pick.pane.pane }
        let instance = try XCTUnwrap(owner.snapshot?.serverInstance)
        XCTAssertEqual(owner.connection.shownRecords(in: instance)[pick.pane.pane], .record("agents/a-b"))
        owner.sidebar.list.press(.pane(pick.pane.session, pick.pane.pane))
        XCTAssertEqual(owner.connection.shownRecords(in: instance)[pick.pane.pane], .root)
        XCTAssertEqual(try String(contentsOfFile: log, encoding: .utf8), "")
    }

    func testDirectoryRecordRemovalAndAwaitedReport() throws {
        let (owner, _) = try recordOwner(#"{"type":"set","id":"agents/a-b","state":"idle","selectable":true}"#)
        let connection = owner.connection
        let record = ShownRecord.record("agents/a-b")
        wait("the directory lists the record") {
            connection.model?.panes.contains { $0.status?.programStatus.records.contains { $0.id == "agents/a-b" } == true } == true
        }
        let live = try XCTUnwrap(connection.model)
        let index = try XCTUnwrap(live.panes.firstIndex { $0.status?.programStatus.records.contains { $0.id == "agents/a-b" } == true })
        let key = Connection.PaneKey(instance: .init(live.instance), pane: live.panes[index].id)
        var changes: [ShownRecord?] = []
        connection.shownChanged = { _, value in changes.append(value) }
        connection.show(record, instance: key.instance, pane: key.pane)

        var removed = live
        removed.panes[index].status?.programStatus.records.removeAll { $0.id == "agents/a-b" }
        connection.testDirectoryModel = removed
        XCTAssertNil(connection.shownRecords(in: key.instance)[key.pane])
        _ = connection.report(record, first: false, instance: key.instance, pane: key.pane)
        XCTAssertEqual(changes, [record, nil])
        connection.testDirectoryModel = live
        XCTAssertEqual(connection.shownRecords(in: key.instance)[key.pane], record)
        XCTAssertEqual(changes, [record, nil, record])

        connection.testDirectoryModel = removed
        _ = connection.report(record, first: false, instance: key.instance, pane: key.pane)
        connection.show(.root, instance: key.instance, pane: key.pane)
        connection.testDirectoryModel = live
        XCTAssertEqual(connection.shownRecords(in: key.instance)[key.pane], .root)
        XCTAssertEqual(changes, [record, nil, record, nil, .root])
    }

    func testFirstRootReportDoesNotReplaceAnAwaitedTopicPick() throws {
        let id = "topic/00000001-bbbbbbbb"
        let (owner, _) = try recordOwner(#"{"type":"set","id":"topic/00000001-bbbbbbbb","state":"idle","selectable":true}"#)
        let connection = owner.connection
        wait("the directory lists the topic") {
            connection.model?.panes.contains { $0.status?.programStatus.records.contains { $0.id == id } == true } == true
        }
        let live = try XCTUnwrap(connection.model)
        let index = try XCTUnwrap(live.panes.firstIndex { $0.status?.programStatus.records.contains { $0.id == id } == true })
        let instance = ServerInstance(live.instance), pane = live.panes[index].id
        var behind = live
        behind.panes[index].status?.programStatus.records.removeAll { $0.id == id }
        connection.testDirectoryModel = behind
        connection.show(.record(id), instance: instance, pane: pane)
        _ = connection.report(.root, first: true, instance: instance, pane: pane)
        connection.testDirectoryModel = live
        XCTAssertEqual(connection.shownRecords(in: instance)[pane], .record(id))
    }

    func testRecordLocationDistinguishesRootRecordAndUnnamed() throws {
        for (query, expected) in [("topic=other", ShownRecord.unnamed), ("record=", .root), ("record=agent%2Fx%2By%26z", .record("agent/x+y&z"))] {
            XCTAssertEqual(WebviewPaneView.testRecordLocation(try XCTUnwrap(URL(string: "ko://pane_1/?"+query))), expected)
        }
    }

    func testClosingARecordRowSendsAClose() throws {
        let (owner, log) = try recordOwner(#"{"type":"set","id":"agents/a-b","state":"idle","selectable":true,"closeable":true}"#)
        let row = { SidebarFeed.sidebarRows(owner.snapshot, scope: owner.sidebarScope, expanded: owner.snapshot?.sidebarRowIDs ?? []).first { $0.closing != nil } }
        wait("the closeable record, once the message stream is open") { row() != nil }
        let record = try XCTUnwrap(row())
        owner.sidebar.list.beginClosing(record)
        owner.sidebar.list.beginClosing(record)
        wait("the close message reaches the program") {
            let text = (try? String(contentsOfFile: log, encoding: .utf8)) ?? ""
            return text.contains("\"close\"") && text.contains("agents/a-b")
        }
        XCTAssertEqual(((try? String(contentsOfFile: log, encoding: .utf8)) ?? "").components(separatedBy: "\"close\"").count - 1, 1, "a second click does nothing")
    }

    func testAPromptResolvesItsCandidatesAndSendsThroughTheCore() throws {
        let agent = shell("printf '\\033]7501;state=idle:app=claude-code\\007'; " + cat)
        let (_, owner) = try shown(#"[{"name":"w","tree":{"split":"h","children":[\#(shell(cat)),\#(agent)]}}]"#)
        wait("the agent") { self.items(owner).contains { if case .live(.host(let host)) = $0.lifecycle, case .someAgent = host.pane { true } else { false } } }
        var candidates: WindowOwner.PromptReply?
        owner.prompt(.resolve(from: PaneID(number: 1))) { candidates = try? $0.get() }
        wait("the candidates") { candidates != nil }
        guard case .candidates(let found)? = candidates else { return XCTFail("no candidates") }
        XCTAssertEqual(found.map(\.target), [.init(pane: PaneID(number: 2), record: "")])
        var sent: Result<WindowOwner.PromptReply, Error>?
        owner.prompt(.send(from: PaneID(number: 1), to: .init(pane: PaneID(number: 2), record: ""), text: "hello")) { sent = $0 }
        wait("the prompt is sent") { sent != nil }
        XCTAssertEqual(try sent?.get(), .sent)
        var refused: Result<WindowOwner.PromptReply, Error>?
        owner.prompt(.send(from: PaneID(number: 2), to: .init(pane: PaneID(number: 1), record: ""), text: "hello")) { refused = $0 }
        wait("a pane that is no candidate") { refused != nil }
        XCTAssertThrowsError(try refused?.get()) { XCTAssertEqual(($0 as? KoError)?.code, KO_ERR_INVALID) }
    }

    func testEmptyServerCreatesOneSessionAndDeletingItClosesEveryOwner() throws {
        let cwd = URL(fileURLWithPath: try stateDir()).resolvingSymlinksInPath()
        let dir = try server(cwd: cwd)
        let owner = try owner(dir)
        wait("one session without Start") { owner.navigation.sessions.count == 1 && owner.testBanner.isHidden }
        wait("the pane's directory") { owner.testModel?.panes.first?.cwd.isEmpty == false }
        XCTAssertEqual(URL(fileURLWithPath: owner.testModel?.panes.first?.cwd ?? "").resolvingSymlinksInPath(), cwd)
        let second = try self.owner(dir)
        wait("the second owner shows the session") { second.currentSession != nil }
        let id = try XCTUnwrap(owner.testModel?.layout.layout.openSessions.first?.id)
        try run(["api", "-X", "DELETE", "/sessions/\(id)"], dir: dir)
        wait("both owners detach") { !owner.alive && !second.alive }
        let layout = try JSONDecoder().decode(KoSchema.Snapshot.self, from: Data(output(["api", "/layout"], dir: dir).utf8))
        XCTAssertTrue(layout.layout.sessions.isEmpty)
        let reopened = try self.owner(dir)
        wait("a new window creates one session") { reopened.navigation.sessions.count == 1 && reopened.testBanner.isHidden && !reopened.testEditing }
    }

    func testLastPaneExitClosesTheOwner() throws {
        let (dir, owner) = try shown(#"[{"name":"w","tree":\#(shell("read line; exit"))}]"#)
        let pane = try XCTUnwrap(owner.testModel?.panes.first?.id)
        let input = dir + "/input.json"
        try #"{"type":"text","data":"ZXhpdAo="}"#.write(toFile: input, atomically: true, encoding: .utf8)
        try run(["api", "--input", input, "/panes/\(pane)/input"], dir: dir)
        wait("the last pane exit detaches") { !owner.alive }
    }

    func testNewSessionOnAnEmptyServerRetriesAFailedEnsure() throws {
        let dir = try server()
        let owner = try owner(dir, cause: .newSession) { edit in
            guard case .ensureSession = edit else { throw KoError(code: KO_ERR_INVALID, detail: "expected ensure_session") }
            throw KoError(code: KO_ERR_INVALID, detail: "creation refused")
        }
        wait("creation fails with Retry") { owner.testBanner.testText.title == "Could not create a session" && !owner.testEditing }
        XCTAssertTrue(owner.testBanner.testText.detail.contains("creation refused"))
        XCTAssertEqual(owner.testBanner.testText.button, "Retry")
        XCTAssertFalse(owner.canNavigate)
        let client = try XCTUnwrap(owner.testClient)
        owner.testEditor { try client.edit($0) }
        let stack = try XCTUnwrap(owner.testBanner.subviews.first as? NSStackView)
        try XCTUnwrap(stack.arrangedSubviews.compactMap { $0 as? NSButton }.first).performClick(nil)
        wait("Retry creates one session and restores navigation") {
            owner.navigation.sessions.count == 1 && owner.canNavigate && owner.currentSession != nil && owner.testBanner.isHidden && !owner.testEditing
        }
        let layout = try JSONDecoder().decode(KoSchema.Snapshot.self, from: Data(output(["api", "/layout"], dir: dir).utf8))
        XCTAssertEqual(layout.layout.sessions.count, 1)
    }

    func testTwoOwnersConnectingToAnEmptyServerCreateExactlyOneSession() throws {
        let dir = try server()
        let first = try owner(dir)
        let second = try owner(dir)
        wait("both owners show one session") { first.navigation.sessions.count == 1 && second.navigation.sessions.count == 1 && first.testBanner.isHidden && second.testBanner.isHidden && !first.testEditing && !second.testEditing }
        let layout = try JSONDecoder().decode(KoSchema.Snapshot.self, from: Data(output(["api", "/layout"], dir: dir).utf8))
        XCTAssertEqual(layout.layout.sessions.count, 1)
        XCTAssertEqual(first.testModel?.layout.layout.openSessions.first?.id, second.testModel?.layout.layout.openSessions.first?.id)
    }

    func testSwitchingWindowsVisitsAChildWindowOfItsOwn() throws {
        let pi = shell("printf '\\033]7501;state=idle:app=koa\\007'; " + cat, vars: #"{"koa.session":"s1","koa.name":"Parent"}"#)
        let (dir, owner) = try shown(#"[{"name":"parent","tree":\#(pi)},{"name":"last","tree":\#(shell(cat))}]"#)
        let before = Set(try XCTUnwrap(owner.testModel.map(\.layout.layout.windows)).map(\.id))
        _ = try createPane(#"{"session":"session_1","name":"kid","parent":"pane_1","close":"on_exit","command":{"type":"argv","argv":["/bin/sleep","60"]}}"#, dir: dir)
        wait("the child window beside its parent window") {
            owner.snapshot?.sessions.first?.nodes.count == 3 && owner.navigation.windows.count == 3
        }
        let windows = try XCTUnwrap(owner.testModel.map(\.layout.layout.windows)).map(\.id)
        let child = try XCTUnwrap(windows.first { !before.contains($0) })
        let others = windows.filter { $0 != child }
        XCTAssertEqual(owner.navigation.window, others[0])
        let tabs = owner.navigation.windows.map(\.id)
        XCTAssertEqual(tabs, [others[0], child, others[1]])
        owner.perform(.switchWindow(next: true))
        wait("the child in tab order, not document order") { owner.testNavigationIdle && owner.navigation.window == tabs[1] }
        owner.perform(.switchWindow(next: true))
        wait("the last tab") { owner.testNavigationIdle && owner.navigation.window == tabs[2] }
        let session = try XCTUnwrap(owner.navigation.session)
        let pane = try XCTUnwrap(owner.testModel?.layout.layout.window(child)?.panes.first)
        owner.perform(.jump(.init(session: session, window: child, pane: pane)))
        wait("the child shown in its own window") { owner.navigation.window == child && owner.testModel?.selection.window == child }
        XCTAssertNotNil(owner.testSession?.windows[child])
    }
}
